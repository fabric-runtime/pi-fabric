import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActorManager } from "../src/actors/manager.js";
import { GlobalActorRegistry } from "../src/actors/global-registry.js";
import { AGENT_STATUS_POLL_INTERVAL_MS } from "../src/agents/constants.js";
import { AgentManager } from "../src/agents/manager.js";
import { agentServiceArgs, agentServiceDescriptors } from "../src/agents/service-schema.js";
import type { AgentRunResult, AgentWaitResult } from "../src/agents/types.js";
import { WORKER_RECOVERY_FILE } from "../src/agents/worker-recovery.js";
import { DEFAULT_FABRIC_CONFIG, MAX_AGENT_TIMEOUT_MS, type FabricAgentConfig } from "../src/config.js";
import { validationMessage } from "../src/core/action-arguments.js";
import { LifecycleBroker } from "../src/lifecycle/broker.js";
import type { FabricMainAgentDeliveryRequest, FabricMainAgentTarget } from "../src/main-agent.js";
import { MeshStore, type MeshIdentity } from "../src/mesh/store.js";
import type { FabricInvocationContext } from "../src/protocol.js";
import { AGENTS_ACTION_DESCRIPTORS } from "../src/providers/agents-actions.js";
import { AgentsProvider } from "../src/providers/agents-provider.js";
import { ResidencyClient } from "../src/residency/client.js";
import { RESIDENT_HOST_FORMAT, residentHostId, residentRoot } from "../src/residency/protocol.js";
import { registerAgentRunner, type FabricHostedReporter, type FabricHostedRunner, type FabricRunnerCapabilities } from "../src/runners.js";
import { guestTypeDeclarations } from "../src/runtime/guest-types.js";
import { typeCheckFabricCode } from "../src/runtime/type-checker.js";
import type { FabricParticipantSource } from "../src/topology/types.js";

const NONE: FabricRunnerCapabilities = {
  recursiveFabric: false,
  steer: false,
  followUp: false,
  persistentSessions: false,
  kernels: false,
  handoff: false,
  modelDiscovery: false,
  imageInput: false,
  compaction: false,
  questions: false,
  sleep: false,
  writePolicy: false,
};

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

interface ControllableRun {
  id: string;
  reporter: FabricHostedReporter;
  stopped: boolean;
}

const registerControllableRunner = (runnerId: string) => {
  const runs = new Map<string, ControllableRun>();
  let stopCalls = 0;
  const adapter: FabricHostedRunner = {
    id: runnerId,
    label: `Controllable (${runnerId})`,
    kind: "hosted",
    capabilities: NONE,
    prepare(ctx) {
      return { id: ctx.id };
    },
    async start(_locator, ctx, reporter) {
      runs.set(ctx.id, { id: ctx.id, reporter, stopped: false });
    },
    async attach(_locator, ctx, reporter) {
      runs.set(ctx.id, { id: ctx.id, reporter, stopped: false });
    },
    liveness(locator) {
      const entry = runs.get((locator as { id: string }).id);
      return entry?.stopped ? "cancelled" : "running";
    },
    stop(locator) {
      stopCalls += 1;
      const entry = runs.get((locator as { id: string }).id);
      if (entry) {
        entry.stopped = true;
        entry.reporter.finish({ status: "stopped", output: "" });
      }
      return { confirmed: true };
    },
  };
  cleanups.push(registerAgentRunner(adapter));
  return {
    runnerId,
    run: (id: string) => {
      const entry = runs.get(id);
      if (!entry) throw new Error(`Missing controllable run ${id}`);
      return entry;
    },
    stopCalls: () => stopCalls,
  };
};

const invocationContext = (signal?: AbortSignal): FabricInvocationContext => ({
  cwd: process.cwd(),
  signal,
  parentToolCallId: "wait-timeout-test",
  nestedToolCallId: "nested",
  extensionContext: { modelRegistry: { getAvailable: () => [], find: () => undefined } } as unknown as ExtensionContext,
  update() {},
  activity() {},
});

