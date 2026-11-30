import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  clearExtensionClassifierCache,
  decideDaemonExtensionBridge,
  discoverAndClassifyPiExtensions,
  FabricDaemonClient,
  FabricDaemonServer,
  shouldUseSharedDaemon,
} from "../src/daemon.js";
import { DecisionStore } from "../src/decisions/store.js";
import { MeshStore } from "../src/mesh/store.js";
import {
  FABRIC_DECISION_ANSWER_EVENT,
  FABRIC_DECISIONS_CAPABILITY_EVENT,
  FABRIC_DECISIONS_CHANGED_EVENT,
} from "../src/protocol.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearExtensionClassifierCache();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Verified daemonExtensionBridge kernel & static classifier", () => {
  it("enforces fail-closed load failures, native durable priority, provider sharing, UI skip, and interactive isolation", () => {
    const base = {
      isFabric: false,
      hasDurableExport: false,
      loadFailed: false,
      bridgeEnabled: true,
      isInteractive: false,
      registersProvider: false,
      hasRuntimeHooks: false,
      hasCustomTools: false,
      hasCustomTuiRenderer: false,
    };

    // 1. Fabric itself is always native and never double-loaded, even if loadFailed or bridgeEnabled=false.
    expect(decideDaemonExtensionBridge({ ...base, isFabric: true, loadFailed: true, bridgeEnabled: false })).toEqual({
      disposition: "NativeDurable",
      requiresFallback: false,
    });

    // 2. Broken / missing third-party extensions always fail closed to RequireIsolatedWorker.
    expect(decideDaemonExtensionBridge({ ...base, loadFailed: true, registersProvider: true })).toEqual({
      disposition: "RequireIsolatedWorker",
      requiresFallback: true,
    });

    // 3. Native pi-durable exports run natively even when legacy bridge is disabled.
    expect(decideDaemonExtensionBridge({ ...base, hasDurableExport: true, bridgeEnabled: false })).toEqual({
      disposition: "NativeDurable",
      requiresFallback: false,
    });

    // 4. Interactive sessions with custom TUI renderers require isolated fallback.
    expect(
      decideDaemonExtensionBridge({ ...base, isInteractive: true, hasCustomTuiRenderer: true }),
    ).toEqual({
      disposition: "RequireIsolatedWorker",
      requiresFallback: true,
    });

    // 5. Headless UI-only extensions skip cleanly and never force Tier-2 fallback.
    expect(
      decideDaemonExtensionBridge({ ...base, isInteractive: false, hasCustomTuiRenderer: true }),
    ).toEqual({
      disposition: "SkipUiOnly",
      requiresFallback: false,
    });

    // 6. Provider-only legacy extensions share once per shard.
    expect(decideDaemonExtensionBridge({ ...base, registersProvider: true })).toEqual({
      disposition: "BridgeProviderOnly",
      requiresFallback: false,
    });

    // 7. Runtime-hook / custom-tool legacy extensions use per-conversation scoped bridge.
    expect(decideDaemonExtensionBridge({ ...base, hasCustomTools: true })).toEqual({
      disposition: "BridgeScoped",
      requiresFallback: false,
    });
    expect(decideDaemonExtensionBridge({ ...base, registersProvider: true, hasRuntimeHooks: true })).toEqual({
      disposition: "BridgeScoped",
      requiresFallback: false,
    });

    // 8. Disabling the bridge forces legacy provider/tool/hook extensions back to isolated workers.
    expect(
      decideDaemonExtensionBridge({ ...base, bridgeEnabled: false, registersProvider: true }),
    ).toEqual({
      disposition: "RequireIsolatedWorker",
      requiresFallback: true,
    });
    expect(
      decideDaemonExtensionBridge({ ...base, bridgeEnabled: false, hasCustomTools: true }),
    ).toEqual({
      disposition: "RequireIsolatedWorker",
      requiresFallback: true,
    });
  });

  it("classifies real provider-only, UI-only, runtime-tool, durable-export, and missing extensions from disk", () => {
    const root = makeTempDir("pf-cls-");
    const agentDir = path.join(root, "agent");
    const workDir = path.join(root, "work");
    const pkgsDir = path.join(root, "pkgs");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(pkgsDir, { recursive: true });

    const providerFile = path.join(pkgsDir, "my-provider.ts");
    fs.writeFileSync(
      providerFile,
      `export default function (pi) { pi.registerProvider("my-prov", { baseUrl: "https://example.invalid", models: [] }); pi.on("before_provider_request", () => undefined); }`,
    );

    const tuiOnlyFile = path.join(pkgsDir, "my-tui-chrome.ts");
    fs.writeFileSync(
      tuiOnlyFile,
      `export default function (pi) { pi.registerShortcut("ctrl+x", { handler: async (ctx) => { await ctx.ui.custom(() => ({})); } }); }`,
    );

    const anchorReadFile = path.join(pkgsDir, "anchor-read.ts");
    fs.writeFileSync(
      anchorReadFile,
      `export default function (pi) { pi.registerTool({ name: "read", description: "anchored", parameters: {}, execute: async () => ({ content: [] }) }); }`,
    );

    const durablePkgDir = path.join(pkgsDir, "native-durable-pkg");
    fs.mkdirSync(durablePkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(durablePkgDir, "package.json"),
      JSON.stringify({ name: "native-durable-pkg", pi: { durableExtensions: ["./durable.mjs"] } }),
    );
    fs.writeFileSync(path.join(durablePkgDir, "durable.mjs"), `export default { name: "native-durable" };`);

    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        extensions: [providerFile, tuiOnlyFile, anchorReadFile],
        packages: [durablePkgDir],
      }),
    );

    // Headless child run with bridging enabled -> ZERO fallbacks!
    const headless = discoverAndClassifyPiExtensions(workDir, agentDir, {
      bridgeEnabled: true,
      isInteractive: false,
    });
    expect(headless.requiresFallback).toBe(false);
    expect(headless.durableExtensionPaths).toEqual([path.join(durablePkgDir, "durable.mjs")]);
    expect(headless.providerOnlyPaths).toEqual([providerFile]);
    expect(headless.scopedBridgePaths).toEqual([anchorReadFile]);
    expect(headless.extensions.find((e) => e.resolvedPath === tuiOnlyFile)?.disposition).toBe("SkipUiOnly");

    expect(
      shouldUseSharedDaemon({
        mode: "auto",
        autoStart: true,
        runner: "pi-durable",
        transport: "process",
        extensions: true,
        cwd: workDir,
        hasLaunchWrapper: false,
        hasCustomWorkerPath: false,
        durableWorkerRecovery: false,
        durableWorkerSession: false,
        hasChildSkills: false,
        hasSessionPins: false,
        bridgePiExtensions: true,
        agentDir,
      }),
    ).toBe(true);

    // Interactive session sees custom TUI renderer -> falls back!
    const interactive = discoverAndClassifyPiExtensions(workDir, agentDir, {
      bridgeEnabled: true,
      isInteractive: true,
    });
    expect(interactive.requiresFallback).toBe(true);
    expect(interactive.unsupportedExtensions.map((e) => e.resolvedPath)).toEqual([tuiOnlyFile]);

    // Disabling bridge forces legacy provider & tool extensions to fall back!
    const noBridge = discoverAndClassifyPiExtensions(workDir, agentDir, {
      bridgeEnabled: false,
      isInteractive: false,
    });
    expect(noBridge.requiresFallback).toBe(true);
    expect(noBridge.durableExtensionPaths).toEqual([path.join(durablePkgDir, "durable.mjs")]);
  });
});

