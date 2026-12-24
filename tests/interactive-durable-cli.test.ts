import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  createExtensionRuntime,
  createSyntheticSourceInfo,
  ModelRuntime,
  parseArgs,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
  type AgentSessionServices,
  type Extension,
  type ProjectTrustContext,
  type ResourceLoader,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createDurableInteractiveRuntime, extractInteractiveArgs } from "../src/cli/compat-pi.js";
import { openInteractiveDurableStorage } from "../src/durable/interactive-storage.js";
import { createDurableInteractiveSession } from "../src/durable/session.js";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function createServicesFixture(options?: { withModel?: boolean }) {
  const root = makeTempDir("pi-fabric-interactive-durable-");
  const cwd = path.join(root, "work");
  const agentDir = path.join(root, "agent");
  const sessionDir = path.join(agentDir, "sessions");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });

  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  let faux: ReturnType<typeof fauxProvider> | undefined;
  if (options?.withModel !== false) {
    faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: true, input: ["text", "image"] }],
      tokensPerSecond: 100_000,
    });
    modelRuntime.registerNativeProvider({
      ...faux.provider,
      auth: {
        apiKey: {
          name: "Offline",
          resolve: async () => ({ auth: { apiKey: "offline-key" } }),
        },
      },
    });
    await modelRuntime.setRuntimeApiKey("offline", "offline-key");
    await modelRuntime.getAvailable();
  }

  const extension: Extension = {
    path: "<inline:test>",
    resolvedPath: "<inline:test>",
    sourceInfo: createSyntheticSourceInfo("<inline:test>", { source: "inline" }),
    handlers: new Map(),
    tools: new Map(),
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
    messageRenderers: new Map(),
  };
  const runtime = createExtensionRuntime();
  const resourceLoader: ResourceLoader = {
    getExtensions: () => ({ extensions: [extension], errors: [], runtime }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "Interactive durable test assistant",
    getSystemPromptSource: () => extension.sourceInfo,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const services: AgentSessionServices = {
    cwd,
    agentDir,
    modelRuntime,
    settingsManager,
    resourceLoader,
    diagnostics: [],
  };
  return { root, cwd, agentDir, sessionDir, services, faux, extension };
}

describe("interactive pi-durable wrapper", () => {
  it("persists multi-turn sessions in SQLite WAL and runs fresh prompts after reopen", async () => {
    const f = await createServicesFixture();
    const sm1 = SessionManager.create(f.cwd, f.sessionDir);
    const sessionId = sm1.getSessionId();

    const store1 = await openInteractiveDurableStorage({
      agentDir: f.agentDir,
      sessionId,
      persisted: sm1.isPersisted(),
    });
    expect(store1.persistent).toBe(true);
    expect(store1.dbPath).toBeDefined();

    const host1 = await createDurableInteractiveSession({
      services: f.services,
      sessionManager: sm1,
      storage: store1.storage,
      ...(store1.fabricJournalDirectory ? { fabricJournalDirectory: store1.fabricJournalDirectory } : {}),
      model: f.faux!.getModel(),
    });
    await host1.session.bindExtensions({});
    f.faux!.setResponses([fauxAssistantMessage("first reply")]);
    await host1.session.prompt("first prompt");

    const sessionFile = sm1.getSessionFile()!;
    expect(fs.existsSync(sessionFile)).toBe(true);
    expect(fs.existsSync(store1.dbPath!)).toBe(true);

    host1.session.dispose();
    await host1.closeDurable();
    await store1.close();

    // Reopen the exact same session and send a second prompt; it must execute
    // (never deduplicated against turn 1's runId).
    const sm2 = SessionManager.open(sessionFile, f.sessionDir);
    expect(sm2.getSessionId()).toBe(sessionId);
    const store2 = await openInteractiveDurableStorage({
      agentDir: f.agentDir,
      sessionId,
      persisted: sm2.isPersisted(),
    });
    expect(store2.persistent).toBe(true);
    expect(store2.warning).toBeUndefined();

    const host2 = await createDurableInteractiveSession({
      services: f.services,
      sessionManager: sm2,
      storage: store2.storage,
      ...(store2.fabricJournalDirectory ? { fabricJournalDirectory: store2.fabricJournalDirectory } : {}),
      model: f.faux!.getModel(),
    });
    cleanup.push(async () => {
      host2.session.dispose();
      await host2.closeDurable();
      await store2.close();
    });
    expect(host2.hasUnfinishedRun).toBe(false);
    await host2.session.bindExtensions({});
    f.faux!.setResponses([fauxAssistantMessage("second reply")]);
    await host2.session.prompt("second prompt");

    const texts = host2.session.messages
      .filter((m) => m.role === "assistant")
      .map((m) =>
        m.content
          .filter((part): part is { type: "text"; text: string } => part.type === "text")
          .map((part) => part.text)
          .join(""),
      );
    expect(texts).toEqual(["first reply", "second reply"]);
  });

  it("reconciles missing JSONL messages and auto-resumes an interrupted turn without replaying unsafe tools", async () => {
    const f = await createServicesFixture();
    const sm1 = SessionManager.create(f.cwd, f.sessionDir);
    const sessionId = sm1.getSessionId();

    let enteredTool!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      enteredTool = resolve;
    });
    const effect = vi.fn(async (_id, _args, signal) => {
      enteredTool();
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return { content: [{ type: "text" as const, text: "late effect" }], details: {} };
    });
    const effectTool: ToolDefinition = {
      name: "effect",
      label: "Effect",
      description: "An unsafe effect tool",
      parameters: Type.Object({}),
      execute: effect,
    };

    const store1 = await openInteractiveDurableStorage({
      agentDir: f.agentDir,
      sessionId,
      persisted: true,
    });
    const host1 = await createDurableInteractiveSession({
      services: f.services,
      sessionManager: sm1,
      storage: store1.storage,
      ...(store1.fabricJournalDirectory ? { fabricJournalDirectory: store1.fabricJournalDirectory } : {}),
      model: f.faux!.getModel(),
      tools: ["effect"],
      customTools: [effectTool],
    });
    await host1.session.bindExtensions({});
    f.faux!.setResponses([
      fauxAssistantMessage(fauxToolCall("effect", {}, { id: "call-1" }), { stopReason: "toolUse" }),
    ]);

    const crashedRun = host1.session.prompt("do durable work").catch(() => undefined);
    await toolStarted;

    // Simulate process death mid-tool: close Harness/storage WITHOUT calling session.abort(),
    // leaving ledger.active pointing at the unfinished durable task in SQLite WAL.
    const sessionFile = sm1.getSessionFile()!;
    await host1.closeDurable();
    await crashedRun;
    host1.session.dispose();
    await store1.close();
    expect(effect).toHaveBeenCalledTimes(1);

    // Also drop the last assistant message line from the JSONL file to simulate a
    // crash between SQLite WAL commit and JSONL flush.
    const rawLines = fs.readFileSync(sessionFile, "utf8").trim().split("\n");
    let lastAssistantIdx = -1;
    for (let i = rawLines.length - 1; i >= 0; i--) {
      if (rawLines[i]!.includes('"role":"assistant"')) {
        lastAssistantIdx = i;
        break;
      }
    }
    if (lastAssistantIdx >= 0) {
      fs.writeFileSync(sessionFile, `${rawLines.slice(0, lastAssistantIdx).join("\n")}\n`);
    }

    // Reopen session in a new host.
    const sm2 = SessionManager.open(sessionFile, f.sessionDir);
    const store2 = await openInteractiveDurableStorage({
      agentDir: f.agentDir,
      sessionId,
      persisted: true,
    });
    const host2 = await createDurableInteractiveSession({
      services: f.services,
      sessionManager: sm2,
      storage: store2.storage,
      ...(store2.fabricJournalDirectory ? { fabricJournalDirectory: store2.fabricJournalDirectory } : {}),
      model: f.faux!.getModel(),
      tools: ["effect"],
      customTools: [effectTool],
    });
    cleanup.push(async () => {
      host2.session.dispose();
      await host2.closeDurable();
      await store2.close();
    });

    // Missing committed assistant message was reconciled BEFORE bindExtensions.
    expect(host2.hasUnfinishedRun).toBe(true);
    expect(sm2.buildSessionContext().messages.some((m) => m.role === "assistant")).toBe(true);

    // Prepare the follow-up model response for after the interrupted tool settles.
    f.faux!.setResponses([fauxAssistantMessage("recovered cleanly")]);
    const notify = vi.fn();
    const events: string[] = [];
    const settled = new Promise<void>((resolve) => {
      host2.session.subscribe((event) => {
        events.push(event.type);
        if (event.type === "agent_end") resolve();
      });
    });

    await host2.session.bindExtensions({
      uiContext: { notify } as never,
    });
    await settled;

    // Unsafe effect was never replayed; recovery notified and persisted final reply.
    expect(effect).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith("Resuming interrupted durable turn...", "info");
    expect(
      host2.session.messages.some(
        (m) =>
          m.role === "toolResult" &&
          m.content.some((c) => c.type === "text" && c.text.includes("unsafe effect was not replayed")),
      ),
    ).toBe(true);
    expect(
      host2.session.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.some((c) => c.type === "text" && c.text === "recovered cleanly"),
      ),
    ).toBe(true);

    // Subsequent normal prompt works cleanly on the recovered session.
    f.faux!.setResponses([fauxAssistantMessage("post-recovery reply")]);
    await host2.session.prompt("follow up after recovery");
    expect(
      host2.session.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.some((c) => c.type === "text" && c.text === "post-recovery reply"),
      ),
    ).toBe(true);
  });

  it("handles duplicate window lease contention and --no-session cleanly", async () => {
    const root = makeTempDir("pi-fabric-durable-lease-");
    const agentDir = path.join(root, "agent");

    // --no-session leaves zero files on disk.
    const ephemeral = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "ephemeral-1",
      persisted: false,
    });
    expect(ephemeral.persistent).toBe(false);
    expect(ephemeral.warning).toBeUndefined();
    expect(fs.existsSync(path.join(agentDir, "durable-sessions"))).toBe(false);
    await ephemeral.close();

    // Persisted session acquires exclusive lease; duplicate window falls back to memory.
    const owner = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "shared-session",
      persisted: true,
    });
    expect(owner.persistent).toBe(true);
    expect(owner.warning).toBeUndefined();

    const duplicate = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "shared-session",
      persisted: true,
    });
    expect(duplicate.persistent).toBe(false);
    expect(duplicate.warning).toMatch(/in-memory durability/i);
    await duplicate.close();
    await owner.close();

    // After owner closes, a fresh reopen acquires the persistent SQLite lease cleanly.
    const reopened = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "shared-session",
      persisted: true,
    });
    expect(reopened.persistent).toBe(true);
    expect(reopened.warning).toBeUndefined();
    await reopened.close();
  });

  it("allows zero-model startup so /login works inside InteractiveMode", async () => {
    const f = await createServicesFixture({ withModel: false });
    const sm = SessionManager.inMemory(f.cwd);
    const store = await openInteractiveDurableStorage({
      agentDir: f.agentDir,
      sessionId: sm.getSessionId(),
      persisted: false,
    });
    const host = await createDurableInteractiveSession({
      services: f.services,
      sessionManager: sm,
      storage: store.storage,
    });
    cleanup.push(async () => {
      host.session.dispose();
      await host.closeDurable();
      await store.close();
    });
    expect(host.session.model).toBeUndefined();
    expect(host.session.thinkingLevel).toBe("off");
    expect(host.modelFallbackMessage).toContain("/login");
  });

  it("releases durable SQLite leases across /new, /resume (switchSession), and dispose", async () => {
    const root = makeTempDir("pi-fabric-durable-runtime-");
    const cwd = path.join(root, "work");
    const agentDir = path.join(root, "agent");
    const sessionDir = path.join(agentDir, "sessions");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(sessionDir, { recursive: true });

    const smA = SessionManager.create(cwd, sessionDir);
    const sessionAId = smA.getSessionId();
    // Seed one user message so Pi flushes session A's JSONL file to disk.
    smA.appendMessage({ role: "user", content: "seed A", timestamp: Date.now() });
    const sessionAFile = smA.getSessionFile()!;
    expect(fs.existsSync(sessionAFile)).toBe(true);

    const parsed = parseArgs(["--no-extensions", "--no-mcp", "--no-skills", "--no-themes"]);
    const { runtime } = await createDurableInteractiveRuntime({
      cwd,
      agentDir,
      sessionManager: smA,
      parsed,
    });
    cleanup.push(() => runtime.dispose());

    expect(runtime.session.sessionId).toBe(sessionAId);
    expect(runtime.diagnostics.some((d) => /in-memory durability/i.test(d.message))).toBe(false);

    // /new creates Session B and releases Session A's SQLite lease.
    const createdB = await runtime.newSession();
    expect(createdB.cancelled).toBe(false);
    expect(runtime.session.sessionId).not.toBe(sessionAId);
    expect(runtime.diagnostics.some((d) => /in-memory durability/i.test(d.message))).toBe(false);

    // /resume switches back to Session A cleanly with zero lease contention.
    const switchedBack = await runtime.switchSession(sessionAFile);
    expect(switchedBack.cancelled).toBe(false);
    expect(runtime.session.sessionId).toBe(sessionAId);
    expect(runtime.diagnostics.some((d) => /in-memory durability/i.test(d.message))).toBe(false);

    // dispose() releases Session A's lease so a fresh storage open succeeds immediately.
    await runtime.dispose();
    const reopened = await openInteractiveDurableStorage({
      agentDir,
      sessionId: sessionAId,
      persisted: true,
    });
    expect(reopened.persistent).toBe(true);
    expect(reopened.warning).toBeUndefined();
    await reopened.close();
  });

  it("passes extension flags to the durable interactive Pi runtime", async () => {
    const cwd = makeTempDir("pf-interactive-flags-");
    const agentDir = path.join(cwd, "agent");
    const extension = path.join(cwd, "flags.mjs");
    fs.writeFileSync(extension, `export default function (pi) {
      pi.registerFlag("no-sandbox", { type: "boolean", default: false });
      pi.registerFlag("fixture-label", { type: "string" });
    }`);
    const { piArgv } = extractInteractiveArgs([
      "--isolated", "--no-sandbox", "--fixture-label", "two words", "--no-mcp", "--no-extensions",
    ]);
    const { runtime } = await createDurableInteractiveRuntime({
      cwd,
      agentDir,
      sessionManager: SessionManager.create(cwd, path.join(agentDir, "sessions")),
      parsed: parseArgs(piArgv),
      additionalExtensionPaths: [extension],
    });
    cleanup.push(() => runtime.dispose());
    const flags = runtime.services.resourceLoader.getExtensions().runtime.flagValues;
    expect(flags.get("no-sandbox")).toBe(true);
    expect(flags.get("fixture-label")).toBe("two words");
  });

  it("evaluates pi-fabric extension injection per cwd and resolves project trust on cross-project /resume", async () => {
    const root = makeTempDir("pi-fabric-cross-project-resume-");
    const agentDir = path.join(root, "agent");
    const sessionDir = path.join(agentDir, "sessions");
    const projectA = path.join(root, "project-a");
    const projectB = path.join(root, "project-b");
    const projectC = path.join(root, "project-c");
    const fakePkg = path.join(root, "fake-pi-fabric-pkg");
    const selfExtPath = path.join(root, "self-fabric-ext.mjs");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(path.join(projectA, ".pi"), { recursive: true });
    fs.mkdirSync(projectB, { recursive: true });
    fs.mkdirSync(path.join(projectC, ".pi"), { recursive: true });
    fs.mkdirSync(fakePkg, { recursive: true });

    fs.writeFileSync(
      selfExtPath,
      'export default function (pi) { pi.registerCommand("self-fabric-marker", { description: "self", handler: async () => {} }); }\n',
    );
    fs.writeFileSync(
      path.join(fakePkg, "package.json"),
      JSON.stringify({ name: "pi-fabric", version: "0.0.1", pi: { extensions: ["./pkg-ext.mjs"] } }),
    );
    fs.writeFileSync(
      path.join(fakePkg, "pkg-ext.mjs"),
      'export default function (pi) { pi.registerCommand("pkg-fabric-marker", { description: "pkg", handler: async () => {} }); }\n',
    );

    // Project A is trusted and declares pi-fabric in .pi/settings.json.
    fs.writeFileSync(path.join(projectA, ".pi", "settings.json"), JSON.stringify({ packages: [fakePkg] }));
    const trustStore = new ProjectTrustStore(agentDir);
    trustStore.set(projectA, true);

    // Project B has no .pi/settings.json (does not declare pi-fabric).
    // Project C has an UNTRUSTED .pi/settings.json declaring pi-fabric.
    fs.writeFileSync(path.join(projectC, ".pi", "settings.json"), JSON.stringify({ packages: [fakePkg] }));

    const smA = SessionManager.create(projectA, sessionDir);
    smA.appendMessage({ role: "user", content: "session A", timestamp: Date.now() });
    const smB = SessionManager.create(projectB, sessionDir);
    smB.appendMessage({ role: "user", content: "session B", timestamp: Date.now() });
    const fileB = smB.getSessionFile()!;
    const smC = SessionManager.create(projectC, sessionDir);
    smC.appendMessage({ role: "user", content: "session C", timestamp: Date.now() });
    const fileC = smC.getSessionFile()!;

    const parsed = parseArgs(["--no-mcp", "--no-skills", "--no-themes"]);
    const { runtime } = await createDurableInteractiveRuntime({
      cwd: projectA,
      agentDir,
      sessionManager: smA,
      parsed,
      ensureFabricExtension: true,
      selfExtensionPath: selfExtPath,
    });
    cleanup.push(() => runtime.dispose());

    const loadedCommands = () =>
      runtime.services.resourceLoader
        .getExtensions()
        .extensions.flatMap((ext) => [...ext.commands.keys()]);

    // In trusted Project A, project's own pi-fabric loads and selfExtensionPath is NOT duplicated.
    expect(loadedCommands()).toContain("pkg-fabric-marker");
    expect(loadedCommands()).not.toContain("self-fabric-marker");

    // Cross-project /resume into Project B (no .pi/settings.json): selfExtensionPath IS injected.
    const switchedB = await runtime.switchSession(fileB);
    expect(switchedB.cancelled).toBe(false);
    expect(loadedCommands()).toContain("self-fabric-marker");
    expect(loadedCommands()).not.toContain("pkg-fabric-marker");

    // Cross-project /resume into untrusted Project C: prompt asks user; choosing
    // "Do not trust" persists false and still injects selfExtensionPath so Fabric is never lost.
    const selectMock = vi.fn(async () => "Do not trust");
    const makeTrustContext = (targetCwd: string): ProjectTrustContext => ({
      cwd: targetCwd,
      mode: "tui",
      hasUI: true,
      ui: {
        select: selectMock as never,
        confirm: async () => false,
        input: async () => undefined,
        notify: () => {},
      },
    });

    const switchedC = await runtime.switchSession(fileC, {
      projectTrustContextFactory: makeTrustContext,
    });
    expect(switchedC.cancelled).toBe(false);
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(trustStore.get(projectC)).toBe(false);
    expect(loadedCommands()).toContain("self-fabric-marker");
    expect(loadedCommands()).not.toContain("pkg-fabric-marker");

    // Verify "Trust (this session only)" trusts without writing to trustStore and caches across switches.
    const projectD = path.join(root, "project-d");
    fs.mkdirSync(path.join(projectD, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(projectD, ".pi", "settings.json"), JSON.stringify({ packages: [fakePkg] }));
    const smD = SessionManager.create(projectD, sessionDir);
    smD.appendMessage({ role: "user", content: "session D", timestamp: Date.now() });
    const fileD = smD.getSessionFile()!;

    const selectSessionOnly = vi.fn(async () => "Trust (this session only)");
    const switchedD = await runtime.switchSession(fileD, {
      projectTrustContextFactory: (targetCwd) => ({
        ...makeTrustContext(targetCwd),
        ui: { ...makeTrustContext(targetCwd).ui, select: selectSessionOnly as never },
      }),
    });
    expect(switchedD.cancelled).toBe(false);
    expect(selectSessionOnly).toHaveBeenCalledTimes(1);
    expect(trustStore.get(projectD)).toBeNull();
    expect(loadedCommands()).toContain("pkg-fabric-marker");
    expect(loadedCommands()).not.toContain("self-fabric-marker");

    // Switching away and back to Project D reuses the session-only trust decision without re-prompting.
    await runtime.switchSession(fileB);
    await runtime.switchSession(fileD, {
      projectTrustContextFactory: (targetCwd) => ({
        ...makeTrustContext(targetCwd),
        ui: { ...makeTrustContext(targetCwd).ui, select: selectSessionOnly as never },
      }),
    });
    expect(selectSessionOnly).toHaveBeenCalledTimes(1);
    expect(loadedCommands()).toContain("pkg-fabric-marker");
    expect(loadedCommands()).not.toContain("self-fabric-marker");
  });
});
