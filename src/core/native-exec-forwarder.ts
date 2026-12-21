import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import {
  parseDirectExecCommand,
  parseNativeShellSubsetCommand,
} from "../speculation/safe-bash.js";
import type { FabricShellJobHandle } from "./shell-jobs.js";

const PFX2_MAGIC = Buffer.from("PFX2", "ascii");
const PFX2_MAX_PAYLOAD_BYTES = 65_536;
const PFX2_MAX_ARGC = 256;
const PFX2_MAX_ENV_DELTA = 64;

const MSG_EXEC = 0x01;
const MSG_CANCEL = 0x02;

const FLAG_SHELL_SUBSET = 0x01;

const TAG_PID = 0x01;
const TAG_DATA = 0x02;
const TAG_EXIT = 0x03;

const OUTCOME_NORMAL = 0;
const OUTCOME_TIMED_OUT = 1;
const OUTCOME_CANCELLED = 2;
const OUTCOME_SPAWN_FALLBACK = 3;

const WORKER_IDLE_TTL_MS = 60_000;
const MAX_POOL_WORKERS = 1;
const MAX_CONCURRENT_JOBS_PER_WORKER = 32;

export interface NativeExecRequest {
  cwd: string;
  argv: readonly string[];
  /** When true, `argv[0]` is a raw shell-subset command parsed & executed in native code. */
  shellSubset?: boolean;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Optional in-worker output cap in bytes (0 = unlimited). */
  maxOutputBytes?: number;
  signal?: AbortSignal;
  onPid?: (pid: number) => void;
  onData: (chunk: Buffer) => void;
}

export type NativeExecResult =
  | { status: "done"; exitCode: number; droppedBytes?: number }
  | { status: "timed_out" }
  | { status: "aborted" }
  | { status: "fallback" };

const hostTargetId = (): string | undefined => {
  const osTag =
    process.platform === "darwin"
      ? "darwin"
      : process.platform === "linux"
        ? "linux"
        : process.platform === "win32"
          ? "win32"
          : undefined;
  const archTag = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : undefined;
  return osTag && archTag ? `${osTag}-${archTag}` : undefined;
};

let cachedBinEnv: string | undefined;
let cachedBinPath: string | null | undefined;

/** Locate the prebuilt Rust `pi-fabric-native` binary for this host (macOS, Linux, Windows). */
export function resolveNativeExecBinary(): string | undefined {
  const envOverride = process.env.PI_FABRIC_EXEC_BIN ?? process.env.PI_FABRIC_NATIVE_BIN;
  if (envOverride === "0" || envOverride === "false") return undefined;
  if (cachedBinPath !== undefined && cachedBinEnv === envOverride) {
    return cachedBinPath ?? undefined;
  }
  cachedBinEnv = envOverride;

  const candidates: string[] = [];
  if (envOverride) {
    candidates.push(path.resolve(envOverride));
  } else {
    const target = hostTargetId();
    if (!target) {
      cachedBinPath = null;
      return undefined;
    }
    const ext = process.platform === "win32" ? ".exe" : "";
    const fileName = `pi-fabric-native-${target}${ext}`;
    const here = path.dirname(fileURLToPath(import.meta.url));
    // Bundled layout (`dist/core/...` or `dist/...`) and source layout (`src/core/...`).
    candidates.push(
      path.resolve(here, "..", "bin", fileName),
      path.resolve(here, "bin", fileName),
      path.resolve(here, "..", "..", "dist", "bin", fileName),
    );
  }

  const accessMode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const candidate of candidates) {
    try {
      accessSync(candidate, accessMode);
      cachedBinPath = candidate;
      return candidate;
    } catch {
      // Try next layout candidate.
    }
  }
  cachedBinPath = null;
  return undefined;
}

/** Reset cached binary resolution (for tests). */
export function resetNativeExecBinaryCache(): void {
  cachedBinPath = undefined;
  cachedBinEnv = undefined;
}

const nativeExecCleanups = new Set<() => void>();
let nativeExecExitHookInstalled = false;

const registerNativeExecCleanup = (fn: () => void): () => void => {
  nativeExecCleanups.add(fn);
  if (!nativeExecExitHookInstalled) {
    nativeExecExitHookInstalled = true;
    process.once("exit", () => {
      for (const cleanup of nativeExecCleanups) {
        try { cleanup(); } catch { /* ignore */ }
      }
      nativeExecCleanups.clear();
    });
  }
  return () => { nativeExecCleanups.delete(fn); };
};

