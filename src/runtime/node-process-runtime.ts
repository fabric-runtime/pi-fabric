import { spawn, type ChildProcess } from "node:child_process";
import { runAbortable, settleWithin } from "../async-settlement.js";
import { piBashExitMetadata } from "../core/pi-bash-error.js";
import { isPiShellRef } from "../core/pi-tools.js";
import { HumanWaitDeadlinePause } from "./deadline-pause.js";
import { deadlineDelay } from "./deadline-delay.js";
import { guestSetupSource } from "./quickjs-runtime.js";
import type { FabricHostCall, FabricSandboxOptions, FabricSandboxResult } from "./kernel.js";
import { NODE_PROCESS_CHILD_SOURCE } from "./node-process-child-source.js";
import { createGuestStackMap, remapGuestErrorText } from "./guest-stack-map.js";
import { transpileFabricCodeWithSourceMap } from "./type-checker.js";
import {
  resolveScriptRuntime,
  resolveScriptRuntimeSync,
} from "../agents/transports/process-utils.js";
import { fabricControlAbort } from "../core/control-abort.js";

interface ChildCallMessage {
  type: "call";
  id: number;
  ref: string;
  args: Record<string, unknown>;
}

interface ChildResultMessage {
  type: "result";
  result: FabricSandboxResult;
}

type ChildMessage = ChildCallMessage | ChildResultMessage | { type: "output"; text?: string; image?: unknown };

const HOST_TASK_SETTLE_GRACE_MS = 250;
const STANDBY_IDLE_TTL_MS = 60_000;

const standbyExitCleanups = new Set<() => void>();
let standbyExitHookInstalled = false;

const registerStandbyExitCleanup = (cleanup: () => void): () => void => {
  standbyExitCleanups.add(cleanup);
  if (!standbyExitHookInstalled) {
    standbyExitHookInstalled = true;
    process.once("exit", () => {
      for (const fn of standbyExitCleanups) {
        try { fn(); } catch { /* ignore */ }
      }
      standbyExitCleanups.clear();
    });
  }
  return () => { standbyExitCleanups.delete(cleanup); };
};

interface StandbyNodeChild {
  key: string;
  child: ChildProcess;
  idleTimer: NodeJS.Timeout;
  unregisterExit: () => void;
  onExit: () => void;
  onError: () => void;
}

const send = (child: ChildProcess, message: any): void => {
  if (!child.connected) return;
  child.send(message, () => undefined);
};

const unrefChild = (child: ChildProcess): void => {
  child.unref();
  (child as unknown as { channel?: { unref?(): void } }).channel?.unref?.();
};

const refChild = (child: ChildProcess): void => {
  child.ref();
  (child as unknown as { channel?: { ref?(): void } }).channel?.ref?.();
};

export class NodeProcessRuntime {
  readonly #interpreter: "node" | "bun";
  #standbyEnabled: boolean;
  #standby: StandbyNodeChild | undefined;
  #replenishTimer: NodeJS.Timeout | undefined;
  #standbyGeneration = 0;

  constructor(interpreter: "node" | "bun" = "node", options?: { standby?: boolean }) {
    this.#interpreter = interpreter;
    this.#standbyEnabled = options?.standby === true;
  }

