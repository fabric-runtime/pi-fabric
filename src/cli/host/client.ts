import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  formatShortLockOwner,
  reapStaleShortLock,
  recordOwnerLiveness,
  releaseShortLock,
  tryAcquireShortLock,
} from "../../core/atomic-write.js";
import { resolveScriptRuntime } from "../../agents/transports/process-utils.js";
import {
  encodeHostWireMessage,
  HostNdjsonDecoder,
  INTERACTIVE_HOST_ENV_IDLE_MS,
  INTERACTIVE_HOST_ENV_SHARED,
  INTERACTIVE_HOST_PROTOCOL_VERSION,
  parseWindowShardIndex,
  resolveInteractiveHostBootstrap,
  resolveInteractiveHostMaxShards,
  resolveInteractiveHostMaxWindows,
  resolveInteractiveHostPaths,
  type ClientToHostMessage,
  type HostToClientMessage,
  type InteractiveHostOwnerRecord,
  type InteractiveHostPaths,
  type InteractiveHostStatusSnapshot,
  type InteractiveHostTerminalEnv,
} from "./protocol.js";
import { findInstalledLauncher } from "./drain.js";
import { collectWindowIdentity } from "./window-scope.js";

const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const processAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export interface InteractiveHostClientOptions {
  agentDir?: string;
  runtimeDir?: string;
  buildHash?: string;
  shardIndex?: number;
  maxShards?: number;
  maxWindows?: number;
  idleExitMs?: number;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export function readLiveInteractiveHostOwner(paths: InteractiveHostPaths): InteractiveHostOwnerRecord | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.ownerPath, "utf8")) as Partial<InteractiveHostOwnerRecord>;
    if (
      raw.format !== 1 ||
      typeof raw.pid !== "number" ||
      typeof raw.token !== "string" ||
      typeof raw.socketPath !== "string"
    ) {
      return undefined;
    }
    if (recordOwnerLiveness(raw, { legacyAlive: processAlive }) === "dead") return undefined;
    if (process.platform !== "win32" && !fs.existsSync(raw.socketPath)) return undefined;
    return raw as InteractiveHostOwnerRecord;
  } catch {
    return undefined;
  }
}

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function extractClientRoutingFlags(rawArgv: readonly string[]): {
  agentDir?: string;
  attachWindowId?: string;
} {
  let agentDir: string | undefined;
  let attachWindowId: string | undefined;
  for (let i = 0; i < rawArgv.length; i++) {
    const arg = rawArgv[i]!;
    if (arg === "--") break;
    if (arg === "--agent-dir" && rawArgv[i + 1]) {
      agentDir = path.resolve(expandHome(rawArgv[++i]!));
      continue;
    }
    if (arg.startsWith("--agent-dir=")) {
      agentDir = path.resolve(expandHome(arg.slice("--agent-dir=".length)));
      continue;
    }
    if (arg === "--attach-ui" && rawArgv[i + 1]) {
      attachWindowId = rawArgv[++i]!;
      continue;
    }
    if (arg.startsWith("--attach-ui=")) {
      attachWindowId = arg.slice("--attach-ui=".length);
      continue;
    }
  }
  if (!agentDir && process.env.PI_CODING_AGENT_DIR?.trim()) {
    agentDir = path.resolve(expandHome(process.env.PI_CODING_AGENT_DIR.trim()));
  } else if (!agentDir && process.env.PI_FABRIC_AGENT_DIR?.trim()) {
    agentDir = path.resolve(expandHome(process.env.PI_FABRIC_AGENT_DIR.trim()));
  }
  return {
    ...(agentDir ? { agentDir } : {}),
    ...(attachWindowId ? { attachWindowId } : {}),
  };
}

function splitEditorCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) current += command[++i]!;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else if (ch === "\\" && i + 1 < command.length) {
      current += command[++i]!;
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function runLocalExternalEditor(input: {
  command?: string;
  content: string;
  cwd: string;
}): { status: "complete" | "cancelled" | "error"; content?: string; message?: string } {
  const editorCmd = (input.command ?? process.env.VISUAL ?? process.env.EDITOR ?? "").trim();
  if (!editorCmd) {
    return { status: "error", message: "No external editor configured ($VISUAL, $EDITOR, or settings.externalEditor)" };
  }
  const parts = splitEditorCommand(editorCmd);
  const bin = parts[0];
  if (!bin) {
    return { status: "error", message: "Invalid external editor command" };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-edit-"));
  const tmpFile = path.join(tmpDir, "prompt.md");
  try {
    fs.writeFileSync(tmpFile, input.content, { encoding: "utf8", mode: 0o600 });
    const result = spawnSync(bin, [...parts.slice(1), tmpFile], {
      cwd: input.cwd,
      stdio: "inherit",
    });
    if (result.error) {
      return { status: "error", message: `External editor failed: ${result.error.message}` };
    }
    if (result.status !== 0) {
      return { status: "cancelled", message: `External editor exited with status ${result.status ?? result.signal}` };
    }
    return { status: "complete", content: fs.readFileSync(tmpFile, "utf8") };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

function collectTerminalEnv(): InteractiveHostTerminalEnv {
  const configuredEsc = Number(process.env.PI_TUI_ESC_TIMEOUT);
  return {
    ...(process.env.TERM ? { term: process.env.TERM } : {}),
    ...(process.env.TERM_PROGRAM ? { termProgram: process.env.TERM_PROGRAM } : {}),
    ...(process.env.COLORTERM ? { colorTerm: process.env.COLORTERM } : {}),
    ...(process.env.SSH_CONNECTION || process.env.SSH_TTY ? { sshConnection: true } : {}),
    ...(process.platform === "darwin" && process.env.TERM_PROGRAM === "Apple_Terminal"
      ? { isAppleTerminal: true }
      : {}),
    ...(process.env.PI_PROGRAM_STATUS !== undefined
      ? { programStatusOverride: process.env.PI_PROGRAM_STATUS }
      : {}),
    ...(Number.isFinite(configuredEsc) && configuredEsc > 0 ? { escapeTimeoutMs: configuredEsc } : {}),
  };
}

/**
 * Pure-Node zero-SDK IPC client for the shared `pi-fabric` Interactive Host
 * Daemon. Never imports `@earendil-works/pi-coding-agent`, `pi-tui`, `pi-ai`,
 * or `pi-durable`.
 */
export class InteractiveHostClient {
  readonly paths: InteractiveHostPaths;
  readonly owner: InteractiveHostOwnerRecord;
  readonly socket: net.Socket;
  readonly #requestTimeoutMs: number;
  readonly #pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  readonly #listeners = new Set<(message: HostToClientMessage) => void>();
  #nextReqId = 1;
  #closed = false;

  private constructor(
    paths: InteractiveHostPaths,
    owner: InteractiveHostOwnerRecord,
    socket: net.Socket,
    requestTimeoutMs: number,
  ) {
    this.paths = paths;
    this.owner = owner;
    this.socket = socket;
    this.#requestTimeoutMs = requestTimeoutMs;

    const decoder = new HostNdjsonDecoder<HostToClientMessage>();
    socket.on("data", (chunk: Buffer) => {
      let messages: HostToClientMessage[];
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        this.#failAll(error instanceof Error ? error : new Error(String(error)));
        socket.destroy();
        return;
      }
      for (const msg of messages) {
        if (msg.type === "status_result") {
          this.#resolvePending(msg.reqId, msg.status);
          continue;
        }
        if (msg.type === "shutdown_ok") {
          this.#resolvePending(msg.reqId, true);
          continue;
        }
        if (msg.type === "drain_ok") {
          this.#resolvePending(msg.reqId, { windows: msg.windows, ...(msg.refused ? { refused: msg.refused } : {}) });
          continue;
        }
        if (msg.type === "error" && msg.reqId !== undefined) {
          this.#rejectPending(msg.reqId, new Error(msg.message));
          continue;
        }
        for (const listener of this.#listeners) listener(msg);
      }
    });
    socket.on("close", () => this.#failAll(new Error("Interactive host connection closed")));
    socket.on("error", (error) => this.#failAll(error));
  }

  static async connectExisting(options: InteractiveHostClientOptions = {}): Promise<InteractiveHostClient | undefined> {
    const paths = resolveInteractiveHostPaths({
      ...(options.agentDir ? { agentDir: options.agentDir } : {}),
      ...(options.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
      ...(options.buildHash ? { buildHash: options.buildHash } : {}),
      ...(options.shardIndex !== undefined ? { shardIndex: options.shardIndex } : {}),
    });
    const owner = readLiveInteractiveHostOwner(paths);
    if (!owner) return undefined;
    try {
      return await InteractiveHostClient.#connectWithOwner(
        paths,
        owner,
        options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
    } catch {
      return undefined;
    }
  }

  /**
   * Connects to live interactive hosts for the same agent dir that belong to
   * other pi-fabric builds (their runtime dirs differ only in the build-hash
   * suffix). Used by `pi-fabric daemon drain` to move old windows over.
   */
  static async connectOtherBuilds(
    options: InteractiveHostClientOptions & { searchDirs?: string[] } = {},
  ): Promise<Array<{ client: InteractiveHostClient; buildHash: string; runtimeDir: string }>> {
    const own = resolveInteractiveHostPaths({
      ...(options.agentDir ? { agentDir: options.agentDir } : {}),
      ...(options.buildHash ? { buildHash: options.buildHash } : {}),
    });
    const leaf = path.basename(own.runtimeDir);
    // A runtime dir pinned through PI_FABRIC_UI_HOST_DIR has no build suffix to vary.
    const prefix = /^pf-ui-[^-]+-[0-9a-f]{8}-/.exec(leaf)?.[0];
    if (!prefix) return [];
    const searchDirs = [
      ...new Set(
        (options.searchDirs ?? [os.tmpdir(), "/tmp"]).map((dir) => {
          try {
            return fs.realpathSync(dir);
          } catch {
            return dir;
          }
        }),
      ),
    ];
    const results: Array<{ client: InteractiveHostClient; buildHash: string; runtimeDir: string }> = [];
    for (const dir of searchDirs) {
      let entries: string[];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.startsWith(prefix)) continue;
        const runtimeDir = path.join(dir, entry);
        const ownerPath = path.join(runtimeDir, "owner.json");
        let buildHash: unknown;
        let ownerAgentDir: unknown;
        try {
          const record = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as { buildHash?: unknown; agentDir?: unknown };
          buildHash = record.buildHash;
          ownerAgentDir = record.agentDir;
        } catch {
          continue;
        }
        if (typeof buildHash !== "string" || buildHash === own.buildHash) continue;
        if (typeof ownerAgentDir === "string" && path.resolve(ownerAgentDir) !== own.agentDir) continue;
        const paths: InteractiveHostPaths = {
          ...own,
          runtimeDir,
          socketPath: path.join(runtimeDir, "h.sock"),
          ownerPath,
          ownerEnvPath: path.join(runtimeDir, "owner.env"),
          lockPath: path.join(runtimeDir, "start.lock"),
          logPath: path.join(runtimeDir, "host.log"),
          buildHash,
        };
        const owner = readLiveInteractiveHostOwner(paths);
        if (!owner) continue;
        try {
          const client = await InteractiveHostClient.#connectWithOwner(
            paths,
            owner,
            options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
          );
          results.push({ client, buildHash, runtimeDir });
        } catch {
          // Host went away between the scan and the connect.
        }
      }
    }
    return results;
  }

  static async connectAllExisting(options: InteractiveHostClientOptions = {}): Promise<InteractiveHostClient[]> {
    const maxShards = resolveInteractiveHostMaxShards(options.maxShards);
    const results: InteractiveHostClient[] = [];
    for (let shardIndex = 0; shardIndex < maxShards; shardIndex++) {
      const client = await InteractiveHostClient.connectExisting({ ...options, shardIndex });
      if (client) results.push(client);
    }
    return results;
  }

  /**
   * Select the lowest-index live shard that still has capacity, or the first
   * unstarted shard if all live shards are full, falling back to the last shard.
   */
  static selectShardIndex(options: InteractiveHostClientOptions = {}): number {
    if (options.shardIndex !== undefined) return options.shardIndex;
    const maxShards = resolveInteractiveHostMaxShards(options.maxShards);
    const defaultMaxWindows = resolveInteractiveHostMaxWindows(options.maxWindows);
    for (let shardIndex = 0; shardIndex < maxShards; shardIndex++) {
      const paths = resolveInteractiveHostPaths({
        ...(options.agentDir ? { agentDir: options.agentDir } : {}),
        ...(options.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
        ...(options.buildHash ? { buildHash: options.buildHash } : {}),
        shardIndex,
      });
      const owner = readLiveInteractiveHostOwner(paths);
      if (!owner) return shardIndex;
      const cap = owner.maxWindows ?? defaultMaxWindows;
      const load = owner.activeWindows ?? 0;
      if (load < cap || shardIndex === maxShards - 1) return shardIndex;
    }
    return 0;
  }

  static async ensureConnected(options: InteractiveHostClientOptions = {}): Promise<InteractiveHostClient> {
    const targetShard = options.shardIndex ?? InteractiveHostClient.selectShardIndex(options);
    const resolvedOptions: InteractiveHostClientOptions = { ...options, shardIndex: targetShard };
    const existing = await InteractiveHostClient.connectExisting(resolvedOptions);
    if (existing) return existing;

    const paths = resolveInteractiveHostPaths({
      ...(resolvedOptions.agentDir ? { agentDir: resolvedOptions.agentDir } : {}),
      ...(resolvedOptions.runtimeDir ? { runtimeDir: resolvedOptions.runtimeDir } : {}),
      ...(resolvedOptions.buildHash ? { buildHash: resolvedOptions.buildHash } : {}),
      shardIndex: targetShard,
    });
    fs.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });

    const timeoutMs = resolvedOptions.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const lockToken = `ui-host-${process.pid}-${Date.now()}`;
    let launched = false;
    let spawnedExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;

    while (Date.now() < deadline) {
      const ready = await InteractiveHostClient.connectExisting(resolvedOptions);
      if (ready) return ready;

      if (spawnedExit) {
        break;
      }

      if (!launched) {
        reapStaleShortLock(paths.lockPath, { staleMs: 15_000 });
        if (tryAcquireShortLock(paths.lockPath, formatShortLockOwner(lockToken))) {
          try {
            const recheck = await InteractiveHostClient.connectExisting(resolvedOptions);
            if (recheck) return recheck;

            const bootstrapEntry = resolveInteractiveHostBootstrap(import.meta.url);
            const runtime = await resolveScriptRuntime({ requireNode: true });
            const spawnArgs: string[] = [
              ...(bootstrapEntry.endsWith(".ts") ? ["--experimental-strip-types"] : []),
              bootstrapEntry,
              "--agent-dir",
              paths.agentDir,
              "--runtime-dir",
              resolvedOptions.runtimeDir ?? resolveInteractiveHostPaths({
                ...(resolvedOptions.agentDir ? { agentDir: resolvedOptions.agentDir } : {}),
                ...(resolvedOptions.buildHash ? { buildHash: resolvedOptions.buildHash } : {}),
                shardIndex: 0,
              }).runtimeDir,
              "--build-hash",
              paths.buildHash,
              "--shard-index",
              String(targetShard),
            ];
            if (resolvedOptions.maxShards !== undefined) {
              spawnArgs.push("--max-shards", String(resolvedOptions.maxShards));
            }
            if (resolvedOptions.maxWindows !== undefined) {
              spawnArgs.push("--max-windows", String(resolvedOptions.maxWindows));
            }
            if (resolvedOptions.idleExitMs !== undefined) {
              spawnArgs.push("--idle-exit-ms", String(resolvedOptions.idleExitMs));
            }

            const logFd = fs.openSync(paths.logPath, "a", 0o600);
            try {
              const child = spawn(runtime, spawnArgs, {
                detached: true,
                stdio: ["ignore", logFd, logFd],
                windowsHide: true,
                env: {
                  ...process.env,
                  // Detached host stdout is a log file, not a TTY; keep full ANSI color output for SocketTerminal clients.
                  FORCE_COLOR: "3",
                  ...(resolvedOptions.idleExitMs !== undefined
                    ? { [INTERACTIVE_HOST_ENV_IDLE_MS]: String(resolvedOptions.idleExitMs) }
                    : {}),
                },
              });
              child.once("exit", (code, signal) => {
                spawnedExit = { code, signal };
              });
              child.unref();
            } finally {
              fs.closeSync(logFd);
            }
            launched = true;

            // Hold start.lock until the spawned daemon is ready (or exits) so
            // simultaneous window launches never race to spawn a second host.
            while (Date.now() < deadline) {
              const spawnedReady = await InteractiveHostClient.connectExisting(resolvedOptions);
              if (spawnedReady) return spawnedReady;
              if (spawnedExit) break;
              await delay(40);
            }
          } finally {
            releaseShortLock(paths.lockPath, lockToken);
          }
        }
      }
      await delay(40);
    }

    const lateReady = await InteractiveHostClient.connectExisting(resolvedOptions);
    if (lateReady) return lateReady;

    let logTail = "";
    try {
      if (fs.existsSync(paths.logPath)) {
        logTail = fs.readFileSync(paths.logPath, "utf8").trim().slice(-600);
      }
    } catch {
      // Ignore unreadable log.
    }
    const reason = spawnedExit
      ? `exited early (code=${spawnedExit.code ?? "null"}, signal=${spawnedExit.signal ?? "null"})`
      : `failed to become ready within ${timeoutMs}ms`;
    throw new Error(
      `Shared pi-fabric interactive host ${reason}${logTail ? `:\n${logTail}` : ""}`,
    );
  }

  static #connectWithOwner(
    paths: InteractiveHostPaths,
    owner: InteractiveHostOwnerRecord,
    requestTimeoutMs: number,
  ): Promise<InteractiveHostClient> {
    return new Promise<InteractiveHostClient>((resolve, reject) => {
      const socket = net.createConnection(owner.socketPath);
      const decoder = new HostNdjsonDecoder<HostToClientMessage>();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("Timed out authenticating with interactive host"));
      }, Math.min(requestTimeoutMs, 5_000));
      timer.unref?.();

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };

      socket.once("error", fail);
      socket.once("close", () => fail(new Error("Interactive host closed before auth_ok")));
      socket.once("connect", () => {
        socket.write(
          encodeHostWireMessage({
            type: "auth",
            token: owner.token,
            protocolVersion: INTERACTIVE_HOST_PROTOCOL_VERSION,
          }),
        );
      });

      const onData = (chunk: Buffer) => {
        let messages: HostToClientMessage[];
        try {
          messages = decoder.push(chunk);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        for (let i = 0; i < messages.length; i++) {
          const msg = messages[i]!;
          if (msg.type === "auth_ok") {
            settled = true;
            clearTimeout(timer);
            socket.off("data", onData);
            socket.off("error", fail);
            const client = new InteractiveHostClient(paths, owner, socket, requestTimeoutMs);
            resolve(client);
            // Re-dispatch any trailing messages bundled in the same TCP/Unix read chunk.
            for (let j = i + 1; j < messages.length; j++) {
              client.#dispatchIncoming(messages[j]!);
            }
            return;
          }
          if (msg.type === "error") {
            fail(new Error(msg.message));
            return;
          }
        }
      };
      socket.on("data", onData);
    });
  }

  #dispatchIncoming(msg: HostToClientMessage): void {
    if (msg.type === "status_result") {
      this.#resolvePending(msg.reqId, msg.status);
      return;
    }
    if (msg.type === "shutdown_ok") {
      this.#resolvePending(msg.reqId, true);
      return;
    }
    if (msg.type === "drain_ok") {
      this.#resolvePending(msg.reqId, { windows: msg.windows, ...(msg.refused ? { refused: msg.refused } : {}) });
      return;
    }
    if (msg.type === "error" && msg.reqId !== undefined) {
      this.#rejectPending(msg.reqId, new Error(msg.message));
      return;
    }
    for (const listener of this.#listeners) listener(msg);
  }

  #resolvePending(reqId: number, value: unknown): void {
    const entry = this.#pending.get(reqId);
    if (!entry) return;
    this.#pending.delete(reqId);
    clearTimeout(entry.timer);
    entry.resolve(value);
  }

  #rejectPending(reqId: number, error: Error): void {
    const entry = this.#pending.get(reqId);
    if (!entry) return;
    this.#pending.delete(reqId);
    clearTimeout(entry.timer);
    entry.reject(error);
  }

  #failAll(error: Error): void {
    this.#closed = true;
    for (const [reqId, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.#pending.delete(reqId);
    }
  }

  send(message: ClientToHostMessage): void {
    if (this.#closed || this.socket.destroyed || !this.socket.writable) return;
    this.socket.write(encodeHostWireMessage(message));
  }

  onMessage(listener: (message: HostToClientMessage) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #request<T>(build: (reqId: number) => ClientToHostMessage): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("Interactive host client is closed"));
    const reqId = this.#nextReqId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(reqId);
        reject(new Error("Interactive host request timed out"));
      }, this.#requestTimeoutMs);
      timer.unref?.();
      this.#pending.set(reqId, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.send(build(reqId));
    });
  }

  status(): Promise<InteractiveHostStatusSnapshot> {
    return this.#request<InteractiveHostStatusSnapshot>((reqId) => ({ type: "status", reqId }));
  }

  shutdownHost(): Promise<boolean> {
    return this.#request<boolean>((reqId) => ({ type: "shutdown_host", reqId }));
  }

  /** Ask the host to move its attached windows to a fresh client; `now` skips the idle wait. */
  drainHost(options: { now?: boolean } = {}): Promise<{ windows: number; refused?: string }> {
    return this.#request<{ windows: number; refused?: string }>((reqId) => ({
      type: "drain_host",
      reqId,
      ...(options.now ? { now: true } : {}),
    }));
  }

  close(): void {
    this.#closed = true;
    if (!this.socket.destroyed) this.socket.end();
  }
}