const unrefWorker = (child: ChildProcess): void => {
  child.unref();
  (child.stdin as unknown as { unref?(): void } | null)?.unref?.();
  (child.stdout as unknown as { unref?(): void } | null)?.unref?.();
};

const refWorker = (child: ChildProcess): void => {
  child.ref();
  (child.stdin as unknown as { ref?(): void } | null)?.ref?.();
  (child.stdout as unknown as { ref?(): void } | null)?.ref?.();
};

const encodeExecRequest = (
  jobId: number,
  flags: number,
  cwd: string,
  argv: readonly string[],
  timeoutMs: number,
  maxOutputBytes: number,
  envSet: readonly string[],
  envUnset: readonly string[],
): Buffer | undefined => {
  if (!path.isAbsolute(cwd) || argv.length === 0 || argv.length > PFX2_MAX_ARGC) return undefined;
  if (envSet.length > PFX2_MAX_ENV_DELTA || envUnset.length > PFX2_MAX_ENV_DELTA) return undefined;

  const cwdBuf = Buffer.from(cwd, "utf8");
  if (cwdBuf.length === 0 || cwdBuf.length > 0xffff || cwdBuf.includes(0)) return undefined;

  const argBufs: Buffer[] = [];
  // jobId(4) + flags(1) + timeoutMs(4) + maxOutputBytes(4) + cwdLen(2) + cwd + argc(2) + setCount(2) + unsetCount(2)
  let payloadLen = 4 + 1 + 4 + 4 + 2 + cwdBuf.length + 2 + 2 + 2;
  for (const arg of argv) {
    const buf = Buffer.from(arg, "utf8");
    if (buf.length > 0xffff || buf.includes(0)) return undefined;
    argBufs.push(buf);
    payloadLen += 2 + buf.length;
  }
  const setBufs: Buffer[] = [];
  for (const entry of envSet) {
    const buf = Buffer.from(entry, "utf8");
    if (buf.length === 0 || buf.length > 0xffff || buf.includes(0)) return undefined;
    setBufs.push(buf);
    payloadLen += 2 + buf.length;
  }
  const unsetBufs: Buffer[] = [];
  for (const key of envUnset) {
    const buf = Buffer.from(key, "utf8");
    if (buf.length === 0 || buf.length > 0xffff || buf.includes(0)) return undefined;
    unsetBufs.push(buf);
    payloadLen += 2 + buf.length;
  }

  if (payloadLen > PFX2_MAX_PAYLOAD_BYTES) return undefined;

  const frame = Buffer.allocUnsafe(5 + payloadLen);
  let off = 0;
  frame[off++] = MSG_EXEC;
  frame.writeUInt32LE(payloadLen, off); off += 4;
  frame.writeUInt32LE(jobId >>> 0, off); off += 4;
  frame[off++] = flags & 0xff;
  frame.writeUInt32LE(Math.max(0, Math.min(0xffff_ffff, Math.floor(timeoutMs))), off); off += 4;
  frame.writeUInt32LE(Math.max(0, Math.min(0xffff_ffff, Math.floor(maxOutputBytes))), off); off += 4;
  frame.writeUInt16LE(cwdBuf.length, off); off += 2;
  cwdBuf.copy(frame, off); off += cwdBuf.length;
  frame.writeUInt16LE(argBufs.length, off); off += 2;
  for (const buf of argBufs) {
    frame.writeUInt16LE(buf.length, off); off += 2;
    buf.copy(frame, off); off += buf.length;
  }
  frame.writeUInt16LE(setBufs.length, off); off += 2;
  for (const buf of setBufs) {
    frame.writeUInt16LE(buf.length, off); off += 2;
    buf.copy(frame, off); off += buf.length;
  }
  frame.writeUInt16LE(unsetBufs.length, off); off += 2;
  for (const buf of unsetBufs) {
    frame.writeUInt16LE(buf.length, off); off += 2;
    buf.copy(frame, off); off += buf.length;
  }
  return frame;
};

const encodeCancelFrame = (jobId: number): Buffer => {
  const frame = Buffer.allocUnsafe(5);
  frame[0] = MSG_CANCEL;
  frame.writeUInt32LE(jobId >>> 0, 1);
  return frame;
};

