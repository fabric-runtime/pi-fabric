#!/usr/bin/env node
/**
 * Scale benchmark for Pi `InteractiveMode` + `pi-fabric` UI (`FabricWidget`,
 * `createDashboardSnapshot`, `FabricDashboardSnapshotCache`, and `TuiMainScreen`).
 *
 * Run with:
 *   node --expose-gc scripts/benchmark-interactive-scale.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const round = (n) => Math.round(n * 1000) / 1000;
const mb = (bytes) => Math.round((bytes / (1024 * 1024)) * 10) / 10;
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;

class VirtualTerminal {
  columns = 200;
  rows = 50;
  kittyProtocolActive = false;
  #onInput;
  #onResize;
  bytesWritten = 0;
  writes = 0;
  #frameWaiters = [];

  start(onInput, onResize) {
    this.#onInput = onInput;
    this.#onResize = onResize;
  }
  stop() {
    this.#onInput = undefined;
    this.#onResize = undefined;
  }
  async drainInput() {}
  write(data) {
    this.bytesWritten += Buffer.byteLength(data, "utf8");
    this.writes += 1;
    if (this.#frameWaiters.length > 0) {
      const waiters = this.#frameWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}

  emitInput(data) {
    this.#onInput?.(data);
  }
  waitNextWrite(timeoutMs = 200) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.#frameWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

// Bundle internal UI modules into a temporary directory under repoRoot so bare
// package imports (@earendil-works/pi-tui, etc.) resolve from node_modules/.
const benchBuildDir = fs.mkdtempSync(path.join(repoRoot, ".bench-interactive-"));
process.on("exit", () => fs.rmSync(benchBuildDir, { recursive: true, force: true }));
const bundleSource = async (relPath) => {
  const outfile = path.join(benchBuildDir, `${relPath.replaceAll("/", "_")}.mjs`);
  await build({
    entryPoints: [path.join(repoRoot, relPath)],
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["@earendil-works/pi-tui", "@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-agent-core"],
    outfile,
  });
  return import(pathToFileURL(outfile).href);
};

const sampleMemory = () => {
  global.gc?.();
  const mem = process.memoryUsage();
  return { rssMiB: mb(mem.rss), heapUsedMiB: mb(mem.heapUsed) };
};

// ============================================================================
// Axis 1: Cold startup of InteractiveMode + pi-fabric extension
// ============================================================================
const tImport0 = performance.now();
const piSdk = await import("@earendil-works/pi-coding-agent");
const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
const sdkImportMs = performance.now() - tImport0;

const {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ExtensionRunner,
  initTheme,
  InteractiveMode,
  SessionManager,
  SettingsManager,
} = piSdk;

// Advertise host ExtensionRunner for pi-fabric tool capture.
const HOST_RUNNERS_SYMBOL = Symbol.for("pi-fabric.host-extension-runners.v1");
(globalThis[HOST_RUNNERS_SYMBOL] ??= new Set()).add(ExtensionRunner);

initTheme("dark", false);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pf-im-scale-"));
const agentDir = path.join(tmpRoot, "agent");
const workDir = path.join(tmpRoot, "work");
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ hideThinkingBlock: false, defaultThinkingLevel: "high", quietStartup: true }));

const createInteractiveRuntime = async (sessionManager, withFabricExtension = true) => {
  const faux = fauxProvider({ provider: "offline", models: [{ id: "bench-model", reasoning: true }] });
  faux.setResponses([() => fauxAssistantMessage("ok")]);
  const factory = async ({ cwd, agentDir: dir, sessionManager: sm, sessionStartEvent }) => {
    const settingsManager = SettingsManager.create(cwd, dir, { projectTrusted: true });
    const services = await createAgentSessionServices({
      cwd,
      agentDir: dir,
      settingsManager,
      modelRuntimeSignal: AbortSignal.timeout(10_000),
      resourceLoaderOptions: {
        noExtensions: !withFabricExtension,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: withFabricExtension ? [path.join(repoRoot, "dist/extension-bootstrap.js")] : [],
      },
    });
    const created = await createAgentSessionFromServices({
      services,
      sessionManager: sm,
      sessionStartEvent,
      model: faux.getModel("bench-model"),
      thinkingLevel: "high",
    });
    return { ...created, services, diagnostics: services.diagnostics };
  };
  return createAgentSessionRuntime(factory, { cwd: workDir, agentDir, sessionManager });
};

const tBoot0 = performance.now();
const bootRuntime = await createInteractiveRuntime(SessionManager.inMemory(workDir), true);
const runtimeCreateMs = performance.now() - tBoot0;

const bootTerminal = new VirtualTerminal();
const bootMode = new InteractiveMode(bootRuntime, { terminal: bootTerminal, tuiMode: "main" });
const tInit0 = performance.now();
await bootMode.init();
const interactiveInitMs = performance.now() - tInit0;
const bootMem = sampleMemory();
bootMode.stop();
await bootRuntime.dispose();

const axis1Startup = {
  sdkImportMs: round(sdkImportMs),
  runtimeCreateMs: round(runtimeCreateMs),
  interactiveInitMs: round(interactiveInitMs),
  totalBootMs: round(sdkImportMs + runtimeCreateMs + interactiveInitMs),
  ...bootMem,
};

// ============================================================================
// Axis 2: InteractiveMode + FabricDashboardSnapshot + FabricWidget at 10..2000 agents
// ============================================================================
const [snapshotMod, widgetMod, retentionMod, activityMod] = await Promise.all([
  bundleSource("src/ui/snapshot.ts"),
  bundleSource("src/ui/widget.ts"),
  bundleSource("src/ui/retention.ts"),
  bundleSource("src/activity/store.ts"),
]);
const { createDashboardSnapshot, FabricDashboardSnapshotCache } = snapshotMod;
const { FabricWidget } = widgetMod;
const { FabricWidgetRetention } = retentionMod;
const { FabricActivityStore } = activityMod;

const plainTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
  italic: (text) => text,
  underline: (text) => text,
  strikethrough: (text) => text,
};

function makeSyntheticState(agentCount) {
  const now = Date.now();
  const activity = new FabricActivityStore();
  activity.start("run-scale", "Scale Swarm");
  const agents = [];
  for (let i = 0; i < agentCount; i++) {
    const id = `agent-${String(i).padStart(4, "0")}`;
    const callId = `call-${i}`;
    activity.beginCall("run-scale", {
      callId,
      ref: "agents.spawn",
      kind: "agent",
      entityId: id,
      args: { name: `worker-${i}`, task: `Analyze shard module ${i} and report findings` },
    });
    agents.push({
      id,
      name: `worker-${i}`,
      kind: "agent",
      status: "running",
      runner: "pi-durable",
      transport: "hosted",
      model: "openai/gpt-6.1-sol",
      thinking: "high",
      cwd: workDir,
      task: `Analyze shard module ${i}`,
      startedAt: now - (agentCount - i) * 5,
      updatedAt: now,
      lastActivity: `Reading src/module-${i}.ts (turn 2)`,
      turns: 2,
      usage: { input: 4200 + i, output: 310 + (i % 50), cost: 0.0085 },
      parentId: i > 0 && i % 20 !== 0 ? `agent-${String(Math.floor(i / 20) * 20).padStart(4, "0")}` : undefined,
      runId: "run-scale",
      pendingMessages: false,
      local: true,
    });
  }
  const state = {
    initialized: true,
    config: { mesh: { enabled: false }, ui: { enabled: true, widget: "auto", maxRows: 8, refreshMs: 250, eventHistory: 50 } },
    activity,
    agents: {
      listForUi: () => agents,
      list: () => agents,
    },
    actors: { list: () => [] },
    globalActors: { list: () => [] },
    mesh: { list: () => [], tail: () => ({ events: [], nextOffset: 0 }) },
    mainAgentInfo: () => ({
      id: "main",
      name: "Main",
      kind: "main",
      status: "running",
      runner: "pi",
      transport: "host",
      cwd: workDir,
      startedAt: now - 10_000,
      updatedAt: now,
      pendingMessages: false,
      local: true,
    }),
    participantInfos: () => [],
    peerInfos: () => [],
    componentGraph: () => ({ components: [], edges: [], cycles: [] }),
    sessionLabel: () => "PF-scale",
    widgetDismissedAt: undefined,
  };
  return { state, agents, activity };
}

const agentCounts = [10, 100, 500, 1000, 2000];
const axis2Agents = [];

// Reuse one InteractiveMode instance to measure real TuiMainScreen render + keystroke latency
// while the mounted FabricWidget displays N active agents.
const liveRuntime = await createInteractiveRuntime(SessionManager.inMemory(workDir), false);
const liveTerminal = new VirtualTerminal();
const liveMode = new InteractiveMode(liveRuntime, { terminal: liveTerminal, tuiMode: "main" });
await liveMode.init();

for (const count of agentCounts) {
  const { state, agents, activity } = makeSyntheticState(count);
  const cache = new FabricDashboardSnapshotCache();
  const activityView = activity.createRunView();
  const retention = new FabricWidgetRetention();
  let currentSnapshot = createDashboardSnapshot(state, [], undefined, activityView(false), cache, true);
  retention.sync(currentSnapshot);

  const widget = new FabricWidget(
    plainTheme,
    () => currentSnapshot,
    8,
    () => 50,
    retention,
    {
      release: () => {},
      requestRender: () => {},
    },
  );
  // Mount the real FabricWidget below the editor in the live InteractiveMode TUI.
  let widgetTui;
  liveMode.setExtensionWidget(
    "pi-fabric",
    (tui) => {
      widgetTui = tui;
      return widget;
    },
    { placement: "belowEditor" },
  );

  // Warmup
  for (let w = 0; w < 5; w++) {
    widget.render(200);
  }

  // 1. Measure event-driven snapshot rebuild (force/cache-miss, like 10 agents updating activity)
  const snapEventSamples = [];
  for (let i = 0; i < 25; i++) {
    for (let k = 0; k < Math.min(10, count); k++) {
      const target = agents[(i * 7 + k) % count];
      target.lastActivity = `Streaming tool call #${i}-${k}`;
      target.updatedAt = Date.now();
      target.usage.output += 12;
    }
    cache.clear();
    const t0 = performance.now();
    currentSnapshot = createDashboardSnapshot(state, [], undefined, activityView(false), cache, true);
    retention.sync(currentSnapshot);
    snapEventSamples.push(performance.now() - t0);
  }

  // 2. Measure poll cache-hit snapshot check (steady-state poll with unchanged agents)
  const snapPollSamples = [];
  for (let i = 0; i < 25; i++) {
    const t0 = performance.now();
    currentSnapshot = createDashboardSnapshot(state, [], undefined, activityView(false), cache, true);
    snapPollSamples.push(performance.now() - t0);
  }

  // 3. Measure FabricWidget.render(200) unscrolled (uncached, simulating snapshot update)
  const renderSamples = [];
  for (let i = 0; i < 30; i++) {
    const target = agents[i % count];
    target.lastActivity = `Tick ${i}`;
    widget.invalidate();
    const t0 = performance.now();
    const lines = widget.render(200);
    renderSamples.push(performance.now() - t0);
    assert(lines.length > 0 && lines.length <= 14, `unexpected widget rows: ${lines.length}`);
  }

  // 4. Measure FabricWidget.render(200) when scrolled down (uncached, offset > 0)
  const scrolledViewport = { offset: Math.min(20, Math.max(1, count - 5)) };
  const scrolledWidget = new FabricWidget(
    plainTheme,
    () => currentSnapshot,
    8,
    () => 50,
    retention,
    { release: () => {}, requestRender: () => {} },
    scrolledViewport,
  );
  const scrolledRenderSamples = [];
  for (let i = 0; i < 30; i++) {
    scrolledWidget.invalidate();
    const t0 = performance.now();
    scrolledWidget.render(200);
    scrolledRenderSamples.push(performance.now() - t0);
  }

  // 5. Measure live InteractiveMode keystroke-to-frame paint latency while widget renders
  const keystrokeSamples = [];
  for (let i = 0; i < 20; i++) {
    const target = agents[i % count];
    target.lastActivity = `Live turn update ${i}`;
    widget.invalidate();
    const waitWrite = liveTerminal.waitNextWrite(500);
    const t0 = performance.now();
    liveTerminal.emitInput(i % 2 === 0 ? "a" : "\x7f");
    widgetTui?.requestRender();
    await waitWrite;
    keystrokeSamples.push(performance.now() - t0);
  }

  snapEventSamples.sort((a, b) => a - b);
  snapPollSamples.sort((a, b) => a - b);
  renderSamples.sort((a, b) => a - b);
  scrolledRenderSamples.sort((a, b) => a - b);
  keystrokeSamples.sort((a, b) => a - b);

  axis2Agents.push({
    agents: count,
    snapshotAgentsRetained: currentSnapshot.agents.length,
    snapshotEventP50Ms: round(percentile(snapEventSamples, 0.5)),
    snapshotEventP95Ms: round(percentile(snapEventSamples, 0.95)),
    snapshotPollHitP50Ms: round(percentile(snapPollSamples, 0.5)),
    snapshotPollHitP95Ms: round(percentile(snapPollSamples, 0.95)),
    widgetRenderP50Ms: round(percentile(renderSamples, 0.5)),
    widgetRenderP95Ms: round(percentile(renderSamples, 0.95)),
    widgetScrolledRenderP50Ms: round(percentile(scrolledRenderSamples, 0.5)),
    widgetScrolledRenderP95Ms: round(percentile(scrolledRenderSamples, 0.95)),
    interactiveKeystrokeP50Ms: round(percentile(keystrokeSamples, 0.5)),
    interactiveKeystrokeP95Ms: round(percentile(keystrokeSamples, 0.95)),
    ...sampleMemory(),
  });
}

liveMode.stop();
await liveRuntime.dispose();

// ============================================================================
// Axis 3: Real InteractiveMode Long Transcript Scale (50..1000 turns)
// ============================================================================
const turnCounts = [50, 200, 500, 1000];
const axis3Transcript = [];

for (const turns of turnCounts) {
  const sm = SessionManager.inMemory(workDir);
  const baseTs = Date.now() - turns * 5_000;
  for (let t = 0; t < turns; t++) {
    sm.appendMessage({
      role: "user",
      content: `Inspect module ${t} and summarize its invariants and edge cases.`,
      timestamp: baseTs + t * 5_000,
    });
    sm.appendMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: `Checking invariants for module ${t}: state transitions, bounds, and cleanup handlers.` },
        { type: "text", text: `### Module ${t}\n\nVerified **3 invariants** in \`src/mod-${t}.ts\`:\n- Bounded memory retention\n- Idempotent teardown\n- Clean error propagation\n` },
      ],
      api: "openai-responses",
      provider: "offline",
      model: "bench-model",
      usage: { input: 2000, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 2120, cost: { input: 0.002, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.003 } },
      stopReason: "stop",
      timestamp: baseTs + t * 5_000 + 2_000,
    });
  }

  const runtime = await createInteractiveRuntime(sm, false);
  const term = new VirtualTerminal();
  const mode = new InteractiveMode(runtime, { terminal: term, tuiMode: "main" });
  const tHydrate0 = performance.now();
  await mode.init();
  const hydrateInitMs = performance.now() - tHydrate0;

  // Measure keystroke-to-paint latency with T turns already in chatContainer
  const bytesBefore = term.bytesWritten;
  const keySamples = [];
  for (let i = 0; i < 20; i++) {
    const waitWrite = term.waitNextWrite(500);
    const t0 = performance.now();
    term.emitInput(i % 2 === 0 ? "x" : "\x7f");
    await waitWrite;
    keySamples.push(performance.now() - t0);
  }
  const avgBytesPerKeystroke = Math.round((term.bytesWritten - bytesBefore) / 20);
  keySamples.sort((a, b) => a - b);

  const mem = sampleMemory();
  mode.stop();
  await runtime.dispose();

  axis3Transcript.push({
    turns,
    messages: turns * 2,
    hydrateInitMs: round(hydrateInitMs),
    keystrokeP50Ms: round(percentile(keySamples, 0.5)),
    keystrokeP95Ms: round(percentile(keySamples, 0.95)),
    keystrokeMaxMs: round(keySamples[keySamples.length - 1] ?? 0),
    avgBytesPerKeystroke,
    ...mem,
  });
}

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(
  JSON.stringify(
    {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      axis1Startup,
      axis2Agents,
      axis3Transcript,
    },
    null,
    2,
  ),
);
