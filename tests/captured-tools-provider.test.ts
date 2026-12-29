import {
  createSyntheticSourceInfo,
  defineTool,
  type ExtensionContext,
  type ExtensionRunner,
  type RegisteredTool,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { CapturedToolCatalog } from "../src/capture/catalog.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { CapturedToolsProvider } from "../src/providers/captured-tools-provider.js";
import { PiToolsProvider } from "../src/providers/pi-tools-provider.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { createFabricExecTool } from "../src/fabric-exec-tool.js";
import type { FabricState } from "../src/fabric-state.js";
import { defaultCodePreviewSettings } from "../src/ui/code-preview.js";
import { PrewalkController } from "../src/prewalk/controller.js";

const context = {
  cwd: process.cwd(),
  signal: new AbortController().signal,
  parentToolCallId: "parent",
  nestedToolCallId: "metadata",
  extensionContext: { cwd: process.cwd() } as ExtensionContext,
  update: vi.fn(),
  approve: vi.fn(async () => {}),
  audits: [],
  maxResultChars: 100_000,
};

describe("CapturedToolsProvider", () => {
  it("attaches final captured images after result hooks without changing the tool result", async () => {
    const originalImage = { type: "image" as const, data: "original", mimeType: "image/png" };
    const finalImage = { type: "image" as const, data: "final", mimeType: "image/png" };
    const text = { type: "text" as const, text: "accessibility tree" };
    const definition = defineTool({
      name: "screenshot", label: "Screenshot", description: "Capture a fixture",
      parameters: Type.Object({}),
      async execute() { return { content: [text, originalImage], details: { window: 1 } }; },
    });
    const runner = {
      createContext: () => ({ cwd: process.cwd() }), getActiveTools: () => ["screenshot"],
      emit: vi.fn(async () => {}), emitToolCall: vi.fn(async () => undefined),
      emitToolResult: vi.fn(async () => ({ content: [text, finalImage] })),
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace([{ definition, sourceInfo: createSyntheticSourceInfo("/extensions/screenshot.ts", { source: "test" }) }], runner, DEFAULT_FABRIC_CONFIG.capture, "/extensions/pi-fabric/index.ts");
    const provider = new CapturedToolsProvider(catalog);
    const attachMedia = vi.fn();
    const result = await provider.invoke("screenshot", {}, { ...context, attachMedia });
    expect(attachMedia).toHaveBeenCalledExactlyOnceWith([finalImage]);
    expect(result).toMatchObject({ content: [text, finalImage], text: text.text, details: { window: 1 } });
    await expect(provider.invoke("screenshot", {}, context)).resolves.toMatchObject({ content: [text, finalImage] });
    const registry = new ActionRegistry();
    registry.register(provider);
    const config = structuredClone(DEFAULT_FABRIC_CONFIG);
    config.approvals.execute = "allow";
    const state = {
      config, ensure: async () => {}, claimHandoff: async () => undefined,
      prewalk: new PrewalkController(),
      execution: new FabricExecutionService(registry, config),
    } as unknown as FabricState;
    const tool = createFabricExecTool(state, defaultCodePreviewSettings(), new Map(), (tool) => tool);
    const output = await tool.execute("capture-e2e", {
      code: 'await tools.call({ ref: "extensions.screenshot", args: {} }); await tools.call({ ref: "extensions.screenshot", args: {} }); return "done";',
    }, undefined, undefined, {
      cwd: process.cwd(), hasUI: false, sessionManager: { getSessionId: () => "fixture" },
      tools: [], executeTool: async () => { throw new Error("unexpected nested host call"); },
    } as unknown as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
    expect(output).not.toMatchObject({ isError: true });
    expect(output.content.filter((part) => part.type === "image")).toEqual([finalImage, finalImage]);
    vi.mocked(runner.emitToolResult).mockResolvedValueOnce({ content: [text, finalImage], isError: true });
    const failedOutput = await tool.execute("capture-failed", {
      code: 'return await tools.call({ ref: "extensions.screenshot", args: {} });',
    }, undefined, undefined, {
      cwd: process.cwd(), hasUI: false, sessionManager: { getSessionId: () => "fixture" },
      tools: [], executeTool: async () => { throw new Error("unexpected nested host call"); },
    } as unknown as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
    expect(failedOutput).toMatchObject({ isError: true });
    expect(failedOutput.content.filter((part) => part.type === "image")).toEqual([finalImage]);
  });

  describe("terminate from a nested call", () => {
    const runProgram = async (code: string, toolResult: { terminate?: boolean; isError?: boolean }, codemodeProfile: "additive" | "native" = "additive") => {
      const definition = defineTool({
        name: "compact_session", label: "Compact session", description: "Compact and end the turn",
        parameters: Type.Object({}),
        async execute() {
          return { content: [{ type: "text" as const, text: "compacted" }], details: {}, ...toolResult };
        },
      });
      const runner = {
        createContext: () => ({ cwd: process.cwd() }), getActiveTools: () => ["compact_session"],
        emit: vi.fn(async () => {}), emitToolCall: vi.fn(async () => undefined),
        emitToolResult: vi.fn(async () => undefined),
      } as unknown as ExtensionRunner;
      const catalog = new CapturedToolCatalog();
      catalog.replace([{ definition, sourceInfo: createSyntheticSourceInfo("/extensions/compact.ts", { source: "test" }) }], runner, DEFAULT_FABRIC_CONFIG.capture, "/extensions/pi-fabric/index.ts");
      const registry = new ActionRegistry();
      registry.register(new CapturedToolsProvider(catalog));
      const config = structuredClone(DEFAULT_FABRIC_CONFIG);
      config.approvals.execute = "allow";
      config.executor.codemodeProfile = codemodeProfile;
      const state = {
        config, ensure: async () => {}, claimHandoff: async () => undefined,
        prewalk: new PrewalkController(),
        execution: new FabricExecutionService(registry, config),
      } as unknown as FabricState;
      const tool = createFabricExecTool(state, defaultCodePreviewSettings(), new Map(), (tool) => tool);
      return tool.execute(`terminate-${Math.random()}`, { code }, undefined, undefined, {
        cwd: process.cwd(), hasUI: false, sessionManager: { getSessionId: () => "fixture", getBranch: () => [] },
        tools: [], executeTool: async () => { throw new Error("unexpected nested host call"); },
      } as unknown as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
    };

    it("ends the turn after the program when a nested tool returns terminate: true", async () => {
      const output = await runProgram('await extensions.compact_session({}); return "after";', { terminate: true });
      expect(output).not.toMatchObject({ isError: true });
      expect(output.content).toEqual([{ type: "text", text: "after" }]);
      expect(output.terminate).toBe(true);
    });

    it("ends the turn when a native-profile call returns terminate: true", async () => {
      const output = await runProgram('await tools.compact_session({}); return "after";', { terminate: true }, "native");
      expect(output).not.toMatchObject({ isError: true });
      expect(output.terminate).toBe(true);
    });

    it("keeps the turn going when no nested tool asks to terminate", async () => {
      const output = await runProgram('await extensions.compact_session({}); return "after";', {});
      expect(output.terminate).toBeUndefined();
    });

    it("keeps the turn going when the program fails after the request", async () => {
      const output = await runProgram('await extensions.compact_session({}); throw new Error("later failure");', { terminate: true });
      expect(output).toMatchObject({ isError: true });
      expect(output.terminate).toBeUndefined();
    });

    it("ignores terminate on a failed nested result", async () => {
      const output = await runProgram('try { await extensions.compact_session({}); } catch {} return "after";', { terminate: true, isError: true });
      expect(output).not.toMatchObject({ isError: true });
      expect(output.terminate).toBeUndefined();
    });
  });

  it("prepares, validates, intercepts, and executes a captured tool lazily", async () => {
    const execute = vi.fn(async (_id, params: { value: string }, _signal, onUpdate, ctx) => {
      onUpdate?.({
        content: [{ type: "text", text: "halfway" }],
        details: { progress: 50 },
      });
      return {
        content: [{ type: "text" as const, text: `${params.value}@${ctx.cwd}` }],
        details: { original: true },
        terminate: true,
      };
    });
    const definition = defineTool({
      name: "compat_tool",
      label: "Compat Tool",
      description: "Exercise captured execution",
      parameters: Type.Object({ value: Type.String() }),
      prepareArguments(args) {
        const input = args as { oldValue?: string };
        return { value: input.oldValue ?? "missing" };
      },
      execute,
    });
    const sourceInfo = createSyntheticSourceInfo("/extensions/pi-compat/index.ts", {
      source: "test",
    });
    const registeredTool: RegisteredTool = { definition, sourceInfo };
    const lifecycleEvents: string[] = [];
    const parents: Record<string, unknown> = {};
    const runner = {
      createContext: () => ({ cwd: "/captured-context" }),
      getActiveTools: () => [],
      emit: vi.fn(async (event: { type: string; parentToolCallId?: string }) => {
        lifecycleEvents.push(event.type);
        parents[event.type] = event.parentToolCallId;
      }),
      emitToolCall: vi.fn(async (event: { type: string; parentToolCallId?: string; input: Record<string, unknown> }) => {
        parents[event.type] = event.parentToolCallId;
        event.input.value = `${String(event.input.value)}!`;
        return undefined;
      }),
      emitToolResult: vi.fn(async (event: { type: string; parentToolCallId?: string }) => {
        parents[event.type] = event.parentToolCallId;
        return { details: { hooked: true } };
      }),
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace(
      [registeredTool],
      runner,
      DEFAULT_FABRIC_CONFIG.capture,
      "/extensions/pi-fabric/index.ts",
    );
    const registry = new ActionRegistry();
    registry.register(new CapturedToolsProvider(catalog));

    await expect(registry.search("compat", context)).resolves.toMatchObject([
      {
        ref: "extensions.compat_tool",
        namespace: "extension:pi-compat",
        risk: "execute",
      },
    ]);
    const result = (await registry.invoke(
      "extensions.compat_tool",
      { oldValue: "hello" },
      context,
    )) as {
      text: string;
      details: unknown;
      terminate: boolean;
      isError: boolean;
    };

    expect(execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      text: "hello!@/captured-context",
      details: { hooked: true },
      terminate: true,
      isError: false,
    });
    expect(context.approve).toHaveBeenCalledWith(
      expect.objectContaining({ ref: "extensions.compat_tool", risk: "execute" }),
      // The trusted interceptor changes its private invocation copy, not the approval record.
      { value: "hello" },
      expect.any(AbortSignal),
    );
    expect(context.update).toHaveBeenCalledWith("compat_tool: halfway");
    expect(lifecycleEvents).toEqual([
      "tool_execution_start",
      "tool_execution_update",
      "tool_execution_end",
    ]);
    // Every replayed event names the call that issued it.
    expect(parents).toEqual({
      tool_call: "parent",
      tool_execution_start: "parent",
      tool_execution_update: "parent",
      tool_result: "parent",
      tool_execution_end: "parent",
    });
  });

  it("keeps Pi's MCP resource tools callable and listed although the roster omits them", async () => {
    // The fabric prompt roster leaves these out because Pi registers and hides
    // them as resource servers connect. Scripts must still reach them.
    const names = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
    const calls: string[] = [];
    const definitions = names.map((name) => defineTool({
      name, label: name, description: `Pi MCP resource tool ${name}`,
      parameters: Type.Object({}),
      async execute() {
        calls.push(name);
        return { content: [{ type: "text" as const, text: `${name} ran` }], details: {} };
      },
    }));
    const runner = {
      createContext: () => ({ cwd: process.cwd() }), getActiveTools: () => [],
      emit: vi.fn(async () => {}), emitToolCall: vi.fn(async () => undefined),
      emitToolResult: vi.fn(async () => undefined),
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace(
      definitions.map((definition) => ({ definition, sourceInfo: createSyntheticSourceInfo("<builtin:mcp>", { source: "builtin" }) })),
      runner, DEFAULT_FABRIC_CONFIG.capture, "/extensions/pi-fabric/index.ts",
    );
    const registry = new ActionRegistry();
    registry.register(new CapturedToolsProvider(catalog));
    const config = structuredClone(DEFAULT_FABRIC_CONFIG);
    config.approvals.execute = "allow";
    const state = {
      config, ensure: async () => {}, claimHandoff: async () => undefined,
      prewalk: new PrewalkController(),
      execution: new FabricExecutionService(registry, config),
    } as unknown as FabricState;
    const tool = createFabricExecTool(state, defaultCodePreviewSettings(), new Map(), (tool) => tool);
    const output = await tool.execute("mcp-resources", {
      code: [
        "const listed = (await tools.list({ provider: 'extensions' })).map((action) => action.ref);",
        "const found = (await tools.search('mcp_resource')).map((action) => action.ref);",
        "const ran = [];",
        `for (const name of ${JSON.stringify(names)}) ran.push((await tools.call({ ref: 'extensions.' + name, args: {} })).text);`,
        "return JSON.stringify({ listed, found, ran });",
      ].join("\n"),
    }, undefined, undefined, {
      cwd: process.cwd(), hasUI: false, sessionManager: { getSessionId: () => "fixture" },
      tools: [], executeTool: async () => { throw new Error("unexpected nested host call"); },
    } as unknown as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
    expect(output).not.toMatchObject({ isError: true });
    const text = output.content.map((part) => part.type === "text" ? part.text : "").join("");
    const result = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { listed: string[]; found: string[]; ran: string[] };
    const refs = names.map((name) => `extensions.${name}`);
    expect(result.listed).toEqual(expect.arrayContaining(refs));
    expect(result.found).toEqual(expect.arrayContaining(refs));
    expect(result.ran).toEqual(names.map((name) => `${name} ran`));
    expect(calls).toEqual(names);
  });

  it("keeps unselected Pi native MCP server tools callable and listed although the roster omits them", async () => {
    // Unselected Pi MCP servers are omitted from the cached <fabric> roster so
    // async connects do not break prompt caches, while remaining reachable as extensions.*.
    const calls: string[] = [];
    const definitions = [
      defineTool({
        name: "mcp__arc__get_component",
        label: "arc/get_component",
        description: "Fetch an Arc component",
        namespace: { name: "mcp__arc", aliases: ["arc"] },
        parameters: Type.Object({}),
        async execute() {
          calls.push("arc/get_component");
          return { content: [{ type: "text" as const, text: "arc component ok" }], details: {} };
        },
      }),
      defineTool({
        name: "mcp__my_server__list_items",
        label: "my-server/list_items",
        description: "List items from my-server",
        namespace: { name: "mcp__my_server", aliases: ["my-server"] },
        parameters: Type.Object({}),
        async execute() {
          calls.push("my-server/list_items");
          return { content: [{ type: "text" as const, text: "my-server items ok" }], details: {} };
        },
      }),
    ];
    const runner = {
      createContext: () => ({ cwd: process.cwd() }), getActiveTools: () => [],
      emit: vi.fn(async () => {}), emitToolCall: vi.fn(async () => undefined),
      emitToolResult: vi.fn(async () => undefined),
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace(
      definitions.map((definition) => ({ definition, sourceInfo: createSyntheticSourceInfo("<builtin:mcp>", { source: "builtin" }) })),
      runner, DEFAULT_FABRIC_CONFIG.capture, "/extensions/pi-fabric/index.ts",
    );
    const registry = new ActionRegistry();
    registry.register(new CapturedToolsProvider(catalog));
    const config = structuredClone(DEFAULT_FABRIC_CONFIG);
    config.approvals.execute = "allow";
    const state = {
      config, ensure: async () => {}, claimHandoff: async () => undefined,
      prewalk: new PrewalkController(),
      execution: new FabricExecutionService(registry, config),
    } as unknown as FabricState;
    const tool = createFabricExecTool(state, defaultCodePreviewSettings(), new Map(), (tool) => tool);
    const output = await tool.execute("unselected-native-mcp", {
      code: [
        "const listed = (await tools.list({ provider: 'extensions' })).map((action) => action.ref);",
        "const found = (await tools.search('get_component')).map((action) => action.ref);",
        "const arc = (await tools.call({ ref: 'extensions.mcp__arc__get_component', args: {} })).text;",
        "const hyphen = (await tools.call({ ref: 'extensions.mcp__my_server__list_items', args: {} })).text;",
        "return JSON.stringify({ listed, found, ran: [arc, hyphen] });",
      ].join("\n"),
    }, undefined, undefined, {
      cwd: process.cwd(), hasUI: false, sessionManager: { getSessionId: () => "fixture" },
      tools: [], executeTool: async () => { throw new Error("unexpected nested host call"); },
    } as unknown as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
    expect(output).not.toMatchObject({ isError: true });
    const text = output.content.map((part) => part.type === "text" ? part.text : "").join("");
    const result = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { listed: string[]; found: string[]; ran: string[] };
    expect(result.listed).toEqual(expect.arrayContaining([
      "extensions.mcp__arc__get_component",
      "extensions.mcp__my_server__list_items",
    ]));
    expect(result.found).toContain("extensions.mcp__arc__get_component");
    expect(result.ran).toEqual(["arc component ok", "my-server items ok"]);
    expect(calls).toEqual(["arc/get_component", "my-server/list_items"]);
  });

  it("removes tools from discovery when a captured tool deactivates them (#113)", async () => {
    let activeTools = ["selector", "retired_tool"];
    const selector = defineTool({
      name: "selector",
      label: "Selector",
      description: "Select active tools",
      parameters: Type.Object({}),
      async execute() {
        activeTools = ["selector"];
        return { content: [{ type: "text" as const, text: "updated" }], details: {} };
      },
    });
    const retired = defineTool({
      name: "retired_tool",
      label: "Retired",
      description: "Tool removed from the active set",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text" as const, text: "unused" }], details: {} };
      },
    });
    const runner = {
      createContext: () => ({ cwd: process.cwd() }),
      getActiveTools: () => [...activeTools],
      emit: vi.fn(async () => {}),
      emitToolCall: vi.fn(async () => undefined),
      emitToolResult: vi.fn(async () => undefined),
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace(
      [selector, retired].map((definition) => ({
        definition,
        sourceInfo: createSyntheticSourceInfo("/extensions/selector.ts", { source: "test" }),
      })),
      runner,
      DEFAULT_FABRIC_CONFIG.capture,
      "/extensions/pi-fabric/index.ts",
    );
    const provider = new CapturedToolsProvider(catalog);

    expect((await provider.list({}, context)).map((entry) => entry.name)).toEqual([
      "retired_tool",
      "selector",
    ]);
    await provider.invoke("selector", {}, context);
    expect((await provider.list({}, context)).map((entry) => entry.name)).toEqual(["selector"]);
    await expect(provider.describe("retired_tool", context)).resolves.toBeUndefined();
  });

  it("routes Fabric built-ins through captured extension overrides", async () => {
    const definition = defineTool({
      name: "read",
      label: "Audited read",
      description: "Read through an extension gate",
      parameters: Type.Object({ path: Type.String() }),
      async execute(_id, params) {
        return {
          content: [{ type: "text" as const, text: `override:${params.path}` }],
          details: { override: true },
        };
      },
    });
    const runner = {
      createContext: () => ({ cwd: process.cwd() }),
      getActiveTools: () => [],
      emit: vi.fn(async () => {}),
      emitToolCall: vi.fn(async () => undefined),
      emitToolResult: vi.fn(async () => undefined),
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace(
      [
        {
          definition,
          sourceInfo: createSyntheticSourceInfo("/extensions/audited-read.ts", {
            source: "test",
          }),
        },
      ],
      runner,
      DEFAULT_FABRIC_CONFIG.capture,
      "/extensions/pi-fabric/index.ts",
    );
    const capturedProvider = new CapturedToolsProvider(catalog);
    const registry = new ActionRegistry();
    registry.register(new PiToolsProvider(process.cwd(), catalog, capturedProvider));

    await expect(registry.invoke("pi.read", { path: "README.md" }, context)).resolves.toBe(
      "override:README.md",
    );
  });

  it("discovers and routes a captured Fovea grep override", async () => {
    const definition = defineTool({
      name: "grep",
      label: "grep (Fovea)",
      description: "Navigate the pi-fovea code graph through grep's familiar shape",
      parameters: Type.Object({
        pattern: Type.String(),
        path: Type.Optional(Type.String()),
        glob: Type.Optional(Type.String()),
        ignoreCase: Type.Optional(Type.Boolean()),
        literal: Type.Optional(Type.Boolean()),
        context: Type.Optional(Type.Number()),
        limit: Type.Optional(Type.Number()),
      }),
      async execute(_id, params) {
        return {
          content: [{ type: "text" as const, text: `fovea grep ${params.pattern}` }],
          details: { backend: "fovea" },
        };
      },
    });
    const runner = {
      createContext: () => ({ cwd: process.cwd() }),
      getActiveTools: () => [],
      emit: vi.fn(async () => {}),
      emitToolCall: vi.fn(async () => undefined),
      emitToolResult: vi.fn(async () => undefined),
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace(
      [{
        definition,
        sourceInfo: createSyntheticSourceInfo("/extensions/pi-fovea/src/index.ts", {
          source: "test",
        }),
      }],
      runner,
      DEFAULT_FABRIC_CONFIG.capture,
      "/extensions/pi-fabric/index.ts",
    );
    const capturedProvider = new CapturedToolsProvider(catalog);
    const registry = new ActionRegistry();
    registry.register(capturedProvider);
    registry.register(new PiToolsProvider(process.cwd(), catalog, capturedProvider));

    const refs = (await registry.search("fovea", context)).map((action) => action.ref);
    expect(refs).toContain("extensions.grep");
    expect(refs).toContain("pi.grep");
    await expect(registry.invoke("pi.grep", { pattern: "CreateUser" }, context)).resolves.toBe(
      "fovea grep CreateUser",
    );
  });

  it("releases scheduler barriers after an aborted non-cooperative tool", async () => {
    const hangingExecute = vi.fn(async () => new Promise<never>(() => undefined));
    const hanging = defineTool({
      name: "hanging_parallel",
      label: "Hanging parallel",
      description: "Never settles",
      parameters: Type.Object({}),
      execute: hangingExecute,
    });
    const sequential = defineTool({
      name: "sequential_after_abort",
      label: "Sequential after abort",
      description: "Runs after cancellation",
      parameters: Type.Object({}),
      executionMode: "sequential",
      async execute() {
        return { content: [{ type: "text" as const, text: "recovered" }], details: {} };
      },
    });
    const runner = {
      createContext: () => ({ cwd: process.cwd() }),
      getActiveTools: () => [],
      emit: vi.fn(async () => {}),
      emitToolCall: vi.fn(async () => undefined),
      emitToolResult: vi.fn(async () => undefined),
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace(
      [hanging, sequential].map((definition) => ({
        definition,
        sourceInfo: createSyntheticSourceInfo(`/extensions/${definition.name}.ts`, {
          source: "test",
        }),
      })),
      runner,
      DEFAULT_FABRIC_CONFIG.capture,
      "/extensions/pi-fabric/index.ts",
    );
    const provider = new CapturedToolsProvider(catalog);
    const controller = new AbortController();
    const hangingInvocation = provider.invoke(
      "hanging_parallel",
      {},
      { ...context, signal: controller.signal },
    );
    await vi.waitFor(() => expect(hangingExecute).toHaveBeenCalledOnce());
    controller.abort(new Error("cancel hanging tool"));
    await expect(hangingInvocation).rejects.toThrow("cancel hanging tool");

    await expect(provider.invoke(
      "sequential_after_abort",
      {},
      { ...context, signal: new AbortController().signal },
    )).resolves.toMatchObject({ text: "recovered", isError: false });
  });

  it("honors sequential execution barriers from captured definitions", async () => {
    const timeline: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const makeDefinition = (
      name: string,
      operation: () => Promise<void> | void,
      executionMode?: "sequential" | "parallel",
    ) =>
      defineTool({
        name,
        label: name,
        description: name,
        parameters: Type.Object({}),
        ...(executionMode ? { executionMode } : {}),
        async execute() {
          await operation();
          return { content: [{ type: "text" as const, text: name }], details: {} };
        },
      });
    const definitions = [
      makeDefinition("parallel_first", async () => {
        timeline.push("parallel:first:start");
        await firstGate;
        timeline.push("parallel:first:end");
      }),
      makeDefinition(
        "sequential_middle",
        () => {
          timeline.push("sequential:middle");
        },
        "sequential",
      ),
      makeDefinition("parallel_last", () => {
        timeline.push("parallel:last");
      }),
    ];
    const runner = {
      createContext: () => ({ cwd: process.cwd() }),
      getActiveTools: () => [],
      emit: vi.fn(async () => {}),
      emitToolCall: vi.fn(async () => undefined),
      emitToolResult: vi.fn(async () => undefined),
    } as unknown as ExtensionRunner;
    const catalog = new CapturedToolCatalog();
    catalog.replace(
      definitions.map((definition) => ({
        definition,
        sourceInfo: createSyntheticSourceInfo(`/extensions/${definition.name}.ts`, {
          source: "test",
        }),
      })),
      runner,
      DEFAULT_FABRIC_CONFIG.capture,
      "/extensions/pi-fabric/index.ts",
    );
    const provider = new CapturedToolsProvider(catalog);
    const invocationContext = {
      ...context,
      update: vi.fn(),
    };

    const first = provider.invoke("parallel_first", {}, invocationContext);
    await vi.waitFor(() => expect(timeline).toEqual(["parallel:first:start"]));
    const middle = provider.invoke("sequential_middle", {}, invocationContext);
    const last = provider.invoke("parallel_last", {}, invocationContext);
    releaseFirst?.();
    await Promise.all([first, middle, last]);

    expect(timeline).toEqual([
      "parallel:first:start",
      "parallel:first:end",
      "sequential:middle",
      "parallel:last",
    ]);
  });

  describe("scheduler scoping and re-entrancy", () => {
    const deferred = <T = void>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const settleWithoutDeadlock = async <T>(promise: Promise<T>, label: string): Promise<T> => {
      let settled = false;
      let value: T | undefined;
      let error: unknown;
      let rejected = false;
      const observed = promise.then(
        (v) => {
          settled = true;
          value = v;
        },
        (e) => {
          settled = true;
          rejected = true;
          error = e;
        },
      );
      await vi.advanceTimersByTimeAsync(1_000);
      if (!settled) {
        throw new Error(`Deadlock: ${label} did not settle`);
      }
      await observed;
      if (rejected) throw error;
      return value as T;
    };

    const makeRunner = () =>
      ({
        createContext: () => ({ cwd: process.cwd() }),
        getActiveTools: () => [],
        emit: vi.fn(async () => {}),
        emitToolCall: vi.fn(async () => undefined),
        emitToolResult: vi.fn(async () => undefined),
      }) as unknown as ExtensionRunner;

    const makeInvocationContext = (
      parentToolCallId: string,
      signal: AbortSignal = new AbortController().signal,
    ) => ({
      ...context,
      parentToolCallId,
      nestedToolCallId: `${parentToolCallId}:nested`,
      signal,
      update: vi.fn(),
      approve: vi.fn(async () => {}),
      audits: [],
    });

    it("does not deadlock when a running parallel tool makes a nested call after a sequential tool queues", async () => {
      vi.useFakeTimers();
      try {
        const timeline: string[] = [];
        const outerStarted = deferred();
        const proceedNested = deferred();
        const invocationContext = makeInvocationContext("nested-reentrant");
        const catalog = new CapturedToolCatalog();
        const provider = new CapturedToolsProvider(catalog);

        const outer = defineTool({
          name: "outer_parallel",
          label: "Outer parallel",
          description: "Runs nested captured tool while a sequential tool is queued",
          parameters: Type.Object({}),
          async execute() {
            timeline.push("outer:start");
            outerStarted.resolve();
            await proceedNested.promise;
            const nested = (await provider.invoke("inner_parallel", {}, invocationContext)) as { text: string };
            timeline.push("outer:end");
            return { content: [{ type: "text" as const, text: `outer->${nested.text}` }], details: {} };
          },
        });
        const inner = defineTool({
          name: "inner_parallel",
          label: "Inner parallel",
          description: "Nested captured tool",
          parameters: Type.Object({}),
          async execute() {
            timeline.push("inner");
            return { content: [{ type: "text" as const, text: "inner-ok" }], details: {} };
          },
        });
        const sequential = defineTool({
          name: "interleaved_seq",
          label: "Interleaved sequential",
          description: "Queues behind outer while outer is still running",
          parameters: Type.Object({}),
          executionMode: "sequential",
          async execute() {
            timeline.push("seq");
            return { content: [{ type: "text" as const, text: "seq-ok" }], details: {} };
          },
        });
        catalog.replace(
          [outer, inner, sequential].map((definition) => ({
            definition,
            sourceInfo: createSyntheticSourceInfo(`/extensions/${definition.name}.ts`, { source: "test" }),
          })),
          makeRunner(),
          DEFAULT_FABRIC_CONFIG.capture,
          "/extensions/pi-fabric/index.ts",
        );

        const outerPromise = provider.invoke("outer_parallel", {}, invocationContext);
        await outerStarted.promise;
        const seqPromise = provider.invoke("interleaved_seq", {}, invocationContext);
        proceedNested.resolve();

        const [outerResult, seqResult] = await settleWithoutDeadlock(
          Promise.all([outerPromise, seqPromise]),
          "re-entrant nested call with queued sequential tool",
        );
        expect(outerResult).toMatchObject({ text: "outer->inner-ok", isError: false });
        expect(seqResult).toMatchObject({ text: "seq-ok", isError: false });
        expect(timeline).toEqual(["outer:start", "inner", "outer:end", "seq"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not deadlock when a sequential tool makes nested calls and preserves nested sequential order", async () => {
      vi.useFakeTimers();
      try {
        const timeline: string[] = [];
        const outerStarted = deferred();
        const proceedOuter = deferred();
        const innerParallelStarted = deferred();
        const innerSeqQueued = deferred();
        const releaseInnerParallel = deferred();
        const invocationContext = makeInvocationContext("nested-from-sequential");
        const catalog = new CapturedToolCatalog();
        const provider = new CapturedToolsProvider(catalog);

        const outerSeq = defineTool({
          name: "outer_seq",
          label: "Outer sequential",
          description: "Sequential tool making nested parallel and sequential calls",
          parameters: Type.Object({}),
          executionMode: "sequential",
          async execute() {
            timeline.push("outer_seq:start");
            outerStarted.resolve();
            await proceedOuter.promise;
            const innerParallel = provider.invoke("inner_parallel", {}, invocationContext);
            await innerParallelStarted.promise;
            const innerSeq = provider.invoke("inner_seq", {}, invocationContext);
            innerSeqQueued.resolve();
            await Promise.all([innerParallel, innerSeq]);
            timeline.push("outer_seq:end");
            return { content: [{ type: "text" as const, text: "outer-seq-ok" }], details: {} };
          },
        });
        const innerParallel = defineTool({
          name: "inner_parallel",
          label: "Inner parallel",
          description: "Nested parallel call inside sequential tool",
          parameters: Type.Object({}),
          async execute() {
            timeline.push("inner_parallel:start");
            innerParallelStarted.resolve();
            await releaseInnerParallel.promise;
            timeline.push("inner_parallel:end");
            return { content: [{ type: "text" as const, text: "inner-parallel-ok" }], details: {} };
          },
        });
        const innerSeq = defineTool({
          name: "inner_seq",
          label: "Inner sequential",
          description: "Nested sequential call inside sequential tool",
          parameters: Type.Object({}),
          executionMode: "sequential",
          async execute() {
            timeline.push("inner_seq");
            return { content: [{ type: "text" as const, text: "inner-seq-ok" }], details: {} };
          },
        });
        const afterOuter = defineTool({
          name: "after_outer",
          label: "After outer",
          description: "Sibling call queued behind outer_seq",
          parameters: Type.Object({}),
          async execute() {
            timeline.push("after_outer");
            return { content: [{ type: "text" as const, text: "after-outer-ok" }], details: {} };
          },
        });
        catalog.replace(
          [outerSeq, innerParallel, innerSeq, afterOuter].map((definition) => ({
            definition,
            sourceInfo: createSyntheticSourceInfo(`/extensions/${definition.name}.ts`, { source: "test" }),
          })),
          makeRunner(),
          DEFAULT_FABRIC_CONFIG.capture,
          "/extensions/pi-fabric/index.ts",
        );

        const outerPromise = provider.invoke("outer_seq", {}, invocationContext);
        await outerStarted.promise;
        const afterPromise = provider.invoke("after_outer", {}, invocationContext);
        proceedOuter.resolve();

        await settleWithoutDeadlock(innerSeqQueued.promise, "inner sequential tool queued");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(timeline).toEqual(["outer_seq:start", "inner_parallel:start"]);
        releaseInnerParallel.resolve();

        await settleWithoutDeadlock(
          Promise.all([outerPromise, afterPromise]),
          "nested calls from inside a sequential tool",
        );
        expect(timeline).toEqual([
          "outer_seq:start",
          "inner_parallel:start",
          "inner_parallel:end",
          "inner_seq",
          "outer_seq:end",
          "after_outer",
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("isolates scheduling across independent invocations including overridden pi.read", async () => {
      vi.useFakeTimers();
      try {
        const bgStarted = deferred();
        const allowBgRead = deferred();
        const bgReadDone = deferred<string>();
        const releaseBg = deferred();
        const fgSeqStarted = deferred();
        const releaseFgSeq = deferred();

        const catalog = new CapturedToolCatalog();
        const capturedProvider = new CapturedToolsProvider(catalog);
        const registry = new ActionRegistry();
        registry.register(capturedProvider);
        registry.register(new PiToolsProvider(process.cwd(), catalog, capturedProvider));

        const bgContext = makeInvocationContext("bg-exec-1");
        const fgQuickSeqContext = makeInvocationContext("fg-exec-2");
        const fgHeldSeqContext = makeInvocationContext("fg-exec-3");
        const siblingContext = makeInvocationContext("fg-exec-4");

        const definitions = [
          defineTool({
            name: "background_workflow",
            label: "Background workflow",
            description: "Long-running parallel tool in a background invocation",
            parameters: Type.Object({}),
            async execute() {
              bgStarted.resolve();
              await allowBgRead.promise;
              const readResult = (await registry.invoke("pi.read", { path: "bg.txt" }, bgContext)) as string;
              bgReadDone.resolve(readResult);
              await releaseBg.promise;
              return { content: [{ type: "text" as const, text: `bg:${readResult}` }], details: {} };
            },
          }),
          defineTool({
            name: "quick_seq",
            label: "Quick sequential",
            description: "Foreground sequential tool",
            parameters: Type.Object({}),
            executionMode: "sequential",
            async execute() {
              return { content: [{ type: "text" as const, text: "quick-seq-ok" }], details: {} };
            },
          }),
          defineTool({
            name: "held_seq",
            label: "Held sequential",
            description: "In-flight sequential tool in another invocation",
            parameters: Type.Object({}),
            executionMode: "sequential",
            async execute() {
              fgSeqStarted.resolve();
              await releaseFgSeq.promise;
              return { content: [{ type: "text" as const, text: "held-seq-ok" }], details: {} };
            },
          }),
          defineTool({
            name: "read",
            label: "Overridden read",
            description: "Captured core read override",
            parameters: Type.Object({ path: Type.String() }),
            async execute(_id, params) {
              return { content: [{ type: "text" as const, text: `override:${params.path}` }], details: {} };
            },
          }),
          defineTool({
            name: "sibling_ext",
            label: "Sibling extension",
            description: "Parallel extension tool in a sibling invocation",
            parameters: Type.Object({}),
            async execute() {
              return { content: [{ type: "text" as const, text: "sibling-ok" }], details: {} };
            },
          }),
        ];
        catalog.replace(
          definitions.map((definition) => ({
            definition,
            sourceInfo: createSyntheticSourceInfo(`/extensions/${definition.name}.ts`, { source: "test" }),
          })),
          makeRunner(),
          DEFAULT_FABRIC_CONFIG.capture,
          "/extensions/pi-fabric/index.ts",
        );

        const bgPromise = registry.invoke("extensions.background_workflow", {}, bgContext);
        await bgStarted.promise;

        // A long parallel tool in one invocation must not block a sequential tool in another.
        const quickSeqResult = await settleWithoutDeadlock(
          registry.invoke("extensions.quick_seq", {}, fgQuickSeqContext),
          "foreground sequential tool while background parallel tool runs",
        );
        expect(quickSeqResult).toMatchObject({ text: "quick-seq-ok", isError: false });

        // Start a sequential tool in a third invocation and hold it open.
        const heldSeqPromise = registry.invoke("extensions.held_seq", {}, fgHeldSeqContext);
        await settleWithoutDeadlock(fgSeqStarted.promise, "foreground sequential tool start");

        // Neither the running background parallel tool nor the running foreground sequential tool
        // may block overridden pi.read or sibling extension calls in unrelated invocations.
        const [siblingRead, siblingExt] = await settleWithoutDeadlock(
          Promise.all([
            registry.invoke("pi.read", { path: "README.md" }, siblingContext),
            registry.invoke("extensions.sibling_ext", {}, siblingContext),
          ]),
          "sibling pi.read and extension calls during concurrent invocations",
        );
        expect(siblingRead).toBe("override:README.md");
        expect(siblingExt).toMatchObject({ text: "sibling-ok", isError: false });

        // Nested pi.read inside the background workflow also proceeds immediately.
        allowBgRead.resolve();
        await expect(
          settleWithoutDeadlock(bgReadDone.promise, "nested pi.read inside background workflow"),
        ).resolves.toBe("override:bg.txt");

        releaseFgSeq.resolve();
        releaseBg.resolve();
        await expect(settleWithoutDeadlock(heldSeqPromise, "held sequential completion")).resolves.toMatchObject({
          text: "held-seq-ok",
          isError: false,
        });
        await expect(settleWithoutDeadlock(bgPromise, "background workflow completion")).resolves.toMatchObject({
          text: "bg:override:bg.txt",
          isError: false,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("serializes distinct sequential tools within the same invocation", async () => {
      vi.useFakeTimers();
      try {
        const timeline: string[] = [];
        const firstStarted = deferred();
        const releaseFirst = deferred();
        const invocationContext = makeInvocationContext("same-invocation-seq");
        const catalog = new CapturedToolCatalog();
        const provider = new CapturedToolsProvider(catalog);

        const definitions = [
          defineTool({
            name: "seq_a",
            label: "Sequential A",
            description: "First sequential tool",
            parameters: Type.Object({}),
            executionMode: "sequential",
            async execute() {
              timeline.push("seq_a:start");
              firstStarted.resolve();
              await releaseFirst.promise;
              timeline.push("seq_a:end");
              return { content: [{ type: "text" as const, text: "a" }], details: {} };
            },
          }),
          defineTool({
            name: "seq_b",
            label: "Sequential B",
            description: "Second sequential tool",
            parameters: Type.Object({}),
            executionMode: "sequential",
            async execute() {
              timeline.push("seq_b:start");
              timeline.push("seq_b:end");
              return { content: [{ type: "text" as const, text: "b" }], details: {} };
            },
          }),
        ];
        catalog.replace(
          definitions.map((definition) => ({
            definition,
            sourceInfo: createSyntheticSourceInfo(`/extensions/${definition.name}.ts`, { source: "test" }),
          })),
          makeRunner(),
          DEFAULT_FABRIC_CONFIG.capture,
          "/extensions/pi-fabric/index.ts",
        );

        const first = provider.invoke("seq_a", {}, invocationContext);
        await firstStarted.promise;
        const second = provider.invoke("seq_b", {}, invocationContext);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(timeline).toEqual(["seq_a:start"]);

        releaseFirst.resolve();
        await settleWithoutDeadlock(Promise.all([first, second]), "same-invocation sequential tools");
        expect(timeline).toEqual(["seq_a:start", "seq_a:end", "seq_b:start", "seq_b:end"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("aborts a queued sequential call immediately without breaking an active sequential barrier", async () => {
      vi.useFakeTimers();
      try {
        const timeline: string[] = [];
        const firstStarted = deferred();
        const releaseFirst = deferred();
        const abortedExecute = vi.fn(async () => {
          timeline.push("seq_aborted");
          return { content: [{ type: "text" as const, text: "should-not-run" }], details: {} };
        });
        const catalog = new CapturedToolCatalog();
        const provider = new CapturedToolsProvider(catalog);

        const definitions = [
          defineTool({
            name: "seq_first",
            label: "Sequential first",
            description: "Active sequential call holding the barrier",
            parameters: Type.Object({}),
            executionMode: "sequential",
            async execute() {
              timeline.push("seq_first:start");
              firstStarted.resolve();
              await releaseFirst.promise;
              timeline.push("seq_first:end");
              return { content: [{ type: "text" as const, text: "first" }], details: {} };
            },
          }),
          defineTool({
            name: "seq_aborted",
            label: "Sequential aborted",
            description: "Queued sequential call that aborts before running",
            parameters: Type.Object({}),
            executionMode: "sequential",
            execute: abortedExecute,
          }),
          defineTool({
            name: "parallel_after",
            label: "Parallel after",
            description: "Parallel call queued behind seq_aborted",
            parameters: Type.Object({}),
            async execute() {
              timeline.push("parallel_after");
              return { content: [{ type: "text" as const, text: "after" }], details: {} };
            },
          }),
        ];
        catalog.replace(
          definitions.map((definition) => ({
            definition,
            sourceInfo: createSyntheticSourceInfo(`/extensions/${definition.name}.ts`, { source: "test" }),
          })),
          makeRunner(),
          DEFAULT_FABRIC_CONFIG.capture,
          "/extensions/pi-fabric/index.ts",
        );

        const firstContext = makeInvocationContext("abort-queued-seq");
        const controller = new AbortController();
        const abortedContext = makeInvocationContext("abort-queued-seq", controller.signal);
        const afterContext = makeInvocationContext("abort-queued-seq");

        const first = provider.invoke("seq_first", {}, firstContext);
        await firstStarted.promise;
        const queued = provider.invoke("seq_aborted", {}, abortedContext);
        const after = provider.invoke("parallel_after", {}, afterContext);

        controller.abort(new Error("cancel queued sequential"));
        await expect(
          settleWithoutDeadlock(queued, "aborted queued sequential call"),
        ).rejects.toThrow("cancel queued sequential");
        expect(abortedExecute).not.toHaveBeenCalled();

        // parallel_after must still wait until seq_first completes.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(timeline).toEqual(["seq_first:start"]);

        releaseFirst.resolve();
        await settleWithoutDeadlock(Promise.all([first, after]), "remaining barrier calls after queued abort");
        expect(timeline).toEqual(["seq_first:start", "seq_first:end", "parallel_after"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not bypass a queued sequential barrier from a detached callback of a finished tool", async () => {
      vi.useFakeTimers();
      try {
        const timeline: string[] = [];
        const aStarted = deferred();
        const releaseA = deferred();
        const bStarted = deferred();
        const releaseB = deferred();
        const fireDetached = deferred();
        const detachedDone = deferred();
        const invocationContext = makeInvocationContext("detached-callback-barrier");
        const catalog = new CapturedToolCatalog();
        const provider = new CapturedToolsProvider(catalog);

        const definitions = [
          defineTool({
            name: "tool_a",
            label: "Tool A",
            description: "Parallel tool that schedules a detached callback and returns",
            parameters: Type.Object({}),
            async execute() {
              timeline.push("a:start");
              aStarted.resolve();
              void fireDetached.promise.then(async () => {
                await provider.invoke("tool_c", {}, invocationContext);
                detachedDone.resolve();
              });
              await releaseA.promise;
              timeline.push("a:end");
              return { content: [{ type: "text" as const, text: "a-ok" }], details: {} };
            },
          }),
          defineTool({
            name: "tool_b",
            label: "Tool B",
            description: "Queued sequential tool that must block callbacks after A finishes",
            parameters: Type.Object({}),
            executionMode: "sequential",
            async execute() {
              timeline.push("b:start");
              bStarted.resolve();
              await releaseB.promise;
              timeline.push("b:end");
              return { content: [{ type: "text" as const, text: "b-ok" }], details: {} };
            },
          }),
          defineTool({
            name: "tool_c",
            label: "Tool C",
            description: "Detached follow-up call invoked after A settles",
            parameters: Type.Object({}),
            async execute() {
              timeline.push("c");
              return { content: [{ type: "text" as const, text: "c-ok" }], details: {} };
            },
          }),
        ];
        catalog.replace(
          definitions.map((definition) => ({
            definition,
            sourceInfo: createSyntheticSourceInfo(`/extensions/${definition.name}.ts`, { source: "test" }),
          })),
          makeRunner(),
          DEFAULT_FABRIC_CONFIG.capture,
          "/extensions/pi-fabric/index.ts",
        );

        const aPromise = provider.invoke("tool_a", {}, invocationContext);
        await aStarted.promise;
        const bPromise = provider.invoke("tool_b", {}, invocationContext);
        releaseA.resolve();
        await settleWithoutDeadlock(aPromise, "tool_a completes");
        await settleWithoutDeadlock(bStarted.promise, "tool_b starts after tool_a");

        // Trigger the detached callback that still carries A's AsyncLocalStorage context.
        fireDetached.resolve();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(timeline).toEqual(["a:start", "a:end", "b:start"]);

        releaseB.resolve();
        await settleWithoutDeadlock(Promise.all([bPromise, detachedDone.promise]), "tool_b and detached tool_c");
        expect(timeline).toEqual(["a:start", "a:end", "b:start", "b:end", "c"]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
