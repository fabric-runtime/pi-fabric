import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Type } from "typebox";
import { toTla } from "gdp-wired/tla";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { defineExtension, MemoryStorage } from "@earendil-works/pi-durable";
import { approvalChart, daemonKernels, idleChart, uiPromptChart } from "../proofs/daemon.js";
import { AgentManager } from "../src/agents/manager.js";
import { registerAgentRunner } from "../src/agents/runner-registry.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import {
  FabricDaemonClient,
  FabricDaemonServer,
  setSharedDaemonRunnerFactory,
} from "../src/daemon.js";
import {
  decideDaemonAuth,
  decideDaemonShardRoute,
  decideSharedDaemonEligibility,
  stepDaemonApproval,
  stepDaemonIdle,
  stepDaemonUiPrompt,
  type VerifiedIdleState,
} from "../src/verified/daemon.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Verified daemon policy kernels (src/verified/daemon.ts)", () => {
  it("enforces launchWrapper non-bypass, external runner dominance, and mode precedence", () => {
    const base = {
      configuredMode: "auto" as const,
      envOverride: "none" as const,
      runnerIsDurable: true,
      transportEligible: true,
      hasLaunchWrapper: false,
      hasCustomWorkerPath: false,
      hasExternalRunner: false,
      durableWorkerRecovery: false,
      durableWorkerSession: false,
      hasChildSkills: false,
      hasSessionPins: false,
      extensionsEnabled: true,
      hasThirdPartyExtensions: false,
      autoStart: true,
      liveOwnerPresent: false,
    };

    expect(decideSharedDaemonEligibility(base)).toEqual({ effectiveMode: "auto", useSharedDaemon: true });

    // launchWrapper MUST NEVER be bypassed — even in mode: "always" + envOverride: "always"!
    expect(
      decideSharedDaemonEligibility({
        ...base,
        configuredMode: "always",
        envOverride: "always",
        hasLaunchWrapper: true,
      }),
    ).toEqual({ effectiveMode: "always", useSharedDaemon: false });

    // External runner registered via registerAgentRunner MUST ALWAYS take precedence!
    expect(
      decideSharedDaemonEligibility({
        ...base,
        configuredMode: "always",
        hasExternalRunner: true,
      }),
    ).toEqual({ effectiveMode: "always", useSharedDaemon: false });

    // Env override wins over configured mode.
    expect(
      decideSharedDaemonEligibility({
        ...base,
        configuredMode: "always",
        envOverride: "off",
      }),
    ).toEqual({ effectiveMode: "off", useSharedDaemon: false });

    // Auto mode without autoStart requires a live daemon owner.
    expect(decideSharedDaemonEligibility({ ...base, autoStart: false, liveOwnerPresent: false }).useSharedDaemon).toBe(false);
    expect(decideSharedDaemonEligibility({ ...base, autoStart: false, liveOwnerPresent: true }).useSharedDaemon).toBe(true);
  });

  it("enforces shard routing bounds, softLimit pressure, and fails closed on invalid inputs", () => {
    // Under softLimit: reuse least-loaded open shard.
    expect(
      decideDaemonShardRoute({
        maxShards: 8,
        openShards: 1,
        softLimit: 250,
        leastLoadedShard: 0,
        leastLoadedCount: 10,
      }),
    ).toEqual({ valid: true, selectedShard: 0, openNewShard: false });

    // At softLimit with room under maxShards: open next shard.
    expect(
      decideDaemonShardRoute({
        maxShards: 8,
        openShards: 1,
        softLimit: 250,
        leastLoadedShard: 0,
        leastLoadedCount: 250,
      }),
    ).toEqual({ valid: true, selectedShard: 1, openNewShard: true });

    // At maxShards: never exceed maxShards, reuse least loaded.
    expect(
      decideDaemonShardRoute({
        maxShards: 8,
        openShards: 8,
        softLimit: 250,
        leastLoadedShard: 3,
        leastLoadedCount: 500,
      }),
    ).toEqual({ valid: true, selectedShard: 3, openNewShard: false });

    // Explicit out-of-range or negative shard fails closed.
    expect(
      decideDaemonShardRoute({
        maxShards: 4,
        openShards: 1,
        softLimit: 10,
        requestedShard: 4,
        leastLoadedShard: 0,
        leastLoadedCount: 0,
      }).valid,
    ).toBe(false);
    expect(
      decideDaemonShardRoute({
        maxShards: 4,
        openShards: 1,
        softLimit: 10,
        requestedShard: -1,
        leastLoadedShard: 0,
        leastLoadedCount: 0,
      }).valid,
    ).toBe(false);
    expect(
      decideDaemonShardRoute({
        maxShards: 0,
        openShards: 0,
        softLimit: 10,
        leastLoadedShard: 0,
        leastLoadedCount: 0,
      }).valid,
    ).toBe(false);
  });

  it("enforces IPC auth handshake and closing refusals", () => {
    expect(
      decideDaemonAuth({ authenticated: false, isHello: false, protocolMatches: true, tokenMatches: true, closing: false }),
    ).toEqual({ allowed: false, nextAuthenticated: false, closeConnection: false });

    expect(
      decideDaemonAuth({ authenticated: false, isHello: true, protocolMatches: true, tokenMatches: false, closing: false }),
    ).toEqual({ allowed: false, nextAuthenticated: false, closeConnection: true });

    expect(
      decideDaemonAuth({ authenticated: false, isHello: true, protocolMatches: false, tokenMatches: true, closing: false }),
    ).toEqual({ allowed: false, nextAuthenticated: false, closeConnection: true });

    expect(
      decideDaemonAuth({ authenticated: false, isHello: true, protocolMatches: true, tokenMatches: true, closing: false }),
    ).toEqual({ allowed: true, nextAuthenticated: true, closeConnection: false });

    expect(
      decideDaemonAuth({ authenticated: true, isHello: false, protocolMatches: true, tokenMatches: true, closing: true }),
    ).toEqual({ allowed: false, nextAuthenticated: false, closeConnection: true });
  });

  it("enforces approval statechart dominance and terminal finality", () => {
    // writeDenied always blocks even if approvalMode is ask.
    expect(
      stepDaemonApproval("None", { type: "Request", writeDenied: true, requiresApproval: true, isNested: false }),
    ).toEqual({ phase: "Denied", action: "Block" });

    // Top-level mutating call parks; nested call passes through.
    expect(
      stepDaemonApproval("None", { type: "Request", writeDenied: false, requiresApproval: true, isNested: false }),
    ).toEqual({ phase: "Pending", action: "Park" });
    expect(
      stepDaemonApproval("None", { type: "Request", writeDenied: false, requiresApproval: true, isNested: true }),
    ).toEqual({ phase: "Approved", action: "Allow" });

    // Pending -> Denied / Expired are terminal and cannot be reopened by a late Approve!
    const denied = stepDaemonApproval("Pending", { type: "Deny" });
    expect(denied).toEqual({ phase: "Denied", action: "Block" });
    expect(stepDaemonApproval(denied.phase, { type: "Approve" })).toEqual({ phase: "Denied", action: "Noop" });

    const expired = stepDaemonApproval("Pending", { type: "Expire" });
    expect(expired).toEqual({ phase: "Expired", action: "Block" });
    expect(stepDaemonApproval(expired.phase, { type: "Approve" })).toEqual({ phase: "Expired", action: "Noop" });
  });

  it("enforces coordinator idle-exit lifecycle statechart invariants", () => {
    let state: VerifiedIdleState = { phase: "Running", clients: 0, activeRuns: 0, idleSince: 0 };

    // Client connect prevents idle arming or exit.
    let res = stepDaemonIdle(5_000, state, { type: "ClientConnect" });
    state = res.next;
    expect(state).toEqual({ phase: "Running", clients: 1, activeRuns: 0, idleSince: 0 });
    res = stepDaemonIdle(5_000, state, { type: "Tick", now: 100_000 });
    expect(res.shouldClose).toBe(false);
    expect(res.next.phase).toBe("Running");

    // Disconnect -> Tick arms idle -> Tick before deadline stays armed -> Tick at deadline closes.
    state = stepDaemonIdle(5_000, state, { type: "ClientDisconnect" }).next;
    expect(state.clients).toBe(0);
    // Extra disconnect never underflows.
    expect(stepDaemonIdle(5_000, state, { type: "ClientDisconnect" }).next.clients).toBe(0);

    res = stepDaemonIdle(5_000, state, { type: "Tick", now: 10_000 });
    state = res.next;
    expect(res.shouldClose).toBe(false);
    expect(state).toEqual({ phase: "IdleArmed", clients: 0, activeRuns: 0, idleSince: 10_000 });

    res = stepDaemonIdle(5_000, state, { type: "Tick", now: 14_999 });
    state = res.next;
    expect(res.shouldClose).toBe(false);
    expect(state.phase).toBe("IdleArmed");

    res = stepDaemonIdle(5_000, state, { type: "Tick", now: 15_000 });
    state = res.next;
    expect(res.shouldClose).toBe(true);
    expect(state.phase).toBe("Closing");

    // Closing is strictly final: new ClientConnect cannot reopen it.
    res = stepDaemonIdle(5_000, state, { type: "ClientConnect" });
    expect(res.next.phase).toBe("Closing");
    expect(res.shouldClose).toBe(false);

    // idleExitMs == 0 never auto-closes on Tick.
    const noExit = stepDaemonIdle(0, { phase: "Running", clients: 0, activeRuns: 0, idleSince: 0 }, { type: "Tick", now: 999_999 });
    expect(noExit.shouldClose).toBe(false);
    expect(noExit.next.phase).toBe("Running");
  });

  it("enforces interactive UI prompt statechart invariants (headless fail-closed, owner-only answer, disconnect abort, finality)", () => {
    // Headless conversation (no interactive watcher) NEVER parks!
    expect(stepDaemonUiPrompt("None", { type: "Request", hasInteractiveClient: false })).toEqual({
      phase: "Cancelled",
      action: "Abort",
    });

    // Interactive conversation dispatches to Pending.
    expect(stepDaemonUiPrompt("None", { type: "Request", hasInteractiveClient: true })).toEqual({
      phase: "Pending",
      action: "Dispatch",
    });

    // Mismatched client cannot hijack Answer or ClientDisconnect.
    expect(stepDaemonUiPrompt("Pending", { type: "Answer", clientMatches: false })).toEqual({
      phase: "Pending",
      action: "Noop",
    });
    expect(stepDaemonUiPrompt("Pending", { type: "ClientDisconnect", clientMatches: false })).toEqual({
      phase: "Pending",
      action: "Noop",
    });

    // Owner Answer resolves and terminal state rejects any further events.
    const resolved = stepDaemonUiPrompt("Pending", { type: "Answer", clientMatches: true });
    expect(resolved).toEqual({ phase: "Resolved", action: "Complete" });
    expect(stepDaemonUiPrompt(resolved.phase, { type: "Cancel" })).toEqual({ phase: "Resolved", action: "Noop" });
    expect(stepDaemonUiPrompt(resolved.phase, { type: "ClientDisconnect", clientMatches: true })).toEqual({
      phase: "Resolved",
      action: "Noop",
    });

    // Owner disconnect, Cancel, and Timeout all abort Pending to terminal Cancelled.
    const disc = stepDaemonUiPrompt("Pending", { type: "ClientDisconnect", clientMatches: true });
    expect(disc).toEqual({ phase: "Cancelled", action: "Abort" });
    expect(stepDaemonUiPrompt(disc.phase, { type: "Answer", clientMatches: true })).toEqual({
      phase: "Cancelled",
      action: "Noop",
    });
    expect(stepDaemonUiPrompt("Pending", { type: "Timeout" })).toEqual({ phase: "Cancelled", action: "Abort" });
    expect(stepDaemonUiPrompt("Pending", { type: "Cancel" })).toEqual({ phase: "Cancelled", action: "Abort" });
  });

  it("emits idiomatic TLA+ specs for all three daemon statecharts with gdp-wired@0.65.0 toTla", () => {
    const kernels = daemonKernels();
    const stepLawsOf = (id: string) => {
      const k = kernels.find((entry) => entry.id === id);
      return k && "stepLaws" in k ? (k.stepLaws ?? []) : [];
    };

    const approvalTla = toTla(approvalChart(), {
      module: "DaemonApprovalGate",
      enumStyle: "strings",
      guardActions: true,
      stepLaws: stepLawsOf("daemonApprovalStep"),
      stepLawMode: "auto",
    });
    expect(approvalTla.tla).toContain("MODULE DaemonApprovalGate");
    expect(approvalTla.tla).toContain('"Pending"');
    expect(approvalTla.tla).toContain('"Approved"');
    expect(approvalTla.tla).toContain('"Denied"');
    expect(approvalTla.actions).toEqual(expect.arrayContaining(["Request", "Approve", "Deny", "Expire"]));

    const idleTla = toTla(idleChart(), {
      module: "DaemonIdleLifecycle",
      params: { idleExitMs: 5 },
      enumStyle: "strings",
      guardActions: true,
      stepLaws: stepLawsOf("daemonIdleStep"),
      stepLawMode: "auto",
    });
    expect(idleTla.tla).toContain("MODULE DaemonIdleLifecycle");
    expect(idleTla.tla).toContain('"Running"');
    expect(idleTla.tla).toContain('"IdleArmed"');
    expect(idleTla.tla).toContain('"Closing"');
    expect(idleTla.tla).toContain("UNCHANGED <<");
    expect(idleTla.actions).toEqual(
      expect.arrayContaining(["ClientConnect", "ClientDisconnect", "RunStart", "RunEnd", "Tick", "Shutdown"]),
    );

    const uiPromptTla = toTla(uiPromptChart(), {
      module: "DaemonUiPromptGate",
      enumStyle: "strings",
      guardActions: true,
      stepLaws: stepLawsOf("daemonUiPromptStep"),
      stepLawMode: "auto",
    });
    expect(uiPromptTla.tla).toContain("MODULE DaemonUiPromptGate");
    expect(uiPromptTla.tla).toContain('"Pending"');
    expect(uiPromptTla.tla).toContain('"Resolved"');
    expect(uiPromptTla.tla).toContain('"Cancelled"');
    expect(uiPromptTla.actions).toEqual(
      expect.arrayContaining(["Request", "Answer", "Cancel", "ClientDisconnect", "Timeout"]),
    );
  });
});

