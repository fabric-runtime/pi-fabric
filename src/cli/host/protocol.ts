import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentDir } from "../../core/agent-dir.js";
import type { OwnerHeartbeatFields } from "../../core/atomic-write.js";

export const INTERACTIVE_HOST_PROTOCOL_VERSION = 1 as const;
export const INTERACTIVE_HOST_OWNER_FORMAT = 1 as const;
export const INTERACTIVE_HOST_ENV_SHARED = "PI_FABRIC_SHARED_HOST";
export const INTERACTIVE_HOST_ENV_RUNTIME_DIR = "PI_FABRIC_UI_HOST_DIR";
export const INTERACTIVE_HOST_ENV_IDLE_MS = "PI_FABRIC_UI_HOST_IDLE_MS";
/** Keep the warm interactive host daemon alive for 10 minutes after the last window closes. */
export const DEFAULT_INTERACTIVE_HOST_IDLE_EXIT_MS = 10 * 60_000;

export interface InteractiveHostPaths {
  /** Short private dir (mode 0700) holding h.sock, owner.json, start.lock, host.log. */
  runtimeDir: string;
  /** Unix socket path (POSIX, kept well under 104 bytes) or named pipe (Windows). */
  socketPath: string;
  ownerPath: string;
  lockPath: string;
  logPath: string;
  buildHash: string;
  agentDir: string;
}

export interface InteractiveHostOwnerRecord extends OwnerHeartbeatFields {
  format: typeof INTERACTIVE_HOST_OWNER_FORMAT;
  protocolVersion: typeof INTERACTIVE_HOST_PROTOCOL_VERSION;
  pid: number;
  token: string;
  socketPath: string;
  buildHash: string;
  agentDir: string;
  startedAt: number;
  readyAt: number;
}

export interface InteractiveHostTerminalEnv {
  term?: string;
  termProgram?: string;
  colorTerm?: string;
  sshConnection?: boolean;
  isAppleTerminal?: boolean;
  programStatusOverride?: string;
  escapeTimeoutMs?: number;
}

export interface InteractiveHostWindowSummary {
  windowId: string;
  sessionId: string;
  sessionFile?: string;
  cwd: string;
  attached: boolean;
  createdAt: number;
  columns: number;
  rows: number;
}

export interface InteractiveHostStatusSnapshot {
  pid: number;
  protocolVersion: typeof INTERACTIVE_HOST_PROTOCOL_VERSION;
  buildHash: string;
  socketPath: string;
  agentDir: string;
  startedAt: number;
  uptimeMs: number;
  rssBytes: number;
  heapUsedBytes: number;
  activeWindows: number;
  detachedWindows: number;
  sharedModelRuntimes: number;
  windows: InteractiveHostWindowSummary[];
}

export type ClientToHostMessage =
  | {
      type: "auth";
      token: string;
      protocolVersion: number;
    }
  | {
      type: "attach";
      argv: string[];
      cwd: string;
      columns: number;
      rows: number;
      terminalEnv?: InteractiveHostTerminalEnv;
      programResumeToken?: string;
      /** Reattach to a previously detached window by id. */
      windowId?: string;
    }
  | {
      type: "input";
      data: string;
    }
  | {
      type: "resize";
      columns: number;
      rows: number;
    }
  | {
      type: "signal";
      signal: "SIGTERM" | "SIGHUP";
    }
  | {
      type: "resumed";
      columns: number;
      rows: number;
    }
  | {
      type: "editor_result";
      id: number;
      status: "complete" | "cancelled" | "error";
      content?: string;
      message?: string;
    }
  | {
      type: "detach";
    }
  | {
      type: "status";
      reqId: number;
    }
  | {
      type: "shutdown_host";
      reqId: number;
    };

export type HostToClientMessage =
  | {
      type: "auth_ok";
      pid: number;
      buildHash: string;
      startedAt: number;
    }
  | {
      type: "ready";
      windowId: string;
      sessionId: string;
      sessionFile?: string;
      startupMs: number;
      reattached?: boolean;
    }
  | {
      type: "output";
      data: string;
    }
  | {
      type: "raw_mode";
      enabled: boolean;
    }
  | {
      type: "suspend";
    }
  | {
      type: "open_editor";
      id: number;
      command?: string;
      content: string;
      cwd: string;
    }
  | {
      type: "detached";
      windowId: string;
      sessionId: string;
    }
  | {
      type: "exit";
      code: number;
      stderr?: string;
      resumeCommand?: string;
    }
  | {
      type: "status_result";
      reqId: number;
      status: InteractiveHostStatusSnapshot;
    }
  | {
      type: "shutdown_ok";
      reqId: number;
    }
  | {
      type: "error";
      reqId?: number;
      message: string;
    };

export type InteractiveHostWireMessage = ClientToHostMessage | HostToClientMessage;

/**
 * Compute a stable build hash for the interactive host so upgraded package
 * installs automatically start a fresh host daemon rather than talking to stale
 * compiled code.
 */