const setupProvider = (options: {
  agentsConfig?: Partial<FabricAgentConfig>;
  onBackgroundComplete?: (result: AgentRunResult) => void;
  onResultConsumed?: (id: string) => void;
  residency?: ResidencyClient;
} = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-wait-timeout-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const mesh = new MeshStore(path.join(root, "mesh"), 64 * 1024, 100);
  const manager = new AgentManager(
    process.cwd(),
    { ...DEFAULT_FABRIC_CONFIG.agents, sessionExport: false, ...options.agentsConfig },
    {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
      ...(options.onBackgroundComplete ? { onBackgroundComplete: options.onBackgroundComplete } : {}),
      ...(options.onResultConsumed ? { onResultConsumed: options.onResultConsumed } : {}),
    },
  );
  cleanups.push(() => manager.close());
  const identity: MeshIdentity = { id: "session:test", name: "main", kind: "main", sessionId: "test" };
  const mainAgent: FabricMainAgentTarget = {
    id: identity.id,
    local: true,
    matches: (id) => id === "main" || id === identity.id,
    info: () => ({
      id: identity.id, name: "Main", kind: "main", status: "idle", runner: "pi", transport: "host",
      cwd: process.cwd(), sessionId: "test", startedAt: 1, updatedAt: 1, pendingMessages: false, local: true,
    }),
    deliverAgent: (_request: FabricMainAgentDeliveryRequest) => ({
      queued: true, messageId: "msg-1", routed: "main",
    }),
  };
  const actors = new ActorManager("test", identity, mesh, { ...DEFAULT_FABRIC_CONFIG.mesh, actorPollMs: 50 }, manager, () => {}, {
    actorRoot: path.join(root, "actors"),
    persistent: true,
    mainAgent,
  });
  cleanups.push(() => actors.close());
  const globalActors = new GlobalActorRegistry(root, 64 * 1024);
  const participants: FabricParticipantSource = {
    self: () => ({
      format: 1, id: identity.id, kind: "root", rootId: identity.id, ownerHostId: "host",
      ownerIdentityId: identity.id, name: "Main", status: "idle", runner: "pi", transport: "host",
      capabilities: ["steer", "followUp"], startedAt: 1, updatedAt: 1, controlProtocol: "v1",
      residency: "session", local: true, stale: false,
    }),
    list: () => [],
    get: () => undefined,
    peers: () => [],
    refresh: async () => {},
    scheduleRefresh: () => {},
  };
  const lifecycle = new LifecycleBroker(mesh, identity, participants, { enabled: false, pollMs: 50, maxReadEvents: 50 }, async () => {});
  const provider = new AgentsProvider(
    manager,
    actors,
    globalActors,
    mainAgent,
    participants,
    undefined,
    lifecycle,
    undefined,
    options.residency,
    undefined,
    () => DEFAULT_FABRIC_CONFIG.models,
  );
  return { root, mesh, manager, provider, identity, mainAgent, participants };
};

const settledNow = async <T>(promise: Promise<T>): Promise<T | "still-pending"> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  return Promise.race([promise, Promise.resolve("still-pending" as const)]);
};

