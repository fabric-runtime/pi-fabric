import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFabricPersistedExecutionDetails,
  FABRIC_EXECUTION_DETAILS_MAX_BYTES,
  readFabricExecutionRenderDetails,
  type FabricPersistableAuditInput,
} from "../src/audit/details.js";
import { FabricExecutionTraceRecorder } from "../src/audit/trace.js";
import { normalizeFabricConfig } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { createFabricExecTool } from "../src/fabric-exec-tool.js";
import type { FabricState } from "../src/fabric-state.js";
import { SCRATCH_OWNER_FILE, sweepScratch } from "../src/storage/scratch.js";
import { defaultCodePreviewSettings } from "../src/ui/code-preview.js";

const HOUR = 3_600_000;
const sandboxes: string[] = [];

const makeSandbox = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-sidecar-test-"));
  sandboxes.push(dir);
  return dir;
};

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const stateFor = (toolDisplay: "full" | "compact") => ({
  bootstrapped: true,
  initialized: true,
  config: {
    ui: { showAgentToolPreview: true, toolDisplay },
  },
}) as unknown as FabricState;

const toolFor = (toolDisplay: "full" | "compact") =>
  createFabricExecTool(
    stateFor(toolDisplay),
    defaultCodePreviewSettings(),
    new Map(),
    (tool) => tool,
  );

const renderContext = (
  args: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) => ({
  args,
  toolCallId: "fabric-sidecar-call",
  invalidate: vi.fn(),
  lastComponent: undefined,
  state: {},
  cwd: process.cwd(),
  executionStarted: true,
  argsComplete: true,
  isPartial: false,
  expanded: false,
  showImages: true,
  isError: false,
  ...overrides,
});

const renderResult = (
  tool: ReturnType<typeof toolFor>,
  args: Record<string, unknown>,
  details: Record<string, unknown>,
  output: string,
  options: { expanded?: boolean; context?: Record<string, unknown> } = {},
) =>
  tool.renderResult!(
    { content: output ? [{ type: "text", text: output }] : [], details } as never,
    { expanded: options.expanded ?? false, isPartial: false },
    plainTheme,
    renderContext(args, { expanded: options.expanded ?? false, ...options.context }) as never,
  ).render(120).join("\n");

