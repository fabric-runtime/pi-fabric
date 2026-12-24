import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntime, ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CapturedToolCatalog } from "../src/capture/catalog.js";
import { normalizeFabricConfig } from "../src/config.js";
import { FabricState } from "../src/fabric-state.js";
import { fabricExecutionGuidelines } from "../src/core/execution-guidelines.js";
import { PEER_COORDINATION_GUIDANCE } from "../src/topology/peer-presence.js";

// Pi 1.4 renders the system prompt from named sections and diffs them turn to
// turn. A handler that returns `systemPrompt` forces one opaque prompt instead:
// later handlers' section edits are ignored and the section diff is lost.
type Handler = (event: unknown, context: unknown) => unknown;

const skills = [
  { name: "release-risk", description: "Review launch plans.", filePath: "/skills/release-risk/SKILL.md", baseDir: "/skills/release-risk", disableModelInvocation: false },
];

const extension = (path: string, handlers: Map<string, Handler[]>) => ({
  path, resolvedPath: path, sourceInfo: {}, handlers,
  tools: new Map(), messageRenderers: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(),
});

let registeredGuidelines: string[] | undefined;
const loadFabric = async (): Promise<Map<string, Handler[]>> => {
  registeredGuidelines = undefined;
  vi.spyOn(FabricState.prototype, "bootstrapped", "get").mockReturnValue(true);
  vi.spyOn(FabricState.prototype, "cwd", "get").mockReturnValue(process.cwd());
  vi.spyOn(FabricState.prototype, "config", "get").mockReturnValue(normalizeFabricConfig({}));
  vi.spyOn(CapturedToolCatalog.prototype, "list").mockReturnValue([]);
  const handlers = new Map<string, Handler[]>();
  const pi = {
    events: { emit: vi.fn(), on: vi.fn(() => () => {}) },
    on: vi.fn((name: string, handler: Handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); }),
    getActiveTools: vi.fn(() => ["fabric_exec"]), getAllTools: vi.fn(() => []),
    registerCommand: vi.fn(), registerMessageRenderer: vi.fn(),
    registerTool: vi.fn((definition: { name: string; promptGuidelines?: string[] }) => {
      if (definition.name === "fabric_exec") registeredGuidelines = definition.promptGuidelines;
    }),
    setActiveTools: vi.fn(), sendMessage: vi.fn(), appendEntry: vi.fn(), getThinkingLevel: vi.fn(() => "off"),
  } as unknown as ExtensionAPI;
  const { default: piFabric } = await import("../src/index.js");
  await piFabric(pi);
  // Only the prompt handlers matter here; Fabric's other hooks need a live session.
  return new Map([["before_agent_start", handlers.get("before_agent_start") ?? []]]);
};

// Runs Pi's own before_agent_start pipeline over the given extensions.
const startRun = async (extensions: ReturnType<typeof extension>[], options: { hasUI?: boolean } = {}) => {
  const runner = new ExtensionRunner(extensions as never, createExtensionRuntime(), process.cwd(), {} as never, {} as never);
  const errors: string[] = [];
  runner.onError((error) => { errors.push(error.error); });
  if (options.hasUI !== false) {
    (runner as unknown as { uiContext: unknown }).uiContext = {};
  }
  (runner as unknown as { getModel: () => undefined }).getModel = () => undefined;
  (runner as unknown as { getSignalFn: () => undefined }).getSignalFn = () => undefined;
  let rendered = "";
  const observer = extension("observer", new Map([["before_agent_start", [(event: unknown) => {
    rendered = (event as { systemPrompt: string }).systemPrompt;
  }]]]));
  const result = await runner.emitBeforeAgentStart(
    { messageType: "user", prompt: "inspect" },
    { cwd: "/work", selectedTools: ["fabric_exec"], skills: skills as never,
      toolGuidelines: { fabric_exec: [...fabricExecutionGuidelines(), "Preserve this other extension rule."] } },
  );
  // Render the final prompt the way Pi's later handlers and the session see it.
  await new ExtensionRunner([observer] as never, createExtensionRuntime(), process.cwd(), {} as never, {} as never)
    .emitBeforeAgentStart({ messageType: "user", prompt: "inspect" }, result.systemPromptOptions);
  return { options: result.systemPromptOptions, rendered, errors };
};

