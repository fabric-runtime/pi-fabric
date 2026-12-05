import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  writeJsonAtomic,
  recordOwnerLiveness,
} from "../core/atomic-write.js";
import type { FabricActorInfo, FabricActorRequest } from "../actors/types.js";
import type { FabricAgentLog, AgentHandleInfo, AgentRunRecord, AgentRunRequest, AgentRunResult, AgentWaitResult } from "../agents/types.js";
import { assertAgentWaitTimeoutMs } from "../agents/constants.js";
import { toWaitTimeoutSnapshot } from "../agents/lifecycle.js";
import { constrainChildToolSelection, readChildToolAllowlist } from "../core/child-tool-allowlist.js";
import { resolveAgentCwd } from "../agents/manager.js";
import { BUILT_IN_RUNNER_IDS, getAgentRunner, requireAgentRunner } from "../agents/runner-registry.js";
import { loadRunnerModules } from "../agents/runner-modules.js";
import { assertWorktreeNotDockerMounted } from "../agents/worktree-mount-guard.js";
import { assertWorktreePathSafe, isFabricWorktreePath } from "../agents/worktree-paths.js";
import { isValidOvnfsCheckoutName, preserveOvnfsBranch, removeOvnfsWorktree } from "../agents/ovnfs-worktree.js";
import { hasWorkerRecovery } from "../agents/worker-recovery.js";
import { executeFile, processIsAlive, spawnDetached } from "../agents/transports/process-utils.js";
import { readJsonlPage } from "../log-tail.js";
import type { FabricOwnedModelGuidance } from "../components/model-guidance.js";
import type { FabricMainAgentTarget } from "../main-agent.js";
import { MeshStore, type MeshStateEntry } from "../mesh/store.js";
import type { FabricParticipantSource } from "../topology/types.js";
import { scopeCovers, sessionScope, type FabricScope } from "../scope.js";
import {
  abandonResidentRequest,
  RESIDENT_HOST_FORMAT,
  ResidentCommandError,
  residentDeliveryPrefix,
  residentHostId,
  residentRoot,
  sleepUnlessAborted,
  type ResidentAgentMetadata,
  type ResidentCommand,
  type ResidentCommandResponse,
  type ResidentDeliveryRecord,
  type ResidentHostConfig,
  type ResidentHostOwner,
  type ResidentPiModelState,
} from "./protocol.js";

// One-time cost per resident root: cold-starting the bundled pi binary plus
// extension loading can exceed 10s on slow runners (e.g. CI Windows), so give
// startup a generous budget. Idle exit still reclaims the processes.
const STARTUP_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 30_000;
const STATUS_POLL_MS = 100;
// One wait restarts a dead resident host at most this many times, so a host
// that keeps dying fails the wait instead of spinning launchers.
const MAX_WAIT_HOST_STARTS = 3;
const AGENT_ID_PATTERN = /^[a-f0-9]{32}$/;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const atomicWrite = (filePath: string, value: unknown): void => {
  writeJsonAtomic(filePath, value, { space: 2 });
};

const readJson = <T>(filePath: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
};

const untilAborted = <T>(promise: Promise<T>, signal: AbortSignal | undefined, aborted: () => Error): Promise<T> => {
  if (!signal) return promise;
  promise.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(aborted());
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
};

const untilAbortedOrDeadline = <T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  deadline: number | undefined,
  aborted: () => Error,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> => {
  if (deadline === undefined) {
    return untilAborted(promise, signal, aborted).then((value) => ({ timedOut: false as const, value }));
  }
  promise.catch(() => undefined);
  return new Promise((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (done) return;
      done = true;
      cleanup();
      reject(aborted());
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const remaining = Math.max(0, deadline - Date.now());
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      resolve({ timedOut: true });
    }, remaining);
    timer.unref?.();
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ timedOut: false, value });
      },
      (error) => {
        if (done) return;
        done = true;
        cleanup();
        reject(error);
      },
    );
  });
};

const terminal = (status: string): status is AgentRunResult["status"] =>
  status === "completed" || status === "failed" || status === "stopped" || status === "timed_out";

const samePath = (left: string, right: string): boolean => {
  try {
    return path.relative(fs.realpathSync.native(left), fs.realpathSync.native(right)) === "";
  } catch {
    return false;
  }
};