function takeLocalProgramResumeToken(): string | undefined {
  const token = process.env.PI_PROGRAM_RESUME_TOKEN?.trim();
  if (token) delete process.env.PI_PROGRAM_RESUME_TOKEN;
  return token || undefined;
}

async function flushStdout(): Promise<void> {
  if (process.stdout.writableLength > 0) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}

/**
 * Thin raw-TTY proxy client for bare interactive `pi-fabric`.
 *
 * Connects to (or lazily starts) the shared Pi-Fabric Interactive Host Daemon,
 * proxies local raw stdin/resize/signals to a real Pi `InteractiveMode` instance
 * hosted inside the daemon, and streams ANSI frames straight to `process.stdout`.
 * Falls back transparently to in-process `runInteractivePiCli()` if the shared
 * host is disabled (`PI_FABRIC_SHARED_HOST=0`) or unreachable.
 */
/**
 * Reopens a session that a draining host handed back, using the installed
 * `pi-fabric` so the window lands on the new build.
 */
export function runReexec(argv: string[], cwd: string): number {
  let bin = process.env.PI_FABRIC_REEXEC_BIN || "pi-fabric";
  if (process.platform === "win32" && !process.env.PI_FABRIC_REEXEC_BIN) {
    const launcher = findInstalledLauncher(process.env.PATH);
    if (launcher?.endsWith(".js")) {
      bin = process.execPath;
      argv = [launcher, ...argv];
    } else if (launcher?.endsWith(".exe")) bin = launcher;
  }
  // The session path in argv is absolute, so a vanished cwd is not fatal.
  let spawnCwd: string | undefined;
  for (const candidate of [cwd, undefined]) {
    try {
      const dir = candidate ?? process.cwd();
      if (!dir || !fs.statSync(dir).isDirectory()) continue;
      spawnCwd = dir;
      break;
    } catch {
      // The session directory and the original working directory can both disappear.
    }
  }
  const result = spawnSync(bin, argv, { cwd: spawnCwd, stdio: "inherit", env: process.env });
  if (result.error) {
    const quoted = argv.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
    process.stderr.write(
      `pi-fabric: could not reopen the session on the new build (${result.error.message}). Resume with:\npi-fabric ${quoted}\n`,
    );
    return 1;
  }
  return result.status ?? 1;
}