export function computeInteractiveHostBuildHash(moduleUrl = import.meta.url): string {
  try {
    const file = fileURLToPath(moduleUrl);
    let current = path.dirname(file);
    for (let i = 0; i < 6; i++) {
      const pkg = path.join(current, "package.json");
      if (fs.existsSync(pkg)) {
        const parsed = JSON.parse(fs.readFileSync(pkg, "utf8")) as { name?: string; version?: string };
        if (parsed.name === "pi-fabric") {
          const distEntry = path.join(current, "dist", "cli", "host", "server.js");
          const contentHash = fs.existsSync(distEntry)
            ? createHash("sha256").update(fs.readFileSync(distEntry)).digest("hex").slice(0, 12)
            : createHash("sha256").update(current).digest("hex").slice(0, 12);
          return createHash("sha256")
            .update(`pi-fabric-ui@${parsed.version ?? "0.0.0"}:${contentHash}`)
            .digest("hex")
            .slice(0, 12);
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    // Fallback below.
  }
  return createHash("sha256").update(moduleUrl).digest("hex").slice(0, 12);
}

/**
 * Resolve user-scoped interactive host runtime paths, keeping POSIX Unix socket
 * paths well under macOS's 104-byte sun_path limit.
 */
export function resolveInteractiveHostPaths(options: {
  agentDir?: string;
  runtimeDir?: string;
  buildHash?: string;
} = {}): InteractiveHostPaths {
  const agentDir = path.resolve(options.agentDir ?? resolveAgentDir());
  const buildHash = options.buildHash ?? computeInteractiveHostBuildHash();
  const agentHash = createHash("sha256").update(agentDir).digest("hex").slice(0, 8);
  const uid =
    typeof process.getuid === "function"
      ? String(process.getuid())
      : createHash("sha256").update(os.userInfo().username).digest("hex").slice(0, 8);

  const envRuntime = process.env[INTERACTIVE_HOST_ENV_RUNTIME_DIR]?.trim();
  const runtimeDir = path.resolve(
    options.runtimeDir ?? (envRuntime || path.join(os.tmpdir(), `pf-ui-${uid}-${agentHash}-${buildHash.slice(0, 8)}`)),
  );

  const pipeKey = createHash("sha256").update(`${runtimeDir}:${uid}:${buildHash}`).digest("hex").slice(0, 16);
  const socketPath =
    process.platform === "win32" ? `\\\\.\\pipe\\pi-fabric-ui-${pipeKey}` : path.join(runtimeDir, "h.sock");

  return {
    runtimeDir,
    socketPath,
    ownerPath: path.join(runtimeDir, "owner.json"),
    lockPath: path.join(runtimeDir, "start.lock"),
    logPath: path.join(runtimeDir, "host.log"),
    buildHash,
    agentDir,
  };
}

/**
 * Resolve the absolute path to `cli/host/bootstrap.{js,ts}` even when called
 * from a code-split chunk under `dist/chunks/` or from `src/` tests under Vitest.
 */
export function resolveInteractiveHostBootstrap(fromUrl: string): string {
  const fromPath = fileURLToPath(fromUrl);
  const ext = fromPath.endsWith(".ts") ? ".ts" : ".js";
  let dir = path.dirname(fromPath);
  for (let i = 0; i < 6; i++) {
    // Prefer the compiled dist bootstrap whenever it exists: spawning raw `node`
    // against `.ts` sources fails on `.js` relative import specifiers.
    const distBootstrap = path.join(dir, "dist", "cli", "host", "bootstrap.js");
    if (fs.existsSync(distBootstrap)) return distBootstrap;
    const direct = path.join(dir, `bootstrap${ext}`);
    if (fs.existsSync(direct) && path.basename(dir) === "host" && ext === ".js") return direct;
    const nested = path.join(dir, "cli", "host", `bootstrap${ext}`);
    if (fs.existsSync(nested) && ext === ".js") return nested;
    const sibling = path.join(dir, "host", `bootstrap${ext}`);
    if (fs.existsSync(sibling) && ext === ".js") return sibling;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(path.dirname(fromPath), `bootstrap${ext}`);
}

export function encodeHostWireMessage(message: InteractiveHostWireMessage): string {
  return `${JSON.stringify(message)}\n`;
}

export class HostNdjsonDecoder<T extends InteractiveHostWireMessage = InteractiveHostWireMessage> {
  #buffer = "";
  readonly #maxLineBytes: number;

  constructor(maxLineBytes = 32 * 1024 * 1024) {
    this.#maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer | string): T[] {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.#buffer += text;
    if (Buffer.byteLength(this.#buffer) > this.#maxLineBytes && !this.#buffer.includes("\n")) {
      this.#buffer = "";
      throw new Error(`Interactive host IPC line exceeded ${this.#maxLineBytes} bytes`);
    }
    const messages: T[] = [];
    for (;;) {
      const nl = this.#buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line) continue;
      messages.push(JSON.parse(line) as T);
    }
    return messages;
  }
}
