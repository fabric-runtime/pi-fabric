import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentDir } from "../../core/agent-dir.js";
import type { OwnerHeartbeatFields } from "../../core/atomic-write.js";

export const INTERACTIVE_HOST_PROTOCOL_VERSION = 1 as const;
export const INTERACTIVE_HOST_BINARY_PROTOCOL_VERSION = 2 as const;
export const INTERACTIVE_HOST_BINARY_MAGIC = Buffer.from("PFU2", "ascii");
export const INTERACTIVE_HOST_OWNER_FORMAT = 1 as const;
export const INTERACTIVE_HOST_ENV_SHARED = "PI_FABRIC_SHARED_HOST";
export const INTERACTIVE_HOST_ENV_RUNTIME_DIR = "PI_FABRIC_UI_HOST_DIR";
export const INTERACTIVE_HOST_ENV_IDLE_MS = "PI_FABRIC_UI_HOST_IDLE_MS";
export const INTERACTIVE_HOST_ENV_MAX_SHARDS = "PI_FABRIC_UI_HOST_SHARDS";
export const INTERACTIVE_HOST_ENV_MAX_WINDOWS = "PI_FABRIC_UI_HOST_MAX_WINDOWS";
/** Keep the warm interactive host daemon alive for 10 minutes after the last window closes. */
export const DEFAULT_INTERACTIVE_HOST_IDLE_EXIT_MS = 10 * 60_000;
/** Default max lazy UI host shards (shard 0 serves normal usage; shards 1..7 boot only under heavy scale). */
export const DEFAULT_INTERACTIVE_HOST_MAX_SHARDS = 8;
/** Default soft window cap per UI host shard before spilling new windows to the next shard. */
export const DEFAULT_INTERACTIVE_HOST_MAX_WINDOWS = 256;
export const MAX_INTERACTIVE_HOST_FRAME_BYTES = 32 * 1024 * 1024;
/**
 * Version byte of the optional window-identity section at the end of a Binary v2
 * ATTACH frame (`native/pi-fabric-tty.c` sends it). Layout:
 * `[u8 version][u16 n]{u16 str name}*n [u16 n]{u32 str arg}*n [u16 n]{u16 str name, u32 str value}*n`:
 * the client's listed `PI_FABRIC_WINDOW_ENV` names, its argv (empty: the host
 * builds it), and its forwarded variables. A frame that ends before the section
 * carries no identity; a section with another version is ignored.
 */
export const BINARY_WINDOW_IDENTITY_VERSION = 1;

export const BinaryClientTag = {
  AUTH: 0x01,
  ATTACH: 0x02,
  INPUT: 0x03,
  RESIZE: 0x04,
  SIGNAL: 0x05,
  RESUMED: 0x06,
  EDITOR_RESULT: 0x07,
  DETACH: 0x08,
} as const;

export const BinaryHostTag = {
  AUTH_OK: 0x81,
  READY: 0x82,
  OUTPUT: 0x83,
  RAW_MODE: 0x84,
  SUSPEND: 0x85,
  OPEN_EDITOR: 0x86,
  DETACHED: 0x87,
  EXIT: 0x88,
  ERROR: 0x89,
  REDIRECT: 0x8a,
  REEXEC: 0x8b,
} as const;

