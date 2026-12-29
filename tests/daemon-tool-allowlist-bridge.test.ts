import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, type Context, type Model, type Api } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { createPiExtensionBridge } from "../src/daemon/pi-extension-bridge.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
type BridgeConversationId = Parameters<Awaited<ReturnType<typeof createPiExtensionBridge>>["setConversationTools"]>[0];
type BridgeContext = Parameters<Awaited<ReturnType<typeof createPiExtensionBridge>>["emitModelSelect"]>[5];
import {
  FABRIC_TOOL_PLACEMENT_EVENT,
  type FabricToolPlacementResultV1,
} from "../src/protocol.js";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface CapturedTurn {
  sections: Record<string, string> | undefined;
  toolNames: string[];
}

interface ObservedHook {
  sessionId: string;
  activeTools: string[];
  allTools: Array<{ name: string; origin?: string; source?: string }>;
  placement: FabricToolPlacementResultV1 | undefined;
  systemPrompt: string;
  eventEnvSection: string | undefined;
  sameSessionManagerAsStart: boolean;
  sameSessionManagerAtTurnEnd: boolean;
  contextWithSystemPrompt?: string | undefined;
}

describe("daemon Pi extension bridge per-conversation tool allowlist", () => {
  it("scopes getActiveTools, getAllTools, tool-placement, environment context, and sessionManager per conversation", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-allowlist-"));
    cleanupDirs.push(root);
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });

    const captured: CapturedTurn[] = [];
    const observedBySession = new Map<string, ObservedHook>();
    const startTools = new Map<string, string[]>();

    const faux = fauxProvider({
      provider: "probe",
      models: [{ id: "m1", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    const reply = (context: Context, options?: { tools?: Array<{ name: string }> }) => {
      const sys = context.messages?.find((m) => m.role === "system") as
        | { sections?: Record<string, string> }
        | undefined;
      const tools = (context.tools ?? options?.tools ?? []) as Array<{ name: string }>;
      captured.push({
        sections: sys?.sections ? { ...sys.sections } : undefined,
        toolNames: tools.map((t) => t.name),
      });
      return fauxAssistantMessage("done");
    };
    faux.setResponses(Array.from({ length: 8 }, () => reply as never));

    // Bridged extension registering `context_compact` and only injecting guidance when reachable
    const compactExt = (pi: ExtensionAPI) => {
      let startSessionManager: unknown;
      let beforeStartSessionManager: unknown;
      let latestSessionId = "";

      pi.registerTool({
        name: "context_compact",
        label: "Context Compact",
        description: "Compact session at phase boundary",
        parameters: { type: "object", properties: { seed_prompt: { type: "string" } }, required: ["seed_prompt"] } as never,
        execute: async () => ({ content: [{ type: "text", text: "compacted" }], details: {} }),
      });

      pi.on("session_start", (_ev, ctx: ExtensionContext) => {
        startSessionManager = ctx.sessionManager;
        startTools.set(ctx.sessionManager.getSessionId(), pi.getActiveTools());
      });

      pi.on("before_agent_start", (ev, ctx: ExtensionContext) => {
        beforeStartSessionManager = ctx.sessionManager;
        latestSessionId = ctx.sessionManager.getSessionId();
        const activeTools = pi.getActiveTools();
        const allTools = pi.getAllTools().map((t) => ({
          name: t.name,
          origin: t.sourceInfo?.origin,
          source: t.sourceInfo?.source,
        }));
        let placement: FabricToolPlacementResultV1 | undefined;
        pi.events.emit(FABRIC_TOOL_PLACEMENT_EVENT, {
          tools: ["context_compact", "read", "fabric_exec"],
          reply: (result: FabricToolPlacementResultV1) => {
            placement = result;
          },
        });

        const hasAuthenticatedFabric =
          activeTools.includes("fabric_exec") &&
          allTools.some((t) => t.name === "fabric_exec" && t.origin === "package" && t.source === "pi-fabric");
        const compactReachable =
          placement?.tools.context_compact !== "unavailable" &&
          (activeTools.includes("context_compact") ||
            (hasAuthenticatedFabric && allTools.some((t) => t.name === "context_compact")));

        const eventWithOpts = ev as { systemPrompt?: string; systemPromptOptions?: { sections?: Record<string, string> } };
        observedBySession.set(latestSessionId, {
          sessionId: latestSessionId,
          activeTools,
          allTools,
          placement,
          systemPrompt: ctx.getSystemPrompt(),
          eventEnvSection: eventWithOpts.systemPromptOptions?.sections?.environment,
          sameSessionManagerAsStart: ctx.sessionManager === startSessionManager,
          sameSessionManagerAtTurnEnd: false,
        });

        if (!compactReachable) return undefined;
        const base = eventWithOpts.systemPrompt ?? "";
        const guidance = "<context-tools>\n- context_compact: compact at phase boundary\n</context-tools>";
        return { systemPrompt: base ? `${guidance}\n\n${base}` : guidance };
      });

      pi.on("context_with_system" as never, (ev: { systemPrompt?: string }, ctx: ExtensionContext) => {
        const obs = observedBySession.get(ctx.sessionManager.getSessionId());
        if (obs) obs.contextWithSystemPrompt = ev.systemPrompt;
        return undefined;
      });

      pi.on("turn_end", (_ev, ctx: ExtensionContext) => {
        const rec = observedBySession.get(latestSessionId);
        if (rec) rec.sameSessionManagerAtTurnEnd = ctx.sessionManager === beforeStartSessionManager;
      });
    };

    const server = await FabricDaemonServer.start({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "test-allowlist",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: createModels(),
      listModels: () => [
        {
          provider: "probe",
          id: "m1",
          name: "m1",
          key: "probe/m1",
          reasoning: false,
          contextWindow: 128_000,
          maxTokens: 4096,
          input: ["text"],
        } as unknown as Model<Api> & { key: string },
      ],
      defaultModel: () => ({ provider: "probe", modelId: "m1" }),
      piExtensionFactories: [
        { name: "probe-provider", providerOnly: true, factory: (pi) => pi.registerProvider(faux.provider) },
        { name: "compact-ext", factory: compactExt },
      ],
    });
    const client = await FabricDaemonClient.connectExisting({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "test-allowlist",
    });
    if (!client) throw new Error("Failed to connect to in-process daemon");

    try {
      // 1. Daemon-hosted child worker WITHOUT context_compact (fullCodeMode: true)
      const child = await client.createConversation({
        kind: "agent",
        name: "task-worker",
        cwd: workDir,
        fullCodeMode: true,
        tools: ["read", "bash", "edit", "write"],
        systemPrompt: "You are a task worker. Finish with a handoff.",
        lineage: {
          version: 1,
          rootSessionId: "root-1",
          parentSessionId: "root-1",
          parentRunId: "run-parent",
          runId: "run-child",
          depth: 1,
          childIndex: 0,
          worker: true,
        },
      });
      await client.submit({ conversationId: child.id, content: "do work" });
      expect((await client.wait(child.id, 30_000)).status).toBe("done");

      const childObs = observedBySession.get(child.id)!;
      const childTurn = captured.at(-1)!;
      expect(childObs).toBeDefined();
      expect(childObs.activeTools).toEqual(["fabric_exec"]);
      expect(childObs.allTools.map((t) => t.name)).not.toContain("context_compact");
      expect(childObs.allTools).toContainEqual({
        name: "fabric_exec",
        origin: "package",
        source: "pi-fabric",
      });
      expect(childObs.placement?.mode).toBe("full-code");
      expect(childObs.placement?.tools.fabric_exec).toBe("model");
      expect(childObs.placement?.tools.read).toBe("program");
      expect(childObs.placement?.tools.context_compact).toBe("unavailable");
      expect(childObs.sameSessionManagerAsStart).toBe(true);
      expect(childObs.sameSessionManagerAtTurnEnd).toBe(true);
      expect(childObs.systemPrompt).toContain("Participant identity: task-worker (agent");
      expect(childObs.eventEnvSection).toContain("Participant identity: task-worker (agent");
      expect(childTurn.sections?.["pi-extension-system"]).toBeUndefined();

      const entries = await client.entries({ conversationId: child.id });
      const fork = await client.fork(child.id, Number((entries.items[0] as { id: number }).id));
      await client.submit({ conversationId: fork.id, content: "continue" });
      expect((await client.wait(fork.id, 30_000)).status).toBe("done");
      expect(startTools.get(fork.id)).toEqual(["fabric_exec"]);

      // 2. Root interactive session WITH context_compact (fullCodeMode: true)
      const rootConv = await client.createConversation({
        kind: "session",
        cwd: workDir,
        fullCodeMode: true,
        systemPrompt: "Root prompt.",
      });
      await client.submit({ conversationId: rootConv.id, content: "hello" });
      expect((await client.wait(rootConv.id, 30_000)).status).toBe("done");

      const rootObs = observedBySession.get(rootConv.id)!;
      const rootTurn = captured.at(-1)!;
      expect(rootObs.activeTools).toEqual(["fabric_exec"]);
      expect(rootObs.allTools.map((t) => t.name)).toContain("context_compact");
      expect(rootObs.placement?.tools.context_compact).toBe("program");
      expect(rootTurn.sections?.["pi-extension-system"]).toContain("context_compact");
      // Must not duplicate meta.systemPrompt inside <pi-extension-system>
      expect(rootTurn.sections?.["pi-extension-system"]).not.toContain("Root prompt.");

      // 3. Non-fullCodeMode child WITHOUT context_compact vs root WITH context_compact
      const directChild = await client.createConversation({
        kind: "agent",
        name: "direct-worker",
        cwd: workDir,
        fullCodeMode: false,
        tools: ["read", "bash"],
      });
      await client.submit({ conversationId: directChild.id, content: "inspect" });
      expect((await client.wait(directChild.id, 30_000)).status).toBe("done");
      const directChildObs = observedBySession.get(directChild.id)!;
      expect(directChildObs.activeTools).toEqual(["read", "bash"]);
      expect(directChildObs.placement?.mode).toBe("orchestration");
      expect(directChildObs.placement?.tools.context_compact).toBe("unavailable");
      expect(captured.at(-1)?.sections?.["pi-extension-system"]).toBeUndefined();

      // 4. Dynamic configure() narrowing removes context_compact from root on the next turn
      await client.configure({ conversationId: rootConv.id, tools: ["read"] });
      await client.submit({ conversationId: rootConv.id, content: "after narrow" });
      expect((await client.wait(rootConv.id, 30_000)).status).toBe("done");
      const narrowedObs = observedBySession.get(rootConv.id)!;
      expect(narrowedObs.allTools.map((t) => t.name)).not.toContain("context_compact");
      expect(narrowedObs.placement?.tools.context_compact).toBe("unavailable");
    } finally {
      await client.close();
      await server.close();
    }
  }, 60_000);

  it("propagates sections mutated on systemPromptOptions.sections when before_agent_start returns undefined", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-allowlist-sec-"));
    cleanupDirs.push(root);
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });

    const captured: CapturedTurn[] = [];
    const faux = fauxProvider({
      provider: "probe",
      models: [{ id: "m1", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    faux.setResponses([
      ((context: Context) => {
        const sys = context.messages?.find((m) => m.role === "system") as
          | { sections?: Record<string, string> }
          | undefined;
        captured.push({ sections: sys?.sections ? { ...sys.sections } : undefined, toolNames: [] });
        return fauxAssistantMessage("done");
      }) as never,
    ]);

    const sectionMutatingExt = (pi: ExtensionAPI) => {
      pi.on("before_agent_start", (ev) => {
        const opts = (ev as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions;
        if (opts?.sections) {
          opts.sections["context-tools"] = "Context tools:\n- context_compact: available";
        }
        return undefined;
      });
    };

    const server = await FabricDaemonServer.start({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "test-allowlist-sec",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: createModels(),
      listModels: () => [
        {
          provider: "probe",
          id: "m1",
          name: "m1",
          key: "probe/m1",
          reasoning: false,
          contextWindow: 128_000,
          maxTokens: 4096,
          input: ["text"],
        } as unknown as Model<Api> & { key: string },
      ],
      defaultModel: () => ({ provider: "probe", modelId: "m1" }),
      piExtensionFactories: [
        { name: "probe-provider", providerOnly: true, factory: (pi) => pi.registerProvider(faux.provider) },
        { name: "section-ext", factory: sectionMutatingExt },
      ],
    });
    const client = await FabricDaemonClient.connectExisting({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "test-allowlist-sec",
    });
    if (!client) throw new Error("Failed to connect");

    try {
      const conv = await client.createConversation({ kind: "session", cwd: workDir, fullCodeMode: true });
      await client.submit({ conversationId: conv.id, content: "hi" });
      expect((await client.wait(conv.id, 30_000)).status).toBe("done");
      expect(captured[0]?.sections?.["pi-extension-system"]).toContain("Context tools:");
      expect(captured[0]?.sections?.["pi-extension-system"]).toContain("context_compact: available");
    } finally {
      await client.close();
      await server.close();
    }
  }, 60_000);

  it("preserves narrowed tool policy across LRU eviction, syncs sessionManager cwd, and ignores provider-only shards", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-allowlist-lru-"));
    cleanupDirs.push(root);
    const dirA = path.join(root, "a");
    const dirB = path.join(root, "b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const observed: Array<{
      id: string;
      active: string[];
      all: string[];
      ctxCwd: string;
      smCwd: string;
    }> = [];

    const bridge = await createPiExtensionBridge({
      agentDir: path.join(root, "agent"),
      defaultCwd: dirA,
      models: createModels(),
      builtInTools: new Map(),
      discoverFromSettings: false,
      maxCachedConversations: 8,
      getToolAgent: async () => ({ tools: [{ name: "fabric_exec" }], callable: [{ name: "read" }] }),
      piExtensionFactories: [
        {
          name: "lru-policy-probe",
          factory: (pi) => {
            pi.registerTool({
              name: "context_compact",
              label: "Context Compact",
              description: "Compact session",
              parameters: { type: "object", properties: {} } as never,
              execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
            });
            pi.on("model_select", (_ev, ctx) => {
              observed.push({
                id: ctx.sessionManager.getSessionId(),
                active: pi.getActiveTools(),
                all: pi.getAllTools().map((t) => t.name),
                ctxCwd: ctx.cwd,
                smCwd: ctx.sessionManager.getCwd(),
              });
            });
          },
        },
      ],
    });

    const providerOnlyBridge = await createPiExtensionBridge({
      agentDir: path.join(root, "agent-provider-only"),
      defaultCwd: dirA,
      models: createModels(),
      builtInTools: new Map(),
      discoverFromSettings: false,
      piExtensionFactories: [
        {
          name: "provider-only",
          providerOnly: true,
          factory: () => {},
        },
      ],
    });

    vi.useFakeTimers();
    try {
      providerOnlyBridge.setConversationTools(100 as BridgeConversationId, {
        modelTools: ["fabric_exec"],
        callableTools: ["read"],
        fullCodeMode: true,
      });

      const conv1 = 1 as BridgeConversationId;
      await bridge.emitModelSelect(
        conv1,
        { externalId: "ext-1", kind: "agent", name: "worker-1", cwd: dirA, fullCodeMode: true, recursive: false, approvalMode: "allow", createdAt: 0 },
        undefined,
        undefined,
        "set",
        undefined as unknown as BridgeContext,
      );

      vi.advanceTimersByTime(10);
      for (let i = 2; i <= 9; i++) {
        await bridge.emitModelSelect(
          i as BridgeConversationId,
          { externalId: `ext-${i}`, kind: "session", name: `sess-${i}`, cwd: dirA, fullCodeMode: true, recursive: false, approvalMode: "allow", createdAt: 0 },
          undefined,
          undefined,
          "set",
          undefined as unknown as BridgeContext,
        );
      }

      observed.length = 0;
      await bridge.emitModelSelect(
        conv1,
        { externalId: "ext-1", kind: "agent", name: "worker-1", cwd: dirB, fullCodeMode: true, recursive: false, approvalMode: "allow", createdAt: 0 },
        undefined,
        undefined,
        "set",
        undefined as unknown as BridgeContext,
      );
      expect(observed).toHaveLength(1);
      expect(observed[0]?.active).toEqual(["fabric_exec"]);
      expect(observed[0]?.all).not.toContain("context_compact");
      expect(observed[0]?.ctxCwd).toBe(dirB);
      expect(observed[0]?.smCwd).toBe(dirB);

      await bridge.evictConversation(conv1);
      observed.length = 0;
      await bridge.emitModelSelect(
        conv1,
        { externalId: "ext-1", kind: "agent", name: "worker-1", cwd: dirA, fullCodeMode: true, recursive: false, approvalMode: "allow", createdAt: 0 },
        undefined,
        undefined,
        "set",
        undefined as unknown as BridgeContext,
      );
      expect(observed[0]?.active).toEqual(["fabric_exec"]);
      expect(observed[0]?.all).not.toContain("context_compact");
    } finally {
      vi.useRealTimers();
      await bridge.close();
      await providerOnlyBridge.close();
    }
  });
});