describe("Pluggable pi-fabric/daemon embedder seams", () => {
  it("supports custom extensions, replaceCodingTools, custom providers, and custom storageFactory", async () => {
    const root = makeTempDir("pf-embed-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });

    let storageCalls = 0;
    const customAnchorRead = defineExtension({
      name: "embedder-anchor-read",
      tools: [
        {
          name: "read",
          description: "Anchor-aware custom read override",
          parameters: Type.Object({ path: Type.String() }),
          replay: "safe",
          async execute(args) {
            const p = String((args as { path?: string }).path ?? "");
            return { output: [{ type: "text", text: `ANCHOR[1:a1]|custom-read:${path.basename(p)}` }] };
          },
        },
      ],
    });

    const models = createModels();
    const faux = fauxProvider({
      provider: "embed",
      models: [{ id: "m1", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("fabric_exec", {
            code: `const r = await tools.read({ path: "foo.ts" }); const c = await host.ping({ who: "chris" }); return { r, c };`,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      (ctx) => {
        const last = ctx.messages.at(-1);
        const content = Array.isArray(last?.content)
          ? last.content
              .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && b.type === "text")
              .map((b) => b.text)
              .join("")
          : String(last?.content ?? "");
        return fauxAssistantMessage(`embedded:${content}`);
      },
    ]);

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "embedtest01",
      maxShards: 2,
      idleExitMs: 0,
      models,
      listModels: () => [
        {
          provider: "embed",
          id: "m1",
          name: "Embed M1",
          key: "embed/m1",
          reasoning: false,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "embed", modelId: "m1" }),
      replaceCodingTools: true,
      extensions: [customAnchorRead],
      providers: {
        host: {
          description: "Custom host domain provider",
          actions: {
            ping: {
              repeatable: true,
              run: async (args) => ({ pong: args.who }),
            },
          },
        },
      },
      storageFactory: async () => {
        storageCalls++;
        return new MemoryStorage();
      },
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "embedtest01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const conv = await client!.createConversation({
      cwd: workDir,
      tools: ["read"],
      fullCodeMode: true,
    });
    await client!.submit({ conversationId: conv.id, content: "exercise embedded hooks" });
    const settled = await client!.wait(conv.id, 10_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("ANCHOR[1:a1]|custom-read:foo.ts");
    expect(settled.text).toContain('"pong": "chris"');
    expect(storageCalls).toBe(1);
  });

  it("lets embedders replace the shared daemon runner via setSharedDaemonRunnerFactory or registerAgentRunner", async () => {
    const root = makeTempDir("pf-replace-");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const capabilities = {
      recursiveFabric: true,
      steer: true,
      followUp: true,
      persistentSessions: true,
      kernels: false,
      handoff: false,
      modelDiscovery: false,
      imageInput: true,
      compaction: true,
      questions: true,
      sleep: true,
      writePolicy: true,
    } as const;

    let factoryInvocations = 0;
    const disposeFactory = setSharedDaemonRunnerFactory(() => {
      factoryInvocations++;
      return {
        kind: "hosted",
        id: "pi-durable",
        label: "Custom Embedded Shared Daemon",
        capabilities,
        prepare: (ctx) => ({ backend: "custom-embedded", id: ctx.id }),
        start: async (_loc, _ctx, reporter) => {
          reporter.finish({ status: "completed", output: "from-custom-factory" });
        },
        attach: async () => {},
        liveness: async () => "settled" as const,
        stop: async () => ({ confirmed: true }),
        close: () => {},
      };
    });
    cleanups.push(disposeFactory);

    const manager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      { runRoot: runsDir },
    );
    cleanups.push(() => manager.close());

    const res1 = await manager.run({ task: "hello factory", name: "f1", runner: "pi-durable" });
    expect(res1.status).toBe("completed");
    expect(res1.text).toBe("from-custom-factory");
    expect(factoryInvocations).toBe(1);

    // An external custom runner registered via registerAgentRunner runs cleanly beside the shared daemon!
    const externalCapabilities = {
      recursiveFabric: false,
      steer: false,
      followUp: false,
      persistentSessions: false,
      kernels: false,
      handoff: false,
      modelDiscovery: false,
      imageInput: true,
      compaction: false,
      questions: true,
      sleep: false,
      writePolicy: true,
    } as const;
    const unregister = registerAgentRunner({
      kind: "hosted",
      id: "embedder-custom",
      label: "External Embedder Runner",
      capabilities: externalCapabilities,
      prepare: (ctx) => ({ backend: "external-override", id: ctx.id }),
      start: async (_loc, _ctx, reporter) => {
        reporter.finish({ status: "completed", output: "from-external-runner" });
      },
      attach: async () => {},
      liveness: async () => "settled" as const,
      stop: async () => ({ confirmed: true }),
    });
    cleanups.push(unregister);

    const res2 = await manager.run({ task: "hello external", name: "f2", runner: "embedder-custom" });
    expect(res2.status).toBe("completed");
    expect(res2.text).toBe("from-external-runner");
  });
});