export async function runSharedInteractiveClient(rawArgv: string[]): Promise<number> {
  const disabledByEnv =
    process.env[INTERACTIVE_HOST_ENV_SHARED] === "0" ||
    process.env[INTERACTIVE_HOST_ENV_SHARED]?.toLowerCase() === "false";
  if (disabledByEnv) {
    const { runInteractivePiCli } = await import("../compat-pi.js");
    return runInteractivePiCli(rawArgv);
  }

  const { agentDir, attachWindowId } = extractClientRoutingFlags(rawArgv);
  const pinnedShard = parseWindowShardIndex(attachWindowId);
  const maxRedirects = resolveInteractiveHostMaxShards();
  let targetShard = pinnedShard;
  let client: InteractiveHostClient;
  const connectTarget = async (shardOverride?: number): Promise<InteractiveHostClient> =>
    InteractiveHostClient.ensureConnected({
      ...(agentDir ? { agentDir } : {}),
      ...(shardOverride !== undefined ? { shardIndex: shardOverride } : {}),
    });

  try {
    client = await connectTarget(targetShard);
  } catch (error) {
    // Graceful fallback: never block the user from opening Pi if a restricted
    // environment prevents Unix socket / detached daemon creation.
    if (process.env.PI_FABRIC_DEBUG_HOST === "1") {
      process.stderr.write(
        `[pi-fabric] falling back to isolated interactive mode: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    const { runInteractivePiCli } = await import("../compat-pi.js");
    return runInteractivePiCli(rawArgv);
  }

  const wasRaw = process.stdin.isRaw ?? false;
  let inRawMode = false;
  let stdinActive = false;

  const setLocalRawMode = (enabled: boolean) => {
    if (enabled === inRawMode) return;
    inRawMode = enabled;
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      try {
        process.stdin.setRawMode(enabled ? true : wasRaw);
      } catch {
        // Ignore revoked TTY errors.
      }
    }
    if (enabled && !stdinActive) {
      stdinActive = true;
      process.stdin.setEncoding("utf8");
      process.stdin.resume();
    } else if (!enabled && stdinActive) {
      stdinActive = false;
      process.stdin.pause();
    }
  };

  const restoreLocalTerminal = () => {
    setLocalRawMode(false);
  };

  return new Promise<number>((resolve) => {
    let settled = false;
    let suspendKeepAlive: NodeJS.Timeout | undefined;
    let ignoreSigint: (() => void) | undefined;
    let onSigcont: (() => void) | undefined;

    const finish = (
      code: number,
      options?: { stderr?: string; resumeCommand?: string; detachedBanner?: string; reexec?: { argv: string[]; cwd: string } },
    ) => {
      if (settled) return;
      settled = true;
      if (suspendKeepAlive) {
        clearInterval(suspendKeepAlive);
        suspendKeepAlive = undefined;
      }
      if (ignoreSigint) {
        process.off("SIGINT", ignoreSigint);
        ignoreSigint = undefined;
      }
      if (onSigcont) {
        process.off("SIGCONT", onSigcont);
        onSigcont = undefined;
      }
      process.stdin.off("data", onStdinData);
      process.stdout.off("resize", onResize);
      process.off("SIGTERM", onSigterm);
      process.off("SIGHUP", onSighup);
      unsubscribe();
      restoreLocalTerminal();
      client.close();

      if (options?.stderr) {
        process.stderr.write(options.stderr.endsWith("\n") ? options.stderr : `${options.stderr}\n`);
      }
      if (options?.resumeCommand) {
        process.stdout.write(`\x1b[2mTo resume this session:\x1b[0m\n${options.resumeCommand}\n`);
      }
      if (options?.detachedBanner) {
        process.stdout.write(options.detachedBanner);
      }
      if (options?.reexec) {
        const { argv, cwd } = options.reexec;
        void flushStdout().finally(() => resolve(runReexec(argv, cwd)));
        return;
      }
      void flushStdout().finally(() => resolve(code));
    };

    const onStdinData = (chunk: string | Buffer) => {
      const data = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (data) client.send({ type: "input", data });
    };

    const onResize = () => {
      client.send({
        type: "resize",
        columns: process.stdout.columns || Number(process.env.COLUMNS) || 80,
        rows: process.stdout.rows || Number(process.env.LINES) || 24,
      });
    };

    const onSigterm = () => {
      client.send({ type: "signal", signal: "SIGTERM" });
    };
    const onSighup = () => {
      client.send({ type: "signal", signal: "SIGHUP" });
    };

    process.stdin.on("data", onStdinData);
    process.stdout.on("resize", onResize);
    process.on("SIGTERM", onSigterm);
    process.on("SIGHUP", onSighup);

    let redirects = 0;
    let redirecting = false;
    let unsubscribe = () => {};

    const onSocketClose = () => {
      if (!settled && !redirecting) {
        // Restore terminal cleanly if host exited unexpectedly.
        process.stdout.write("\x1b[?2004l\x1b[<u\x1b[>4;0m\x1b[?25h");
        finish(0);
      }
    };

    const programResumeToken = takeLocalProgramResumeToken();
    const bindClient = (activeClient: InteractiveHostClient) => {
      unsubscribe();
      client = activeClient;
      unsubscribe = activeClient.onMessage((msg) => {
        if (msg.type === "redirect") {
          if (redirects >= maxRedirects) {
            finish(1, { stderr: "pi-fabric: interactive host redirect limit exceeded" });
            return;
          }
          redirects += 1;
          redirecting = true;
          activeClient.socket.off("close", onSocketClose);
          activeClient.close();
          targetShard = msg.shardIndex;
          void connectTarget(targetShard)
            .then((nextClient) => {
              redirecting = false;
              if (settled) {
                nextClient.close();
                return;
              }
              bindClient(nextClient);
            })
            .catch((error: unknown) => {
              redirecting = false;
              finish(1, {
                stderr: `pi-fabric: failed to follow host shard redirect: ${error instanceof Error ? error.message : String(error)}`,
              });
            });
          return;
        }
        if (msg.type === "output") {
          process.stdout.write(msg.data);
          return;
        }
        if (msg.type === "raw_mode") {
          setLocalRawMode(msg.enabled);
          return;
        }
        if (msg.type === "suspend") {
          setLocalRawMode(false);
          if (process.platform === "win32") {
            client.send({
              type: "resumed",
              columns: process.stdout.columns || 80,
              rows: process.stdout.rows || 24,
            });
            return;
          }
          suspendKeepAlive = setInterval(() => {}, 2 ** 30);
          ignoreSigint = () => {};
          process.on("SIGINT", ignoreSigint);
          onSigcont = () => {
            onSigcont = undefined;
            if (suspendKeepAlive) {
              clearInterval(suspendKeepAlive);
              suspendKeepAlive = undefined;
            }
            if (ignoreSigint) {
              process.off("SIGINT", ignoreSigint);
              ignoreSigint = undefined;
            }
            client.send({
              type: "resumed",
              columns: process.stdout.columns || Number(process.env.COLUMNS) || 80,
              rows: process.stdout.rows || Number(process.env.LINES) || 24,
            });
          };
          process.once("SIGCONT", onSigcont);
          try {
            process.kill(0, "SIGTSTP");
          } catch {
            if (onSigcont) {
              process.off("SIGCONT", onSigcont);
              onSigcont = undefined;
            }
            if (suspendKeepAlive) {
              clearInterval(suspendKeepAlive);
              suspendKeepAlive = undefined;
            }
            if (ignoreSigint) {
              process.off("SIGINT", ignoreSigint);
              ignoreSigint = undefined;
            }
            client.send({
              type: "resumed",
              columns: process.stdout.columns || 80,
              rows: process.stdout.rows || 24,
            });
          }
          return;
        }
        if (msg.type === "open_editor") {
          setLocalRawMode(false);
          const result = runLocalExternalEditor({
            ...(msg.command ? { command: msg.command } : {}),
            content: msg.content,
            cwd: msg.cwd,
          });
          client.send({
            type: "editor_result",
            id: msg.id,
            status: result.status,
            ...(result.content !== undefined ? { content: result.content } : {}),
            ...(result.message !== undefined ? { message: result.message } : {}),
          });
          return;
        }
        if (msg.type === "detached") {
          finish(0, {
            detachedBanner: `\x1b[2mDetached interactive window ${msg.windowId} (session ${msg.sessionId}). Reattach with:\x1b[0m\npi-fabric --attach-ui ${msg.windowId}\n`,
          });
          return;
        }
        if (msg.type === "reexec") {
          process.stdout.write("\x1b[?2004l\x1b[<u\x1b[>4;0m\x1b[?25h");
          finish(0, { reexec: { argv: msg.argv, cwd: msg.cwd } });
          return;
        }
        if (msg.type === "exit") {
          finish(msg.code, {
            ...(msg.stderr ? { stderr: msg.stderr } : {}),
            ...(msg.resumeCommand ? { resumeCommand: msg.resumeCommand } : {}),
          });
          return;
        }
        if (msg.type === "error") {
          finish(1, { stderr: `pi-fabric: ${msg.message}` });
        }
      });

      activeClient.socket.once("close", onSocketClose);

      activeClient.send({
        type: "attach",
        argv: rawArgv,
        cwd: process.cwd(),
        columns: process.stdout.columns || Number(process.env.COLUMNS) || 80,
        rows: process.stdout.rows || Number(process.env.LINES) || 24,
        terminalEnv: collectTerminalEnv(),
        windowIdentity: collectWindowIdentity(),
        ...(programResumeToken ? { programResumeToken } : {}),
        ...(attachWindowId ? { windowId: attachWindowId } : {}),
      });
    };

    bindClient(client);
  });
}