describe("agents.wait observation-only timeoutMs", () => {
  it("returns a live snapshot with timedOut: true without stopping the child, and a later wait observes completion", async () => {
    vi.useFakeTimers();
    const runner = registerControllableRunner("wait-timeout-live");
    const completed = vi.fn<(result: AgentRunResult) => void>();
    const consumed = vi.fn<(id: string) => void>();
    const { provider, manager } = setupProvider({
      onBackgroundComplete: completed,
      onResultConsumed: consumed,
    });

    const handle = await provider.invoke("spawn", {
      task: "long task",
      runner: runner.runnerId,
    }, invocationContext()) as { id: string; status: string };
    expect(handle.status).toBe("running");

    runner.run(handle.id).reporter.progress({ currentTool: "read", turns: 1, toolCalls: 2 });

    const bounded = provider.invoke("wait", { id: handle.id, timeoutMs: 500 }, invocationContext()) as Promise<AgentWaitResult>;
    await vi.advanceTimersByTimeAsync(500);
    const snapshot = await settledNow(bounded);

    expect(snapshot).toMatchObject({
      id: handle.id,
      status: "running",
      currentTool: "read",
      turns: 1,
      toolCalls: 2,
      timedOut: true,
    });
    expect(runner.stopCalls()).toBe(0);
    expect(manager.status(handle.id)).toMatchObject({ id: handle.id, status: "running" });
    expect(consumed).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();

    // A subsequent unbounded wait still observes the running child's final completion.
    const finalWait = provider.invoke("wait", { id: handle.id }, invocationContext()) as Promise<AgentWaitResult>;
    runner.run(handle.id).reporter.finish({ status: "completed", output: "finished after check-in" });
    await vi.advanceTimersByTimeAsync(AGENT_STATUS_POLL_INTERVAL_MS);
    const result = await finalWait;

    expect(result).toMatchObject({
      id: handle.id,
      status: "completed",
      text: "finished after check-in",
    });
    expect("timedOut" in result).toBe(false);
    expect(consumed).toHaveBeenCalledWith(handle.id);
    expect(completed).not.toHaveBeenCalled();
  });

  it("supports the same timeoutMs semantics through the agents.join alias", async () => {
    vi.useFakeTimers();
    const runner = registerControllableRunner("wait-timeout-join");
    const { provider } = setupProvider();

    const handle = await provider.invoke("spawn", {
      task: "join task",
      runner: runner.runnerId,
    }, invocationContext()) as { id: string };

    const first = provider.invoke("join", { id: handle.id, timeoutMs: 250 }, invocationContext()) as Promise<AgentWaitResult>;
    await vi.advanceTimersByTimeAsync(250);
    expect(await settledNow(first)).toMatchObject({ id: handle.id, status: "running", timedOut: true });
    expect(runner.stopCalls()).toBe(0);

    const second = provider.invoke("join", { id: handle.id, timeoutMs: 5_000 }, invocationContext()) as Promise<AgentWaitResult>;
    runner.run(handle.id).reporter.finish({ status: "completed", output: "joined cleanly" });
    await vi.advanceTimersByTimeAsync(AGENT_STATUS_POLL_INTERVAL_MS);
    const done = await second;
    expect(done).toMatchObject({ id: handle.id, status: "completed", text: "joined cleanly" });
    expect("timedOut" in done).toBe(false);
  });

  it("returns normally without timedOut when settling before timeoutMs or when already settled", async () => {
    vi.useFakeTimers();
    const runner = registerControllableRunner("wait-timeout-fast");
    const completed = vi.fn<(result: AgentRunResult) => void>();
    const consumed = vi.fn<(id: string) => void>();
    const { provider } = setupProvider({
      agentsConfig: { timeoutMs: 1_000 },
      onBackgroundComplete: completed,
      onResultConsumed: consumed,
    });

    const handle = await provider.invoke("spawn", {
      task: "fast task",
      runner: runner.runnerId,
    }, invocationContext()) as { id: string };

    const waiting = provider.invoke("wait", { id: handle.id, timeoutMs: 10_000 }, invocationContext()) as Promise<AgentWaitResult>;
    await vi.advanceTimersByTimeAsync(100);
    runner.run(handle.id).reporter.finish({ status: "completed", output: "done early" });
    await vi.advanceTimersByTimeAsync(AGENT_STATUS_POLL_INTERVAL_MS);
    const settled = await waiting;

    expect(settled).toMatchObject({ id: handle.id, status: "completed", text: "done early" });
    expect("timedOut" in settled).toBe(false);
    expect(completed).not.toHaveBeenCalled();
    expect(consumed).toHaveBeenCalledWith(handle.id);

    // Waiting again with a tiny timeoutMs on an already-settled run returns immediately without timedOut.
    const repeat = await provider.invoke("wait", { id: handle.id, timeoutMs: 1 }, invocationContext()) as AgentWaitResult;
    expect(repeat).toMatchObject({ id: handle.id, status: "completed", text: "done early" });
    expect("timedOut" in repeat).toBe(false);

    // A child whose own run deadline expires settles as terminal status: "timed_out" without observation timedOut: true.
    const ownTimeoutHandle = await provider.invoke("spawn", {
      task: "self timeout",
      runner: runner.runnerId,
    }, invocationContext()) as { id: string };
    const ownWait = provider.invoke("wait", { id: ownTimeoutHandle.id, timeoutMs: 10_000 }, invocationContext()) as Promise<AgentWaitResult>;
    await vi.advanceTimersByTimeAsync(2_000);
    const ownResult = await ownWait;
    expect(ownResult).toMatchObject({ id: ownTimeoutHandle.id, status: "timed_out" });
    expect("timedOut" in ownResult).toBe(false);
  });

  it("preserves detached background completion notification after a timed-out wait", async () => {
    vi.useFakeTimers();
    const runner = registerControllableRunner("wait-timeout-notify");
    const completed = vi.fn<(result: AgentRunResult) => void>();
    const consumed = vi.fn<(id: string) => void>();
    const { provider } = setupProvider({
      onBackgroundComplete: completed,
      onResultConsumed: consumed,
    });

    const handle = await provider.invoke("spawn", {
      task: "background task",
      runner: runner.runnerId,
    }, invocationContext()) as { id: string };

    const check = provider.invoke("wait", { id: handle.id, timeoutMs: 100 }, invocationContext()) as Promise<AgentWaitResult>;
    await vi.advanceTimersByTimeAsync(100);
    expect(await settledNow(check)).toMatchObject({ id: handle.id, status: "running", timedOut: true });
    expect(consumed).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();

    // Child finishes later with no active waiter: detached notification still fires.
    runner.run(handle.id).reporter.finish({ status: "completed", output: "arrived in background" });
    await vi.advanceTimersByTimeAsync(AGENT_STATUS_POLL_INTERVAL_MS);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed.mock.calls[0]![0]).toMatchObject({ id: handle.id, text: "arrived in background" });
  });

  it("bounds waiting on a queued spawn without cancelling it and handles missing usage", async () => {
    vi.useFakeTimers();
    const runner = registerControllableRunner("wait-timeout-queued");
    const { provider, manager } = setupProvider({ agentsConfig: { maxConcurrent: 1 } });

    const first = await provider.invoke("spawn", {
      task: "occupy slot",
      runner: runner.runnerId,
    }, invocationContext()) as { id: string };
    const queued = await provider.invoke("spawn", {
      task: "queued work",
      runner: runner.runnerId,
      queue: true,
    }, invocationContext()) as { id: string; status: string };
    expect(queued.status).toBe("queued");

    const waitQueued = provider.invoke("wait", { id: queued.id, timeoutMs: 200 }, invocationContext()) as Promise<AgentWaitResult>;
    await vi.advanceTimersByTimeAsync(200);
    const snapshot = await settledNow(waitQueued);
    expect(snapshot).toMatchObject({ id: queued.id, status: "queued", timedOut: true });
    expect(manager.status(queued.id)).toMatchObject({ id: queued.id, status: "queued" });

    // Free the slot: the queued run launches and completes normally.
    const untilRunning = new Promise<void>((resolve) => {
      const unsubscribe = manager.subscribeUi(() => {
        if (manager.status(queued.id).status === "running") {
          unsubscribe();
          resolve();
        }
      });
    });
    runner.run(first.id).reporter.finish({ status: "completed", output: "first done" });
    await vi.advanceTimersByTimeAsync(AGENT_STATUS_POLL_INTERVAL_MS);
    await untilRunning;
    runner.run(queued.id).reporter.finish({ status: "completed", output: "queued done" });
    await vi.advanceTimersByTimeAsync(AGENT_STATUS_POLL_INTERVAL_MS);

    const result = await provider.invoke("wait", { id: queued.id }, invocationContext()) as AgentWaitResult;
    expect(result).toMatchObject({ id: queued.id, status: "completed", text: "queued done" });
    expect("timedOut" in result).toBe(false);
  });

  it("cancels only the observer when AbortSignal aborts without stopping the child", async () => {
    vi.useFakeTimers();
    const runner = registerControllableRunner("wait-timeout-abort");
    const completed = vi.fn<(result: AgentRunResult) => void>();
    const { provider, manager } = setupProvider({ onBackgroundComplete: completed });

    const handle = await provider.invoke("spawn", {
      task: "abort test",
      runner: runner.runnerId,
    }, invocationContext()) as { id: string };

    const controller = new AbortController();
    const waiting = provider.invoke("wait", { id: handle.id, timeoutMs: 10_000 }, invocationContext(controller.signal));
    const outcome = waiting.then(
      (value) => ({ resolved: value }),
      (error: unknown) => ({ rejected: error instanceof Error ? error.message : String(error) }),
    );
    await Promise.resolve();
    controller.abort(new Error("caller aborted wait"));
    expect(await settledNow(outcome)).toEqual({ rejected: "caller aborted wait" });

    expect(runner.stopCalls()).toBe(0);
    expect(manager.status(handle.id)).toMatchObject({ id: handle.id, status: "running" });

    runner.run(handle.id).reporter.finish({ status: "completed", output: "survived abort" });
    await vi.advanceTimersByTimeAsync(AGENT_STATUS_POLL_INTERVAL_MS);
    expect(completed).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid timeoutMs values in schemas, provider invoke, and AgentManager.wait", async () => {
    const runner = registerControllableRunner("wait-timeout-invalid");
    const { provider, manager } = setupProvider();
    const handle = await provider.invoke("spawn", {
      task: "validation task",
      runner: runner.runnerId,
    }, invocationContext()) as { id: string };

    const waitDescriptor = AGENTS_ACTION_DESCRIPTORS.find((d) => d.name === "wait")!;
    const joinDescriptor = AGENTS_ACTION_DESCRIPTORS.find((d) => d.name === "join")!;
    expect(joinDescriptor.inputSchema).toEqual(waitDescriptor.inputSchema);
    expect(waitDescriptor.inputSchema).toMatchObject({
      properties: {
        id: { type: "string" },
        timeoutMs: { type: "integer", minimum: 1, maximum: MAX_AGENT_TIMEOUT_MS },
      },
      required: ["id"],
      additionalProperties: false,
    });

    const invalidValues: unknown[] = [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_AGENT_TIMEOUT_MS + 1,
      "5000",
      true,
      null,
    ];
    for (const bad of invalidValues) {
      expect(
        validationMessage(waitDescriptor.inputSchema as Record<string, unknown>, { id: handle.id, timeoutMs: bad }),
        `schema should reject ${String(bad)}`,
      ).toBeDefined();
      await expect(
        provider.invoke("wait", { id: handle.id, timeoutMs: bad }, invocationContext()),
      ).rejects.toThrow(/Invalid agents\.wait timeoutMs/);
      await expect(
        provider.invoke("join", { id: handle.id, timeoutMs: bad }, invocationContext()),
      ).rejects.toThrow(/Invalid agents\.wait timeoutMs/);
      await expect(
        manager.wait(handle.id, { timeoutMs: bad as number }),
      ).rejects.toThrow(/Invalid agents\.wait timeoutMs/);
    }

    runner.run(handle.id).reporter.finish({ status: "completed", output: "done" });
    await manager.wait(handle.id);
  });

  it("types optional timeoutMs and timedOut narrowing in guest TypeScript declarations", () => {
    const declarations = guestTypeDeclarations(true);
    const valid = typeCheckFabricCode(
      `const a = await agents.wait({ id: "run-1" });
       const aText: string = a.text;
       const b = await agents.wait({ id: "run-1", timeoutMs: 5000 });
       if (b.timedOut) return { timedOut: b.timedOut, status: b.status };
       const bText: string = b.text;
       const c = await agents.join({ id: "run-1", timeoutMs: 2500 });
       return { aText, bText, cTimedOut: c.timedOut ?? false };`,
      declarations,
      true,
    );
    expect(valid.errors).toEqual([]);

    const wrongType = typeCheckFabricCode(
      'await agents.wait({ id: "run-1", timeoutMs: "5000" }); return null;',
      declarations,
      true,
    );
    expect(wrongType.errors.length).toBeGreaterThan(0);
  });

  it("bounds durable waits on both own and cross-session project agents without acknowledging them", async () => {
    vi.useFakeTimers();
    const state = setupProvider();
    const meshRoot = path.join(state.root, "mesh");
    const ownResidencyRoot = residentRoot(meshRoot, state.identity.id);
    const otherRootId = "session:other";
    const otherResidencyRoot = residentRoot(meshRoot, otherRootId);

    const seedDurable = (residencyDir: string, rootId: string, id: string) => {
      const runDirectory = path.join(residencyDir, "runs", id);
      fs.mkdirSync(runDirectory, { recursive: true });
      fs.mkdirSync(path.join(residencyDir, "agents"), { recursive: true });
      fs.writeFileSync(path.join(residencyDir, "owner.json"), JSON.stringify({
        format: RESIDENT_HOST_FORMAT,
        hostId: residentHostId(rootId),
        rootId,
        pid: process.pid,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      }));
      const liveRecord = {
        id,
        name: `durable-${rootId}`,
        status: "running",
        task: "durable work",
        runner: "pi",
        transport: "process",
        cwd: process.cwd(),
        startedAt: 1,
        updatedAt: 2,
        turns: 1,
        toolCalls: 1,
        text: "in progress",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
      };
      const statusFile = path.join(runDirectory, "status.json");
      const metaFile = path.join(residencyDir, "agents", `${id}.json`);
      fs.writeFileSync(statusFile, JSON.stringify(liveRecord));
      fs.writeFileSync(metaFile, JSON.stringify({
        format: RESIDENT_HOST_FORMAT,
        rootId,
        id,
        runDirectory,
        handle: liveRecord,
        createdAt: 1,
        updatedAt: 2,
      }));
      return { statusFile, metaFile, liveRecord };
    };

    const ownId = "a".repeat(32);
    const otherId = "b".repeat(32);
    const ownSeed = seedDurable(ownResidencyRoot, state.identity.id, ownId);
    const otherSeed = seedDurable(otherResidencyRoot, otherRootId, otherId);

    const residency = new ResidencyClient({
      config: {
        format: RESIDENT_HOST_FORMAT,
        rootId: state.identity.id,
        sessionId: "test",
        cwd: process.cwd(),
        projectRoot: process.cwd(),
        meshRoot,
        actorRoot: path.join(state.root, "actors"),
        residencyRoot: ownResidencyRoot,
        fullCodeMode: true,
        agents: DEFAULT_FABRIC_CONFIG.agents,
        mesh: DEFAULT_FABRIC_CONFIG.mesh,
        retention: DEFAULT_FABRIC_CONFIG.retention,
        workerPath: path.resolve("tests/fixtures/fake-worker.mjs"),
        fabricExtensionPath: path.resolve("dist/index.js"),
        piBinary: "pi",
        claudeBinary: "claude",
        vedaBinary: "veda",
      },
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      callerScope: () => undefined,
    });
    cleanups.push(() => residency.close());

    const actors2 = new ActorManager("test", state.identity, state.mesh, DEFAULT_FABRIC_CONFIG.mesh, state.manager, () => {}, {
      actorRoot: path.join(state.root, "actors2"),
      persistent: false,
      mainAgent: state.mainAgent,
    });
    cleanups.push(() => actors2.close());

    const provider = new AgentsProvider(
      state.manager,
      actors2,
      new GlobalActorRegistry(state.root, 64 * 1024),
      state.mainAgent,
      state.participants,
      undefined,
      new LifecycleBroker(state.mesh, state.identity, state.participants, { enabled: false, pollMs: 50, maxReadEvents: 50 }, async () => {}),
      undefined,
      residency,
      undefined,
      () => DEFAULT_FABRIC_CONFIG.models,
    );

    const ownTimeout = provider.invoke("wait", { id: ownId, timeoutMs: 250 }, invocationContext()) as Promise<AgentWaitResult>;
    await vi.advanceTimersByTimeAsync(250);
    expect(await settledNow(ownTimeout)).toMatchObject({ id: ownId, status: "running", residency: "durable", timedOut: true });
    expect(JSON.parse(fs.readFileSync(ownSeed.metaFile, "utf8")).completionConsumedAt).toBeUndefined();

    const otherTimeout = provider.invoke("wait", { id: otherId, timeoutMs: 250 }, invocationContext()) as Promise<AgentWaitResult>;
    await vi.advanceTimersByTimeAsync(250);
    expect(await settledNow(otherTimeout)).toMatchObject({ id: otherId, status: "running", residency: "durable", timedOut: true });

    // Once settled on disk, bounded wait returns the terminal result without timedOut and acknowledges own runs.
    fs.writeFileSync(ownSeed.statusFile, JSON.stringify({ ...ownSeed.liveRecord, status: "completed", text: "own done", finishedAt: 3 }));
    fs.writeFileSync(otherSeed.statusFile, JSON.stringify({ ...otherSeed.liveRecord, status: "completed", text: "other done", finishedAt: 3 }));

    const ownDone = await provider.invoke("wait", { id: ownId, timeoutMs: 5_000 }, invocationContext()) as AgentWaitResult;
    expect(ownDone).toMatchObject({ id: ownId, status: "completed", residency: "durable", text: "own done" });
    expect("timedOut" in ownDone).toBe(false);
    expect(JSON.parse(fs.readFileSync(ownSeed.metaFile, "utf8")).completionConsumedAt).toBeTypeOf("number");

    const otherDone = await provider.invoke("wait", { id: otherId, timeoutMs: 5_000 }, invocationContext()) as AgentWaitResult;
    expect(otherDone).toMatchObject({ id: otherId, status: "completed", residency: "durable", text: "other done" });
    expect("timedOut" in otherDone).toBe(false);
  });

  it("keeps hosted AgentService wait/join schemas and descriptions free of timeoutMs", () => {
    const descriptors = agentServiceDescriptors({
      steer: true,
      followUp: true,
      compact: true,
      resume: true,
      topology: true,
    });
    const wait = descriptors.find((entry) => entry.name === "wait")!;
    const join = descriptors.find((entry) => entry.name === "join")!;
    expect(wait).toBeDefined();
    expect(join).toBeDefined();
    expect(join.description).toContain("Alias for agents.wait");
    expect(join.inputSchema).toEqual(wait.inputSchema);
    expect(wait.inputSchema).not.toHaveProperty("properties.timeoutMs");
    expect(wait.description).not.toMatch(/timeoutMs/i);
    expect(join.description).not.toMatch(/timeoutMs/i);
    expect(() => agentServiceArgs("wait", { id: "child-1", timeoutMs: 500 })).toThrow(/Invalid hosted agents\.wait/);
    expect(() => agentServiceArgs("join", { id: "child-1", timeoutMs: 500 })).toThrow(/Invalid hosted agents\.join/);
  });

  it("never reports a terminal status alongside timedOut: true if status.json is terminal before settlement", async () => {
    vi.useFakeTimers();
    const runner = registerControllableRunner("wait-timeout-presettle");
    const { provider, manager } = setupProvider();

    const handle = await provider.invoke("spawn", {
      task: "pre-settle race",
      runner: runner.runnerId,
    }, invocationContext()) as { id: string };

    // Simulate a terminal status.json written on disk before AgentManager's poll
    // settles the run (for example during a retry, worktree capture, or fast exit).
    const statusFile = path.join(manager.runDirectory(handle.id)!, "status.json");
    const existing = JSON.parse(fs.readFileSync(statusFile, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(statusFile, JSON.stringify({
      ...existing,
      status: "stopped",
      finishedAt: 123,
      error: "transient worker stop",
      outcome: "indeterminate",
    }));

    // Time out before the 250ms AgentManager status poll runs.
    const bounded = provider.invoke("wait", { id: handle.id, timeoutMs: 100 }, invocationContext()) as Promise<AgentWaitResult>;
    await vi.advanceTimersByTimeAsync(100);
    const snapshot = await settledNow(bounded);

    expect(snapshot).toMatchObject({ id: handle.id, status: "running", timedOut: true });
    expect(snapshot).not.toBe("still-pending");
    if (snapshot !== "still-pending") {
      expect("finishedAt" in snapshot).toBe(false);
      expect("error" in snapshot).toBe(false);
      expect("outcome" in snapshot).toBe(false);
    }

    // Restore live status and settle cleanly to confirm normal completion afterwards.
    runner.run(handle.id).reporter.finish({ status: "completed", output: "settled cleanly" });
    await vi.advanceTimersByTimeAsync(AGENT_STATUS_POLL_INTERVAL_MS);
    const finalResult = await provider.invoke("wait", { id: handle.id }, invocationContext()) as AgentWaitResult;
    expect(finalResult).toMatchObject({ id: handle.id, status: "completed", text: "settled cleanly" });
    expect("timedOut" in finalResult).toBe(false);
  });

  it("normalizes recoverable durable worker stops and avoids double-read terminal timeout races in waitProjectAgent", async () => {
    vi.useFakeTimers();
    const state = setupProvider();
    const meshRoot = path.join(state.root, "mesh");
    const ownResidencyRoot = residentRoot(meshRoot, state.identity.id);
    const otherRootId = "session:other-race";
    const otherResidencyRoot = residentRoot(meshRoot, otherRootId);

    const writeOwner = (dir: string, rootId: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({
        format: RESIDENT_HOST_FORMAT,
        hostId: residentHostId(rootId),
        rootId,
        pid: process.pid,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      }));
    };

    // 1. Recoverable pi-durable run whose worker wrote stopped while worker-recovery.json is still present.
    const recoveryId = "c".repeat(32);
    const recoveryRunDir = path.join(ownResidencyRoot, "runs", recoveryId);
    fs.mkdirSync(recoveryRunDir, { recursive: true });
    fs.mkdirSync(path.join(ownResidencyRoot, "agents"), { recursive: true });
    writeOwner(ownResidencyRoot, state.identity.id);
    const recoveryRecord = {
      id: recoveryId,
      name: "recoverable-worker",
      status: "stopped",
      task: "recoverable work",
      runner: "pi-durable",
      transport: "process",
      cwd: process.cwd(),
      startedAt: 1,
      updatedAt: 2,
      finishedAt: 10,
      error: "worker exited before host recovery",
      outcome: "indeterminate",
      turns: 1,
      toolCalls: 1,
      text: "partial",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 },
    };
    fs.writeFileSync(path.join(recoveryRunDir, "status.json"), JSON.stringify(recoveryRecord));
    fs.writeFileSync(path.join(recoveryRunDir, WORKER_RECOVERY_FILE), JSON.stringify({ format: 1, id: recoveryId }));
    fs.writeFileSync(path.join(ownResidencyRoot, "agents", `${recoveryId}.json`), JSON.stringify({
      format: RESIDENT_HOST_FORMAT,
      rootId: state.identity.id,
      id: recoveryId,
      runDirectory: recoveryRunDir,
      handle: { ...recoveryRecord, status: "running" },
      createdAt: 1,
      updatedAt: 2,
    }));

    // 2. Cross-session durable run that transitions to completed right after status is checked at deadline.
    const projectId = "d".repeat(32);
    const projectRunDir = path.join(otherResidencyRoot, "runs", projectId);
    fs.mkdirSync(projectRunDir, { recursive: true });
    fs.mkdirSync(path.join(otherResidencyRoot, "agents"), { recursive: true });
    writeOwner(otherResidencyRoot, otherRootId);
    const projectStatusFile = path.join(projectRunDir, "status.json");
    const projectOwnerFile = path.join(otherResidencyRoot, "owner.json");
    const projectRecord = {
      id: projectId,
      name: "project-race",
      status: "running",
      task: "cross-session work",
      runner: "pi",
      transport: "process",
      cwd: process.cwd(),
      startedAt: 1,
      updatedAt: 2,
      turns: 1,
      toolCalls: 1,
      text: "running",
      usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0 },
    };
    fs.writeFileSync(projectStatusFile, JSON.stringify(projectRecord));
    fs.writeFileSync(path.join(otherResidencyRoot, "agents", `${projectId}.json`), JSON.stringify({
      format: RESIDENT_HOST_FORMAT,
      rootId: otherRootId,
      id: projectId,
      runDirectory: projectRunDir,
      handle: projectRecord,
      createdAt: 1,
      updatedAt: 2,
    }));

    const residency = new ResidencyClient({
      config: {
        format: RESIDENT_HOST_FORMAT,
        rootId: state.identity.id,
        sessionId: "test",
        cwd: process.cwd(),
        projectRoot: process.cwd(),
        meshRoot,
        actorRoot: path.join(state.root, "actors"),
        residencyRoot: ownResidencyRoot,
        fullCodeMode: true,
        agents: DEFAULT_FABRIC_CONFIG.agents,
        mesh: DEFAULT_FABRIC_CONFIG.mesh,
        retention: DEFAULT_FABRIC_CONFIG.retention,
        workerPath: path.resolve("tests/fixtures/fake-worker.mjs"),
        fabricExtensionPath: path.resolve("dist/index.js"),
        piBinary: "pi",
        claudeBinary: "claude",
        vedaBinary: "veda",
      },
      mesh: state.mesh,
      participants: state.participants,
      mainAgent: state.mainAgent,
      callerScope: () => undefined,
    });
    cleanups.push(() => residency.close());

    const recoveryWait = residency.waitAgent(recoveryId, undefined, 150);
    await vi.advanceTimersByTimeAsync(150);
    const recoverySnapshot = await settledNow(recoveryWait);
    expect(recoverySnapshot).toMatchObject({
      id: recoveryId,
      status: "running",
      residency: "durable",
      timedOut: true,
    });
    if (recoverySnapshot !== "still-pending") {
      expect("finishedAt" in recoverySnapshot).toBe(false);
      expect("error" in recoverySnapshot).toBe(false);
      expect("outcome" in recoverySnapshot).toBe(false);
    }

    // Flip projectStatusFile to completed during the deadline iteration's owner.json
    // liveness check: waitProjectAgent must reuse the iteration's already-checked
    // live snapshot rather than re-reading a terminal record with timedOut: true.
    const realReadFileSync = fs.readFileSync;
    const deadlineAt = Date.now() + 150;
    let flipped = false;
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (!flipped && file === projectOwnerFile && Date.now() >= deadlineAt) {
        flipped = true;
        fs.writeFileSync(projectStatusFile, JSON.stringify({
          ...projectRecord,
          status: "completed",
          text: "settled concurrently",
          finishedAt: Date.now(),
        }));
      }
      return (realReadFileSync as (...args: unknown[]) => unknown).call(fs, file, ...rest);
    }) as typeof fs.readFileSync);

    try {
      const projectWait = residency.waitProjectAgent(projectId, undefined, 150);
      await vi.advanceTimersByTimeAsync(150);
      const projectSnapshot = await settledNow(projectWait);
      expect(flipped).toBe(true);
      expect(projectSnapshot).toMatchObject({
        id: projectId,
        status: "running",
        text: "running",
        residency: "durable",
        timedOut: true,
      });
      if (projectSnapshot !== "still-pending") {
        expect("finishedAt" in projectSnapshot).toBe(false);
      }
    } finally {
      readSpy.mockRestore();
    }
  });
});