/** Refuse cleanup unless the selected repository still owns this worktree. */
const registeredWorktree = async (gitRoot: string, worktreePath: string): Promise<string> => {
  let output: string;
  try {
    output = (await executeFile("git", ["worktree", "list", "--porcelain"], {
      cwd: gitRoot,
      timeoutMs: 30_000,
    })).stdout;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot validate durable worktree ${JSON.stringify(worktreePath)}: ${reason}`);
  }
  const registered = output
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  const match = registered.find((candidate) => samePath(candidate, worktreePath));
  if (!match) {
    throw new Error(
      `Refusing durable worktree cleanup: ${JSON.stringify(worktreePath)} is not registered by ${JSON.stringify(gitRoot)}`,
    );
  }
  return match;
};

export interface ResidencyClientOptions {
  config: ResidentHostConfig;
  mesh: MeshStore;
  participants: FabricParticipantSource;
  mainAgent: FabricMainAgentTarget;
  piModelState?: () => ResidentPiModelState;
  onBackgroundComplete?: (result: AgentRunResult, delivered: () => void) => void;
  onResultConsumed?: (id: string) => void;
  hostPath?: string;
  /** This session's scope; defaults to the issued session scope. */
  callerScope?: () => FabricScope | undefined;
}

/** A durable run that another root session of this project spawned. */
interface ProjectAgent {
  metadata: ResidentAgentMetadata;
  residencyRoot: string;
  hostId: string;
}

export class ResidencyClient {
  readonly hostId: string;
  readonly #configPath: string;
  readonly #ownerPath: string;
  readonly #errorPath: string;
  readonly #requestsPath: string;
  readonly #responsesPath: string;
  readonly #agentsPath: string;
  readonly #inheritedToolAllowlist = readChildToolAllowlist();
  readonly #deliveryPrefix: string;
  readonly #hostPath: string;
  #deliveryTimer: NodeJS.Timeout | undefined;
  #modelGuidanceJson: string | undefined;
  #drainingDeliveries = false;
  #closed = false;
  #hostStart: Promise<ResidentHostOwner> | undefined;

  constructor(readonly options: ResidencyClientOptions) {
    this.hostId = residentHostId(options.config.rootId);
    this.#configPath = path.join(options.config.residencyRoot, "config.json");
    this.#ownerPath = path.join(options.config.residencyRoot, "owner.json");
    this.#errorPath = path.join(options.config.residencyRoot, "error.json");
    this.#requestsPath = path.join(options.config.residencyRoot, "requests");
    this.#responsesPath = path.join(options.config.residencyRoot, "responses");
    this.#agentsPath = path.join(options.config.residencyRoot, "agents");
    this.#deliveryPrefix = residentDeliveryPrefix(options.config.rootId);
    this.#hostPath = options.hostPath ?? fileURLToPath(new URL("./launcher.js", import.meta.url));
  }

  start(): void {
    if (this.#deliveryTimer || this.#closed || !this.options.mainAgent.local) return;
    this.syncPiModels();
    this.#deliveryTimer = setInterval(
      () => void this.#drainDeliveries().catch(() => undefined),
      Math.max(20, this.options.config.mesh.actorPollMs),
    );
    this.#deliveryTimer.unref();
    void this.#drainDeliveries().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#deliveryTimer) clearInterval(this.#deliveryTimer);
    this.#deliveryTimer = undefined;
    while (this.#drainingDeliveries) await delay(10);
  }

  syncPiModels(): void {
    this.#refreshPiModels();
    if (fs.existsSync(this.options.config.residencyRoot)) {
      atomicWrite(this.#configPath, this.options.config);
    }
  }

  updateModelGuidance(guidance: readonly FabricOwnedModelGuidance[]): void {
    const snapshot: FabricOwnedModelGuidance[] = structuredClone([...guidance]);
    const serialized = JSON.stringify(snapshot);
    if (serialized === this.#modelGuidanceJson) return;
    this.#modelGuidanceJson = serialized;
    this.options.config.modelGuidance = snapshot;
    this.#refreshPiModels();
    if (fs.existsSync(this.options.config.residencyRoot)) {
      atomicWrite(this.#configPath, this.options.config);
    }
  }

  hasLiveHost(): boolean {
    return this.#liveOwner() !== undefined;
  }

  async ensureHost(): Promise<ResidentHostOwner> {
    if (this.#closed) throw new Error("Fabric residency client is closed");
    // The resident host and the workers it starts would run outside the
    // operator's launch wrapper: refuse instead of running them unconfined.
    if (this.options.config.agents.launchWrapper) {
      throw new Error(
        'Durable residency (residency: "durable" agents and actors) is unavailable while agents.launchWrapper is set: the resident host would run outside the launch wrapper',
      );
    }
    this.#refreshPiModels();
    atomicWrite(this.#configPath, this.options.config);
    const existing = this.#liveOwner();
    if (existing) return existing;
    // Concurrent callers in this process share one launch. Across processes the
    // host's start lock admits one owner; a losing launcher exits quietly.
    this.#hostStart ??= this.#startHost().finally(() => {
      this.#hostStart = undefined;
    });
    return this.#hostStart;
  }

  async #startHost(): Promise<ResidentHostOwner> {
    fs.rmSync(this.#errorPath, { force: true });
    await spawnDetached(
      this.#hostPath,
      ["--config", this.#configPath],
      this.options.config.cwd,
    );
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const owner = this.#liveOwner();
      if (owner) return owner;
      const failure = readJson<{ error?: unknown }>(this.#errorPath);
      if (typeof failure?.error === "string") {
        throw new Error(`Fabric resident host failed to start: ${failure.error}`);
      }
      await delay(STATUS_POLL_MS);
    }
    // Surface any launcher-recorded child output so a silent slow start (or a
    // quiet child crash) is diagnosable from the error alone.
    const readIfPresent = (name: string): string => {
      try { return fs.readFileSync(path.join(this.options.config.residencyRoot, name), "utf8").trim(); } catch { return ""; }
    };
    const childOutput = readIfPresent("child-stderr.log");
    const launcherLog = readIfPresent("launcher.log").split("\n").slice(-6).join("\n");
    const ownerState = readIfPresent("owner.json").slice(0, 300);
    const diagnostics = [
      childOutput ? `Child output: ${childOutput.slice(-500)}` : "",
      launcherLog ? `Launcher log: ${launcherLog}` : "",
      ownerState ? `Owner state: ${ownerState}` : "Owner state: absent",
    ].filter(Boolean).join(" | ");
    throw new Error(`Timed out starting Fabric resident host ${this.hostId}. ${diagnostics}`);
  }

  #refreshPiModels(): void {
    const state = this.options.piModelState?.();
    if (state) this.options.config.piModels = structuredClone(state);
  }

  async ensureActor(id: string): Promise<void> {
    await this.ensureHost();
    await this.#waitForParticipant(id, "actor");
  }

  async #ensureRunnerRegistered(runner: string): Promise<void> {
    if (BUILT_IN_RUNNER_IDS.has(runner) || getAgentRunner(runner)) return;
    if (!this.options.config.agents.runnerModules?.length) return;
    try {
      await loadRunnerModules(this.options.config.agents.runnerModules);
    } catch (error) {
      if (!getAgentRunner(runner)) throw error;
    }
  }

  async createActor(request: FabricActorRequest): Promise<FabricActorInfo> {
    const runner = request.runner ?? this.options.config.agents.runner;
    await this.#ensureRunnerRegistered(runner);
    const runnerModule = BUILT_IN_RUNNER_IDS.has(runner) ? undefined : requireAgentRunner(runner).residentModule;
    if (!BUILT_IN_RUNNER_IDS.has(runner) && !runnerModule) {
      throw new Error(`Fabric runner ${runner} declares no residentModule; durable residency needs one`);
    }
    const forwardedRequest = request.runner === undefined ? { ...request, runner } : request;
    await this.ensureHost();
    const response = await this.#command({
      format: RESIDENT_HOST_FORMAT,
      operation: "createActor",
      requestId: randomUUID(),
      rootId: this.options.config.rootId,
      request: forwardedRequest,
      ...(runnerModule ? { runnerModule } : {}),
      createdAt: Date.now(),
    });
    if (!response.actor) throw new Error("Fabric resident host returned no actor");
    await this.#waitForParticipant(response.actor.id, "actor");
    return response.actor;
  }

  async spawnAgent(request: AgentRunRequest, signal?: AbortSignal): Promise<AgentHandleInfo> {
    const resolvedRequest = request.cwd === undefined
      ? request
      : { ...request, cwd: resolveAgentCwd(this.options.config.cwd, request.cwd) };
    // Registration is process-local: the resident host must import the runner too.
    const runner = request.runner ?? this.options.config.agents.runner;
    await this.#ensureRunnerRegistered(runner);
    const runnerModule = BUILT_IN_RUNNER_IDS.has(runner) ? undefined : requireAgentRunner(runner).residentModule;
    if (!BUILT_IN_RUNNER_IDS.has(runner) && !runnerModule) {
      throw new Error(`Fabric runner ${runner} declares no residentModule; durable residency needs one`);
    }
    // Freeze inherited optional-tool authority before transferring to an existing host.
    const allowedTools = this.#inheritedToolAllowlist;
    const requested = request.tools ?? this.options.config.agents.defaultTools;
    const tools = allowedTools === undefined ? undefined
      : runner === "pi" || runner === "pi-durable"
        ? constrainChildToolSelection(requested, allowedTools)
        : requested.filter((tool) => allowedTools.has(tool));
    // This is attenuation, not an assertion of authority: even a malformed or
    // user-supplied value can only deny. Never forward an "allow" capability.
    const denyRecursiveTool = request.recursiveToolAuthority !== undefined ||
      (allowedTools !== undefined && !allowedTools.fabricExec) || requested.includes("-fabric_exec");
    await this.ensureHost();
    const response = await this.#command(
      {
        format: RESIDENT_HOST_FORMAT,
        operation: "spawn",
        requestId: randomUUID(),
        rootId: this.options.config.rootId,
        request: { ...resolvedRequest, ...(tools ? { tools } : {}),
          ...(denyRecursiveTool ? { recursiveToolAuthority: "deny" as const } : {}), residency: "durable" },
        ...(runnerModule ? { runnerModule } : {}),
        createdAt: Date.now(),
      },
      signal,
    );
    if (!response.handle) throw new Error("Fabric resident host returned no agent handle");
    await this.#waitForParticipant(response.handle.id, "agent");
    return response.handle;
  }

  hasAgent(id: string): boolean {
    return AGENT_ID_PATTERN.test(id) && fs.existsSync(this.#metadataPath(id));
  }

  /**
   * True for a durable run that another root session of this project spawned
   * and that this session may read. See `#projectAgent` for the boundary.
   */
  hasProjectAgent(id: string): boolean {
    return !this.hasAgent(id) && this.#projectAgent(id) !== undefined;
  }

  statusAgent(id: string): AgentRunRecord | AgentHandleInfo {
    const metadata = this.#metadata(id) ?? this.#projectAgent(id)?.metadata;
    if (!metadata) throw new Error(`Unknown durable Fabric agent: ${id}`);
    return this.#statusFrom(metadata);
  }

  #statusFrom(metadata: ResidentAgentMetadata): AgentRunRecord | AgentHandleInfo {
    const record = readJson<AgentRunRecord>(path.join(metadata.runDirectory, "status.json"));
    if (!record || record.id !== metadata.id) return structuredClone(metadata.handle);
    return {
      ...record,
      cwd: metadata.handle.cwd,
      ...(metadata.handle.kernel ? { kernel: metadata.handle.kernel } : {}),
      ...(metadata.handle.recursive ? { recursive: true } : {}),
      residency: "durable",
      logFile: path.join(metadata.runDirectory, "events.jsonl"),
      ...(metadata.handle.sessionId ? { sessionId: metadata.handle.sessionId } : {}),
      ...(metadata.handle.attachCommand ? { attachCommand: metadata.handle.attachCommand } : {}),
    };
  }

  listAgents(): Array<AgentRunRecord | AgentHandleInfo> {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.#agentsPath);
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.endsWith(".json"))
      .flatMap((entry) => {
        try {
          return [this.statusAgent(entry.slice(0, -5))];
        } catch {
          return [];
        }
      });
  }

  acknowledgeCompletion(id: string): void {
    const metadata = this.#metadata(id);
    if (!metadata) return;
    if (!metadata.completionConsumedAt) {
      atomicWrite(this.#metadataPath(id), { ...metadata, completionConsumedAt: Date.now() });
    }
    this.options.onResultConsumed?.(id);
  }

  #workerStopNeedsRecovery(id: string, status: AgentRunRecord | AgentHandleInfo): boolean {
    const directory = this.#metadata(id)?.runDirectory;
    // A worker can write stopped before exiting. Only the host's settlement
    // (which removes the marker first) makes that stop consumable.
    return status.runner === "pi-durable" && status.status === "stopped" &&
      typeof directory === "string" && hasWorkerRecovery(directory);
  }

  async waitAgent(id: string, signal?: AbortSignal): Promise<AgentRunResult>;
  async waitAgent(id: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<AgentWaitResult>;
  async waitAgent(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<AgentWaitResult>;
  async waitAgent(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<AgentWaitResult> {
    const validatedTimeoutMs = assertAgentWaitTimeoutMs(timeoutMs);
    const deadline = validatedTimeoutMs !== undefined ? Date.now() + validatedTimeoutMs : undefined;
    const aborted = (): Error => new Error(`Waiting for durable Fabric agent ${id} was aborted`);
    let hostStarts = 0;
    while (true) {
      if (signal?.aborted) throw aborted();
      const status = this.statusAgent(id);
      if (terminal(status.status) && "startedAt" in status && !this.#workerStopNeedsRecovery(id, status)) {
        this.acknowledgeCompletion(id);
        return status as AgentRunResult;
      }
      // Only the resident host settles its runs. With no live owner nothing will,
      // so restart it: the new host re-attaches the run. Re-read the status first
      // in case the host settled the run and exited between the two reads.
      if (!this.#liveOwner()) {
        const current = this.statusAgent(id);
        if (terminal(current.status) && "startedAt" in current && !this.#workerStopNeedsRecovery(id, current)) continue;
        if (deadline !== undefined && deadline <= Date.now()) {
          return toWaitTimeoutSnapshot(current);
        }
        // A new host reattaches hosted runs and opted-in durable workers.
        // Preserve main's explicit settlement for runs with no recovery owner.
        const runDirectory = this.#metadata(id)?.runDirectory;
        const recoverableWorker = typeof runDirectory === "string" && hasWorkerRecovery(runDirectory);
        if (!("hosted" in current && current.hosted) && !recoverableWorker) {
          const error = `Durable Fabric agent ${id} (runner ${current.runner}) cannot finish: its resident host ${this.hostId} stopped, and a new host re-attaches only hosted runs`;
          this.#settleIndeterminate(id, error);
          throw new Error(error);
        }
        if (hostStarts >= MAX_WAIT_HOST_STARTS) {
          throw new Error(
            `Fabric resident host ${this.hostId} stopped ${hostStarts} times while durable Fabric agent ${id} was unfinished`,
          );
        }
        hostStarts += 1;
        // A start failure rejects the wait. An aborted wait stops waiting; the
        // host start itself runs on and the next host idles out if unused.
        const ensured = await untilAbortedOrDeadline(this.ensureHost(), signal, deadline, aborted);
        if (ensured.timedOut) {
          const latest = this.statusAgent(id);
          if (terminal(latest.status) && "startedAt" in latest && !this.#workerStopNeedsRecovery(id, latest)) {
            this.acknowledgeCompletion(id);
            return latest as AgentRunResult;
          }
          return toWaitTimeoutSnapshot(latest);
        }
        continue;
      }
      if (deadline !== undefined) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return toWaitTimeoutSnapshot(status);
        await sleepUnlessAborted(Math.min(STATUS_POLL_MS, remaining), signal).catch(() => undefined);
      } else {
        await sleepUnlessAborted(STATUS_POLL_MS, signal).catch(() => undefined);
      }
    }
  }

  /**
   * Settle an unfinished run that nothing else will settle: failed, with
   * outcome "indeterminate" because Fabric cannot confirm what the run did.
   * A run without a run record, or one that settled meanwhile, is left alone.
   */
  #settleIndeterminate(id: string, error: string): void {
    const metadata = this.#metadata(id);
    if (!metadata) return;
    const statusFile = path.join(metadata.runDirectory, "status.json");
    const record = readJson<AgentRunRecord>(statusFile);
    if (!record || record.id !== id || terminal(record.status)) return;
    const now = Date.now();
    const { currentTool: _tool, blockedOn: _blocked, sleeping: _sleeping, ...rest } = record;
    atomicWrite(statusFile, { ...rest, status: "failed", error, outcome: "indeterminate", finishedAt: now, updatedAt: now });
  }

  /**
   * Wait for a durable run another root session of this project spawned. Only
   * that session's resident host settles the run, so the wait fails when the
   * host is not running. It reads only: the completion receipt stays with the
   * owning session.
   */
  async waitProjectAgent(id: string, signal?: AbortSignal): Promise<AgentRunResult>;
  async waitProjectAgent(id: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<AgentWaitResult>;
  async waitProjectAgent(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<AgentWaitResult>;
  async waitProjectAgent(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<AgentWaitResult> {
    const validatedTimeoutMs = assertAgentWaitTimeoutMs(timeoutMs);
    const deadline = validatedTimeoutMs !== undefined ? Date.now() + validatedTimeoutMs : undefined;
    const isSettled = (status: AgentRunRecord | AgentHandleInfo): status is AgentRunResult =>
      terminal(status.status) && "startedAt" in status;
    // Find the owning root once; each poll re-reads and re-checks the record there.
    const found = this.#projectAgent(id);
    while (true) {
      if (signal?.aborted) throw new Error(`Waiting for durable Fabric agent ${id} was aborted`);
      const project = found && this.#projectAgentAt(found.residencyRoot, id);
      if (!project) throw new Error(`Unknown durable Fabric agent: ${id}`);
      const status = this.#statusFrom(project.metadata);
      if (isSettled(status)) return status;
      if (!this.#liveOwner(path.join(project.residencyRoot, "owner.json"), project.hostId)) {
        // The host may have settled the run and exited between the two reads.
        const late = this.#statusFrom(project.metadata);
        if (isSettled(late)) return late;
        // A restarted host re-attaches only hosted runs (see waitAgent).
        throw new Error("hosted" in late && late.hosted
          ? `Durable Fabric agent ${id} is unfinished and the resident host of the session that started it is not running; resume that session to re-attach it`
          : `Durable Fabric agent ${id} is unfinished and the resident host of the session that started it is not running, so it cannot finish`);
      }
      if (deadline !== undefined) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return toWaitTimeoutSnapshot(status);
        await sleepUnlessAborted(Math.min(STATUS_POLL_MS, remaining), signal).catch(() => undefined);
      } else {
        await sleepUnlessAborted(STATUS_POLL_MS, signal).catch(() => undefined);
      }
    }
  }

  readAgentLog(id: string, options: { lines?: number; before?: number } = {}): FabricAgentLog {
    const metadata = this.#metadata(id) ?? this.#projectAgent(id)?.metadata;
    if (!metadata) throw new Error(`Unknown durable Fabric agent: ${id}`);
    const logFile = path.join(metadata.runDirectory, "events.jsonl");
    const page = readJsonlPage(logFile, Math.max(1, Math.min(options.lines ?? 200, 5_000)), options.before);
    const status = readJson<AgentRunRecord>(path.join(metadata.runDirectory, "status.json"));
    return {
      id,
      runDirectory: metadata.runDirectory,
      logFile,
      ...(status ? { status: { ...status, cwd: metadata.handle.cwd, residency: "durable" } } : {}),
      events: page.lines,
      hasMore: page.hasMore,
      ...(page.before !== undefined ? { before: page.before } : {}),
    };
  }

  async removeActor(id: string): Promise<{ removed: boolean }> {
    await this.ensureHost();
    await this.#command({
      format: RESIDENT_HOST_FORMAT,
      operation: "removeActor",
      requestId: randomUUID(),
      rootId: this.options.config.rootId,
      id,
      createdAt: Date.now(),
    });
    return { removed: true };
  }

  async cleanupAgent(id: string, deleteBranch = false): Promise<{ cleaned: boolean }> {
    const metadata = this.#metadata(id);
    if (!metadata) throw new Error(`Unknown durable Fabric agent: ${id}`);
    if (!this.#liveOwner()) return this.#cleanupTerminalFiles(metadata, deleteBranch);
    let response: ResidentCommandResponse;
    try {
      response = await this.#command({
        format: RESIDENT_HOST_FORMAT,
        operation: "cleanup",
        requestId: randomUUID(),
        rootId: this.options.config.rootId,
        id,
        deleteBranch,
        createdAt: Date.now(),
      });
    } catch (error) {
      if (error instanceof Error && /Unknown Fabric agent/.test(error.message)) {
        return this.#cleanupTerminalFiles(metadata, deleteBranch);
      }
      throw error;
    }
    if (!response.ok) throw new Error(response.error ?? `Failed to clean durable Fabric agent ${id}`);
    this.options.onResultConsumed?.(id);
    return { cleaned: true };
  }

  async #cleanupTerminalFiles(
    metadata: ResidentAgentMetadata,
    deleteBranch: boolean,
  ): Promise<{ cleaned: boolean }> {
    const status = this.statusAgent(metadata.id);
    if (!("startedAt" in status) || !terminal(status.status)) {
      throw new Error(`Cannot clean up running durable Fabric agent ${metadata.id}`);
    }
    if (metadata.handle.worktree) {
      const gitRoot = metadata.worktreeGitRoot ?? this.options.config.projectRoot;
      if (metadata.worktreeBackend === "ovnfs" && metadata.ovnfsName) {
        const worktree = metadata.handle.worktree;
        await assertWorktreeNotDockerMounted(worktree);
        if (deleteBranch && metadata.handle.branch && fs.existsSync(path.join(worktree, ".git"))) {
          const actualBranch = (await executeFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: worktree, timeoutMs: 30_000 })).stdout.trim();
          if (actualBranch !== metadata.handle.branch) throw new Error("Refusing cleanup: worktree branch ownership changed");
        }
        if (!deleteBranch && metadata.handle.branch) {
          await preserveOvnfsBranch(gitRoot, worktree, metadata.handle.branch);
        }
        await removeOvnfsWorktree(metadata.ovnfsName, { force: true });
        if (deleteBranch && metadata.handle.branch) {
          const existing = await executeFile("git", ["branch", "--list", metadata.handle.branch], { cwd: gitRoot, timeoutMs: 30_000 })
            .then((r) => r.stdout.trim(), () => "");
          if (existing) {
            await executeFile("git", ["branch", "-D", metadata.handle.branch], { cwd: gitRoot, timeoutMs: 30_000 });
          }
        }
      } else {
        const worktree = await registeredWorktree(gitRoot, metadata.handle.worktree);
        // Git lists worktrees by real path, so check containment against the root's real path too:
        // a root recorded through a symlink (macOS /var, /tmp) still owns its worktrees.
        const canonicalGitRoot = fs.existsSync(gitRoot) ? fs.realpathSync.native(gitRoot) : gitRoot;
        assertWorktreePathSafe(canonicalGitRoot, worktree);
        await assertWorktreeNotDockerMounted(worktree);
        if (deleteBranch && metadata.handle.branch) {
          const actualBranch = (await executeFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: worktree, timeoutMs: 30_000 })).stdout.trim();
          if (actualBranch !== metadata.handle.branch) throw new Error("Refusing cleanup: worktree branch ownership changed");
        }
        await executeFile(
          "git",
          ["worktree", "remove", "--force", worktree],
          { cwd: gitRoot, timeoutMs: 60_000 },
        );
        if (deleteBranch && metadata.handle.branch) {
          await executeFile(
            "git",
            ["branch", "-D", metadata.handle.branch],
            { cwd: gitRoot, timeoutMs: 30_000 },
          );
        }
      }
    } else if (deleteBranch) {
      throw new Error(`Durable Fabric agent ${metadata.id} has no worktree branch to delete`);
    }
    fs.rmSync(metadata.runDirectory, { recursive: true, force: true });
    fs.rmSync(this.#metadataPath(metadata.id), { force: true });
    this.options.onResultConsumed?.(metadata.id);
    return { cleaned: true };
  }

  async #command(command: ResidentCommand, signal?: AbortSignal): Promise<ResidentCommandResponse> {
    const responsePath = path.join(this.#responsesPath, `${command.requestId}.json`);
    atomicWrite(path.join(this.#requestsPath, `${command.requestId}.json`), command);
    const deadline = Date.now() + COMMAND_TIMEOUT_MS;
    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("Fabric residency request was aborted");
        const response = readJson<ResidentCommandResponse>(responsePath);
        if (response?.format === RESIDENT_HOST_FORMAT && response.requestId === command.requestId) {
          fs.rmSync(responsePath, { force: true });
          if (!response.ok) {
            throw new ResidentCommandError(response.error ?? "Fabric resident host rejected request", {
              outcome: response.outcome,
              actor: response.actor,
              handle: response.handle,
            });
          }
          return response;
        }
        const owner = this.#liveOwner();
        if (!owner) throw new Error("Fabric resident host exited while processing a request");
        await sleepUnlessAborted(STATUS_POLL_MS, signal).catch(() => undefined);
      }
      throw new Error(`Timed out waiting for Fabric residency request ${command.requestId}`);
    } catch (error) {
      abandonResidentRequest(this.#requestsPath, this.#responsesPath, command.requestId);
      throw error;
    }
  }

  async #waitForParticipant(id: string, kind: "actor" | "agent"): Promise<void> {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const participant = this.options.participants.get(id);
      if (
        participant?.kind === kind &&
        participant.ownerHostId === this.hostId &&
        participant.residency === "durable" &&
        !participant.stale
      ) {
        return;
      }
      await delay(STATUS_POLL_MS);
    }
    throw new Error(`Timed out publishing durable Fabric ${kind} ${id} from ${this.hostId}`);
  }

  #metadataPath(id: string): string {
    return path.join(this.#agentsPath, `${id}.json`);
  }

  #metadata(id: string): ResidentAgentMetadata | undefined {
    if (!AGENT_ID_PATTERN.test(id)) return undefined;
    return this.#validMetadata(
      readJson<ResidentAgentMetadata>(this.#metadataPath(id)),
      id,
      this.options.config.rootId,
      this.options.config.residencyRoot,
    );
  }

  /**
   * Find a run that another root session spawned. The boundary is this
   * project's mesh root (one OS user, as for the rest of the mesh): only
   * residency directories under it are searched, and each record must be bound
   * to the directory holding it. A scoped session reads only runs whose scope it
   * covers (same principal, every grant); an unscoped session has host
   * authority. Anything else stays unknown.
   */
  #projectAgent(id: string): ProjectAgent | undefined {
    if (!AGENT_ID_PATTERN.test(id)) return undefined;
    const base = path.join(this.options.config.meshRoot, "residency");
    const own = path.resolve(this.options.config.residencyRoot);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      // Dirent does not follow symbolic links, so a linked directory is skipped.
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const residencyRoot = path.join(base, entry.name);
      if (path.resolve(residencyRoot) === own) continue;
      const project = this.#projectAgentAt(residencyRoot, id);
      if (project) return project;
    }
    return undefined;
  }

  /** The run `id` in one residency directory of another root, if this session may read it. */
  #projectAgentAt(residencyRoot: string, id: string): ProjectAgent | undefined {
    let caller: FabricScope | undefined;
    try {
      caller = (this.options.callerScope ?? sessionScope)();
    } catch {
      return undefined;
    }
    const raw = readJson<ResidentAgentMetadata>(path.join(residencyRoot, "agents", `${id}.json`));
    if (typeof raw?.rootId !== "string") return undefined;
    if (path.resolve(residentRoot(this.options.config.meshRoot, raw.rootId)) !== path.resolve(residencyRoot)) return undefined;
    const metadata = this.#validMetadata(raw, id, raw.rootId, residencyRoot);
    if (!metadata) return undefined;
    if (caller) {
      try {
        if (!metadata.scope || !scopeCovers(caller, metadata.scope)) return undefined;
      } catch {
        return undefined;
      }
    }
    return { metadata, residencyRoot, hostId: residentHostId(raw.rootId) };
  }

  #validMetadata(
    metadata: ResidentAgentMetadata | undefined,
    id: string,
    rootId: string,
    residencyRoot: string,
  ): ResidentAgentMetadata | undefined {
    if (
      metadata?.format !== RESIDENT_HOST_FORMAT ||
      metadata.rootId !== rootId ||
      metadata.id !== id ||
      metadata.handle?.id !== id ||
      typeof metadata.runDirectory !== "string" ||
      (metadata.worktreeGitRoot !== undefined && typeof metadata.worktreeGitRoot !== "string") ||
      (metadata.worktreeRoot !== undefined && typeof metadata.worktreeRoot !== "string") ||
      (metadata.worktreeBackend !== undefined && metadata.worktreeBackend !== "git" && metadata.worktreeBackend !== "ovnfs") ||
      (metadata.ovnfsName !== undefined && (typeof metadata.ovnfsName !== "string" || !isValidOvnfsCheckoutName(metadata.ovnfsName))) ||
      path.resolve(metadata.runDirectory) !==
        path.resolve(residencyRoot, "runs", id)
    ) {
      return undefined;
    }
    const isOvnfs = metadata.worktreeBackend === "ovnfs";
    if (isOvnfs && !metadata.ovnfsName) {
      return undefined;
    }
    if (metadata.handle.worktree && !isOvnfs && !isFabricWorktreePath(
      metadata.handle.worktree, id,
      metadata.worktreeRoot === undefined ? undefined : metadata.worktreeGitRoot ?? this.options.config.projectRoot,
      metadata.worktreeRoot,
    )) {
      return undefined;
    }
    if (
      metadata.handle.branch &&
      (metadata.worktreeRoot === undefined && !isOvnfs
        ? (!metadata.handle.branch.startsWith("pi-fabric/") || !metadata.handle.branch.endsWith(`-${id.slice(0, 8)}`))
        : (!metadata.handle.worktree || metadata.handle.branch.startsWith("-") || /[\x00-\x20]/.test(metadata.handle.branch)))
    ) {
      return undefined;
    }
    return metadata;
  }

  #liveOwner(ownerPath = this.#ownerPath, hostId = this.hostId): ResidentHostOwner | undefined {
    const owner = readJson<ResidentHostOwner>(ownerPath);
    if (
      owner?.format !== RESIDENT_HOST_FORMAT ||
      owner.hostId !== hostId ||
      !Number.isSafeInteger(owner.pid) ||
      // A host in another PID namespace is judged by its heartbeat.
      recordOwnerLiveness(owner, { legacyAlive: processIsAlive }) === "dead"
    ) {
      return undefined;
    }
    return owner;
  }

  async #drainDeliveries(): Promise<void> {
    if (this.#drainingDeliveries || this.#closed || !this.options.mainAgent.local) return;
    this.#drainingDeliveries = true;
    try {
      const entries = this.options.mesh.listAll(this.#deliveryPrefix);
      for (const entry of entries) await this.#deliver(entry);
    } finally {
      this.#drainingDeliveries = false;
    }
  }

  async #deliver(entry: MeshStateEntry): Promise<void> {
    if (typeof entry.value !== "object" || entry.value === null || Array.isArray(entry.value)) return;
    const value = entry.value as Partial<ResidentDeliveryRecord>;
    if (
      value.format !== RESIDENT_HOST_FORMAT ||
      value.rootId !== this.options.config.rootId ||
      typeof value.id !== "string" ||
      typeof value.message !== "string" ||
      (value.delivery !== "steer" && value.delivery !== "followUp") ||
      typeof value.triggerTurn !== "boolean" ||
      typeof value.from !== "object" ||
      value.from === null ||
      entry.updatedBy.id !== this.hostId
    ) {
      return;
    }
    const data = value.data as Partial<AgentRunResult> | undefined;
    // Also recognize envelopes written by an older resident host.
    const completionId = value.agentCompletionId ?? (data && typeof data.status === "string" &&
      terminal(data.status) && typeof data.startedAt === "number" ? data.id : undefined);
    if (value.from.kind === "agent" && typeof completionId === "string" && completionId === value.from.id) {
      const metadata = this.#metadata(completionId);
      if (!metadata || metadata.completionConsumedAt || !this.options.config.agents.notifyOnComplete) {
        await this.options.mesh.delete({ key: entry.key, ifVersion: entry.version });
        return;
      }
      if (this.options.onBackgroundComplete) {
        // Keep the durable envelope until Main actually consumes it, not merely
        // until the TUI copies it into its retractable in-memory inbox.
        const result = this.statusAgent(completionId);
        if (terminal(result.status) && "startedAt" in result) {
          this.options.onBackgroundComplete(result as AgentRunResult, () => this.acknowledgeCompletion(completionId));
        }
        return;
      }
    }
    this.options.mainAgent.deliverAgent({
      from: value.from,
      message: value.message,
      delivery: value.delivery,
      triggerTurn: value.triggerTurn,
      ...(value.data === undefined ? {} : { data: value.data }),
    });
    await this.options.mesh.delete({ key: entry.key, ifVersion: entry.version });
  }
}