const buildHeavyFixture = () => {
  const recorder = new FabricExecutionTraceRecorder();
  const audits: FabricPersistableAuditInput[] = [];
  for (let index = 0; index < 12; index++) {
    const filePath = `src/module-${index}.ts`;
    if (index % 3 === 0) {
      const command = `echo run-${index}`;
      recorder.issueCall("pi.bash", { command }).succeed(undefined);
      audits.push({
        ref: "pi.bash",
        provider: "pi",
        tool: "bash",
        args: { command },
        success: true,
        result: { output: `bash-marker-${index}\n${"b".repeat(24_000)}` },
      });
    } else if (index % 3 === 1) {
      recorder.issueCall("pi.edit", { path: filePath }).succeed(undefined);
      audits.push({
        ref: "pi.edit",
        provider: "pi",
        tool: "edit",
        args: { path: filePath, edits: [{ oldText: `old-${index}`, newText: `new-${index}` }] },
        success: true,
        result: { details: { diff: `-old-${index}\n+new-${index}\n+${"d".repeat(24_000)}` } },
      });
    } else {
      recorder.issueCall("pi.read", { path: filePath }).succeed(undefined);
      audits.push({
        ref: "pi.read",
        provider: "pi",
        tool: "read",
        args: { path: filePath },
        success: index !== 11,
        ...(index === 11 ? { error: "permission denied" } : {}),
        result: `read-marker-${index}\n${"r".repeat(24_000)}`,
      });
    }
  }
  const trace = recorder.seal("succeeded", ["Inspect", "Apply"]);
  return { trace, audits };
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z"), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of sandboxes.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("persisted audit budget and sidecar spill", () => {
  it("caps inline details at 16 KiB, cuts heavy JSONL bytes by >50%, and spills full audits to scratch", () => {
    expect(FABRIC_EXECUTION_DETAILS_MAX_BYTES).toBe(16 * 1024);

    const root = makeSandbox();
    const { trace, audits } = buildHeavyFixture();
    const auditsWithVolatileMedia = audits.map((audit, index) =>
      index === 0
        ? { ...audit, media: [{ type: "image", data: "volatile-media-secret" }], mediaNote: "volatile-note" }
        : audit,
    );
    const fullInlineBytes = Buffer.byteLength(
      JSON.stringify({ success: true, trace, audits, phases: ["Inspect", "Apply"] }),
      "utf8",
    );
    expect(fullInlineBytes).toBeGreaterThan(250 * 1024);

    const details = createFabricPersistedExecutionDetails({
      success: true,
      trace,
      audits: auditsWithVolatileMedia as unknown as FabricPersistableAuditInput[],
      phases: ["Inspect", "Apply"],
      auditSidecarRoot: root,
    });
    const persistedJson = JSON.stringify(details);
    const persistedBytes = Buffer.byteLength(persistedJson, "utf8");
    const reductionPct = ((fullInlineBytes - persistedBytes) / fullInlineBytes) * 100;

    expect(persistedBytes).toBeLessThanOrEqual(16 * 1024);
    expect(reductionPct).toBeGreaterThan(50);
    expect(details.omittedCalls).toEqual({ count: 12, done: 12, failed: 1 });
    expect(details.auditsPath).toBeDefined();
    expect(path.dirname(path.dirname(details.auditsPath!))).toBe(path.resolve(root));
    expect(path.basename(details.auditsPath!)).toBe("audits.json");
    expect(path.basename(path.dirname(details.auditsPath!))).toMatch(/^pi-fabric-audit-[A-Za-z0-9]{6}$/);

    const sidecarRaw = fs.readFileSync(details.auditsPath!, "utf8");
    expect(sidecarRaw).not.toContain("volatile-media-secret");
    expect(sidecarRaw).not.toContain("volatile-note");
    const owner = JSON.parse(
      fs.readFileSync(path.join(path.dirname(details.auditsPath!), SCRATCH_OWNER_FILE), "utf8"),
    );
    expect(owner).toMatchObject({
      app: "pi-fabric-scratch",
      version: 1,
      kind: "audit",
      pid: process.pid,
    });
    expect(typeof owner.closedAt).toBe("number");
    if (process.platform !== "win32") {
      expect(fs.statSync(details.auditsPath!).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(details.auditsPath!)).mode & 0o777).toBe(0o700);
    }

    const loaded = readFabricExecutionRenderDetails(JSON.parse(persistedJson), {
      loadAuditSidecar: true,
      auditSidecarRoot: root,
    });
    expect(loaded.audits).toHaveLength(12);
    expect(loaded.omittedCalls).toBeUndefined();
    expect(loaded.audits[0]?.result).toEqual(audits[0]?.result);
    expect(loaded.audits[11]?.error).toBe("permission denied");
  });

  it("keeps small payloads inline without creating any sidecar file", () => {
    const root = makeSandbox();
    const recorder = new FabricExecutionTraceRecorder();
    recorder.issueCall("pi.read", { path: "small.ts" }).succeed(undefined);
    const details = createFabricPersistedExecutionDetails({
      success: true,
      trace: recorder.seal("succeeded", []),
      audits: [{ ref: "pi.read", provider: "pi", tool: "read", args: { path: "small.ts" }, success: true, result: "ok" }],
      auditSidecarRoot: root,
    });

    expect(details.auditsPath).toBeUndefined();
    expect(details.omittedCalls).toBeUndefined();
    expect(details.audits).toHaveLength(1);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("expands resumed multi-call and single-call cards identically to live audits while keeping collapsed reads disk-free", () => {
    const root = makeSandbox();
    vi.spyOn(os, "tmpdir").mockReturnValue(root);
    const args = { code: "await pi.bash({ command: 'echo run-0' });" };
    const { trace, audits } = buildHeavyFixture();
    const details = createFabricPersistedExecutionDetails({
      success: true,
      trace,
      audits,
      phases: ["Inspect", "Apply"],
      auditSidecarRoot: root,
    });
    const persisted = JSON.parse(JSON.stringify(details)) as Record<string, unknown> & { auditsPath: string };
    const liveDetails = { success: true, phases: ["Inspect", "Apply"], audits };

    // Collapsed resume must not touch the sidecar on disk and still counts all calls + failures.
    const openSpy = vi.spyOn(fs, "openSync");
    const sidecarOpens = () =>
      openSpy.mock.calls.filter(([file]) => String(file) === persisted.auditsPath || String(file).endsWith("audits.json"));
    const collapsedCompact = renderResult(toolFor("compact"), args, persisted, "");
    const collapsedFull = renderResult(toolFor("full"), args, persisted, "");
    expect(sidecarOpens()).toHaveLength(0);
    expect(collapsedCompact).toContain("12 calls · 1 failed");
    expect(collapsedFull).toContain("12 nested calls · 1 failed");
    expect(collapsedFull).toContain("12 nested calls hidden");

    // Expanded resume loads full audits from the sidecar and matches live rendering verbatim.
    for (const mode of ["full", "compact"] as const) {
      const liveExpanded = renderResult(toolFor(mode), args, liveDetails, "", { expanded: true });
      const resumedExpanded = renderResult(toolFor(mode), args, persisted, "", { expanded: true });
      expect(resumedExpanded).toBe(liveExpanded);
      expect(resumedExpanded).toContain("bash-marker-0");
      expect(resumedExpanded).toContain("permission denied");
    }

    // Re-rendering the same expanded component reuses the rendererState cache without re-reading disk,
    // and passes O_NONBLOCK when opening the sidecar on platforms that define it.
    openSpy.mockClear();
    const sharedState: Record<string, unknown> = {};
    const tool = toolFor("full");
    const first = renderResult(tool, args, persisted, "", { expanded: true, context: { state: sharedState } });
    const opensAfterFirst = sidecarOpens();
    expect(opensAfterFirst).toHaveLength(1);
    if (typeof fs.constants.O_NONBLOCK === "number") {
      expect((Number(opensAfterFirst[0]![1]) & fs.constants.O_NONBLOCK) !== 0).toBe(true);
    }
    const second = renderResult(tool, args, persisted, "", { expanded: true, context: { state: sharedState } });
    expect(sidecarOpens()).toHaveLength(1);
    expect(second).toBe(first);

    // Single large audit spilled to sidecar expands identically to live single-call card.
    const singleRecorder = new FabricExecutionTraceRecorder();
    singleRecorder.issueCall("pi.bash", { command: "echo big" }).succeed(undefined);
    const singleAudits: FabricPersistableAuditInput[] = [
      {
        ref: "pi.bash",
        provider: "pi",
        tool: "bash",
        args: { command: "echo big" },
        success: true,
        result: { output: `single-marker\n${"z".repeat(40_000)}` },
      },
    ];
    const singlePersisted = JSON.parse(
      JSON.stringify(
        createFabricPersistedExecutionDetails({
          success: true,
          trace: singleRecorder.seal("succeeded", []),
          audits: singleAudits,
          auditSidecarRoot: root,
        }),
      ),
    ) as Record<string, unknown>;
    expect(singlePersisted.audits).toEqual([]);
    expect(singlePersisted.omittedCalls).toEqual({ count: 1, done: 1 });
    expect(
      renderResult(toolFor("full"), args, singlePersisted, "", { expanded: true }),
    ).toBe(
      renderResult(toolFor("full"), args, { success: true, phases: [], audits: singleAudits }, "", { expanded: true }),
    );
  });

  it("degrades gracefully without throwing when a sidecar is deleted, corrupt, or fails safety checks", () => {
    const root = makeSandbox();
    const outsideRoot = makeSandbox();
    vi.spyOn(os, "tmpdir").mockReturnValue(root);
    const args = { code: "return 1" };
    const recorder = new FabricExecutionTraceRecorder();
    recorder.issueCall("pi.read", { path: "small.ts" }).succeed(undefined);
    recorder.issueCall("pi.read", { path: "huge.ts" }).succeed(undefined);
    const details = createFabricPersistedExecutionDetails({
      success: true,
      trace: recorder.seal("succeeded", []),
      audits: [
        { ref: "pi.read", provider: "pi", tool: "read", args: { path: "small.ts" }, success: true, result: "inline-small" },
        { ref: "pi.read", provider: "pi", tool: "read", args: { path: "huge.ts" }, success: false, error: "read boom", result: "h".repeat(30_000) },
      ],
      auditSidecarRoot: root,
    });
    const persisted = JSON.parse(JSON.stringify(details)) as Record<string, unknown> & { auditsPath: string };
    expect(persisted.audits).toHaveLength(1);
    expect(persisted.omittedCalls).toEqual({ count: 1, done: 1, failed: 1 });

    // 1. Corrupt JSON in the sidecar degrades cleanly and negative lookup is cached across redraws.
    fs.writeFileSync(persisted.auditsPath, "{not valid json", { mode: 0o600 });
    const openSpy = vi.spyOn(fs, "openSync");
    const corruptState: Record<string, unknown> = {};
    const corruptTool = toolFor("full");
    const afterCorrupt = renderResult(corruptTool, args, persisted, "", { expanded: true, context: { state: corruptState } });
    const afterCorruptRedraw = renderResult(corruptTool, args, persisted, "", { expanded: true, context: { state: corruptState } });
    expect(afterCorrupt).toContain("2 nested calls · 1 failed");
    expect(afterCorrupt).toContain("small.ts");
    expect(afterCorrupt).toContain("1 nested call hidden");
    expect(afterCorruptRedraw).toBe(afterCorrupt);
    expect(openSpy.mock.calls.filter(([file]) => String(file) === persisted.auditsPath)).toHaveLength(1);

    // 2. Wrong envelope / empty audits / invalid audit item.
    for (const badPayload of [
      JSON.stringify({ kind: "other", version: 1, audits: [{ ref: "pi.read" }] }),
      JSON.stringify({ kind: "pi-fabric.audit-sidecar", version: 2, audits: [{ ref: "pi.read" }] }),
      JSON.stringify({ kind: "pi-fabric.audit-sidecar", version: 1, audits: [] }),
      JSON.stringify({ kind: "pi-fabric.audit-sidecar", version: 1, audits: [42] }),
    ]) {
      fs.writeFileSync(persisted.auditsPath, badPayload, { mode: 0o600 });
      const loaded = readFabricExecutionRenderDetails(persisted, { loadAuditSidecar: true, auditSidecarRoot: root });
      expect(loaded.audits).toHaveLength(1);
      expect(loaded.omittedCalls).toEqual({ count: 1, done: 1, failed: 1 });
    }

    // 3. Deleted / pruned sidecar degrades cleanly and caches the miss across redraws.
    fs.rmSync(path.dirname(persisted.auditsPath), { recursive: true, force: true });
    const lstatSpy = vi.spyOn(fs, "lstatSync");
    const missingState: Record<string, unknown> = {};
    const missingTool = toolFor("full");
    const afterDelete = renderResult(missingTool, args, persisted, "", { expanded: true, context: { state: missingState } });
    const afterDeleteRedraw = renderResult(missingTool, args, persisted, "", { expanded: true, context: { state: missingState } });
    expect(afterDelete).toContain("2 nested calls · 1 failed");
    expect(afterDelete).toContain("1 nested call hidden");
    expect(afterDeleteRedraw).toBe(afterDelete);
    expect(
      lstatSpy.mock.calls.filter(([file]) => String(file).startsWith(path.dirname(persisted.auditsPath))),
    ).toHaveLength(1);
    expect(readFabricExecutionRenderDetails(persisted, { loadAuditSidecar: true, auditSidecarRoot: root }).omittedCalls)
      .toEqual({ count: 1, done: 1, failed: 1 });

    // 4. Hostile or unsafe sidecar paths are rejected without throwing.
    const outsideFile = path.join(root, "audits.json");
    const validEnvelope = JSON.stringify({
      kind: "pi-fabric.audit-sidecar",
      version: 1,
      audits: [{ ref: "pi.read", args: { path: "secret.ts" }, success: true, result: "stolen" }],
    });
    fs.writeFileSync(outsideFile, validEnvelope, { mode: 0o600 });

    // A genuine valid kind:"audit" scratch dir outside sidecarRoot must be rejected before any fs syscall on it.
    const outsideValidDir = path.join(outsideRoot, "pi-fabric-audit-OuTsId");
    fs.mkdirSync(outsideValidDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(outsideValidDir, SCRATCH_OWNER_FILE),
      JSON.stringify({ app: "pi-fabric-scratch", version: 1, kind: "audit", pid: process.pid, createdAt: 1 }),
      { mode: 0o600 },
    );
    const outsideValidSidecar = path.join(outsideValidDir, "audits.json");
    fs.writeFileSync(outsideValidSidecar, validEnvelope, { mode: 0o600 });

    // Symlinked scratch directory inside root pointing outside root must also be rejected.
    const symlinkedDir = path.join(root, "pi-fabric-audit-SyMlNk");
    fs.symlinkSync(outsideValidDir, symlinkedDir, process.platform === "win32" ? "junction" : "dir");

    const wrongKindDir = path.join(root, "pi-fabric-audit-AbCdEf");
    fs.mkdirSync(wrongKindDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(wrongKindDir, SCRATCH_OWNER_FILE),
      JSON.stringify({ app: "pi-fabric-scratch", version: 1, kind: "output", pid: process.pid, createdAt: 1 }),
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(wrongKindDir, "audits.json"), validEnvelope, { mode: 0o600 });

    const linkedDir = path.join(root, "pi-fabric-audit-XyZaBc");
    fs.mkdirSync(linkedDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(linkedDir, SCRATCH_OWNER_FILE),
      JSON.stringify({ app: "pi-fabric-scratch", version: 1, kind: "audit", pid: process.pid, createdAt: 1 }),
      { mode: 0o600 },
    );
    let symlinkedFilePath: string | undefined;
    try {
      const target = path.join(linkedDir, "audits.json");
      fs.symlinkSync(outsideFile, target);
      symlinkedFilePath = target;
    } catch {
      // Unprivileged Windows environments without Developer Mode disallow file symlinks.
    }

    const hardLinkedDir = path.join(root, "pi-fabric-audit-HlNkPq");
    fs.mkdirSync(hardLinkedDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(hardLinkedDir, SCRATCH_OWNER_FILE),
      JSON.stringify({ app: "pi-fabric-scratch", version: 1, kind: "audit", pid: process.pid, createdAt: 1 }),
      { mode: 0o600 },
    );
    let hardLinkedPath: string | undefined;
    try {
      const target = path.join(hardLinkedDir, "audits.json");
      fs.linkSync(outsideFile, target);
      hardLinkedPath = target;
    } catch {
      // Some filesystems disallow hard links; symlink check still runs above.
    }

    // Verify UNC paths and out-of-root paths trigger zero fs syscalls on the hostile path.
    openSpy.mockClear();
    lstatSpy.mockClear();
    const uncBackslash = "\\\\attacker\\share\\pi-fabric-audit-AbCdEf\\audits.json";
    const uncSlash = "//attacker/share/pi-fabric-audit-AbCdEf/audits.json";
    for (const confinedReject of [uncBackslash, uncSlash, outsideValidSidecar]) {
      const loaded = readFabricExecutionRenderDetails(
        { ...persisted, auditsPath: confinedReject },
        { loadAuditSidecar: true, auditSidecarRoot: root },
      );
      expect(loaded.audits).toHaveLength(1);
      expect(loaded.omittedCalls).toEqual({ count: 1, done: 1, failed: 1 });
    }
    expect(
      openSpy.mock.calls.filter(([file]) =>
        [uncBackslash, uncSlash, outsideValidSidecar].includes(String(file)),
      ),
    ).toHaveLength(0);
    expect(
      lstatSpy.mock.calls.filter(([file]) =>
        [uncBackslash, uncSlash, outsideValidSidecar, outsideValidDir].includes(String(file)),
      ),
    ).toHaveLength(0);

    const hostilePaths = [
      "pi-fabric-audit-AbCdEf/audits.json",
      `${wrongKindDir}/../pi-fabric-audit-AbCdEf/audits.json`,
      `${path.join(wrongKindDir, "audits.json")}\0`,
      uncBackslash,
      uncSlash,
      outsideFile,
      outsideValidSidecar,
      path.join(symlinkedDir, "audits.json"),
      path.join(wrongKindDir, "audits.json"),
      ...(symlinkedFilePath ? [symlinkedFilePath] : []),
      ...(hardLinkedPath ? [hardLinkedPath] : []),
    ];
    for (const auditsPath of hostilePaths) {
      const loaded = readFabricExecutionRenderDetails(
        { ...persisted, auditsPath },
        { loadAuditSidecar: true, auditSidecarRoot: root },
      );
      expect(loaded.audits).toHaveLength(1);
      expect(loaded.omittedCalls).toEqual({ count: 1, done: 1, failed: 1 });
      const rendered = renderResult(toolFor("full"), args, { ...persisted, auditsPath }, "", { expanded: true });
      expect(rendered).not.toContain("stolen");
    }
  });

  it("handles sidecar write failures cleanly and lets sweepScratch expire audit sidecars", async () => {
    const root = makeSandbox();
    const { trace, audits } = buildHeavyFixture();

    const realWrite = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, data: any, options?: any) => {
      if (typeof file === "string" && path.basename(file) === "audits.json") {
        throw new Error("disk full");
      }
      return realWrite(file, data, options);
    }) as typeof fs.writeFileSync);

    const failedWriteDetails = createFabricPersistedExecutionDetails({
      success: true,
      trace,
      audits,
      auditSidecarRoot: root,
    });
    expect(failedWriteDetails.auditsPath).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(failedWriteDetails), "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(failedWriteDetails.omittedCalls?.count).toBe(12);
    expect(fs.readdirSync(root)).toEqual([]);

    vi.restoreAllMocks();

    const details = createFabricPersistedExecutionDetails({
      success: true,
      trace,
      audits,
      auditSidecarRoot: root,
    });
    expect(details.auditsPath).toBeDefined();
    const sidecarDir = path.dirname(details.auditsPath!);
    const swept = await sweepScratch({ tempRoot: root, now: Date.now() + 30 * HOUR });
    expect(swept.removed).toContain(sidecarDir);
    expect(fs.existsSync(sidecarDir)).toBe(false);

    const fallback = renderResult(
      toolFor("full"),
      { code: "return 1" },
      JSON.parse(JSON.stringify(details)),
      "",
      { expanded: true },
    );
    expect(fallback).toContain("12 nested calls · 1 failed");
    expect(fallback).toContain("12 nested calls hidden");
  });

  it("spills heavy fabric_exec execution results to a sidecar and expands resumed cards end-to-end", async () => {
    const root = makeSandbox();
    vi.spyOn(os, "tmpdir").mockReturnValue(root);

    const registry = new ActionRegistry();
    const descriptor = {
      name: "echo",
      description: "echo payload",
      inputSchema: { type: "object", properties: { index: { type: "number" } }, additionalProperties: false },
      risk: "read" as const,
    };
    registry.register({
      name: "demo",
      description: "demo provider",
      async list() { return [descriptor]; },
      async describe(name) { return name === "echo" ? descriptor : undefined; },
      async invoke(_name, args) {
        return { text: `e2e-marker-${String(args.index)}-${"p".repeat(6_000)}` };
      },
    });
    const config = normalizeFabricConfig({ fullCodeMode: false });
    config.approvals.read = "allow";
    const service = new FabricExecutionService(registry, config);
    const state = {
      bootstrapped: true,
      initialized: true,
      config,
      ensure: vi.fn(async () => {}),
      claimHandoff: vi.fn(async () => undefined),
      prewalk: { planRequired: () => false, status: () => ({ state: "idle" }) },
      execution: service,
    } as unknown as FabricState;
    const tool = createFabricExecTool(state, defaultCodePreviewSettings(), new Map(), (value) => value);
    const context = {
      mode: "tui",
      hasUI: false,
      cwd: process.cwd(),
      ui: { setTitle: () => {}, setStatus: () => {}, notify: () => {} },
      sessionManager: { getEntries: () => [], getSessionId: () => "session-e2e", getSessionName: () => "e2e" },
    } as unknown as ExtensionContext;

    const code = `const out = [];
for (let i = 0; i < 6; i++) {
  const r = await tools.call({ ref: "demo.echo", args: { index: i } });
  out.push(r.text.slice(0, 16));
}
return out;`;
    const result = await tool.execute!("e2e-call", { code } as never, undefined, undefined, context as never);
    expect(result.isError ?? false).toBe(false);

    const serialized = JSON.stringify(result.details);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(16 * 1024);
    const persisted = JSON.parse(serialized) as Record<string, unknown> & { auditsPath?: string };
    expect(persisted.auditsPath).toBeDefined();
    expect(fs.existsSync(persisted.auditsPath!)).toBe(true);

    const expanded = renderResult(tool, { code }, persisted, "", { expanded: true });
    expect(expanded).toContain("6 nested calls");
    expect(expanded).toContain("e2e-marker-0");
    expect(expanded).toContain("e2e-marker-5");
  });

  it("enforces the 16 KiB inline cap even when details.error is huge and preserves trace operations", () => {
    const root = makeSandbox();
    const recorder = new FabricExecutionTraceRecorder();
    recorder.issueCall("pi.read", { path: "src/app.ts" }).succeed(undefined);
    const trace = recorder.seal("failed", ["Run"], "boom");

    const details = createFabricPersistedExecutionDetails({
      success: false,
      trace,
      audits: [{ ref: "pi.read", provider: "pi", tool: "read", args: { path: "src/app.ts" }, success: true, result: "ok" }],
      error: `Error: ${"💥".repeat(12_000)}`,
      auditSidecarRoot: root,
    });

    const serialized = JSON.stringify(details);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(FABRIC_EXECUTION_DETAILS_MAX_BYTES);
    expect(details.error).toBeDefined();
    expect(details.error).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(details.trace.operations).toHaveLength(1);
    expect(details.trace.operations[0]?.ref).toBe("pi.read");
  });
});