const computeEnvDelta = (
  baseEnv: Readonly<Record<string, string>>,
  targetEnv: NodeJS.ProcessEnv | undefined,
): { envSet: string[]; envUnset: string[] } | undefined => {
  if (!targetEnv) return { envSet: [], envUnset: [] };
  const caseInsensitive = process.platform === "win32";
  const norm = (k: string): string => (caseInsensitive ? k.toLowerCase() : k);

  const baseNorm = new Map<string, { key: string; value: string }>();
  for (const [key, value] of Object.entries(baseEnv)) {
    baseNorm.set(norm(key), { key, value });
  }
  const targetNorm = new Map<string, { key: string; value: string }>();
  for (const [key, value] of Object.entries(targetEnv)) {
    if (value === undefined) continue;
    targetNorm.set(norm(key), { key, value });
  }

  const envSet: string[] = [];
  const envUnset: string[] = [];
  for (const [nk, { key, value }] of targetNorm) {
    const prev = baseNorm.get(nk);
    if (!prev || prev.value !== value) {
      envSet.push(`${key}=${value}`);
      if (envSet.length > PFX2_MAX_ENV_DELTA) return undefined;
    }
  }
  for (const [nk, { key }] of baseNorm) {
    if (!targetNorm.has(nk)) {
      envUnset.push(key);
      if (envUnset.length > PFX2_MAX_ENV_DELTA) return undefined;
    }
  }
  return { envSet, envUnset };
};

interface ActiveCall {
  jobId: number;
  onPid?: (pid: number) => void;
  onData: (chunk: Buffer) => void;
  emittedData: boolean;
  childPid: number;
  resolve: (result: NativeExecResult) => void;
  cleanupAbort?: () => void;
}

class NativeExecWorker {
  readonly child: ChildProcess;
  readonly baseEnv: Record<string, string>;
  alive = true;
  #bannerReady = false;
  #buf: Buffer = Buffer.alloc(0);
  #nextJobId = 1;
  readonly #activeJobs = new Map<number, ActiveCall>();
  #idleTimer: NodeJS.Timeout | undefined;
  readonly #unregisterExit: () => void;
  readonly #onDead: (worker: NativeExecWorker) => void;

