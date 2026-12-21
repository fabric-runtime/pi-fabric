import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { AgentSessionRuntime, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  ownerHeartbeatFields,
  startOwnerHeartbeat,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../core/atomic-write.js";
import {
  createDurableInteractiveRuntime,
  extractInteractiveArgs,
  formatHostedResumeCommand,
  hostedResumeArgs,
  hostedStoreArgs,
  openInteractiveSessionManager,
  prepareInitialMessage,
  resolveCliPathsFromCwd,
} from "../compat-pi.js";
import {
  createBinaryClientFrameDecoder,
  DEFAULT_INTERACTIVE_HOST_IDLE_EXIT_MS,
  encodeBinaryHostMessage,
  encodeHostWireMessage,
  formatInteractiveHostOwnerEnv,
  HostNdjsonDecoder,
  INTERACTIVE_HOST_BINARY_MAGIC,
  INTERACTIVE_HOST_BINARY_PROTOCOL_VERSION,
  INTERACTIVE_HOST_ENV_IDLE_MS,
  INTERACTIVE_HOST_OWNER_FORMAT,
  INTERACTIVE_HOST_PROTOCOL_VERSION,
  resolveInteractiveHostMaxShards,
  resolveInteractiveHostMaxWindows,
  resolveInteractiveHostPaths,
  type ClientToHostMessage,
  type HostToClientMessage,
  type InteractiveHostOwnerRecord,
  type InteractiveHostPaths,
  type InteractiveHostStatusSnapshot,
  type InteractiveHostWindowSummary,
} from "./protocol.js";
import { isSessionBusy } from "../../core/session-busy.js";
import { drainBlocker, resolveInstalledBuildHash, type WindowDrainSnapshot } from "./drain.js";
import { SocketTerminal } from "./socket-terminal.js";
import {
  hostedWindowArgv,
  installWindowScopes,
  runInWindowScope,
  runOutsideWindowScope,
  splitWindowEnvNames,
  WINDOW_ENV_EXTRA,
  WindowScope,
} from "./window-scope.js";

const HOST_RUNNERS_SYMBOL = Symbol.for("pi-fabric.host-extension-runners.v1");

class HostedWindowClosedError extends Error {
  constructor() {
    super("Hosted interactive window closed");
    this.name = "HostedWindowClosedError";
  }
}

interface PendingEditorRequest {
  resolve: (result: { status: "complete" | "cancelled" | "error"; content?: string; message?: string }) => void;
}

interface HostedInteractiveWindow {
  windowId: string;
  agentDir: string;
  cwd: string;
  createdAt: number;
  terminal: SocketTerminal;
  /** The window's `process.env` / `process.argv` identity; every call into the window runs inside it. */
  scope: WindowScope;
  runtime: AgentSessionRuntime;
  closeActiveDurable: () => Promise<void>;
  /** `reexec` tells the client to reopen the session in a fresh `pi-fabric` instead of exiting. */
  shutdown: (options?: { fromSignal?: boolean; exitCode?: number; stderr?: string; reexec?: boolean }) => Promise<void>;
  drainSnapshot: () => WindowDrainSnapshot;
  /**
   * Opened while this host was already draining. Such a client resolved `pi-fabric` to this
   * build (stale PATH, pinned runtime dir), so migrating it would bring it straight back.
   */
  drainExempt: boolean;
  requestRender: () => void;
  socket: net.Socket | undefined;
  detached: boolean;
  onResumed?: ((columns: number, rows: number) => void) | undefined;
  pendingEditor?: { id: number; pending: PendingEditorRequest } | undefined;
}

export interface InteractiveHostServerOptions {
  agentDir?: string;
  runtimeDir?: string;
  buildHash?: string;
  /** Shard index (0 = default primary host; 1..N-1 = lazy overflow shards). */
  shardIndex?: number;
  /** Maximum lazy UI host shards before accepting overflow locally. */
  maxShards?: number;
  /** Soft window capacity per shard before redirecting new windows to shardIndex + 1. */
  maxWindows?: number;
  /** Idle auto-exit delay after last window closes (0 disables). Defaults to 10 minutes. */
  idleExitMs?: number;
  /** Optional ModelRuntime factory override for offline tests and benchmarks. */
  modelRuntimeFactory?: (agentDir: string) => Promise<ModelRuntime>;
  /** Skip pre-warming default agentDir ModelRuntime on boot (useful in tests with custom agent dirs). */
  skipPrewarm?: boolean;
  /** How often a draining host re-checks windows that were busy. Defaults to 2 seconds. */
  drainPollMs?: number;
  /**
   * How often to check whether a newer build is installed, and drain when it is (0 disables).
   * Defaults to 30 seconds, or `PI_FABRIC_UI_HOST_BUILD_WATCH_MS`.
   */
  buildWatchMs?: number;
  /** Build hash a new terminal would run. Defaults to the `pi-fabric` on PATH. */
  installedBuildHash?: () => string | undefined;
}

const BUILD_WATCH_ENV = "PI_FABRIC_UI_HOST_BUILD_WATCH_MS";
const DEFAULT_DRAIN_POLL_MS = 2_000;
const DEFAULT_BUILD_WATCH_MS = 30_000;
const MIGRATING_SOCKET_TIMEOUT_MS = 5_000;

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Interactive host runtime directory must be a real directory: ${dir}`);
    }
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best-effort permission hardening.
    }
  }
}

/**
 * Shared Pi-Fabric Interactive Host Daemon.
 *
 * Hosts multiple live native Pi `InteractiveMode` sessions inside one warm
 * Node.js process — sharing V8, `@earendil-works/pi-coding-agent`, `pi-tui`,
 * `ModelRuntime` (1,800+ models), and the warm Pi extension module cache — while
 * rendering each window over its own `SocketTerminal` Unix socket and backing
 * every session with `DurableAgent` + per-session `pi-durable` SQLite WAL.
 */
export class InteractiveHostServer {
  readonly paths: InteractiveHostPaths;
  readonly token: string;
  readonly startedAt: number;
  readonly #shardIndex: number;
  readonly #maxShards: number;
  readonly #maxWindows: number;
  readonly #idleExitMs: number;
  readonly #hostWindowEnvNames: readonly string[];
  readonly #modelRuntimeFactory?: (agentDir: string) => Promise<ModelRuntime>;
  readonly #drainPollMs: number;
  readonly #buildWatchMs: number;
  readonly #installedBuildHash: () => string | undefined;
  #draining: { now: boolean } | undefined;
  #drainTimer: NodeJS.Timeout | undefined;
  #buildWatchTimer: NodeJS.Timeout | undefined;
  #pendingShutdowns = 0;
  /** Sockets that were sent `exit` or `reexec` and have not closed yet; the host waits for them before closing. */
  readonly #closingSockets = new Set<net.Socket>();

  #server: net.Server | undefined;
  #stopHeartbeat: (() => void) | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #ownerRefreshTimer: NodeJS.Timeout | undefined;
  #readyAt = 0;
  #closing: Promise<void> | undefined;
  #closed = false;

  #sdkPromise: Promise<typeof import("@earendil-works/pi-coding-agent")> | undefined;
  #tuiPromise: Promise<typeof import("@earendil-works/pi-tui")> | undefined;
  #themeInitialized = false;
  #startupThemeInitialized = false;

  readonly #sharedModelRuntimes = new Map<string, Promise<ModelRuntime>>();
  readonly #activeWindows = new Map<string, HostedInteractiveWindow>();
  readonly #detachedWindows = new Map<string, HostedInteractiveWindow>();
  readonly #connections = new Set<net.Socket>();
  readonly #wireModes = new WeakMap<net.Socket, "ndjson" | "binary">();
  #pendingAttaches = 0;
  #nextEditorReqId = 1;

  private constructor(
    paths: InteractiveHostPaths,
    token: string,
    startedAt: number,
    options: InteractiveHostServerOptions,
  ) {
    this.paths = paths;
    this.token = token;
    this.startedAt = startedAt;
    this.#shardIndex = paths.shardIndex;
    this.#maxShards = resolveInteractiveHostMaxShards(options.maxShards);
    this.#maxWindows = resolveInteractiveHostMaxWindows(options.maxWindows);
    const envIdle = process.env[INTERACTIVE_HOST_ENV_IDLE_MS];
    const parsedEnvIdle = envIdle !== undefined ? Number.parseInt(envIdle, 10) : Number.NaN;
    this.#idleExitMs =
      options.idleExitMs ??
      (Number.isFinite(parsedEnvIdle) && parsedEnvIdle >= 0
        ? parsedEnvIdle
        : DEFAULT_INTERACTIVE_HOST_IDLE_EXIT_MS);
    this.#hostWindowEnvNames = splitWindowEnvNames(process.env[WINDOW_ENV_EXTRA]);
    if (options.modelRuntimeFactory) {
      this.#modelRuntimeFactory = options.modelRuntimeFactory;
    }
    this.#drainPollMs = Math.max(10, options.drainPollMs ?? DEFAULT_DRAIN_POLL_MS);
    const envWatch = Number.parseInt(process.env[BUILD_WATCH_ENV] ?? "", 10);
    this.#buildWatchMs = options.buildWatchMs ?? (Number.isFinite(envWatch) && envWatch >= 0 ? envWatch : DEFAULT_BUILD_WATCH_MS);
    this.#installedBuildHash = options.installedBuildHash ?? (() => resolveInstalledBuildHash());
  }

  static async start(options: InteractiveHostServerOptions = {}): Promise<InteractiveHostServer> {
    process.setMaxListeners(0);
    installWindowScopes();
    const paths = resolveInteractiveHostPaths({
      ...(options.agentDir ? { agentDir: options.agentDir } : {}),
      ...(options.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
      ...(options.buildHash ? { buildHash: options.buildHash } : {}),
      ...(options.shardIndex !== undefined ? { shardIndex: options.shardIndex } : {}),
    });
    ensurePrivateDir(paths.runtimeDir);

    const token = randomBytes(32).toString("hex");
    const server = new InteractiveHostServer(paths, token, Date.now(), options);
    await server.#boot(options.skipPrewarm === true);
    return server;
  }

  async #loadSdk(): Promise<typeof import("@earendil-works/pi-coding-agent")> {
    return (this.#sdkPromise ??= (async () => {
      const sdk = await import("@earendil-works/pi-coding-agent");
      const holder = globalThis as typeof globalThis & { [HOST_RUNNERS_SYMBOL]?: Set<unknown> };
      (holder[HOST_RUNNERS_SYMBOL] ??= new Set()).add(sdk.ExtensionRunner);
      return sdk;
    })());
  }

  async #loadTui(): Promise<typeof import("@earendil-works/pi-tui")> {
    return (this.#tuiPromise ??= import("@earendil-works/pi-tui"));
  }

  async #getSharedModelRuntime(agentDir: string): Promise<ModelRuntime> {
    return runOutsideWindowScope(async () => {
      const key = path.resolve(agentDir);
      let pending = this.#sharedModelRuntimes.get(key);
      if (!pending) {
        pending = (async () => {
          if (this.#modelRuntimeFactory) {
            return this.#modelRuntimeFactory(key);
          }
          const sdk = await this.#loadSdk();
          const runtime = await sdk.ModelRuntime.create({
            authPath: path.join(key, "auth.json"),
            modelsPath: path.join(key, "models.json"),
            signal: AbortSignal.timeout(15_000),
          });
          await runtime.refresh({ allowNetwork: false });
          return runtime;
        })().catch((error) => {
          this.#sharedModelRuntimes.delete(key);
          throw error;
        });
        this.#sharedModelRuntimes.set(key, pending);
      }
      return pending;
    });
  }

  async #boot(skipPrewarm: boolean): Promise<void> {
    // Load Pi SDK + TUI eagerly on daemon boot so Window #1 and Window #2+ start fast.
    await Promise.all([this.#loadSdk(), this.#loadTui()]);
    if (!skipPrewarm) {
      // Pre-warm the default agentDir ModelRuntime in the background so the socket
      // accepts connections immediately while the model catalog warms.
      void this.#getSharedModelRuntime(this.paths.agentDir).catch(() => undefined);
    }

    if (process.platform !== "win32") {
      try {
        if (fs.existsSync(this.paths.socketPath)) fs.unlinkSync(this.paths.socketPath);
      } catch {
        // Ignore stale socket unlink error; listen() reports real conflicts.
      }
    }

    const netServer = net.createServer((socket) => this.#onConnection(socket));
    this.#server = netServer;

    await new Promise<void>((resolve, reject) => {
      netServer.once("error", reject);
      netServer.listen(this.paths.socketPath, () => {
        netServer.off("error", reject);
        resolve();
      });
    });

    if (process.platform !== "win32") {
      try {
        fs.chmodSync(this.paths.socketPath, 0o600);
      } catch {
        // Best-effort socket permissions.
      }
    }

    const readyAt = Date.now();
    this.#readyAt = readyAt;
    this.#writeOwnerFiles(readyAt);
    this.#stopHeartbeat = startOwnerHeartbeat((heartbeatAt) => {
      if (this.#closed) return;
      this.#writeOwnerFiles(heartbeatAt);
    });

    this.#armIdleTimer();
    this.#startBuildWatch();
  }

  #probeInstalledBuild(): string | undefined {
    try {
      return this.#installedBuildHash();
    } catch {
      return undefined;
    }
  }

  /**
   * Drain once a different build is installed. A host that did not start as the installed build
   * (a dev checkout, an explicit path) never drains on its own.
   */
  #startBuildWatch(): void {
    if (this.#buildWatchMs <= 0) return;
    if (this.#probeInstalledBuild() !== this.paths.buildHash) return;
    runOutsideWindowScope(() => {
      this.#buildWatchTimer = setInterval(() => {
        const installed = this.#probeInstalledBuild();
        if (installed === undefined || installed === this.paths.buildHash) return;
        clearInterval(this.#buildWatchTimer);
        this.#buildWatchTimer = undefined;
        this.drain();
      }, this.#buildWatchMs);
      this.#buildWatchTimer.unref?.();
    });
  }

  /**
   * Move every attached window to a fresh `pi-fabric` process as soon as it is idle (or at once
   * with `now`), then close when no window is left. Detached windows stay until they reattach.
   */
  drain(options: { now?: boolean } = {}): { windows: number; refused?: string } {
    if (this.#closed) return { windows: 0 };
    if (this.#probeInstalledBuild() === this.paths.buildHash) {
      // A reopened window would land on this same host again.
      return { windows: 0, refused: "this host is already the installed pi-fabric build" };
    }
    this.#draining = { now: (this.#draining?.now ?? false) || options.now === true };
    const windows = this.#activeWindows.size;
    if (!this.#drainTimer) {
      runOutsideWindowScope(() => {
        this.#drainTimer = setInterval(() => this.#drainTick(), this.#drainPollMs);
        this.#drainTimer.unref?.();
      });
    }
    this.#drainTick();
    return { windows };
  }

  #drainTick(): void {
    const draining = this.#draining;
    if (!draining || this.#closed) return;
    for (const win of [...this.#activeWindows.values()]) {
      if (win.drainExempt) continue;
      let blocker: string | undefined;
      try {
        blocker = drainBlocker(win.drainSnapshot(), draining.now);
      } catch {
        blocker = "snapshot failed";
      }
      if (blocker !== undefined) continue;
      void win.shutdown({ reexec: true }).catch(() => undefined);
    }
    this.#closeIfDrained();
  }

  #isDrained(): boolean {
    return (
      this.#activeWindows.size === 0 &&
      this.#detachedWindows.size === 0 &&
      this.#pendingAttaches === 0 &&
      this.#pendingShutdowns === 0 &&
      this.#closingSockets.size === 0
    );
  }

  #closeIfDrained(): void {
    if (!this.#draining || this.#closed || !this.#isDrained()) return;
    void this.close();
  }

  /** Keep the host up until the client has read its final frame and hung up, or a safety timeout passes. */
  #trackClosingSocket(socket: net.Socket): void {
    this.#closingSockets.add(socket);
    let timer: NodeJS.Timeout | undefined;
    runOutsideWindowScope(() => {
      timer = setTimeout(() => socket.destroy(), MIGRATING_SOCKET_TIMEOUT_MS);
      timer.unref?.();
    });
    socket.once("close", () => {
      clearTimeout(timer);
      this.#closingSockets.delete(socket);
      this.#armIdleTimer();
      this.#closeIfDrained();
    });
  }

  #buildOwnerRecord(heartbeatAt: number): InteractiveHostOwnerRecord {
    return {
      format: INTERACTIVE_HOST_OWNER_FORMAT,
      protocolVersion: INTERACTIVE_HOST_PROTOCOL_VERSION,
      pid: process.pid,
      token: this.token,
      socketPath: this.paths.socketPath,
      buildHash: this.paths.buildHash,
      agentDir: this.paths.agentDir,
      shardIndex: this.#shardIndex,
      activeWindows: this.#activeWindows.size + this.#detachedWindows.size + this.#pendingAttaches,
      maxWindows: this.#maxWindows,
      startedAt: this.startedAt,
      readyAt: this.#readyAt,
      ...ownerHeartbeatFields(heartbeatAt),
    };
  }

  #writeOwnerFiles(heartbeatAt = Date.now()): void {
    const record = this.#buildOwnerRecord(heartbeatAt);
    writeJsonAtomic(this.paths.ownerPath, record, { mode: 0o600, space: 2, newline: true });
    writeFileAtomic(this.paths.ownerEnvPath, formatInteractiveHostOwnerEnv(record), { mode: 0o600 });
  }

  #scheduleOwnerRefresh(immediate = false): void {
    if (this.#closed) return;
    if (immediate) {
      if (this.#ownerRefreshTimer) {
        clearTimeout(this.#ownerRefreshTimer);
        this.#ownerRefreshTimer = undefined;
      }
      try {
        this.#writeOwnerFiles();
      } catch {
        // Best-effort owner count update.
      }
      return;
    }
    if (this.#ownerRefreshTimer) return;
    runOutsideWindowScope(() => {
      this.#ownerRefreshTimer = setTimeout(() => {
        this.#ownerRefreshTimer = undefined;
        if (this.#closed) return;
        try {
          this.#writeOwnerFiles();
        } catch {
          // Best-effort owner count update.
        }
      }, 25);
      this.#ownerRefreshTimer.unref?.();
    });
  }

  status(): InteractiveHostStatusSnapshot {
    const mem = process.memoryUsage();
    const windows: InteractiveHostWindowSummary[] = [];
    for (const win of this.#activeWindows.values()) {
      windows.push({
        windowId: win.windowId,
        sessionId: win.runtime.session.sessionId,
        ...(win.runtime.session.sessionFile ? { sessionFile: win.runtime.session.sessionFile } : {}),
        cwd: win.runtime.cwd,
        attached: true,
        createdAt: win.createdAt,
        columns: win.terminal.columns,
        rows: win.terminal.rows,
      });
    }
    for (const win of this.#detachedWindows.values()) {
      windows.push({
        windowId: win.windowId,
        sessionId: win.runtime.session.sessionId,
        ...(win.runtime.session.sessionFile ? { sessionFile: win.runtime.session.sessionFile } : {}),
        cwd: win.runtime.cwd,
        attached: false,
        createdAt: win.createdAt,
        columns: win.terminal.columns,
        rows: win.terminal.rows,
      });
    }
    return {
      pid: process.pid,
      protocolVersion: INTERACTIVE_HOST_PROTOCOL_VERSION,
      buildHash: this.paths.buildHash,
      socketPath: this.paths.socketPath,
      agentDir: this.paths.agentDir,
      shardIndex: this.#shardIndex,
      maxWindows: this.#maxWindows,
      startedAt: this.startedAt,
      uptimeMs: Math.max(0, Date.now() - this.startedAt),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      activeWindows: this.#activeWindows.size,
      detachedWindows: this.#detachedWindows.size,
      draining: this.#draining !== undefined,
      sharedModelRuntimes: this.#sharedModelRuntimes.size,
      windows,
    };
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #armIdleTimer(): void {
    this.#clearIdleTimer();
    if (this.#closed || this.#idleExitMs <= 0) return;
    if (!this.#isDrained()) return;
    runOutsideWindowScope(() => {
      this.#idleTimer = setTimeout(() => {
        if (this.#isDrained()) {
          void this.close();
        }
      }, this.#idleExitMs);
      this.#idleTimer.unref?.();
    });
  }

  #send(socket: net.Socket | undefined, message: HostToClientMessage): void {
    if (!socket || socket.destroyed || !socket.writable) return;
    try {
      const wireMode = this.#wireModes.get(socket) ?? "ndjson";
      if (wireMode === "binary") {
        socket.write(encodeBinaryHostMessage(message));
      } else {
        socket.write(encodeHostWireMessage(message));
      }
    } catch {
      // Client socket dropped mid-write; close handler handles teardown.
    }
  }

  #onConnection(socket: net.Socket): void {
    this.#connections.add(socket);
    let wireMode: "detecting" | "ndjson" | "binary" = "detecting";
    let detectBuf: Buffer = Buffer.alloc(0);
    let ndjsonDecoder: HostNdjsonDecoder<ClientToHostMessage> | undefined;
    let binaryDecoder: ReturnType<typeof createBinaryClientFrameDecoder> | undefined;
    let authenticated = false;
    let attachedWindow: HostedInteractiveWindow | undefined;
    let attachInFlight = false;
    let pendingTerminal: SocketTerminal | undefined;
    let pendingScope: WindowScope | undefined;
    let disconnectedBeforeReady = false;
    // Aborted when the client goes away before its window is ready, closing any startup prompt.
    const startupAbort = new AbortController();
    const activeScope = () => attachedWindow?.scope ?? pendingScope;

    const authTimer = setTimeout(() => {
      if (!authenticated) {
        this.#send(socket, { type: "error", message: "Authentication timeout" });
        socket.destroy();
      }
    }, 5_000);
    authTimer.unref?.();

    socket.on("data", (chunk: Buffer) => {
      let messages: ClientToHostMessage[];
      try {
        if (wireMode === "detecting") {
          detectBuf = detectBuf.length === 0 ? chunk : Buffer.concat([detectBuf, chunk]);
          if (detectBuf.length < 4 && detectBuf[0] === INTERACTIVE_HOST_BINARY_MAGIC[0]) {
            return;
          }
          if (
            detectBuf.length >= 4 &&
            detectBuf.subarray(0, 4).equals(INTERACTIVE_HOST_BINARY_MAGIC)
          ) {
            wireMode = "binary";
            this.#wireModes.set(socket, "binary");
            binaryDecoder = createBinaryClientFrameDecoder();
            const rest = detectBuf.subarray(4);
            detectBuf = Buffer.alloc(0);
            messages = rest.length > 0 ? binaryDecoder.push(rest) : [];
          } else {
            wireMode = "ndjson";
            this.#wireModes.set(socket, "ndjson");
            ndjsonDecoder = new HostNdjsonDecoder<ClientToHostMessage>();
            const initial = detectBuf;
            detectBuf = Buffer.alloc(0);
            messages = ndjsonDecoder.push(initial);
          }
        } else if (wireMode === "binary") {
          messages = binaryDecoder!.push(chunk);
        } else {
          messages = ndjsonDecoder!.push(chunk);
        }
      } catch (error) {
        this.#send(socket, { type: "error", message: error instanceof Error ? error.message : String(error) });
        socket.destroy();
        return;
      }

      for (const msg of messages) {
        if (!authenticated) {
          if (msg.type !== "auth") {
            this.#send(socket, { type: "error", message: "Expected auth message first" });
            socket.destroy();
            return;
          }
          const expectedVersion =
            wireMode === "binary" ? INTERACTIVE_HOST_BINARY_PROTOCOL_VERSION : INTERACTIVE_HOST_PROTOCOL_VERSION;
          if (msg.protocolVersion !== expectedVersion || !tokensEqual(msg.token, this.token)) {
            this.#send(socket, { type: "error", message: "Invalid interactive host credentials or protocol version" });
            socket.destroy();
            return;
          }
          authenticated = true;
          clearTimeout(authTimer);
          this.#send(socket, {
            type: "auth_ok",
            pid: process.pid,
            buildHash: this.paths.buildHash,
            startedAt: this.startedAt,
          });
          continue;
        }

        if (msg.type === "status") {
          this.#send(socket, { type: "status_result", reqId: msg.reqId, status: this.status() });
          continue;
        }
        if (msg.type === "drain_host") {
          const result = this.drain({ now: msg.now === true });
          this.#send(socket, { type: "drain_ok", reqId: msg.reqId, ...result });
          continue;
        }
        if (msg.type === "shutdown_host") {
          this.#send(socket, { type: "shutdown_ok", reqId: msg.reqId });
          setImmediate(() => {
            void this.close();
          });
          continue;
        }

        if (msg.type === "attach") {
          if (attachedWindow || attachInFlight) {
            this.#send(socket, { type: "error", message: "Connection is already attached to a window" });
            continue;
          }
          attachInFlight = true;
          this.#clearIdleTimer();
          // Everything the new window's session does (extension load, input handling,
          // tools, child processes) runs inside this window's identity scope.
          const scope = WindowScope.fromIdentity(
            msg.windowIdentity,
            hostedWindowArgv(Array.isArray(msg.argv) ? msg.argv : []),
            this.#hostWindowEnvNames,
          );
          pendingScope = scope;
          void runInWindowScope(scope, () =>
            this.#handleAttach(socket, msg, scope, {
              onTerminalCreated: (terminal) => {
                pendingTerminal = terminal;
              },
              isDisconnected: () => disconnectedBeforeReady,
              signal: startupAbort.signal,
            }),
          )
            .then((win) => {
              attachInFlight = false;
              pendingTerminal = undefined;
              pendingScope = undefined;
              if (!win) {
                this.#armIdleTimer();
                return;
              }
              if (disconnectedBeforeReady) {
                void win.shutdown({ fromSignal: true });
                return;
              }
              attachedWindow = win;
            })
            .catch((error: unknown) => {
              attachInFlight = false;
              pendingTerminal = undefined;
              pendingScope = undefined;
              const message = error instanceof Error ? error.message : String(error);
              this.#send(socket, { type: "exit", code: 1, stderr: `pi-fabric: ${message}` });
              this.#armIdleTimer();
            });
          continue;
        }

        if (msg.type === "input") {
          const terminal = attachedWindow?.terminal ?? pendingTerminal;
          if (terminal) runInWindowScope(activeScope(), () => terminal.feedInput(msg.data));
          continue;
        }

        if (msg.type === "resize") {
          const terminal = attachedWindow?.terminal ?? pendingTerminal;
          if (terminal) runInWindowScope(activeScope(), () => terminal.updateSize(msg.columns, msg.rows));
          continue;
        }

        if (msg.type === "signal") {
          if (attachedWindow) {
            void attachedWindow.shutdown({ fromSignal: true });
          } else {
            disconnectedBeforeReady = true;
            startupAbort.abort();
          }
          continue;
        }

        if (msg.type === "resumed") {
          const win = attachedWindow;
          if (!win) continue;
          runInWindowScope(win.scope, () => {
            if (win.onResumed) {
              const cb = win.onResumed;
              win.onResumed = undefined;
              cb(msg.columns, msg.rows);
            } else {
              win.terminal.updateSize(msg.columns, msg.rows);
            }
          });
          continue;
        }

        if (msg.type === "editor_result") {
          if (attachedWindow?.pendingEditor && attachedWindow.pendingEditor.id === msg.id) {
            const { pending } = attachedWindow.pendingEditor;
            attachedWindow.pendingEditor = undefined;
            pending.resolve({
              status: msg.status,
              ...(msg.content !== undefined ? { content: msg.content } : {}),
              ...(msg.message !== undefined ? { message: msg.message } : {}),
            });
          }
          continue;
        }

        if (msg.type === "detach") {
          if (attachedWindow) {
            const win = attachedWindow;
            attachedWindow = undefined;
            win.detached = true;
            win.socket = undefined;
            win.terminal.detachClient();
            this.#activeWindows.delete(win.windowId);
            this.#detachedWindows.set(win.windowId, win);
            this.#send(socket, {
              type: "detached",
              windowId: win.windowId,
              sessionId: win.runtime.session.sessionId,
            });
            socket.end();
          }
          continue;
        }
      }
    });

    const cleanupConnection = () => {
      clearTimeout(authTimer);
      this.#connections.delete(socket);
      disconnectedBeforeReady = true;
      startupAbort.abort();
      if (attachedWindow && !attachedWindow.detached) {
        const win = attachedWindow;
        attachedWindow = undefined;
        win.socket = undefined;
        win.terminal.detachClient();
        if (win.pendingEditor) {
          const { pending } = win.pendingEditor;
          win.pendingEditor = undefined;
          pending.resolve({ status: "cancelled", message: "Client disconnected" });
        }
        if (win.onResumed) {
          win.onResumed = undefined;
        }
        void win.shutdown({ fromSignal: true });
      }
    };

    socket.on("close", cleanupConnection);
    socket.on("error", cleanupConnection);
  }

  async #handleAttach(
    socket: net.Socket,
    msg: Extract<ClientToHostMessage, { type: "attach" }>,
    scope: WindowScope,
    hooks: {
      onTerminalCreated: (terminal: SocketTerminal) => void;
      isDisconnected: () => boolean;
      signal: AbortSignal;
    },
  ): Promise<HostedInteractiveWindow | undefined> {
    const t0 = performance.now();

    // Reattach to an existing detached window if requested.
    if (msg.windowId) {
      const existing = this.#detachedWindows.get(msg.windowId);
      if (!existing) {
        this.#send(socket, {
          type: "exit",
          code: 1,
          stderr: `Error: No detached interactive window found with id '${msg.windowId}'`,
        });
        return undefined;
      }
      this.#detachedWindows.delete(existing.windowId);
      this.#activeWindows.set(existing.windowId, existing);
      existing.detached = false;
      existing.socket = socket;
      // The window now belongs to the reattaching terminal: adopt its terminal env
      // while preserving the window's original launch argv.
      existing.scope.assignEnv(msg.windowIdentity, this.#hostWindowEnvNames);
      runInWindowScope(existing.scope, () => {
        existing.terminal.attachClient((out) => this.#send(existing.socket, out), msg.columns, msg.rows);
        existing.requestRender();
      });
      this.#send(socket, {
        type: "ready",
        windowId: existing.windowId,
        sessionId: existing.runtime.session.sessionId,
        ...(existing.runtime.session.sessionFile ? { sessionFile: existing.runtime.session.sessionFile } : {}),
        startupMs: Math.round((performance.now() - t0) * 100) / 100,
        reattached: true,
      });
      return existing;
    }

    // Spill new windows to the next shard once this shard reaches capacity.
    const currentLoad = this.#activeWindows.size + this.#detachedWindows.size + this.#pendingAttaches;
    if (currentLoad >= this.#maxWindows && this.#shardIndex + 1 < this.#maxShards) {
      this.#scheduleOwnerRefresh(true);
      this.#send(socket, { type: "redirect", shardIndex: this.#shardIndex + 1 });
      return undefined;
    }

    this.#pendingAttaches += 1;
    let admitted = false;
    if (this.#activeWindows.size + this.#detachedWindows.size + this.#pendingAttaches >= this.#maxWindows) {
      this.#scheduleOwnerRefresh(true);
    } else {
      this.#scheduleOwnerRefresh(false);
    }
    try {
      const result = await this.#handleNewWindowAttach(socket, msg, scope, hooks, t0);
      admitted = Boolean(result);
      return result;
    } finally {
      this.#pendingAttaches = Math.max(0, this.#pendingAttaches - 1);
      if (!admitted) {
        this.#scheduleOwnerRefresh(false);
      }
    }
  }

  async #handleNewWindowAttach(
    socket: net.Socket,
    msg: Extract<ClientToHostMessage, { type: "attach" }>,
    scope: WindowScope,
    hooks: {
      onTerminalCreated: (terminal: SocketTerminal) => void;
      isDisconnected: () => boolean;
      signal: AbortSignal;
    },
    t0: number,
  ): Promise<HostedInteractiveWindow | undefined> {

    const sdk = await this.#loadSdk();
    const { setCapabilityOverrides } = await this.#loadTui();

    const baseCwd = path.resolve(msg.cwd);
    const { piArgv, cwdOverride, agentDirOverride, noExtensions, explicitFabricExtension } =
      extractInteractiveArgs(msg.argv, baseCwd);
    const effectiveCwd = cwdOverride ?? baseCwd;
    const effectiveAgentDir = agentDirOverride ?? this.paths.agentDir;

    const parsed = sdk.parseArgs(piArgv);
    if (parsed.diagnostics.length > 0) {
      const lines = parsed.diagnostics.map(
        (diagnostic) => `${diagnostic.type === "error" ? "Error" : "Warning"}: ${diagnostic.message}`,
      );
      if (parsed.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
        this.#send(socket, { type: "exit", code: 1, stderr: lines.join("\n") });
        return undefined;
      }
    }
    if (parsed.offline) {
      process.env.PI_OFFLINE = "1";
      process.env.PI_SKIP_VERSION_CHECK = "1";
    }

    const socketTerminal = new SocketTerminal({
      columns: msg.columns,
      rows: msg.rows,
      ...(msg.terminalEnv ? { terminalEnv: msg.terminalEnv } : {}),
      send: (out) => {
        const target = winRef.current ? winRef.current.socket : socket;
        this.#send(target, out);
      },
    });
    const winRef: { current?: HostedInteractiveWindow } = {};
    hooks.onTerminalCreated(socketTerminal);

    const startupSettingsManager = sdk.SettingsManager.create(effectiveCwd, effectiveAgentDir);
    if (parsed.useTheme !== undefined) {
      startupSettingsManager.applyOverrides({ theme: parsed.useTheme });
    }

    const envSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
    const sessionDir =
      (parsed.sessionDir ? path.resolve(effectiveCwd, expandHome(parsed.sessionDir)) : undefined) ??
      (envSessionDir ? path.resolve(expandHome(envSessionDir)) : undefined) ??
      startupSettingsManager.getSessionDir();

    // A startup prompt (session picker, fork confirmation) renders before the runtime exists.
    // Once per daemon; the first runtime re-initializes it with its trusted settings below.
    if (!this.#themeInitialized && !this.#startupThemeInitialized) {
      this.#startupThemeInitialized = true;
      runOutsideWindowScope(() => {
        sdk.initTheme(startupSettingsManager.getTheme(), false);
      });
    }
    const opened = await openInteractiveSessionManager({
      parsed,
      cwd: effectiveCwd,
      agentDir: effectiveAgentDir,
      sessionDir,
      settingsManager: startupSettingsManager,
      sdk,
      terminal: socketTerminal,
      exitProcessOnCancel: false,
      signal: hooks.signal,
    });
    if (opened.kind === "cancelled") {
      this.#send(socket, { type: "exit", code: 0 });
      return undefined;
    }
    if (opened.kind === "error") {
      this.#send(socket, { type: "exit", code: 1, stderr: `Error: ${opened.message}` });
      return undefined;
    }

    if (hooks.isDisconnected()) return undefined;

    const sessionManager = opened.sessionManager;
    const sessionCwd = sessionManager.getCwd();
    const additionalExtensionPaths = resolveCliPathsFromCwd(effectiveCwd, parsed.extensions) ?? [];
    const additionalSkillPaths = resolveCliPathsFromCwd(effectiveCwd, parsed.skills);
    const additionalPromptTemplatePaths = resolveCliPathsFromCwd(effectiveCwd, parsed.promptTemplates);
    const additionalThemePaths = resolveCliPathsFromCwd(effectiveCwd, parsed.themes);

    const sharedModelRuntime = parsed.apiKey
      ? undefined
      : await this.#getSharedModelRuntime(effectiveAgentDir);

    const { runtime, closeActiveDurable } = await createDurableInteractiveRuntime({
      cwd: sessionCwd,
      agentDir: effectiveAgentDir,
      sessionManager,
      parsed,
      ...(sharedModelRuntime ? { sharedModelRuntime } : {}),
      additionalExtensionPaths,
      ensureFabricExtension: !noExtensions && !explicitFabricExtension,
      ...(additionalSkillPaths ? { additionalSkillPaths } : {}),
      ...(additionalPromptTemplatePaths ? { additionalPromptTemplatePaths } : {}),
      ...(additionalThemePaths ? { additionalThemePaths } : {}),
      packageCommandOutput: "capture",
    });

    const { services, session, modelFallbackMessage } = runtime;
    const { settingsManager } = services;
    setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());

    const startupDiagnostics = runtime.takeUnreportedDiagnostics();
    const hasRuntimeErrors = runtime.diagnostics.some((diagnostic) => diagnostic.type === "error");
    if (hasRuntimeErrors) {
      const stderr = startupDiagnostics
        .map((diagnostic) => `${diagnostic.type === "error" ? "Error" : "Warning"}: ${diagnostic.message}`)
        .join("\n");
      await runtime.dispose().catch(() => undefined);
      await closeActiveDurable().catch(() => undefined);
      this.#send(socket, { type: "exit", code: 1, stderr });
      return undefined;
    }

    const { initialMessage, initialImages, remainingMessages } = await prepareInitialMessage(
      parsed.fileArgs,
      parsed.messages,
      effectiveCwd,
      sdk.detectSupportedImageMimeTypeFromFile,
    );

    if (!this.#themeInitialized) {
      runOutsideWindowScope(() => {
        sdk.initTheme(settingsManager.getTheme(), true);
      });
      this.#themeInitialized = true;
    }

    const autoTrustOnReloadCwd =
      parsed.projectTrustOverride === undefined && !sdk.hasTrustRequiringProjectResources(sessionCwd)
        ? sessionCwd
        : undefined;

    const interactiveMode = new sdk.InteractiveMode(runtime, {
      terminal: socketTerminal,
      startupDiagnostics,
      ...(!session.model && modelFallbackMessage ? { modelFallbackMessage } : {}),
      ...(autoTrustOnReloadCwd !== undefined ? { autoTrustOnReloadCwd } : {}),
      ...(initialMessage !== undefined ? { initialMessage } : {}),
      ...(initialImages !== undefined ? { initialImages } : {}),
      initialMessages: remainingMessages,
      ...(parsed.verbose !== undefined ? { verbose: parsed.verbose } : {}),
      ...(parsed.tuiMode !== undefined ? { tuiMode: parsed.tuiMode } : {}),
      ...(parsed.useTheme !== undefined ? { initialThemeSetting: parsed.useTheme } : {}),
      ...(msg.programResumeToken !== undefined ? { programResumeToken: msg.programResumeToken } : {}),
      programResumeFlags: parsed.resumeFlags,
    });

    const windowId = `s${this.#shardIndex}-${randomUUID().slice(0, 10)}`;
    let rejectWindowClosed!: (error: Error) => void;
    const windowClosedPromise = new Promise<never>((_resolve, reject) => {
      rejectWindowClosed = reject;
    });
    // Suppress unhandled rejection if shutdown fires before getUserInput() awaits it.
    windowClosedPromise.catch(() => undefined);

    type HostedModeInternal = {
      isShuttingDown: boolean;
      onInputCallback?: ((text: string) => void) | undefined;
      ui: {
        start(): void;
        stop(): void;
        requestRender(force?: boolean): void;
        setSuspendSignalHandler(handler: (() => void) | undefined): void;
      };
      editor: {
        getText(): string;
        getExpandedText?: () => string;
        setText(text: string): void;
      };
      settingsManager: { getExternalEditorCommand(): string | undefined };
      sessionManager: typeof sessionManager;
      programResume?: { clear(): void; reportAgain(): void };
      showStatus(message: string): void;
      showError(message: string): void;
      init(): Promise<void>;
      run(): Promise<void>;
      stop(mode?: string): void;
      getUserInput(): Promise<string>;
      getModelScopeNotice?: () => string | undefined;
      registerSignalHandlers?: () => void;
      unregisterSignalHandlers?: () => void;
      shutdown?: (options?: { fromSignal?: boolean }) => Promise<void>;
      handleFatalRuntimeError?: (prefix: string, error: unknown) => Promise<void>;
      handleCtrlZ?: () => void;
      handleOpenExternalEditor?: () => Promise<void>;
    };

    const mode = interactiveMode as unknown as HostedModeInternal;

    // 1. Daemon owns process signals; never install per-window process SIGTERM/SIGHUP/uncaughtException handlers.
    mode.registerSignalHandlers = () => {};
    mode.unregisterSignalHandlers = () => {};
    mode.ui.setSuspendSignalHandler = () => {};

    // 2. Route main-screen model scope notice to this window's SocketTerminal instead of daemon console.log.
    if (typeof mode.getModelScopeNotice === "function") {
      const origModelScopeNotice = mode.getModelScopeNotice.bind(mode);
      let printedScopeNotice = false;
      mode.getModelScopeNotice = () => {
        const notice = origModelScopeNotice();
        if (notice && !printedScopeNotice) {
          printedScopeNotice = true;
          socketTerminal.write(`${notice}\n`);
        }
        return undefined;
      };
    }

    // 3. Make getUserInput() abort cleanly on window close so run() exits and releases all references for GC.
    //    run() first asks for input after init and every command-line prompt, so that call also ends startup.
    let startupSettled = false;
    const origGetUserInput = mode.getUserInput.bind(mode);
    mode.getUserInput = () => {
      startupSettled = true;
      return Promise.race([origGetUserInput(), windowClosedPromise]);
    };

    // 4. Per-window shutdown: stop TUI, dispose AgentSessionRuntime + DurableAgent + SQLite WAL/lease,
    //    and tell ONLY this proxy client to exit (never process.exit() the shared daemon!).
    let shutdownPromise: Promise<void> | undefined;
    const shutdownWindow = (opts?: {
      fromSignal?: boolean;
      exitCode?: number;
      stderr?: string;
      reexec?: boolean;
    }): Promise<void> => {
      if (shutdownPromise) return shutdownPromise;
      // Shutdown can be triggered from outside the window (socket close, host close); extension
      // shutdown hooks still act for this window.
      this.#pendingShutdowns += 1;
      shutdownPromise = runInWindowScope(scope, async () => {
        mode.isShuttingDown = true;
        mode.onInputCallback = undefined;
        rejectWindowClosed(new HostedWindowClosedError());

        const win = winRef.current;
        if (win) {
          this.#activeWindows.delete(win.windowId);
          this.#detachedWindows.delete(win.windowId);
          if (win.pendingEditor) {
            const { pending } = win.pendingEditor;
            win.pendingEditor = undefined;
            pending.resolve({ status: "cancelled", message: "Window closing" });
          }
          win.onResumed = undefined;
        }

        let exitCode = opts?.exitCode ?? 0;
        let stderr = opts?.stderr;
        let resumeCommand: string | undefined;
        let reexecArgv: string[] | undefined;
        let reexecCwd = sessionCwd;
        let releaseFailed = false;
        const release = async (step: () => Promise<unknown>) => {
          try {
            await step();
          } catch {
            releaseFailed = true;
          }
        };

        try {
          if (opts?.fromSignal) {
            await runtime.dispose().catch(() => undefined);
            await closeActiveDurable().catch(() => undefined);
            try {
              mode.stop();
            } catch {
              // Terminal may already be detached.
            }
          } else {
            await socketTerminal.drainInput(200, 35).catch(() => undefined);
            mode.programResume?.clear();
            try {
              mode.stop();
            } catch {
              // Ignore stop errors on closing terminal.
            }
            await release(() => runtime.dispose());
            await release(() => closeActiveDurable());
            const sm = runtime.session.sessionManager;
            // Reopen only once the old process let go of the session; otherwise hand back a resume command.
            if (opts?.reexec && !releaseFailed) {
              const resumeArgs = hostedResumeArgs(sm, effectiveAgentDir, sdk.getAgentDir(), { byPath: true });
              const storeArgs = hostedStoreArgs(sm, effectiveAgentDir, sdk.getAgentDir());
              if (!resumeArgs && runtime.session.messages.length > 0) {
                exitCode = 1;
                stderr = "pi-fabric: session file unavailable after shutdown. Cannot reopen this conversation.";
              } else {
                // Pi filters out selection flags, secrets and initial messages from resumeFlags.
                reexecArgv = [
                  ...parsed.resumeFlags,
                  ...(parsed.offline ? ["--offline"] : []),
                  ...(resumeArgs ?? (sm.isPersisted() ? storeArgs : [...storeArgs, "--no-session"])),
                ];
              }
              reexecCwd = sm.getCwd();
            } else {
              resumeCommand = formatHostedResumeCommand(sm, effectiveAgentDir, sdk.getAgentDir());
            }
          }
        } finally {
          socketTerminal.flush();
          const targetSocket = win?.socket;
          if (targetSocket && !targetSocket.destroyed) {
            if (reexecArgv) {
              this.#send(targetSocket, { type: "reexec", argv: reexecArgv, cwd: reexecCwd });
            } else {
              this.#send(targetSocket, {
                type: "exit",
                code: exitCode,
                ...(stderr ? { stderr } : {}),
                ...(resumeCommand ? { resumeCommand } : {}),
              });
            }
            this.#trackClosingSocket(targetSocket);
            targetSocket.end();
          }
          if (win) win.socket = undefined;
          socketTerminal.detachClient();
          this.#scheduleOwnerRefresh(false);
        }
      }).finally(() => {
        this.#pendingShutdowns -= 1;
        this.#armIdleTimer();
        this.#closeIfDrained();
      });
      return shutdownPromise;
    };

    mode.shutdown = (opts) => shutdownWindow(opts);

    // 5. Isolate fatal runtime errors to this window rather than crashing the shared daemon.
    mode.handleFatalRuntimeError = async (prefix: string, error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      try {
        mode.showError(`${prefix}: ${message}`);
      } catch {
        // Ignore UI errors during fatal teardown.
      }
      await shutdownWindow({ exitCode: 1, stderr: `${prefix}: ${message}` });
    };

    // 6. Forward Ctrl+Z suspend to the proxy client's real local TTY.
    mode.handleCtrlZ = () => {
      if (process.platform === "win32") {
        mode.showStatus("Suspend to background is not supported on Windows");
        return;
      }
      const win = winRef.current;
      if (!win?.socket) return;
      mode.ui.stop();
      win.onResumed = (columns, rows) => {
        socketTerminal.updateSize(columns, rows);
        mode.ui.start();
        mode.programResume?.reportAgain();
        mode.ui.requestRender(true);
      };
      socketTerminal.flush();
      this.#send(win.socket, { type: "suspend" });
    };

    // 7. Forward Ctrl+G external editor to the proxy client's real local TTY.
    mode.handleOpenExternalEditor = async () => {
      const win = winRef.current;
      if (!win?.socket) return;
      const editorCmd = mode.settingsManager.getExternalEditorCommand();
      const content = mode.editor.getExpandedText?.() ?? mode.editor.getText();
      const reqId = this.#nextEditorReqId++;
      mode.ui.stop();
      socketTerminal.flush();
      try {
        const result = await new Promise<{
          status: "complete" | "cancelled" | "error";
          content?: string;
          message?: string;
        }>((resolve) => {
          win.pendingEditor = { id: reqId, pending: { resolve } };
          this.#send(win.socket, {
            type: "open_editor",
            id: reqId,
            ...(editorCmd ? { command: editorCmd } : {}),
            content,
            cwd: runtime.session.sessionManager.getCwd(),
          });
        });
        if (result.status === "complete" && result.content !== undefined) {
          mode.editor.setText(result.content);
        } else if (result.message) {
          mode.showStatus(result.message);
        }
      } finally {
        if (!mode.isShuttingDown && win.socket) {
          mode.ui.start();
          mode.ui.requestRender(true);
        }
      }
    };

    const hostedWindow: HostedInteractiveWindow = {
      windowId,
      agentDir: effectiveAgentDir,
      cwd: sessionCwd,
      createdAt: Date.now(),
      terminal: socketTerminal,
      scope,
      runtime,
      closeActiveDurable,
      shutdown: shutdownWindow,
      drainSnapshot: () => {
        const session = runtime.session;
        const sm = session.sessionManager;
        // Private InteractiveMode state; if Pi renames these, the window counts as busy (fails closed).
        const view = mode as unknown as {
          extensionDialogs?: unknown;
          extensionOverlays?: unknown;
          pendingUserInputs?: unknown;
          activeSelectorToken?: unknown;
        };
        const dialogs = view.extensionDialogs;
        const overlays = view.extensionOverlays;
        const typedAhead = view.pendingUserInputs;
        const sessionFile = sm.getSessionFile();
        return {
          starting: !startupSettled,
          persisted: sm.isPersisted() && sessionFile !== undefined && fs.existsSync(sessionFile),
          hasMessages: session.messages.length > 0,
          agentIdle: session.isIdle,
          bashRunning: session.isBashRunning,
          retrying: session.isRetrying,
          pendingMessages:
            session.pendingMessageCount +
            (session.hasPendingBashMessages ? 1 : 0) +
            (Array.isArray(typedAhead) ? typedAhead.length : 1),
          editorText: mode.editor.getText(),
          dialogOpen:
            !Array.isArray(dialogs) || dialogs.length > 0 || !(overlays instanceof Map) || overlays.size > 0,
          selectorOpen: !("activeSelectorToken" in view) || view.activeSelectorToken !== undefined,
          externalEditorOpen: hostedWindow.pendingEditor !== undefined || hostedWindow.onResumed !== undefined,
          fabricBusy: isSessionBusy(session.sessionId),
        };
      },
      drainExempt: this.#draining !== undefined,
      requestRender: () => mode.ui.requestRender(true),
      socket,
      detached: false,
    };
    winRef.current = hostedWindow;
    this.#activeWindows.set(windowId, hostedWindow);

    // Emit `ready` as soon as InteractiveMode.init() completes (UI rendered & extensions bound).
    const origInit = mode.init.bind(mode);
    mode.init = async () => {
      await origInit();
      socketTerminal.flush();
      this.#send(hostedWindow.socket, {
        type: "ready",
        windowId,
        sessionId: runtime.session.sessionId,
        ...(runtime.session.sessionFile ? { sessionFile: runtime.session.sessionFile } : {}),
        startupMs: Math.round((performance.now() - t0) * 100) / 100,
      });
    };

    // Launch InteractiveMode.run() in the background for this window.
    void mode
      .run()
      .catch((error: unknown) => {
        if (error instanceof HostedWindowClosedError) return;
        const message = error instanceof Error ? error.message : String(error);
        return shutdownWindow({ exitCode: 1, stderr: `pi-fabric: ${message}` });
      });

    return hostedWindow;
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closing = (async () => {
      this.#closed = true;
      this.#clearIdleTimer();
      if (this.#ownerRefreshTimer) {
        clearTimeout(this.#ownerRefreshTimer);
        this.#ownerRefreshTimer = undefined;
      }
      this.#stopHeartbeat?.();
      this.#stopHeartbeat = undefined;
      if (this.#drainTimer) clearInterval(this.#drainTimer);
      this.#drainTimer = undefined;
      if (this.#buildWatchTimer) clearInterval(this.#buildWatchTimer);
      this.#buildWatchTimer = undefined;

      const allWindows = [...this.#activeWindows.values(), ...this.#detachedWindows.values()];
      await Promise.allSettled(allWindows.map((win) => win.shutdown({ fromSignal: true })));

      for (const socket of [...this.#connections]) {
        socket.destroy();
      }
      this.#connections.clear();

      if (this.#server) {
        const srv = this.#server;
        this.#server = undefined;
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }

      if (process.platform !== "win32") {
        try {
          if (fs.existsSync(this.paths.socketPath)) fs.unlinkSync(this.paths.socketPath);
        } catch {
          // Best-effort cleanup.
        }
      }
      try {
        if (fs.existsSync(this.paths.ownerPath)) fs.unlinkSync(this.paths.ownerPath);
      } catch {
        // Best-effort cleanup.
      }
      try {
        if (fs.existsSync(this.paths.ownerEnvPath)) fs.unlinkSync(this.paths.ownerEnvPath);
      } catch {
        // Best-effort cleanup.
      }
    })();
    return this.#closing;
  }
}