export interface InteractiveHostPaths {
  /** Short private dir (mode 0700) holding h.sock, owner.json, owner.env, start.lock, host.log. */
  runtimeDir: string;
  /** Unix socket path (POSIX, kept well under 104 bytes) or named pipe (Windows). */
  socketPath: string;
  ownerPath: string;
  ownerEnvPath: string;
  lockPath: string;
  logPath: string;
  buildHash: string;
  agentDir: string;
  shardIndex: number;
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
  shardIndex?: number;
  activeWindows?: number;
  maxWindows?: number;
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

/**
 * Per-window identity a client sends on attach. The host makes it the window's
 * view of `process.env` and `process.argv` (see `window-scope.ts`).
 */
export interface InteractiveHostWindowIdentity {
  /** Values of the forwarded variables that are set in the client. */
  env: Record<string, string>;
  /** Extra names and `PREFIX*` patterns the client forwards beyond the built-in list, set or not. */
  envNames: string[];
  /** The client's full `process.argv`. */
  argv: string[];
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
  shardIndex: number;
  maxWindows: number;
  startedAt: number;
  uptimeMs: number;
  rssBytes: number;
  heapUsedBytes: number;
  activeWindows: number;
  detachedWindows: number;
  sharedModelRuntimes: number;
  /** True once the host is moving its windows to a newer build. */
  draining: boolean;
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
      windowIdentity?: InteractiveHostWindowIdentity;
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
    }
  | {
      /** Move every attached window to a fresh client process; `now` skips the idle wait. */
      type: "drain_host";
      reqId: number;
      now?: boolean;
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
    }
  | {
      type: "redirect";
      shardIndex: number;
    }
  | {
      /** The window has closed; the client replaces itself with `pi-fabric <argv>` in `cwd`. */
      type: "reexec";
      argv: string[];
      cwd: string;
    }
  | {
      type: "drain_ok";
      reqId: number;
      /** Attached windows the host will move. */
      windows: number;
      /** Why the host will not drain (it is already the installed build). */
      refused?: string;
    };

export type InteractiveHostWireMessage = ClientToHostMessage | HostToClientMessage;

export function resolveInteractiveHostMaxShards(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override >= 1) {
    return Math.min(64, Math.floor(override));
  }
  const envVal = process.env[INTERACTIVE_HOST_ENV_MAX_SHARDS];
  const parsed = envVal !== undefined ? Number.parseInt(envVal, 10) : Number.NaN;
  if (Number.isFinite(parsed) && parsed >= 1) {
    return Math.min(64, parsed);
  }
  return DEFAULT_INTERACTIVE_HOST_MAX_SHARDS;
}

export function resolveInteractiveHostMaxWindows(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override >= 1) {
    return Math.floor(override);
  }
  const envVal = process.env[INTERACTIVE_HOST_ENV_MAX_WINDOWS];
  const parsed = envVal !== undefined ? Number.parseInt(envVal, 10) : Number.NaN;
  if (Number.isFinite(parsed) && parsed >= 1) {
    return parsed;
  }
  return DEFAULT_INTERACTIVE_HOST_MAX_WINDOWS;
}