describe("agents.timeoutMs default documentation parity", () => {
  const defaultHours = DEFAULT_FABRIC_CONFIG.agents.timeoutMs / 3_600_000;
  const expectedDefaultPhrase = `${defaultHours} hours by default`;

  it("describes the actual DEFAULT_FABRIC_CONFIG.agents.timeoutMs in agent launch schemas", () => {
    expect(Number.isInteger(defaultHours)).toBe(true);
    expect(DEFAULT_FABRIC_CONFIG.agents.timeoutMs).toBe(24 * 3_600_000);

    for (const actionName of ["run", "spawn", "handoff", "create"]) {
      const descriptor = AGENTS_ACTION_DESCRIPTORS.find((entry) => entry.name === actionName);
      expect(descriptor, `missing descriptor ${actionName}`).toBeDefined();
      const timeoutSchema = (
        descriptor!.inputSchema as { properties?: Record<string, { description?: string }> }
      ).properties?.timeoutMs;
      expect(timeoutSchema?.description, `${actionName}.timeoutMs description`).toContain(expectedDefaultPhrase);
      expect(timeoutSchema?.description, `${actionName}.timeoutMs stale wording`).not.toMatch(/60 minutes/i);
    }
  });

  it("keeps TypeScript skills, Python skills, and configuration docs aligned with DEFAULT_FABRIC_CONFIG.agents.timeoutMs", () => {
    const docPaths = [
      "skillsets/typescript/fabric-exec/SKILL.md",
      "skillsets/typescript/fabric-exec/references/agents.md",
      "skillsets/python/fabric-exec/SKILL.md",
      "skillsets/python/fabric-exec/references/agents.md",
      "docs/configuration.md",
    ];
    for (const relative of docPaths) {
      const content = fs.readFileSync(relative, "utf8");
      expect(content, `${relative} should match DEFAULT_FABRIC_CONFIG.agents.timeoutMs`).toContain(expectedDefaultPhrase);
      expect(content, `${relative} should not state stale 60 minutes default`).not.toMatch(/agents\.timeoutMs[^.\n]*60 minutes/i);
    }
  });

  it("rejects explicit null timeoutMs and timeout_ms through prepareArguments for wait and join", () => {
    const { provider } = setupProvider();
    for (const action of ["wait", "join"] as const) {
      expect(() => provider.prepareArguments(action, { id: "run-1", timeoutMs: null })).toThrow(
        /Invalid agents\.wait timeoutMs/,
      );
      expect(() => provider.prepareArguments(action, { id: "run-1", timeout_ms: null })).toThrow(
        /Invalid agents\.wait timeoutMs/,
      );
      expect(provider.prepareArguments(action, { id: "run-1" })).toEqual({ id: "run-1" });
      expect(provider.prepareArguments(action, { id: "run-1", timeoutMs: 250 })).toEqual({
        id: "run-1",
        timeoutMs: 250,
      });
    }
  });
});