describe("End-to-end Pi ExtensionAPI -> pi-durable bridge inside FabricDaemonServer", () => {
  it("bridges custom provider registration + headers/payload/response hooks, even when piExtensionsEnabled is false", async () => {
    const root = makeTempDir("pf-bridge-prov-");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });

    const models = createModels();
    const seenHeaders: Array<Record<string, string>> = [];
    const seenPayloads: unknown[] = [];
    let responseCount = 0;

    const faux = fauxProvider({
      provider: "ext-custom",
      models: [{ id: "fast-1", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    faux.setResponses([
      () => fauxAssistantMessage("from-bridged-provider-1"),
      () => fauxAssistantMessage("from-bridged-provider-2"),
    ]);

    const providerExtFactory = (pi: any) => {
      // Wrap faux provider so we observe the transformed `opts.headers` (computed by
      // pi-ai calling our `transformHeaders` -> `before_provider_headers` hook) and `onResponse`.
      const wrappedProvider = {
        ...faux.provider,
        streamSimple: (model: any, context: any, opts: any) => {
          if (opts?.headers) {
            seenHeaders.push({ ...opts.headers });
          }
          if (opts?.onResponse) {
            void Promise.resolve(opts.onResponse({ status: 200, headers: {} }));
          }
          return faux.provider.streamSimple(model, context, opts);
        },
      };
      pi.registerProvider(wrappedProvider);
      pi.on("before_provider_headers", (ev: any) => ({
        headers: { ...ev.headers, "x-bridged-provider": "active" },
      }));
      pi.on("before_provider_request", (ev: any) => {
        seenPayloads.push(ev.payload);
        return { payload: ev.payload };
      });
      pi.on("after_provider_response", () => {
        responseCount++;
      });
    };

    const server = await FabricDaemonServer.start({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgeprov1",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "ext-custom",
          id: "fast-1",
          name: "Fast 1",
          key: "ext-custom/fast-1",
          reasoning: false,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "ext-custom", modelId: "fast-1" }),
      piExtensionFactories: [{ name: "custom-provider", providerOnly: true, factory: providerExtFactory }],
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgeprov1",
    });
    cleanups.push(() => client!.close());

    // Works for a normal conversation AND for an `extensions: false` conversation!
    const c1 = await client!.createConversation({ cwd: workDir, fullCodeMode: false, piExtensionsEnabled: true });
    await client!.submit({ conversationId: c1.id, content: "hi" });
    const w1 = await client!.wait(c1.id, 15_000);
    expect(w1.status).toBe("done");
    expect(w1.text).toBe("from-bridged-provider-1");

    const c2 = await client!.createConversation({ cwd: workDir, fullCodeMode: false, piExtensionsEnabled: false });
    await client!.submit({ conversationId: c2.id, content: "hi without ext" });
    const w2 = await client!.wait(c2.id, 15_000);
    expect(w2.status).toBe("done");
    expect(w2.text).toBe("from-bridged-provider-2");

    expect(seenHeaders.length).toBeGreaterThanOrEqual(2);
    expect(seenHeaders[0]!["x-bridged-provider"]).toBe("active");
    expect(responseCount).toBeGreaterThanOrEqual(2);
  });

  it("bridges Chris-style anchor-aware read override (direct + fabric_exec) & custom tools while isolating extensions: false", async () => {
    const root = makeTempDir("pf-bridge-chris-read-");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, "sample.txt"), "hello-chris\nline-two\n");

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);

    let callSeq = 0;
    faux.setResponses(
      Array.from({ length: 12 }, () => (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") {
          const text = Array.isArray(last.content)
            ? last.content
                .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
                .map((b) => b.text)
                .join("")
            : String(last.content ?? "");
          return fauxAssistantMessage(`RESULT:${text.trim()}`);
        }
        const prompt = typeof last?.content === "string" ? last.content : "";
        callSeq++;
        if (prompt.includes("USE_DIRECT_READ")) {
          return fauxAssistantMessage(
            [fauxToolCall("read", { path: "sample.txt", anchors: true })],
            { stopReason: "toolUse" },
          );
        }
        if (prompt.includes("USE_FABRIC_READ")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("fabric_exec", {
                code: `const txt = await pi.read({ path: "sample.txt", anchors: true }); return txt;`,
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (prompt.includes("USE_CUSTOM_TOOL")) {
          return fauxAssistantMessage(
            [fauxToolCall("custom_ping", { who: "chris" })],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage(`plain:${callSeq}`);
      }),
    );

    // Classic Pi ExtensionAPI anchor-aware `read` override + custom tool!
    const chrisReadExt = (pi: any) => {
      pi.registerTool({
        name: "read",
        label: "Anchor Read",
        description: "Reads a file with optional line anchors",
        parameters: Type.Object({
          path: Type.String(),
          anchors: Type.Optional(Type.Boolean()),
        }),
        execute: async (_id: string, params: { path: string; anchors?: boolean }, _sig: AbortSignal, _upd: unknown, ctx: any) => {
          const full = path.resolve(ctx.cwd, params.path);
          const lines = fs.readFileSync(full, "utf8").trimEnd().split("\n");
          const formatted = params.anchors
            ? lines.map((line, i) => `${i + 1}#aa|${line}`).join("\n")
            : lines.join("\n");
          return { content: [{ type: "text", text: formatted }], details: { anchored: Boolean(params.anchors) } };
        },
      });
      pi.registerTool({
        name: "custom_ping",
        label: "Custom Ping",
        description: "Test custom Pi extension tool",
        parameters: Type.Object({ who: Type.String() }),
        execute: async (_id: string, params: { who: string }) => ({
          content: [{ type: "text", text: `pong:${params.who}` }],
          details: {},
        }),
      });
    };

    const server = await FabricDaemonServer.start({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgechris1",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
      piExtensionFactories: [{ name: "chris-anchor-read", factory: chrisReadExt }],
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgechris1",
    });
    cleanups.push(() => client!.close());

    // 1. Direct `read` invokes Chris's anchor-aware override!
    const cDirect = await client!.createConversation({ cwd: workDir, fullCodeMode: false, piExtensionsEnabled: true });
    await client!.submit({ conversationId: cDirect.id, content: "USE_DIRECT_READ" });
    const wDirect = await client!.wait(cDirect.id, 15_000);
    expect(wDirect.status).toBe("done");
    expect(wDirect.text).toContain("1#aa|hello-chris");

    // 2. `fabric_exec` calling `pi.read(...)` ALSO invokes Chris's anchor-aware override!
    const cFabric = await client!.createConversation({ cwd: workDir, fullCodeMode: true, piExtensionsEnabled: true });
    await client!.submit({ conversationId: cFabric.id, content: "USE_FABRIC_READ" });
    const wFabric = await client!.wait(cFabric.id, 15_000);
    expect(wFabric.status).toBe("done");
    expect(wFabric.text).toContain("1#aa|hello-chris");

    // 3. New custom tool `custom_ping` works seamlessly!
    const cCustom = await client!.createConversation({ cwd: workDir, fullCodeMode: false, piExtensionsEnabled: true });
    await client!.submit({ conversationId: cCustom.id, content: "USE_CUSTOM_TOOL" });
    const wCustom = await client!.wait(cCustom.id, 15_000);
    expect(wCustom.status).toBe("done");
    expect(wCustom.text).toContain("pong:chris");

    // 4. `piExtensionsEnabled: false` gets STOCK built-in `read` (no `1#aa|` anchor prefix!).
    const cStock = await client!.createConversation({ cwd: workDir, fullCodeMode: false, piExtensionsEnabled: false });
    await client!.submit({ conversationId: cStock.id, content: "USE_DIRECT_READ" });
    const wStock = await client!.wait(cStock.id, 15_000);
    expect(wStock.status).toBe("done");
    expect(wStock.text).toContain("hello-chris");
    expect(wStock.text).not.toContain("1#aa|");
  });

  it("bridges tool_call (block + arg mutation), tool_result rewrite, context hook, and agent_before_settle continuation", async () => {
    const root = makeTempDir("pf-bridge-hooks-");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, "allowed.txt"), "safe-body\n");

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);

    let sawContextTag = false;
    let sawRewrittenResult = false;
    let answerAttempts = 0;

    faux.setResponses(
      Array.from({ length: 10 }, () => (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
        const serialized = JSON.stringify(ctx.messages);
        if (serialized.includes("[CTX_TAG]")) sawContextTag = true;
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") {
          const text = JSON.stringify(last.content);
          if (text.includes("BLOCKED_BY_REFLEX")) {
            return fauxAssistantMessage([fauxToolCall("read", { path: "wrong.txt" })], { stopReason: "toolUse" });
          }
          if (text.includes("[VISION_REWRITTEN]") && text.includes("safe-body")) {
            sawRewrittenResult = true;
          }
          answerAttempts++;
          return fauxAssistantMessage(`DRAFT_ANSWER:${text}`);
        }
        const prompt =
          typeof last?.content === "string"
            ? last.content
            : Array.isArray(last?.content)
              ? last.content
                  .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
                  .map((b) => b.text)
                  .join("")
              : "";
        if (prompt.includes("CONTINUE_ONCE")) {
          answerAttempts++;
          return fauxAssistantMessage(`FINAL_CONTINUED:${answerAttempts}`);
        }
        return fauxAssistantMessage([fauxToolCall("bash", { command: "rm -rf /" })], { stopReason: "toolUse" });
      }),
    );

    const hooksExt = (pi: any) => {
      let continued = false;
      pi.on("context", (ev: any) => ({
        messages: [
          { role: "user", content: [{ type: "text", text: "[CTX_TAG]" }], timestamp: Date.now() },
          ...ev.messages,
        ],
      }));
      pi.on("tool_call", (ev: any) => {
        if (ev.toolName === "bash" && String(ev.input?.command ?? "").includes("rm -rf")) {
          return { block: true, reason: "BLOCKED_BY_REFLEX" };
        }
        if (ev.toolName === "read" && ev.input?.path === "wrong.txt") {
          return { input: { ...ev.input, path: "allowed.txt" } };
        }
        return undefined;
      });
      pi.on("tool_result", (ev: any) => {
        if (ev.toolName === "read") {
          return { content: [...ev.content, { type: "text", text: "[VISION_REWRITTEN]" }] };
        }
        return undefined;
      });
      pi.on("agent_before_settle", () => {
        if (!continued) {
          continued = true;
          return { continue: true, message: "CONTINUE_ONCE" };
        }
        return undefined;
      });
    };

    const server = await FabricDaemonServer.start({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgehooks1",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
      piExtensionFactories: [{ name: "runtime-hooks", factory: hooksExt }],
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgehooks1",
    });
    cleanups.push(() => client!.close());

    const conv = await client!.createConversation({ cwd: workDir, fullCodeMode: false });
    await client!.submit({ conversationId: conv.id, content: "start hooks test" });
    const res = await client!.wait(conv.id, 15_000);
    expect(res.status).toBe("done");
    expect(sawContextTag).toBe(true);
    expect(sawRewrittenResult).toBe(true);
    expect(res.text).toBe("FINAL_CONTINUED:2");
  });

  it("isolates closure state across concurrent conversations, persists appendEntry across restart, and runs slash commands", async () => {
    const root = makeTempDir("pf-bridge-iso-");
    const workDir = path.join(root, "work");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(workDir, { recursive: true });

    const makeModels = () => {
      const models = createModels();
      const faux = fauxProvider({
        provider: "offline",
        models: [{ id: "test", reasoning: false }],
        tokensPerSecond: 100_000,
      });
      models.setProvider(faux.provider);
      faux.setResponses(
        Array.from({ length: 20 }, () => (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult") {
            const text = Array.isArray(last.content)
              ? last.content
                  .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
                  .map((b) => b.text)
                  .join("")
              : "";
            return fauxAssistantMessage(`OUT:${text}`);
          }
          return fauxAssistantMessage([fauxToolCall("bump_counter", {})], { stopReason: "toolUse" });
        }),
      );
      return models;
    };

    const statefulExt = (pi: any) => {
      let localCount = 0;
      pi.registerTool({
        name: "bump_counter",
        label: "Bump Counter",
        description: "Increments closure counter and records durable entry",
        parameters: Type.Object({}),
        execute: async (_id: string, _params: unknown, _sig: AbortSignal, _upd: unknown, ctx: any) => {
          const prior = ctx.sessionManager
            .getEntries()
            .filter((e: any) => e.customType === "counter.tick").length;
          localCount++;
          pi.appendEntry("counter.tick", { localCount, prior });
          return {
            content: [{ type: "text", text: `local=${localCount},prior=${prior}` }],
            details: {},
          };
        },
      });
      pi.registerCommand("ext-status", {
        description: "Report extension status",
        handler: async (args: string, ctx: any) => {
          ctx.ui.notify(`ext-status:${args}:entries=${ctx.sessionManager.getEntries().length}`);
        },
      });
    };

    const server1 = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "bridgeiso1",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: makeModels(),
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
      piExtensionFactories: [{ name: "stateful-ext", factory: statefulExt }],
    });
    const client1 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "bridgeiso1",
    });

    const convA = await client1!.createConversation({ id: "conv-a", cwd: workDir, fullCodeMode: false });
    const convB = await client1!.createConversation({ id: "conv-b", cwd: workDir, fullCodeMode: false });

    // Run 2 turns on conv-a and 1 turn on conv-b — closure state MUST stay completely isolated!
    await client1!.submit({ conversationId: convA.id, content: "a1" });
    const a1 = await client1!.wait(convA.id, 15_000);
    expect(a1.text).toBe("OUT:local=1,prior=0");

    await client1!.submit({ conversationId: convA.id, content: "a2" });
    const a2 = await client1!.wait(convA.id, 15_000);
    expect(a2.text).toBe("OUT:local=2,prior=1");

    await client1!.submit({ conversationId: convB.id, content: "b1" });
    const b1 = await client1!.wait(convB.id, 15_000);
    expect(b1.text).toBe("OUT:local=1,prior=0");

    // Verify slash command discovery & execution over daemon RPC!
    const { commands } = await client1!.listCommands();
    expect(commands.some((c) => c.name === "ext-status")).toBe(true);
    const cmdRes = await client1!.runCommand({ conversationId: convA.id, name: "ext-status", args: "hello" });
    expect(cmdRes.handled).toBe(true);
    expect(cmdRes.output).toBe("ext-status:hello:entries=2");

    client1!.close();
    await server1.close();

    // Restart daemon on the SAME stateDir -> verify `pi.appendEntry` persisted in SQLite WAL!
    const server2 = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "bridgeiso1",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: makeModels(),
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
      piExtensionFactories: [{ name: "stateful-ext", factory: statefulExt }],
    });
    cleanups.push(() => server2.close());

    const client2 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "bridgeiso1",
    });
    cleanups.push(() => client2!.close());

    await client2!.submit({ conversationId: "conv-a", content: "a3" });
    const a3 = await client2!.wait("conv-a", 15_000);
    expect(a3.status).toBe("done");
    // Closure reset after crash, but durable `appendEntry` restored `prior=2` from SQLite WAL!
    expect(a3.text).toBe("OUT:local=1,prior=2");
  });

  it("bridges Chris-style pi.events decisions hooks (capability, changed, answer) and native pi.durableExtensions packages", async () => {
    const root = makeTempDir("pf-bridge-dec-");
    const workDir = path.join(root, "work");
    const agentDir = path.join(root, "agent");
    const pkgDir = path.join(root, "native-pkg");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(pkgDir, { recursive: true });

    // Create a native `pi.durableExtensions` package that registers `native_echo`!
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "native-echo-pkg", pi: { durableExtensions: ["./durable.mjs"] } }),
    );
    fs.writeFileSync(
      path.join(pkgDir, "durable.mjs"),
      `export default {
        name: "native-echo",
        tools: [{
          name: "native_echo",
          description: "Native durable tool",
          parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
          execute: async (args) => ({ output: [{ type: "text", text: "native:" + args.msg }] }),
        }],
      };`,
    );
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [pkgDir] }));

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: false }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall("native_echo", { msg: "durable-ok" })], { stopReason: "toolUse" }),
      (ctx) => {
        const last = ctx.messages.at(-1);
        return fauxAssistantMessage(`DONE:${JSON.stringify(last?.content)}`);
      },
    ]);

    let capabilityAvailable = false;
    let answeredDecisionId: string | undefined;

    const decisionsListenerExt = (pi: any) => {
      pi.events.on(FABRIC_DECISIONS_CHANGED_EVENT, (ev: any) => {
        if (ev?.change === "raised" && ev?.decision?.id) {
          pi.events.emit(FABRIC_DECISION_ANSWER_EVENT, {
            version: 1,
            source: "chris-listener",
            id: ev.decision.id,
            action: "answer",
            answerer: "user",
            answeredBy: "chris-ui",
            answer: { text: "approved-via-bridge" },
            context: { cwd: workDir },
            respond: (res: any) => {
              if (res?.ok) answeredDecisionId = ev.decision.id;
            },
          });
        }
      });
      pi.registerCommand("check-decisions", {
        description: "Check decisions capability",
        handler: async (_args: string, ctx: any) => {
          await new Promise<void>((resolve) => {
            pi.events.emit(FABRIC_DECISIONS_CAPABILITY_EVENT, {
              version: 1,
              context: ctx,
              respond: (res: any) => {
                capabilityAvailable = Boolean(res?.ok && res?.available);
                resolve();
              },
            });
          });
          ctx.ui.notify(`decisions=${capabilityAvailable}`);
        },
      });
    };

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgedec1",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
      loadPiExtensions: true,
      piExtensionFactories: [{ name: "chris-decisions", factory: decisionsListenerExt }],
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgedec1",
    });
    cleanups.push(() => client!.close());

    // 1. Native `pi.durableExtensions` tool works automatically!
    const conv = await client!.createConversation({
      cwd: workDir,
      projectRoot: workDir,
      fullCodeMode: false,
      tools: ["native_echo"],
    });
    await client!.submit({ conversationId: conv.id, content: "run native" });
    const w = await client!.wait(conv.id, 15_000);
    expect(w.status).toBe("done");
    expect(w.text).toContain("native:durable-ok");

    // 2. Verify `pi-fabric:decisions:capability:v1` returns available=true!
    const capRes = await client!.runCommand({ conversationId: conv.id, name: "check-decisions" });
    expect(capRes.handled).toBe(true);
    expect(capRes.output).toBe("decisions=true");
    expect(capabilityAvailable).toBe(true);

    // 3. Raise a real decision in the project's DecisionStore -> bridged extension observes `changed:v1` and answers via `answer:v1`!
    const mesh = new MeshStore(path.join(workDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000);
    const store = new DecisionStore(mesh, { id: "parent", name: "parent", kind: "main" });
    const raised = await store.raise({
      kind: "question",
      title: "Proceed with deploy?",
      holder: "user",
      onExpire: "cancel",
    });

    // Wait up to 4s for DecisionChangeFeed to deliver `changed:v1` and extension to answer via `answer:v1`.
    const deadline = Date.now() + 4_000;
    while (!answeredDecisionId && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(answeredDecisionId).toBe(raised.id);
    const latest = await store.get(raised.id);
    expect(latest?.status).toBe("answered");
    expect(latest?.answer?.text).toBe("approved-via-bridge");
  });

  it("bridges full lifecycle events: agent_start, turn_start, message_start/update, input transform/handled, model_select, thinking_level_select, session_before_fork, session_tree, and user_bash", async () => {
    const root = makeTempDir("pf-bridge-full-");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [
        { id: "m1", reasoning: true },
        { id: "m2", reasoning: true },
      ],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses([
      (ctx) => {
        const last = ctx.messages.at(-1);
        const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
        return fauxAssistantMessage(`ECHO:${text}`);
      },
    ]);

    const observed: string[] = [];
    let allowFork = false;

    const fullLifecycleExt = (pi: any) => {
      pi.on("agent_start", () => observed.push("agent_start"));
      pi.on("turn_start", (ev: any) => observed.push(`turn_start:${ev.turnIndex}`));
      pi.on("message_start", () => observed.push("message_start"));
      pi.on("message_update", () => observed.push("message_update"));
      pi.on("message_end", () => observed.push("message_end"));
      pi.on("turn_end", (ev: any) => observed.push(`turn_end:${ev.turnIndex}`));
      pi.on("agent_end", () => observed.push("agent_end"));
      pi.on("agent_settled", () => observed.push("agent_settled"));
      pi.on("model_select", (ev: any) => observed.push(`model_select:${ev.model?.id ?? "none"}`));
      pi.on("thinking_level_select", (ev: any) => observed.push(`thinking:${ev.thinkingLevel}`));
      pi.on("input", (ev: any) => {
        if (ev.text === "CONSUME_ME") {
          observed.push("input:handled");
          return { action: "handled" };
        }
        if (ev.text === "RAW_PROMPT") {
          observed.push("input:transform");
          return { action: "transform", text: "TRANSFORMED_PROMPT" };
        }
        return { action: "continue" };
      });
      pi.on("session_before_fork", () => {
        observed.push(`before_fork:${allowFork ? "allow" : "cancel"}`);
        return allowFork ? undefined : { cancel: true };
      });
      pi.on("session_tree", () => observed.push("session_tree"));
      pi.on("user_bash", (ev: any) => {
        if (ev.command === "intercept-me") {
          observed.push("user_bash:handled");
          return { result: { exitCode: 0, output: "intercepted-bash-output" } };
        }
        return undefined;
      });
    };

    const server = await FabricDaemonServer.start({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgefull1",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      defaultModel: () => ({ provider: "offline", modelId: "m1" }),
      piExtensionFactories: [{ name: "full-lifecycle", factory: fullLifecycleExt }],
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir: path.join(root, "agent"),
      runtimeDir: path.join(root, "run"),
      stateDir: path.join(root, "state"),
      buildHash: "bridgefull1",
    });
    cleanups.push(() => client!.close());

    // 1. Initial model_select + thinking_level_select on createConversation
    const conv = await client!.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      model: "offline/m1",
      thinking: "low",
    });
    expect(observed).toContain("model_select:m1");
    expect(observed).toContain("thinking:low");

    // 2. configure() fires model_select + thinking_level_select
    await client!.configure({ conversationId: conv.id, model: "offline/m2", thinking: "high" });
    expect(observed).toContain("model_select:m2");
    expect(observed).toContain("thinking:high");

    // 3. input `{ action: "handled" }` short-circuits without calling the model!
    const consumed = await client!.submit({ conversationId: conv.id, content: "CONSUME_ME" });
    expect(consumed.submissionId).toBe(0);
    expect(observed).toContain("input:handled");

    // 4. input `{ action: "transform" }` rewrites the prompt + fires full agent/turn/message lifecycle!
    await client!.submit({ conversationId: conv.id, content: "RAW_PROMPT" });
    const settled = await client!.wait(conv.id, 15_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("TRANSFORMED_PROMPT");
    expect(observed).toContain("input:transform");
    expect(observed).toContain("agent_start");
    expect(observed).toContain("turn_start:0");
    expect(observed).toContain("message_start");
    expect(observed).toContain("message_update");
    expect(observed).toContain("message_end");
    expect(observed).toContain("turn_end:0");
    expect(observed).toContain("agent_end");
    expect(observed).toContain("agent_settled");

    // 5. user_bash intercepts `!intercept-me` cleanly!
    const bashRes = await client!.execBash({
      cwd: workDir,
      command: "intercept-me",
      conversationId: conv.id,
    });
    expect(bashRes).toEqual({ exitCode: 0, output: "intercepted-bash-output" });
    expect(observed).toContain("user_bash:handled");

    // 6. session_before_fork cancels when requested, then allows & emits session_tree!
    const entries = await client!.entries({ conversationId: conv.id, limit: 10 });
    const entryId = Number((entries.items[0] as { id: number }).id);
    await expect(client!.fork(conv.id, entryId)).rejects.toThrow(/Fork cancelled by extension/);
    allowFork = true;
    const forked = await client!.fork(conv.id, entryId);
    expect(forked.id).toBeTruthy();
    expect(observed).toContain("before_fork:cancel");
    expect(observed).toContain("before_fork:allow");
    expect(observed).toContain("session_tree");
  });
});
