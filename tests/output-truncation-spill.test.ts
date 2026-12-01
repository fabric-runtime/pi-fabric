import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { createFabricExecTool } from "../src/fabric-exec-tool.js";
import { FabricState } from "../src/fabric-state.js";
import type { PendingFabricHandoff } from "../src/prewalk/handoff.js";
import { PrewalkController } from "../src/prewalk/controller.js";
import { defaultCodePreviewSettings } from "../src/ui/code-preview.js";
import { formatFabricValue } from "../src/ui/structured.js";

const MARKER_RE = /\[OUTPUT TRUNCATED: (\d+) chars shown, (\d+) omitted\. Full output \((\d+) chars\) saved to: ([^\]]+)\]/;
const FAIL_MARKER_RE = /\[OUTPUT TRUNCATED: (\d+) of (\d+) chars shown, (\d+) omitted\. Spill to disk failed; full output could not be saved\.\]/;

const tempRoots: string[] = [];
const isolatedTmp = (): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-trunc-spill-"));
  tempRoots.push(root);
  return root;
};

beforeEach(() => {
  vi.stubEnv("PI_FABRIC_TOOL_ALLOWLIST", undefined);
  vi.stubEnv("PI_FABRIC_FULL_CODE_MODE", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const makeExecTool = (maxOutputChars: number) => {
  const config = structuredClone(DEFAULT_FABRIC_CONFIG);
  config.executor.maxOutputChars = maxOutputChars;
  const state = {
    config,
    ensure: async () => {},
    claimHandoff: async () => undefined,
    prewalk: new PrewalkController(),
    execution: new FabricExecutionService(new ActionRegistry(), config),
  } as unknown as FabricState;
  return createFabricExecTool(state, defaultCodePreviewSettings(), new Map(), (tool) => tool);
};

const execContext = {
  cwd: process.cwd(),
  hasUI: false,
  sessionManager: { getSessionId: () => "truncation-spill-fixture" },
  tools: [],
  executeTool: async () => {
    throw new Error("unexpected nested host call");
  },
} as unknown as ExtensionToolContext;

const textOf = (result: { content: { type: string; text?: string }[] }): string =>
  result.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");

describe("fabric_exec output truncation spill", () => {
  it("leaves fabric_exec output untouched with no spill file when within maxOutputChars", async () => {
    const tempRoot = isolatedTmp();
    vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    const tool = makeExecTool(1_500);
    const payload = "within-budget-line\n".repeat(10);

    const result = await tool.execute(
      "call-small",
      { code: "return π.text;", payloads: { text: payload } },
      undefined,
      undefined,
      execContext,
    );
    const text = textOf(result);
    expect(text).toBe(payload);
    expect(text).not.toContain("OUTPUT TRUNCATED");
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it("spills oversized fabric_exec output under maxOutputChars with loud marker, exact counts, and byte-for-byte recovery", async () => {
    const tempRoot = isolatedTmp();
    vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    const tool = makeExecTool(1_500);
    const payload = `BEGIN\n${"row-λ-0123456789\n".repeat(200)}END`;

    const result = await tool.execute(
      "call-large",
      { code: "return π.text;", payloads: { text: payload } },
      undefined,
      undefined,
      execContext,
    );
    const text = textOf(result);
    expect(text.length).toBeLessThanOrEqual(1_500);
    const match = MARKER_RE.exec(text);
    expect(match).not.toBeNull();
    const shown = Number(match![1]);
    const omitted = Number(match![2]);
    const total = Number(match![3]);
    const spillPath = match![4]!;
    expect(total).toBe(payload.length);
    expect(shown + omitted).toBe(payload.length);
    expect(path.isAbsolute(spillPath)).toBe(true);
    expect(fs.readFileSync(spillPath, "utf8")).toBe(payload);
    if (process.platform !== "win32") {
      expect(fs.statSync(spillPath).mode & 0o777).toBe(0o600);
    }
  });

  it("spills fabric_exec output when per-call maxOutputTokens lowers the ceiling", async () => {
    const tempRoot = isolatedTmp();
    vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    const tool = makeExecTool(1_500);
    const payload = `MED-START\n${"abcdefghij\n".repeat(90)}MED-END`;

    const result = await tool.execute(
      "call-tokens",
      { code: "return π.text;", payloads: { text: payload }, maxOutputTokens: 150 },
      undefined,
      undefined,
      execContext,
    );
    const text = textOf(result);
    expect(text.length).toBeLessThanOrEqual(600);
    const match = MARKER_RE.exec(text);
    expect(match).not.toBeNull();
    expect(Number(match![3])).toBe(payload.length);
    expect(Number(match![1]) + Number(match![2])).toBe(payload.length);
    expect(fs.readFileSync(match![4]!, "utf8")).toBe(payload);
  });

  it("preserves hoisted multi-line section headers and spills complete untruncated output", async () => {
    const tempRoot = isolatedTmp();
    vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    const tool = makeExecTool(1_500);
    const structuredValue = {
      first: `alpha-header\n${"alpha-line\n".repeat(120)}alpha-tail`,
      second: `beta-header\n${"beta-line\n".repeat(120)}beta-tail`,
    };
    const expectedFull = formatFabricValue(structuredValue, "auto").text;

    const result = await tool.execute(
      "call-structured",
      { code: "return { first: π.first, second: π.second };", payloads: structuredValue },
      undefined,
      undefined,
      execContext,
    );
    const text = textOf(result);
    expect(text.length).toBeLessThanOrEqual(1_500);
    expect(text).toContain("--- first");
    expect(text).toContain("--- second");
    expect(text).not.toContain("characters omitted by Pi Fabric");
    const match = MARKER_RE.exec(text);
    expect(match).not.toBeNull();
    expect(Number(match![3])).toBe(expectedFull.length);
    expect(fs.readFileSync(match![4]!, "utf8")).toBe(expectedFull);
  });

  it("degrades cleanly with a loud spill-failure marker when disk write fails during fabric_exec", async () => {
    const tempRoot = isolatedTmp();
    vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    vi.spyOn(fsp, "writeFile").mockRejectedValue(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
    const tool = makeExecTool(1_500);
    const payload = `BEGIN\n${"row-λ-0123456789\n".repeat(200)}END`;

    const result = await tool.execute(
      "call-spill-fail",
      { code: "return π.text;", payloads: { text: payload } },
      undefined,
      undefined,
      execContext,
    );
    const text = textOf(result);
    expect(result.isError).not.toBe(true);
    expect(text.length).toBeLessThanOrEqual(1_500);
    expect(text).toContain("BEGIN");
    expect(text).toContain("END");
    const match = FAIL_MARKER_RE.exec(text);
    expect(match).not.toBeNull();
    expect(Number(match![2])).toBe(payload.length);
    expect(Number(match![1]) + Number(match![3])).toBe(payload.length);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it("spills oversized prewalk boundary handoff output in extension message_end and leaves small handoffs untouched", async () => {
    const tempRoot = isolatedTmp();
    vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);

    const handlers = new Map<string, Array<(event: any, context: ExtensionContext) => any>>();
    const definitions: ToolDefinition[] = [];
    const active = ["fabric_exec"];
    const pi = {
      events: { emit: vi.fn(), on: () => () => {} },
      getActiveTools: () => active,
      getAllTools: () => active.map((name) => ({ name, description: name, parameters: { type: "object", properties: {} }, exposure: "direct", sourceInfo: { source: "local" } })),
      on: (name: string, handler: (event: any, context: ExtensionContext) => any) => {
        handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      },
      registerTool: (tool: ToolDefinition) => definitions.push(tool),
      registerCommand: vi.fn(),
      registerMessageRenderer: vi.fn(),
      setActiveTools: vi.fn(),
    } as unknown as ExtensionAPI;

    const smallHandoff = { completed: true, status: "completed", implementation: "short summary" };
    const largeHandoff = {
      completed: true,
      status: "completed",
      implementation: `REPORT-START\n${"detail-line-0123456789\n".repeat(160)}REPORT-END`,
    };
    const expectedFullSmall = formatFabricValue(smallHandoff, "auto").text;
    const expectedFullLarge = formatFabricValue(largeHandoff, "auto").text;

    const pending = (id: string) => ({
      kind: "trajectory",
      resultFormat: "auto",
      outerToolCallId: id,
      args: { model: "mock/executor" },
    }) as unknown as PendingFabricHandoff;

    vi.spyOn(FabricState.prototype, "claimHandoff")
      .mockResolvedValueOnce(pending("handoff-small"))
      .mockResolvedValueOnce(pending("handoff-large"));
    vi.spyOn(FabricState.prototype, "runHandoffAtBoundary")
      .mockResolvedValueOnce(smallHandoff)
      .mockResolvedValueOnce(largeHandoff);

    const { default: fabric } = await import("../src/index.js");
    await fabric(pi, { managedHost: { providers: [], compaction: "pi", executor: { maxOutputChars: 1_200 } } });

    const context = {
      cwd: tempRoot,
      hasUI: false,
      getContextUsage: vi.fn(() => undefined),
      sessionManager: { getSessionId: () => "handoff-session", getLeafId: () => null, getBranch: () => [] },
      ui: { setStatus: vi.fn(), notify: vi.fn() },
      isProjectTrusted: () => true,
    } as unknown as ExtensionContext;

    const fireBoundary = async (callId: string) => {
      const tool = definitions.at(-1)!;
      const outer = await tool.execute(
        callId,
        { code: `return ${JSON.stringify(callId)};` },
        undefined,
        undefined,
        { ...context, tools: [], executeTool: vi.fn() } as never,
      );
      expect(outer.isError).not.toBe(true);
      let replaced: any;
      for (const handler of handlers.get("message_end") ?? []) {
        const res = await handler(
          {
            message: {
              role: "toolResult",
              toolCallId: callId,
              toolName: "fabric_exec",
              content: outer.content,
              isError: false,
            },
          },
          context,
        );
        if (res?.message) replaced = res.message;
      }
      return replaced;
    };

    try {
      const smallReplaced = await fireBoundary("handoff-small");
      expect(smallReplaced).toBeDefined();
      const smallText = textOf(smallReplaced);
      expect(smallText).toBe(expectedFullSmall);
      expect(smallText).not.toContain("OUTPUT TRUNCATED");
      expect(fs.readdirSync(tempRoot)).toEqual([]);

      const largeReplaced = await fireBoundary("handoff-large");
      expect(largeReplaced).toBeDefined();
      const largeText = textOf(largeReplaced);
      expect(largeText.length).toBeLessThanOrEqual(1_200);
      const match = MARKER_RE.exec(largeText);
      expect(match).not.toBeNull();
      expect(Number(match![3])).toBe(expectedFullLarge.length);
      expect(Number(match![1]) + Number(match![2])).toBe(expectedFullLarge.length);
      expect(fs.readFileSync(match![4]!, "utf8")).toBe(expectedFullLarge);
    } finally {
      for (const handler of handlers.get("session_shutdown") ?? []) {
        await handler({}, context);
      }
    }
  }, 30_000);
});