  constructor(binPath: string, onDead: (worker: NativeExecWorker) => void) {
    this.#onDead = onDead;
    const baseEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === "string") baseEnv[key] = value;
    }
    this.baseEnv = baseEnv;
    this.child = spawn(binPath, ["--exec-worker"], {
      stdio: ["pipe", "pipe", "ignore"],
      env: baseEnv,
      windowsHide: true,
    });
    this.#unregisterExit = registerNativeExecCleanup(() => {
      this.destroy();
    });
    this.child.stdout?.on("data", (chunk: Buffer) => this.#onStdout(chunk));
    this.child.stdin?.on("error", () => this.#handleCrash());
    this.child.stdout?.on("error", () => this.#handleCrash());
    this.child.once("error", () => this.#handleCrash());
    this.child.once("exit", () => this.#handleCrash());
    this.#enterIdle();
  }

  get activeCount(): number {
    return this.#activeJobs.size;
  }

  get hasCapacity(): boolean {
    return this.alive && this.#activeJobs.size < MAX_CONCURRENT_JOBS_PER_WORKER;
  }

  #enterIdle(): void {
    if (!this.alive || this.#activeJobs.size > 0) return;
    unrefWorker(this.child);
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      if (this.#activeJobs.size === 0) this.destroy();
    }, WORKER_IDLE_TTL_MS);
    this.#idleTimer.unref?.();
  }

  #leaveIdle(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    refWorker(this.child);
  }

  #handleCrash(): void {
    if (!this.alive) return;
    this.alive = false;
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    this.#unregisterExit();
    const pending = [...this.#activeJobs.values()];
    this.#activeJobs.clear();
    for (const active of pending) {
      active.cleanupAbort?.();
      active.resolve(active.emittedData ? { status: "done", exitCode: 1 } : { status: "fallback" });
    }
    this.#onDead(this);
  }

  #onStdout(chunk: Buffer): void {
    this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
    if (!this.#bannerReady) {
      if (this.#buf.length < 4) return;
      if (!this.#buf.subarray(0, 4).equals(PFX2_MAGIC)) {
        this.destroy();
        return;
      }
      this.#buf = this.#buf.subarray(4);
      this.#bannerReady = true;
    }
    while (this.#buf.length > 0) {
      const tag = this.#buf[0]!;
      if (tag === TAG_PID) {
        if (this.#buf.length < 9) return;
        const jobId = this.#buf.readUInt32LE(1);
        const pid = this.#buf.readUInt32LE(5);
        this.#buf = this.#buf.subarray(9);
        const active = this.#activeJobs.get(jobId);
        if (active) {
          active.childPid = pid;
          active.onPid?.(pid);
        }
      } else if (tag === TAG_DATA) {
        if (this.#buf.length < 9) return;
        const jobId = this.#buf.readUInt32LE(1);
        const len = this.#buf.readUInt32LE(5);
        if (this.#buf.length < 9 + len) return;
        const payload = Buffer.from(this.#buf.subarray(9, 9 + len));
        this.#buf = this.#buf.subarray(9 + len);
        const active = this.#activeJobs.get(jobId);
        if (active) {
          active.emittedData = true;
          active.onData(payload);
        }
      } else if (tag === TAG_EXIT) {
        if (this.#buf.length < 14) return;
        const jobId = this.#buf.readUInt32LE(1);
        const exitCode = this.#buf.readInt32LE(5);
        const outcome = this.#buf[9]!;
        const droppedBytes = this.#buf.readUInt32LE(10);
        this.#buf = this.#buf.subarray(14);
        const active = this.#activeJobs.get(jobId);
        this.#activeJobs.delete(jobId);
        if (this.#activeJobs.size === 0) {
          this.#enterIdle();
        }
        if (active) {
          active.cleanupAbort?.();
          if (outcome === OUTCOME_SPAWN_FALLBACK) {
            active.resolve({ status: "fallback" });
          } else if (outcome === OUTCOME_TIMED_OUT) {
            active.resolve({ status: "timed_out" });
          } else if (outcome === OUTCOME_CANCELLED) {
            active.resolve({ status: "aborted" });
          } else {
            active.resolve({
              status: "done",
              exitCode,
              ...(droppedBytes > 0 ? { droppedBytes } : {}),
            });
          }
        }
      } else {
        this.destroy();
        return;
      }
    }
  }

  run(
    request: NativeExecRequest,
    delta: { envSet: string[]; envUnset: string[] },
  ): Promise<NativeExecResult> {
    if (!this.alive || !this.hasCapacity || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.resolve({ status: "fallback" });
    }
    if (request.signal?.aborted) {
      return Promise.resolve({ status: "aborted" });
    }
    const jobId = this.#nextJobId++;
    if (this.#nextJobId >= 0xffff_fffe) this.#nextJobId = 1;
    const flags = request.shellSubset ? FLAG_SHELL_SUBSET : 0;
    const frame = encodeExecRequest(
      jobId,
      flags,
      request.cwd,
      request.argv,
      request.timeoutMs ?? 0,
      request.maxOutputBytes ?? 0,
      delta.envSet,
      delta.envUnset,
    );
    if (!frame) return Promise.resolve({ status: "fallback" });

    this.#leaveIdle();
    return new Promise<NativeExecResult>((resolve) => {
      const active: ActiveCall = {
        jobId,
        ...(request.onPid ? { onPid: request.onPid } : {}),
        onData: request.onData,
        emittedData: false,
        childPid: 0,
        resolve,
      };
      if (request.signal) {
        const onAbort = (): void => {
          if (process.platform !== "win32" && active.childPid > 0) {
            try { process.kill(-active.childPid, "SIGKILL"); } catch { /* ignore */ }
          }
          if (this.alive && this.child.stdin && !this.child.stdin.destroyed) {
            try { this.child.stdin.write(encodeCancelFrame(jobId)); } catch { /* ignore */ }
          }
        };
        request.signal.addEventListener("abort", onAbort, { once: true });
        active.cleanupAbort = () => request.signal?.removeEventListener("abort", onAbort);
      }
      this.#activeJobs.set(jobId, active);
      try {
        this.child.stdin!.write(frame, (err) => {
          if (err) this.#handleCrash();
        });
      } catch {
        this.#handleCrash();
      }
    });
  }

  destroy(): void {
    if (process.platform !== "win32") {
      for (const active of this.#activeJobs.values()) {
        if (active.childPid > 0) {
          try { process.kill(-active.childPid, "SIGKILL"); } catch { /* ignore */ }
        }
      }
    }
    this.#handleCrash();
    try { this.child.stdin?.destroy(); } catch { /* ignore */ }
    try { this.child.stdout?.destroy(); } catch { /* ignore */ }
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
    }
  }
}

export class NativeExecForwarderPool {
  readonly #workers: NativeExecWorker[] = [];
  readonly #maxWorkers: number;
  readonly #binPathOverride: string | undefined;

  constructor(options?: { maxWorkers?: number; binPath?: string }) {
    this.#maxWorkers = Math.max(1, options?.maxWorkers ?? MAX_POOL_WORKERS);
    this.#binPathOverride = options?.binPath;
  }

  #removeWorker(worker: NativeExecWorker): void {
    const idx = this.#workers.indexOf(worker);
    if (idx >= 0) this.#workers.splice(idx, 1);
  }

  #acquireWorker(): NativeExecWorker | undefined {
    const binPath = this.#binPathOverride ?? resolveNativeExecBinary();
    if (!binPath) return undefined;
    // Prefer an existing live worker with capacity (single multiplexed worker handles bursts).
    let best: NativeExecWorker | undefined;
    for (const worker of this.#workers) {
      if (worker.hasCapacity && (!best || worker.activeCount < best.activeCount)) {
        best = worker;
      }
    }
    if (best) return best;
    if (this.#workers.length < this.#maxWorkers) {
      try {
        const worker = new NativeExecWorker(binPath, (dead) => this.#removeWorker(dead));
        this.#workers.push(worker);
        return worker;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  async exec(request: NativeExecRequest): Promise<NativeExecResult> {
    if (process.env.BASH_ENV || request.env?.BASH_ENV) return { status: "fallback" };
    if (request.signal?.aborted) return { status: "aborted" };
    const worker = this.#acquireWorker();
    if (!worker) return { status: "fallback" };
    const delta = computeEnvDelta(worker.baseEnv, request.env);
    if (!delta) return { status: "fallback" };
    return worker.run(request, delta);
  }

  dispose(): void {
    for (const worker of this.#workers.splice(0)) {
      worker.destroy();
    }
  }
}

const sharedNativeExecPool = new NativeExecForwarderPool();

export function disposeSharedNativeExecPool(): void {
  sharedNativeExecPool.dispose();
}

/**
 * Wrap Pi's `BashOperations` with the cross-platform Rust `PFX2` forwarder
 * for simple direct-exec commands and the safe fast shell subset (quotes,
 * `VAR=val`, `cd dir &&`, `&&`/`||`/`;`, pipelines `|`, `2>&1`, `>/dev/null`).
 * Any unsupported syntax, shell builtins, spawn errors, or worker unavailability
 * falls through transparently to `fallbackTracked` (exact `/bin/bash` or PowerShell).
 */
export function createNativeExecBashOperations(
  fallbackTracked: BashOperations,
  job: FabricShellJobHandle,
  pool: NativeExecForwarderPool = sharedNativeExecPool,
): BashOperations {
  return {
    exec: async (command, cwd, options) => {
      const direct = parseDirectExecCommand(command);
      const subset = direct ? undefined : parseNativeShellSubsetCommand(command);
      if (direct || subset) {
        const timeoutMs =
          typeof options.timeout === "number" && Number.isFinite(options.timeout) && options.timeout > 0
            ? Math.round(options.timeout * 1000)
            : 0;
        const result = await pool.exec({
          cwd: path.resolve(cwd),
          argv: direct ? [direct.bin, ...direct.args] : [subset!],
          ...(subset ? { shellSubset: true } : {}),
          ...(options.env ? { env: options.env } : {}),
          ...(timeoutMs > 0 ? { timeoutMs } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          onPid: (pid) => {
            job.pid = pid;
          },
          onData: (chunk) => {
            job.append(chunk);
            options.onData(chunk);
          },
        });
        if (result.status === "done") {
          job.exitCode = result.exitCode;
          return { exitCode: result.exitCode };
        }
        if (result.status === "aborted") {
          throw new Error("aborted");
        }
        if (result.status === "timed_out") {
          throw new Error(`timeout:${options.timeout}`);
        }
        // status === "fallback": run via standard shell operations below.
      }
      return fallbackTracked.exec(command, cwd, options);
    },
  };
}