  #keyFor(interpreterPath: string, memoryLimitBytes: number): string {
    return this.#interpreter === "bun"
      ? `${interpreterPath}:bun`
      : `${interpreterPath}:${Math.max(16, Math.floor(memoryLimitBytes / (1024 * 1024)))}`;
  }

  #spawnChild(interpreterPath: string, memoryLimitBytes: number): ChildProcess {
    return spawn(
      interpreterPath,
      this.#interpreter === "bun"
        ? ["--eval", NODE_PROCESS_CHILD_SOURCE]
        : [
            // Guest import() through importModuleDynamically needs the vm
            // modules flag; Bun's vm ignores the option (see __fabricImport).
            "--experimental-vm-modules",
            `--max-old-space-size=${Math.max(16, Math.floor(memoryLimitBytes / (1024 * 1024)))}`,
            "--input-type=module",
            "--eval",
            NODE_PROCESS_CHILD_SOURCE,
          ],
      { stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
  }

  #killStandby(entry: StandbyNodeChild | undefined): void {
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    entry.unregisterExit();
    entry.child.off("exit", entry.onExit);
    entry.child.off("error", entry.onError);
    if (entry.child.connected) {
      try { entry.child.disconnect(); } catch { /* ignore */ }
    }
    if (entry.child.exitCode === null && entry.child.signalCode === null) {
      try { entry.child.kill("SIGKILL"); } catch { /* ignore */ }
    }
  }

  #storeStandby(key: string, child: ChildProcess): void {
    this.#killStandby(this.#standby);
    this.#standby = undefined;
    unrefChild(child);
    const cleanup = (): void => {
      if (this.#standby?.child === child) this.#standby = undefined;
      this.#killStandby(entry);
    };
    const onExit = (): void => {
      if (this.#standby?.child === child) this.#standby = undefined;
      clearTimeout(entry.idleTimer);
      entry.unregisterExit();
    };
    const onError = (): void => {
      cleanup();
    };
    const idleTimer = setTimeout(() => {
      cleanup();
    }, STANDBY_IDLE_TTL_MS);
    idleTimer.unref?.();
    const unregisterExit = registerStandbyExitCleanup(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    });
    const entry: StandbyNodeChild = {
      key,
      child,
      idleTimer,
      unregisterExit,
      onExit,
      onError,
    };
    child.once("exit", onExit);
    child.once("error", onError);
    this.#standby = entry;
  }

  async #ensureStandby(memoryLimitBytes: number): Promise<void> {
    if (!this.#standbyEnabled) return;
    const generation = this.#standbyGeneration;
    try {
      const runtimeOptions = this.#interpreter === "bun" ? { requireBun: true } : { requireNode: true };
      const interpreterPath = this.#interpreter === "bun"
        ? await resolveScriptRuntime(runtimeOptions)
        : resolveScriptRuntimeSync(runtimeOptions);
      if (generation !== this.#standbyGeneration || !this.#standbyEnabled) return;
      const key = this.#keyFor(interpreterPath, memoryLimitBytes);
      if (
        this.#standby
        && this.#standby.key === key
        && this.#standby.child.connected
        && this.#standby.child.exitCode === null
        && this.#standby.child.signalCode === null
      ) {
        return;
      }
      const child = this.#spawnChild(interpreterPath, memoryLimitBytes);
      if (generation !== this.#standbyGeneration || !this.#standbyEnabled) {
        if (child.connected) try { child.disconnect(); } catch { /* ignore */ }
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        return;
      }
      this.#storeStandby(key, child);
    } catch {
      // Prewarm is best effort; real execute() surfaces resolution/spawn errors.
    }
  }

  #scheduleReplenish(memoryLimitBytes: number): void {
    if (!this.#standbyEnabled || this.#replenishTimer) return;
    const generation = this.#standbyGeneration;
    this.#replenishTimer = setTimeout(() => {
      this.#replenishTimer = undefined;
      if (generation !== this.#standbyGeneration) return;
      void this.#ensureStandby(memoryLimitBytes);
    }, 0);
    this.#replenishTimer.unref?.();
  }

  prewarm(options?: { memoryLimitBytes?: number }): void {
    this.#standbyEnabled = true;
    const memoryLimitBytes = options?.memoryLimitBytes && Number.isSafeInteger(options.memoryLimitBytes) && options.memoryLimitBytes > 0
      ? options.memoryLimitBytes
      : 256 * 1024 * 1024;
    void this.#ensureStandby(memoryLimitBytes);
  }

  dispose(): void {
    this.#standbyGeneration += 1;
    if (this.#replenishTimer) {
      clearTimeout(this.#replenishTimer);
      this.#replenishTimer = undefined;
    }
    this.#killStandby(this.#standby);
    this.#standby = undefined;
  }

  #takeOrSpawn(interpreterPath: string, memoryLimitBytes: number): ChildProcess {
    const key = this.#keyFor(interpreterPath, memoryLimitBytes);
    const entry = this.#standby;
    if (
      entry
      && entry.key === key
      && entry.child.connected
      && entry.child.exitCode === null
      && entry.child.signalCode === null
    ) {
      this.#standby = undefined;
      clearTimeout(entry.idleTimer);
      entry.unregisterExit();
      entry.child.off("exit", entry.onExit);
      entry.child.off("error", entry.onError);
      refChild(entry.child);
      return entry.child;
    }
    if (entry) {
      this.#standby = undefined;
      this.#killStandby(entry);
    }
    return this.#spawnChild(interpreterPath, memoryLimitBytes);
  }

  async execute(
    code: string,
    hostCall: FabricHostCall,
    options: FabricSandboxOptions,
  ): Promise<FabricSandboxResult> {
    if (options.signal?.aborted) {
      return {
        value: undefined,
        logs: [],
        terminationReason: "aborted",
        error: "Execution cancelled",
      };
    }
    if (!Number.isSafeInteger(options.memoryLimitBytes) || options.memoryLimitBytes < 1) {
      return {
        value: undefined,
        logs: [],
        terminationReason: "runtime_error",
        error: "Process memory limit must be a positive safe integer",
      };
    }
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1) {
      return {
        value: undefined,
        logs: [],
        terminationReason: "runtime_error",
        error: "Process timeout must be positive",
      };
    }

    // Bun evaluates --eval input as ESM and ignores V8 heap flags, so the
    // Bun child gets the guest source bare; Node needs the module + heap flags.
    // Bun resolution stays async: Pi may legitimately run under Node while bun
    // is only available on PATH, and the sync variant does no PATH lookup.
    const runtimeOptions = this.#interpreter === "bun" ? { requireBun: true } : { requireNode: true };
    const interpreterPath = this.#interpreter === "bun"
      ? await resolveScriptRuntime(runtimeOptions)
      : resolveScriptRuntimeSync(runtimeOptions);
    // Bun resolution is async, so the signal may have aborted while resolving.
    if (options.signal?.aborted) {
      return {
        value: undefined,
        logs: [],
        terminationReason: "aborted",
        error: "Execution cancelled",
      };
    }
    const child = this.#takeOrSpawn(interpreterPath, options.memoryLimitBytes);
    const hostAbortController = new AbortController();
    const startedAt = Date.now();
    let effectiveTimeoutMs = options.timeoutMs;
    let deadlineAt = startedAt + effectiveTimeoutMs;
    let deadline: NodeJS.Timeout | undefined;
    let abortHandler: (() => void) | undefined;
    let settled = false;
    let finishing = false;
    const hostTasks = new Set<Promise<void>>();
    const partialLogs: string[] = [];
    const partialImages: unknown[] = [];
    let partialChars = 0;

    const guestBundle = options.transpiledCode === undefined
      ? transpileFabricCodeWithSourceMap(code)
      : { code: options.transpiledCode, sourceMap: options.transpiledSourceMap };
    const guestStackMap = createGuestStackMap(guestBundle.sourceMap);
    const guestLineCount = guestBundle.code.split("\n").length;

    return new Promise<FabricSandboxResult>((resolve) => {
      const finish = (result: FabricSandboxResult): void => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        if (abortHandler) options.signal?.removeEventListener("abort", abortHandler);
        if (!hostAbortController.signal.aborted && hostTasks.size > 0) {
          hostAbortController.abort(fabricControlAbort(result.error ?? "Process execution stopped"));
        }
        child.removeAllListeners();
        if (child.connected) child.disconnect();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        if (this.#standbyEnabled && result.terminationReason === "completed") {
          this.#scheduleReplenish(options.memoryLimitBytes);
        }
        resolve(result.terminationReason === "completed" ? result : { ...result, logs: result.logs.length ? result.logs : partialLogs, emitted: result.emitted?.length ? result.emitted : partialImages });
      };
      const scheduleDeadline = (): void => {
        clearTimeout(deadline);
        if (settled || finishing) return;
        options.onDeadline?.(Number.isFinite(deadlineAt) ? deadlineAt : undefined);
        if (!Number.isFinite(deadlineAt)) return;
        deadline = setTimeout(() => {
          const error = `Execution timed out after ${effectiveTimeoutMs}ms`;
          finish({ value: undefined, logs: [], terminationReason: "timed_out", error });
        }, deadlineDelay(deadlineAt - Date.now()));
        deadline.unref?.();
      };
      const extendDeadline = (ref: string, args: Record<string, unknown>): void => {
        const requested = options.minimumTimeoutMsForHostCall?.(ref, args);
        if (typeof requested !== "number" || !Number.isFinite(requested)) return;
        if (humanWait.paused) {
          humanWait.raise(requested);
          return;
        }
        const nextDeadlineAt = Date.now() + Math.max(1, Math.floor(requested));
        if (nextDeadlineAt <= deadlineAt) return;
        deadlineAt = nextDeadlineAt;
        effectiveTimeoutMs = deadlineAt - startedAt;
        scheduleDeadline();
      };

      const humanWait = new HumanWaitDeadlinePause({
        remainingMs: () => deadlineAt - Date.now(),
        suspend: () => {
          clearTimeout(deadline);
          deadlineAt = Infinity;
          options.onDeadline?.(undefined);
        },
        resume: (remainingMs) => {
          deadlineAt = Date.now() + remainingMs;
          scheduleDeadline();
        },
      });

      abortHandler = () => {
        finish({
          value: undefined,
          logs: [],
          terminationReason: "aborted",
          error: "Execution cancelled",
        });
      };
      options.signal?.addEventListener("abort", abortHandler, { once: true });

      child.on("message", (raw: unknown) => {
        if (settled || finishing || typeof raw !== "object" || raw === null) return;
        const message = raw as ChildMessage;
        if (message.type === "output") {
          const chars = typeof message.text === "string" ? message.text.length : JSON.stringify(message.image ?? null).length;
          partialChars += chars;
          if (partialChars <= 16_777_216) {
            if (typeof message.text === "string") partialLogs.push(message.text);
            else if (message.image !== undefined) partialImages.push(message.image);
          }
          return;
        }
        if (message.type === "result") {
          finishing = true;
          if (deadline) clearTimeout(deadline);
          if (hostTasks.size > 0 && !hostAbortController.signal.aborted) {
            hostAbortController.abort(fabricControlAbort(message.result.error ?? "Process execution stopped"));
          }
          void (async () => {
            const completed = await settleWithin(hostTasks, HOST_TASK_SETTLE_GRACE_MS);
            if (!completed && !hostAbortController.signal.aborted) {
              hostAbortController.abort(
                new Error("Fabric guest execution ended before its host calls settled"),
              );
              await settleWithin(hostTasks, HOST_TASK_SETTLE_GRACE_MS);
            }
            finish(
              message.result.error === undefined
                ? message.result
                : {
                    ...message.result,
                    error: remapGuestErrorText(message.result.error, guestStackMap, guestLineCount),
                  },
            );
          })();
          return;
        }
        if (message.type !== "call") return;
        extendDeadline(message.ref, message.args);
        if (message.ref === "fabric.$timer") {
          const ms = Math.max(0, Number(message.args?.ms ?? 0));
          let timer: NodeJS.Timeout | undefined;
          const timerTask = new Promise<void>((resolveTask) => {
            timer = setTimeout(() => {
              if (!settled && !finishing) {
                send(child, { type: "response", id: message.id, ok: true, value: undefined });
              }
              resolveTask();
            }, ms);
            timer!.unref?.();
          });
          hostTasks.add(timerTask);
          void timerTask.finally(() => {
            hostTasks.delete(timerTask);
            if (timer) clearTimeout(timer);
          });
          return;
        }
        const waitsForHuman = options.isHumanWaitHostCall?.(message.ref, message.args) === true;
        if (waitsForHuman) humanWait.enter();
        const task = runAbortable(hostAbortController.signal, () =>
          hostCall(message.ref, message.args, hostAbortController.signal, (wait) => humanWait.run(wait)),
        ).finally(() => {
          if (waitsForHuman) humanWait.leave();
        }).then(
          (value) => send(child, { type: "response", id: message.id, ok: true, value }),
          (error) =>
            send(child, {
              type: "response",
              id: message.id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
              bashExit: isPiShellRef(message.ref) ? piBashExitMetadata(error) : undefined,
            }),
        );
        hostTasks.add(task);
        void task.finally(() => hostTasks.delete(task));
      });
      child.once("error", (error) => {
        finish({
          value: undefined,
          logs: [],
          terminationReason: "runtime_error",
          error: `Process executor failed: ${error.message}`,
        });
      });
      child.once("exit", (exitCode, signal) => {
        if (settled) return;
        const detail = signal ? `signal ${signal}` : `exit code ${exitCode ?? "unknown"}`;
        finish({
          value: undefined,
          logs: [],
          terminationReason: "runtime_error",
          error: `Process executor exited before returning a result (${detail}); it may have exceeded its memory limit`,
        });
      });

      scheduleDeadline();
      send(child, {
        type: "execute",
        setup: guestSetupSource(options.piToolCanonicalFields, options.nativeStoreEnabled, options.codemodeProfile, options.nativeToolsEnabled, options.providerGlobals),
        code: guestBundle.code,
        strings: options.strings ?? {},
        tokenBudget: options.tokenBudget,
        maxLogChars: options.maxLogChars ?? 100_000,
      });
    });
  }
}

export class BunProcessRuntime extends NodeProcessRuntime {
  constructor(options?: { standby?: boolean }) {
    super("bun", options);
  }
}