export function parseWindowShardIndex(windowId: string | undefined): number | undefined {
  if (!windowId) return undefined;
  const match = /^s(\d+)-/.exec(windowId);
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed < 64 ? parsed : undefined;
}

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
          const buildHashFile = path.join(current, "dist", "cli", "host", "build-hash.txt");
          if (fs.existsSync(buildHashFile)) {
            const stamp = fs.readFileSync(buildHashFile, "utf8").trim();
            if (/^[0-9a-f]{12}$/.test(stamp)) return stamp;
          }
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
  shardIndex?: number;
} = {}): InteractiveHostPaths {
  const agentDir = path.resolve(options.agentDir ?? resolveAgentDir());
  const buildHash = options.buildHash ?? computeInteractiveHostBuildHash();
  const shardIndex =
    options.shardIndex !== undefined && Number.isInteger(options.shardIndex) && options.shardIndex >= 0
      ? options.shardIndex
      : 0;
  const agentHash = createHash("sha256").update(agentDir).digest("hex").slice(0, 8);
  const uid =
    typeof process.getuid === "function"
      ? String(process.getuid())
      : createHash("sha256").update(os.userInfo().username).digest("hex").slice(0, 8);

  const envRuntime = process.env[INTERACTIVE_HOST_ENV_RUNTIME_DIR]?.trim();
  let defaultTmp = os.tmpdir();
  const defaultLeaf = `pf-ui-${uid}-${agentHash}-${buildHash.slice(0, 8)}`;
  if (
    process.platform !== "win32" &&
    !options.runtimeDir &&
    !envRuntime &&
    Buffer.byteLength(path.join(defaultTmp, `${defaultLeaf}-s63`, "h.sock")) >= 100
  ) {
    defaultTmp = "/tmp";
  }
  const baseRuntimeDir = path.resolve(
    options.runtimeDir ?? (envRuntime || path.join(defaultTmp, defaultLeaf)),
  );
  const runtimeDir = shardIndex > 0 ? `${baseRuntimeDir}-s${shardIndex}` : baseRuntimeDir;

  const pipeKey = createHash("sha256")
    .update(`${runtimeDir}:${uid}:${buildHash}:${shardIndex}`)
    .digest("hex")
    .slice(0, 16);
  const socketPath =
    process.platform === "win32" ? `\\\\.\\pipe\\pi-fabric-ui-${pipeKey}` : path.join(runtimeDir, "h.sock");

  return {
    runtimeDir,
    socketPath,
    ownerPath: path.join(runtimeDir, "owner.json"),
    ownerEnvPath: path.join(runtimeDir, "owner.env"),
    lockPath: path.join(runtimeDir, "start.lock"),
    logPath: path.join(runtimeDir, "host.log"),
    buildHash,
    agentDir,
    shardIndex,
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

export function formatInteractiveHostOwnerEnv(record: InteractiveHostOwnerRecord): string {
  return [
    `v=${record.format}`,
    `pid=${record.pid}`,
    `token=${record.token}`,
    `socket=${record.socketPath}`,
    `shard=${record.shardIndex ?? 0}`,
    `windows=${record.activeWindows ?? 0}`,
    `max_windows=${record.maxWindows ?? DEFAULT_INTERACTIVE_HOST_MAX_WINDOWS}`,
    `heartbeat_at=${record.heartbeatAt ?? record.readyAt}`,
    "",
  ].join("\n");
}

function packBinaryFrame(tag: number, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = tag;
  out.writeUInt32BE(payload.length, 1);
  if (payload.length > 0) payload.copy(out, 5);
  return out;
}

function packBinaryFrameParts(tag: number, parts: readonly Buffer[]): Buffer {
  let payloadLen = 0;
  for (const part of parts) payloadLen += part.length;
  const out = Buffer.allocUnsafe(5 + payloadLen);
  out[0] = tag;
  out.writeUInt32BE(payloadLen, 1);
  let offset = 5;
  for (const part of parts) {
    if (part.length > 0) {
      part.copy(out, offset);
      offset += part.length;
    }
  }
  return out;
}

function encodeU16Str(value: string | undefined): Buffer {
  const bytes = value ? Buffer.from(value, "utf8") : Buffer.alloc(0);
  const clamped = bytes.length > 0xffff ? bytes.subarray(0, 0xffff) : bytes;
  const out = Buffer.allocUnsafe(2 + clamped.length);
  out.writeUInt16BE(clamped.length, 0);
  if (clamped.length > 0) clamped.copy(out, 2);
  return out;
}

function encodeU32Str(value: string | undefined): Buffer {
  const bytes = value ? Buffer.from(value, "utf8") : Buffer.alloc(0);
  const out = Buffer.allocUnsafe(4 + bytes.length);
  out.writeUInt32BE(bytes.length, 0);
  if (bytes.length > 0) bytes.copy(out, 4);
  return out;
}

/**
 * Encode a host-to-client message into Binary v2 framing (`[u8 tag][u32be len][payload]`).
 * Avoids JSON string escaping on the hot terminal output path and lets the native C11
 * proxy stream frames directly into `STDOUT_FILENO` with zero heap allocations.
 */
export function encodeBinaryHostMessage(message: HostToClientMessage): Buffer {
  switch (message.type) {
    case "auth_ok": {
      const payload = Buffer.allocUnsafe(4);
      payload.writeUInt32BE(message.pid >>> 0, 0);
      return packBinaryFrame(BinaryHostTag.AUTH_OK, payload);
    }
    case "ready":
      return packBinaryFrameParts(BinaryHostTag.READY, [
        encodeU16Str(message.windowId),
        encodeU16Str(message.sessionId),
      ]);
    case "output":
      return packBinaryFrame(BinaryHostTag.OUTPUT, Buffer.from(message.data, "utf8"));
    case "raw_mode":
      return packBinaryFrame(BinaryHostTag.RAW_MODE, Buffer.from([message.enabled ? 1 : 0]));
    case "suspend":
      return packBinaryFrame(BinaryHostTag.SUSPEND, Buffer.alloc(0));
    case "open_editor": {
      const idBuf = Buffer.allocUnsafe(4);
      idBuf.writeUInt32BE(message.id >>> 0, 0);
      return packBinaryFrameParts(BinaryHostTag.OPEN_EDITOR, [
        idBuf,
        encodeU16Str(message.command),
        encodeU32Str(message.cwd),
        Buffer.from(message.content, "utf8"),
      ]);
    }
    case "detached":
      return packBinaryFrameParts(BinaryHostTag.DETACHED, [
        encodeU16Str(message.windowId),
        encodeU16Str(message.sessionId),
      ]);
    case "exit": {
      const codeBuf = Buffer.allocUnsafe(4);
      codeBuf.writeInt32BE(message.code | 0, 0);
      return packBinaryFrameParts(BinaryHostTag.EXIT, [
        codeBuf,
        encodeU32Str(message.stderr),
        encodeU32Str(message.resumeCommand),
      ]);
    }
    case "error":
      return packBinaryFrame(BinaryHostTag.ERROR, Buffer.from(message.message, "utf8"));
    case "redirect": {
      const shardBuf = Buffer.allocUnsafe(2);
      shardBuf.writeUInt16BE(message.shardIndex & 0xffff, 0);
      return packBinaryFrame(BinaryHostTag.REDIRECT, shardBuf);
    }
    case "reexec": {
      const count = Buffer.allocUnsafe(2);
      count.writeUInt16BE(message.argv.length, 0);
      return packBinaryFrameParts(BinaryHostTag.REEXEC, [
        encodeU32Str(message.cwd),
        count,
        ...message.argv.map(encodeU32Str),
      ]);
    }
    case "status_result":
    case "shutdown_ok":
    case "drain_ok":
      return packBinaryFrame(BinaryHostTag.ERROR, Buffer.from(`Unsupported binary host message: ${message.type}`, "utf8"));
  }
}

/**
 * Encode a client-to-host message into Binary v2 framing (used by tests & binary benchmarks).
 */
export function encodeBinaryClientMessage(message: ClientToHostMessage): Buffer {
  switch (message.type) {
    case "auth": {
      const ver = Buffer.allocUnsafe(2);
      ver.writeUInt16BE(message.protocolVersion & 0xffff, 0);
      return packBinaryFrameParts(BinaryClientTag.AUTH, [ver, Buffer.from(message.token, "utf8")]);
    }
    case "attach": {
      const dim = Buffer.allocUnsafe(4);
      dim.writeUInt16BE(Math.max(1, Math.min(0xffff, message.columns)), 0);
      dim.writeUInt16BE(Math.max(1, Math.min(0xffff, message.rows)), 2);
      const argcBuf = Buffer.allocUnsafe(2);
      argcBuf.writeUInt16BE(Math.min(0xffff, message.argv.length), 0);
      const argParts = message.argv.slice(0, 0xffff).map((arg) => encodeU32Str(arg));
      const env = message.terminalEnv;
      let envFlags = 0;
      if (env?.sshConnection) envFlags |= 1;
      if (env?.isAppleTerminal) envFlags |= 2;
      if (env?.programStatusOverride !== undefined) envFlags |= 4;
      const envHeader = Buffer.allocUnsafe(5);
      envHeader[0] = envFlags;
      envHeader.writeUInt32BE(env?.escapeTimeoutMs && env.escapeTimeoutMs > 0 ? env.escapeTimeoutMs >>> 0 : 0, 1);
      return packBinaryFrameParts(BinaryClientTag.ATTACH, [
        dim,
        encodeU32Str(message.cwd),
        argcBuf,
        ...argParts,
        encodeU16Str(message.windowId),
        encodeU16Str(message.programResumeToken),
        envHeader,
        encodeU16Str(env?.term),
        encodeU16Str(env?.termProgram),
        encodeU16Str(env?.colorTerm),
        encodeU16Str(env?.programStatusOverride),
        ...(message.windowIdentity ? encodeBinaryWindowIdentity(message.windowIdentity) : []),
      ]);
    }
    case "input":
      return packBinaryFrame(BinaryClientTag.INPUT, Buffer.from(message.data, "utf8"));
    case "resize": {
      const payload = Buffer.allocUnsafe(4);
      payload.writeUInt16BE(Math.max(1, Math.min(0xffff, message.columns)), 0);
      payload.writeUInt16BE(Math.max(1, Math.min(0xffff, message.rows)), 2);
      return packBinaryFrame(BinaryClientTag.RESIZE, payload);
    }
    case "signal":
      return packBinaryFrame(BinaryClientTag.SIGNAL, Buffer.from([message.signal === "SIGHUP" ? 2 : 1]));
    case "resumed": {
      const payload = Buffer.allocUnsafe(4);
      payload.writeUInt16BE(Math.max(1, Math.min(0xffff, message.columns)), 0);
      payload.writeUInt16BE(Math.max(1, Math.min(0xffff, message.rows)), 2);
      return packBinaryFrame(BinaryClientTag.RESUMED, payload);
    }
    case "editor_result": {
      const head = Buffer.allocUnsafe(5);
      head.writeUInt32BE(message.id >>> 0, 0);
      head[4] = message.status === "complete" ? 0 : message.status === "cancelled" ? 1 : 2;
      const hasContent = Buffer.from([message.content !== undefined ? 1 : 0]);
      const contentBytes = message.content !== undefined ? Buffer.from(message.content, "utf8") : Buffer.alloc(0);
      return packBinaryFrameParts(BinaryClientTag.EDITOR_RESULT, [
        head,
        encodeU32Str(message.message),
        hasContent,
        contentBytes,
      ]);
    }
    case "detach":
      return packBinaryFrame(BinaryClientTag.DETACH, Buffer.alloc(0));
    case "status":
    case "shutdown_host":
    case "drain_host":
      throw new Error(`Binary client message not supported: ${message.type}`);
  }
}

function encodeU16Count(count: number): Buffer {
  const out = Buffer.allocUnsafe(2);
  out.writeUInt16BE(Math.min(0xffff, count), 0);
  return out;
}

function encodeBinaryWindowIdentity(identity: InteractiveHostWindowIdentity): Buffer[] {
  const names = identity.envNames.slice(0, 0xffff);
  const argv = identity.argv.slice(0, 0xffff);
  const env = Object.entries(identity.env).slice(0, 0xffff);
  return [
    Buffer.from([BINARY_WINDOW_IDENTITY_VERSION]),
    encodeU16Count(names.length),
    ...names.map((name) => encodeU16Str(name)),
    encodeU16Count(argv.length),
    ...argv.map((arg) => encodeU32Str(arg)),
    encodeU16Count(env.length),
    ...env.flatMap(([name, value]) => [encodeU16Str(name), encodeU32Str(value)]),
  ];
}

class BinaryCursor {
  offset = 0;
  readonly buf: Buffer;
  constructor(buf: Buffer) {
    this.buf = buf;
  }
  ensure(n: number): void {
    if (this.offset + n > this.buf.length) {
      throw new Error("Truncated binary interactive host frame");
    }
  }
  u8(): number {
    this.ensure(1);
    return this.buf[this.offset++]!;
  }
  u16(): number {
    this.ensure(2);
    const v = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }
  u32(): number {
    this.ensure(4);
    const v = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  i32(): number {
    this.ensure(4);
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  u16Str(): string {
    const len = this.u16();
    this.ensure(len);
    const s = this.buf.toString("utf8", this.offset, this.offset + len);
    this.offset += len;
    return s;
  }
  u32Str(): string {
    const len = this.u32();
    this.ensure(len);
    const s = this.buf.toString("utf8", this.offset, this.offset + len);
    this.offset += len;
    return s;
  }
  get remaining(): number {
    return this.buf.length - this.offset;
  }
  restStr(): string {
    const s = this.buf.toString("utf8", this.offset);
    this.offset = this.buf.length;
    return s;
  }
}

/**
 * Read the optional window-identity section. Values are untrusted: the host
 * applies the allowlist and limits in `WindowScope`, not here.
 */
function decodeBinaryWindowIdentity(c: BinaryCursor): InteractiveHostWindowIdentity | undefined {
  if (c.u8() !== BINARY_WINDOW_IDENTITY_VERSION) return undefined;
  const envNames: string[] = [];
  for (let n = c.u16(); n > 0; n--) envNames.push(c.u16Str());
  const argv: string[] = [];
  for (let n = c.u16(); n > 0; n--) argv.push(c.u32Str());
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (let n = c.u16(); n > 0; n--) {
    const name = c.u16Str();
    env[name] = c.u32Str();
  }
  return { env: { ...env }, envNames, argv };
}

function decodeBinaryClientFrame(tag: number, payload: Buffer): ClientToHostMessage {
  const c = new BinaryCursor(payload);
  switch (tag) {
    case BinaryClientTag.AUTH: {
      const protocolVersion = c.u16();
      const token = c.restStr();
      return { type: "auth", protocolVersion, token };
    }
    case BinaryClientTag.ATTACH: {
      const columns = c.u16() || 80;
      const rows = c.u16() || 24;
      const cwd = c.u32Str();
      const argc = c.u16();
      const argv: string[] = [];
      for (let i = 0; i < argc; i++) argv.push(c.u32Str());
      const windowId = c.u16Str();
      const programResumeToken = c.u16Str();
      const envFlags = c.u8();
      const escapeTimeoutMs = c.u32();
      const term = c.u16Str();
      const termProgram = c.u16Str();
      const colorTerm = c.u16Str();
      const programStatusOverride = c.u16Str();
      const windowIdentity = c.remaining > 0 ? decodeBinaryWindowIdentity(c) : undefined;
      const terminalEnv: InteractiveHostTerminalEnv = {
        ...(term ? { term } : {}),
        ...(termProgram ? { termProgram } : {}),
        ...(colorTerm ? { colorTerm } : {}),
        ...(envFlags & 1 ? { sshConnection: true } : {}),
        ...(envFlags & 2 ? { isAppleTerminal: true } : {}),
        ...(envFlags & 4 ? { programStatusOverride } : {}),
        ...(escapeTimeoutMs > 0 ? { escapeTimeoutMs } : {}),
      };
      return {
        type: "attach",
        argv,
        cwd,
        columns,
        rows,
        terminalEnv,
        ...(windowId ? { windowId } : {}),
        ...(programResumeToken ? { programResumeToken } : {}),
        ...(windowIdentity ? { windowIdentity } : {}),
      };
    }
    case BinaryClientTag.INPUT:
      return { type: "input", data: payload.toString("utf8") };
    case BinaryClientTag.RESIZE:
      return { type: "resize", columns: c.u16() || 80, rows: c.u16() || 24 };
    case BinaryClientTag.SIGNAL: {
      const sig = c.u8();
      return { type: "signal", signal: sig === 2 ? "SIGHUP" : "SIGTERM" };
    }
    case BinaryClientTag.RESUMED:
      return { type: "resumed", columns: c.u16() || 80, rows: c.u16() || 24 };
    case BinaryClientTag.EDITOR_RESULT: {
      const id = c.u32();
      const statusByte = c.u8();
      const status: "complete" | "cancelled" | "error" =
        statusByte === 0 ? "complete" : statusByte === 1 ? "cancelled" : "error";
      const message = c.u32Str();
      const hasContent = c.u8();
      const content = hasContent ? c.restStr() : undefined;
      return {
        type: "editor_result",
        id,
        status,
        ...(content !== undefined ? { content } : {}),
        ...(message ? { message } : {}),
      };
    }
    case BinaryClientTag.DETACH:
      return { type: "detach" };
    default:
      throw new Error(`Unknown binary client frame tag: 0x${tag.toString(16)}`);
  }
}

function decodeBinaryHostFrame(tag: number, payload: Buffer): HostToClientMessage {
  const c = new BinaryCursor(payload);
  switch (tag) {
    case BinaryHostTag.AUTH_OK:
      return { type: "auth_ok", pid: c.u32(), buildHash: "", startedAt: 0 };
    case BinaryHostTag.READY: {
      const windowId = c.u16Str();
      const sessionId = c.u16Str();
      return { type: "ready", windowId, sessionId, startupMs: 0 };
    }
    case BinaryHostTag.OUTPUT:
      return { type: "output", data: payload.toString("utf8") };
    case BinaryHostTag.RAW_MODE:
      return { type: "raw_mode", enabled: c.u8() !== 0 };
    case BinaryHostTag.SUSPEND:
      return { type: "suspend" };
    case BinaryHostTag.OPEN_EDITOR: {
      const id = c.u32();
      const command = c.u16Str();
      const cwd = c.u32Str();
      const content = c.restStr();
      return { type: "open_editor", id, ...(command ? { command } : {}), cwd, content };
    }
    case BinaryHostTag.DETACHED: {
      const windowId = c.u16Str();
      const sessionId = c.u16Str();
      return { type: "detached", windowId, sessionId };
    }
    case BinaryHostTag.EXIT: {
      const code = c.i32();
      const stderr = c.u32Str();
      const resumeCommand = c.u32Str();
      return {
        type: "exit",
        code,
        ...(stderr ? { stderr } : {}),
        ...(resumeCommand ? { resumeCommand } : {}),
      };
    }
    case BinaryHostTag.ERROR:
      return { type: "error", message: payload.toString("utf8") };
    case BinaryHostTag.REDIRECT:
      return { type: "redirect", shardIndex: c.u16() };
    case BinaryHostTag.REEXEC: {
      const cwd = c.u32Str();
      const count = c.u16();
      const argv: string[] = [];
      for (let i = 0; i < count; i++) argv.push(c.u32Str());
      return { type: "reexec", argv, cwd };
    }
    default:
      throw new Error(`Unknown binary host frame tag: 0x${tag.toString(16)}`);
  }
}

export class HostBinaryDecoder<T extends InteractiveHostWireMessage> {
  #buf: Buffer = Buffer.alloc(0);
  readonly #maxFrameBytes: number;
  readonly #decode: (tag: number, payload: Buffer) => T;

  constructor(decode: (tag: number, payload: Buffer) => T, maxFrameBytes = MAX_INTERACTIVE_HOST_FRAME_BYTES) {
    this.#decode = decode;
    this.#maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Buffer): T[] {
    if (chunk.length > 0) {
      this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    }
    const messages: T[] = [];
    let offset = 0;
    while (this.#buf.length - offset >= 5) {
      const tag = this.#buf[offset]!;
      const len = this.#buf.readUInt32BE(offset + 1);
      if (len > this.#maxFrameBytes) {
        this.#buf = Buffer.alloc(0);
        throw new Error(`Binary interactive host frame exceeded ${this.#maxFrameBytes} bytes`);
      }
      if (this.#buf.length - offset < 5 + len) break;
      const payload = this.#buf.subarray(offset + 5, offset + 5 + len);
      offset += 5 + len;
      messages.push(this.#decode(tag, payload));
    }
    if (offset > 0) {
      this.#buf = offset === this.#buf.length ? Buffer.alloc(0) : Buffer.from(this.#buf.subarray(offset));
    }
    return messages;
  }
}

export function createBinaryClientFrameDecoder(): HostBinaryDecoder<ClientToHostMessage> {
  return new HostBinaryDecoder(decodeBinaryClientFrame);
}

export function createBinaryHostFrameDecoder(): HostBinaryDecoder<HostToClientMessage> {
  return new HostBinaryDecoder(decodeBinaryHostFrame);
}

export class HostNdjsonDecoder<T extends InteractiveHostWireMessage = InteractiveHostWireMessage> {
  #buffer = "";
  readonly #maxLineBytes: number;

  constructor(maxLineBytes = MAX_INTERACTIVE_HOST_FRAME_BYTES) {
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