describe("Fabric guidance as a Pi prompt section", () => {
  beforeAll(() => import("../src/index.js"), 60_000);
  afterEach(() => { vi.restoreAllMocks(); });

  it("adds a fabric section and keeps a later extension's section instead of forcing the prompt", async () => {
    const fabric = extension("pi-fabric", await loadFabric());
    const later = extension("later", new Map([["before_agent_start", [(event: unknown) => {
      (event as { systemPromptOptions: { sections: Record<string, string> } }).systemPromptOptions.sections.later_notes = "Later extension notes.";
    }]]]));
    const { options, rendered, errors } = await startRun([fabric, later]);
    expect(errors).toEqual([]);
    expect(options.forceSystemPrompt).toBeUndefined();
    expect(registeredGuidelines).toEqual(fabricExecutionGuidelines());
    expect(options.sections.fabric).toContain("fabric_exec");
    // A selective provider projects custom sections, not Pi's generated rules.
    for (const rule of fabricExecutionGuidelines()) {
      expect(options.sections.fabric).toContain(rule);
      expect(options.toolGuidelines.fabric_exec).not.toContain(rule);
      expect(rendered.split(rule).length - 1).toBe(1);
    }
    expect(options.toolGuidelines.fabric_exec).toEqual(["Preserve this other extension rule."]);
    expect(rendered).toContain("Preserve this other extension rule.");
    // Full code mode names Fabric's nested reader in the skill catalog.
    expect(options.sections.skills).toContain("Use `pi.read` inside `fabric_exec`");
    expect(options.sections.skills).toContain("<name>release-risk</name>");
    expect(rendered).toContain("<later_notes>\nLater extension notes.\n</later_notes>");
    expect(rendered).toContain(`<fabric>\n${options.sections.fabric}\n</fabric>`);
    expect(rendered.split("<available_skills>").length - 1).toBe(1);
  });

  it("states the peer coordination advice once in the fabric section, not in each notice", async () => {
    const fabric = extension("pi-fabric", await loadFabric());
    const { options, rendered, errors } = await startRun([fabric]);
    expect(errors).toEqual([]);
    expect(options.sections.fabric).toContain(PEER_COORDINATION_GUIDANCE);
    expect(rendered.split(PEER_COORDINATION_GUIDANCE).length - 1).toBe(1);
  });

  it("leaves the peer advice out when peer notices are off or the session is headless", async () => {
    const fabric = extension("pi-fabric", await loadFabric());
    const headless = await startRun([fabric], { hasUI: false });
    expect(headless.errors).toEqual([]);
    expect(headless.options.sections.fabric).not.toContain("Peer sessions:");

    vi.spyOn(FabricState.prototype, "config", "get").mockReturnValue(normalizeFabricConfig({ mesh: { peerNotices: false } }));
    const { options, errors } = await startRun([fabric]);
    expect(errors).toEqual([]);
    expect(options.sections.fabric).not.toContain("Peer sessions:");
  });

  it("produces the same sections on a second run with the same inputs", async () => {
    const fabric = extension("pi-fabric", await loadFabric());
    const first = await startRun([fabric]);
    const second = await startRun([fabric]);
    expect(second.options.sections).toEqual(first.options.sections);
  });

  it("keeps the fabric section byte-identical while Pi's MCP resource tools come and go", async () => {
    // Pi's MCP extension registers list_mcp_resources, list_mcp_resource_templates
    // and read_mcp_resource while a connected server offers resources and
    // re-registers them hidden when none does. Each flip used to change the
    // roster line and rewrite the provider's whole prompt cache.
    const builtin = (name: string) => ({
      name, definition: { name, label: name }, sourceInfo: { source: "builtin" },
    });
    const stable = [builtin("codemode"), builtin("tool_search")];
    const withResources = [
      ...stable,
      builtin("list_mcp_resource_templates"), builtin("list_mcp_resources"), builtin("read_mcp_resource"),
    ];
    const fabric = extension("pi-fabric", await loadFabric());
    const list = vi.spyOn(CapturedToolCatalog.prototype, "list");
    const sectionWith = async (tools: typeof stable) => {
      list.mockReturnValue(tools as never);
      const { options, errors } = await startRun([fabric]);
      expect(errors).toEqual([]);
      return options.sections.fabric;
    };
    const registered = await sectionWith(withResources);
    const hidden = await sectionWith(stable);
    const reRegistered = await sectionWith(withResources);
    expect(registered).toContain("- builtin: codemode, tool_search");
    expect(hidden).toBe(registered);
    expect(reRegistered).toBe(registered);
  });

  it("keeps the fabric section byte-identical while Pi's native MCP server tools connect asynchronously", async () => {
    // Pi's built-in MCP extension connects non-direct servers in the background
    // after session_start without delaying Turn 1. Servers outside mcp.nativeServers
    // (including hyphenated names) used to appear in the `- builtin:` roster line
    // on Turn 2 and rewrite the provider's whole prompt cache.
    const builtin = (name: string) => ({
      name, definition: { name, label: name }, sourceInfo: { source: "builtin" },
    });
    const nativeMcp = (server: string, tool: string) => {
      const sanitizedServer = server.replace(/-/g, "_");
      const name = `mcp__${sanitizedServer}__${tool}`;
      return {
        name,
        definition: {
          name,
          label: `${server}/${tool}`,
          namespace: { name: `mcp__${sanitizedServer}`, aliases: [server] },
        },
        sourceInfo: { source: "builtin" },
      };
    };
    // An ordinary extension tool that merely starts with `mcp__` without a Pi MCP
    // namespace is not managed by Pi's MCP extension and stays in the roster.
    const ordinaryExtension = {
      name: "mcp__custom_helper",
      definition: { name: "mcp__custom_helper", label: "Custom Helper" },
      sourceInfo: { source: "pi-custom" },
    };
    const stable = [builtin("codemode"), builtin("tool_search"), ordinaryExtension];
    const withPartialServers = [...stable, nativeMcp("comail", "inbox_brief")];
    const withAllServers = [
      ...withPartialServers,
      nativeMcp("arc", "get_component"),
      nativeMcp("my-server", "list_items"),
    ];
    const fabric = extension("pi-fabric", await loadFabric());
    const list = vi.spyOn(CapturedToolCatalog.prototype, "list");
    const sectionWith = async (tools: typeof stable) => {
      list.mockReturnValue(tools as never);
      const { options, errors } = await startRun([fabric]);
      expect(errors).toEqual([]);
      return options.sections.fabric;
    };
    const beforeConnect = await sectionWith(stable);
    const afterComail = await sectionWith(withPartialServers);
    const afterAll = await sectionWith(withAllServers);
    expect(beforeConnect).toContain("- builtin: codemode, tool_search");
    expect(beforeConnect).toContain("- pi-custom: mcp__custom_helper");
    expect(afterAll).not.toContain("mcp__comail__inbox_brief");
    expect(afterAll).not.toContain("mcp__arc__get_component");
    expect(afterAll).not.toContain("mcp__my_server__list_items");
    expect(afterComail).toBe(beforeConnect);
    expect(afterAll).toBe(beforeConnect);

    // Same guarantee when Fabric's own MCP provider is disabled.
    vi.spyOn(FabricState.prototype, "config", "get").mockReturnValue(normalizeFabricConfig({ mcp: { enabled: false } }));
    const disabledBefore = await sectionWith(stable);
    const disabledAfter = await sectionWith(withAllServers);
    expect(disabledAfter).toBe(disabledBefore);
  });

  it("deduplicates a previously rendered prompt frozen by an earlier extension", async () => {
    const earlier = extension("earlier", new Map([["before_agent_start", [(event: unknown) => ({
      systemPrompt: (event as { systemPrompt: string }).systemPrompt,
    })]]]));
    const fabric = extension("pi-fabric", await loadFabric());
    const { rendered, errors } = await startRun([earlier, fabric]);
    expect(errors).toEqual([]);
    for (const rule of fabricExecutionGuidelines()) expect(rendered.split(rule).length - 1).toBe(1);
    expect(rendered).toContain("Preserve this other extension rule.");
  });

  it("preserves earlier skill-section additions while adapting the catalog", async () => {
    const earlier = extension("earlier", new Map([["before_agent_start", [(event: unknown) => {
      (event as { systemPromptOptions: { sections: Record<string, string> } }).systemPromptOptions.sections.skills = "Earlier skill instruction.";
    }]]]));
    const fabric = extension("pi-fabric", await loadFabric());
    const { options, errors } = await startRun([earlier, fabric]);
    expect(errors).toEqual([]);
    expect(options.sections.skills).toContain("Earlier skill instruction.");
    expect(options.sections.skills).toContain("Use `pi.read` inside `fabric_exec`");
  });

  it("keeps an earlier skills section when no skill metadata arrives", async () => {
    const earlier = extension("earlier", new Map([["before_agent_start", [(event: unknown) => {
      const options = (event as { systemPromptOptions: { skills: unknown[]; sections: Record<string, string> } }).systemPromptOptions;
      options.skills = [];
      options.sections.skills = [
        "The following skills provide specialized instructions for specific tasks.",
        "Use the read tool to load a skill's file when the task matches its description.",
        "<available_skills>\n  <skill><name>layer-skill</name></skill>\n</available_skills>",
      ].join("\n");
    }]]]));
    const fabric = extension("pi-fabric", await loadFabric());
    const { options, rendered, errors } = await startRun([earlier, fabric]);
    expect(errors).toEqual([]);
    expect(options.sections.skills).toContain("<name>layer-skill</name>");
    expect(rendered).toContain("<name>layer-skill</name>");
    expect(rendered).toContain("Use `pi.read` inside `fabric_exec`");
    expect(rendered).not.toContain("Use the read tool");
  });

  it("clears the skills section when the supplied list has only manual skills", async () => {
    const earlier = extension("earlier", new Map([["before_agent_start", [(event: unknown) => {
      const options = (event as { systemPromptOptions: { skills: unknown[]; sections: Record<string, string> } }).systemPromptOptions;
      options.skills = skills.map((skill) => ({ ...skill, disableModelInvocation: true }));
      options.sections.skills = [
        "The following skills provide specialized instructions for specific tasks.",
        "Use the read tool to load a skill's file when the task matches its description.",
        "<available_skills>\n  <skill><name>stale</name></skill>\n</available_skills>",
      ].join("\n");
    }]]]));
    const fabric = extension("pi-fabric", await loadFabric());
    const { options, errors } = await startRun([earlier, fabric]);
    expect(errors).toEqual([]);
    expect(options.sections.skills).toBeUndefined();
  });

  it("keeps the catalog of a forced prompt after a later handler empties the skill list", async () => {
    // Pi rendered the catalog because read stayed selected; the forcer froze it.
    const forcer = extension("forcer", new Map([["before_agent_start", [() => ({
      systemPrompt: [
        "Protocol preamble.",
        "The following skills provide specialized instructions for specific tasks.",
        "Use the read tool to load a skill's file when the task matches its description.",
        "<available_skills>\n  <skill><name>release-risk</name></skill>\n</available_skills>",
        "Current working directory: /work",
      ].join("\n"),
    })]]]));
    const emptier = extension("emptier", new Map([["before_agent_start", [(event: unknown) => {
      (event as { systemPromptOptions: { skills: unknown[] } }).systemPromptOptions.skills = [];
    }]]]));
    const fabric = extension("pi-fabric", await loadFabric());
    const { rendered, errors } = await startRun([forcer, emptier, fabric]);
    expect(errors).toEqual([]);
    expect(rendered).toContain("<name>release-risk</name>");
    expect(rendered).toContain("Use `pi.read` inside `fabric_exec`");
  });

  it("retains the original native rules when model guidance rendering fails", async () => {
    const fabric = extension("pi-fabric", await loadFabric());
    const module = await import("../src/components/model-guidance.js");
    vi.spyOn(module, "resolveFabricModelGuidance").mockImplementationOnce(() => { throw new Error("ambiguous model override"); });
    const { options, errors } = await startRun([fabric]);
    expect(errors.join(" ")).toContain("ambiguous model override");
    expect(options.sections.fabric).toBeUndefined();
    expect(options.toolGuidelines.fabric_exec).toEqual([...fabricExecutionGuidelines(), "Preserve this other extension rule."]);
  });

  it("appends to a prompt an earlier handler forced, since Pi then ignores sections", async () => {
    const earlier = extension("earlier", new Map([["before_agent_start", [() => ({ systemPrompt: "Forced base prompt." })]]]));
    const fabric = extension("pi-fabric", await loadFabric());
    const { options, rendered, errors } = await startRun([earlier, fabric]);
    expect(errors).toEqual([]);
    expect(options.sections.fabric).toBeUndefined();
    expect(rendered.startsWith("Forced base prompt.")).toBe(true);
    for (const rule of fabricExecutionGuidelines()) {
      expect(rendered.split(rule).length - 1).toBe(1);
    }
    expect(rendered).toContain("fabric_exec");
  });
});
