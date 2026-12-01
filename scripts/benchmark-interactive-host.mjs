#!/usr/bin/env node
/**
 * Full scale benchmark for the Shared Interactive Pi-Fabric Host Daemon
 * (`InteractiveHostServer` + `SocketTerminal` + `DurableAgent` + `pi-durable`):
 *
 * 1. **Multi-window Native Pi InteractiveMode Scaling (Shared UI Host vs Isolated Processes)**:
 *    - Opens N = 1, 5, 10, 20 concurrent native Pi `InteractiveMode` windows
 *      (with `pi-fabric` extension + per-session `pi-durable` SQLite WAL +
 *      shared `ModelRuntime`) over real Unix domain sockets on ONE host daemon.
 *    - Compares against real isolated standalone Pi `InteractiveMode` child
 *      processes on the exact same machine (measured at `--isolated-windows`
 *      and projected linearly to 10 & 20 windows).
 *    - Measures warm window attach latency (p50/p95/p99), host RSS, incremental
 *      RSS per window, and memory reclamation after closing all windows.
 *
 * 2. **2,000-Agent Scale Benchmark with Live Hosted InteractiveMode**:
 *    - Runs 2,000 durable agents across 8 SQLite WAL shards on `FabricDaemonServer`
 *      while a live `SocketTerminal`-hosted Pi `InteractiveMode` window is open,
 *      plus measures `FabricDashboardSnapshotCache` + `FabricWidget` render and
 *      interactive keystroke-to-frame latency at 2,000 active agents.
 *
 * Writes structured JSON to `$SUPERCOMPUTER_OUTPUT_DIR/benchmark-interactive-host.json`
 * (or `--out <path>`).
 *
 * Usage:
 *   node --expose-gc scripts/benchmark-interactive-host.mjs --windows 20 --isolated-windows 6 --agents 2000 --shards 8 --concurrency 64
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InteractiveHostClient } from "../dist/cli/host/client.js";
import { InteractiveHostServer } from "../dist/cli/host/server.js";
import { FabricDaemonClient } from "../dist/daemon/client.js";
import { FabricDaemonServer } from "../dist/daemon/server.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { values } = parseArgs({
  options: {
    windows: { type: "string", default: "20" },
    "isolated-windows": { type: "string", default: "6" },
    agents: { type: "string", default: "2000" },
    shards: { type: "string", default: "8" },
    concurrency: { type: "string", default: "64" },
    "retention-ms": { type: "string", default: "1500" },
    out: { type: "string" },
  },
});

const MAX_WINDOWS = Math.max(1, Number.parseInt(values.windows, 10));
const ISOLATED_WINDOWS = Math.max(1, Number.parseInt(values["isolated-windows"], 10));
const AGENT_COUNT = Math.max(1, Number.parseInt(values.agents, 10));
const SHARD_COUNT = Math.max(1, Number.parseInt(values.shards, 10));
const CONCURRENCY = Math.max(1, Number.parseInt(values.concurrency, 10));
const RETENTION_MS = Math.max(100, Number.parseInt(values["retention-ms"], 10));

const round = (n) => Math.round(n * 100) / 100;
const mb = (bytes) => Math.round((bytes / (1024 * 1024)) * 10) / 10;
const percentile = (sorted, p) => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return round(sorted[idx]);
};

function readPidRssBytes(pid) {
  if (process.platform === "linux") {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
      return m ? Number(m[1]) * 1024 : 0;
    } catch {
      return 0;
    }
  }
  try {
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const kb = Number.parseInt(out, 10);
    return Number.isFinite(kb) ? kb * 1024 : 0;
  } catch {
    return 0;
  }
}

function dirSizeBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

async function runPool(items, concurrency, fn) {
  const latencies = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const t0 = performance.now();
      await fn(items[idx], idx);
      latencies.push(performance.now() - t0);
    }
  });
  await Promise.all(workers);
  latencies.sort((a, b) => a - b);
  return latencies;
}

async function createOfflineModelRuntime(agentDir) {
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({
    provider: "offline",
    models: [{ id: "bench-model", reasoning: true, input: ["text", "image"] }],
    tokensPerSecond: 100_000,
  });
  faux.setResponses([() => fauxAssistantMessage("ok")]);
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
  return modelRuntime;
}

async function openHostedWindow(server, cwd, sessionId, withFabricExt) {
  const t0 = performance.now();
  const client = await InteractiveHostClient.connectExisting({
    agentDir: server.paths.agentDir,
    runtimeDir: server.paths.runtimeDir,
    buildHash: server.paths.buildHash,
  });
  if (!client) throw new Error("Failed to connect to InteractiveHostServer");

  let outputBytes = 0;
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Window ${sessionId} ready timeout`)), 20_000);
    const off = client.onMessage((msg) => {
      if (msg.type === "output") outputBytes += Buffer.byteLength(msg.data, "utf8");
      if (msg.type === "ready") {
        clearTimeout(timer);
        off();
        resolve(msg);
      } else if (msg.type === "exit") {
        clearTimeout(timer);
        off();
        reject(new Error(`Window ${sessionId} exited early (${msg.code}): ${msg.stderr ?? ""}`));
      }
    });
    client.send({
      type: "attach",
      argv: [
        ...(withFabricExt ? [] : ["--no-extensions"]),
        "--no-mcp",
        "--no-skills",
        "--no-themes",
        "--offline",
        "--session-id",
        sessionId,
      ],
      cwd,
      columns: 160,
      rows: 48,
    });
    // Immediate DA1 reply so color query completes without waiting 100ms timeout.
    setTimeout(() => client.send({ type: "input", data: "\x1b[?62;c" }), 5);
  });

  return {
    client,
    ready,
    attachMs: round(performance.now() - t0),
    outputBytes,
    async closeWindow() {
      const exited = new Promise((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        const off = client.onMessage((msg) => {
          if (msg.type === "exit") {
            clearTimeout(timer);
            off();
            resolve();
          }
        });
      });
      client.send({ type: "input", data: "/quit\r" });
      await exited;
      client.close();
    },
  };
}

/**
 * Spawn `count` real isolated Node processes each booting Pi's native
 * `InteractiveMode` + `createDurableInteractiveRuntime` + `pi-fabric` extension
 * to measure the true apples-to-apples baseline RSS and startup time.
 */
async function measureIsolatedStandaloneWindows(count, workDir, agentDir) {
  // Place harness under repoRoot so bare package imports resolve from node_modules/.
  const harnessPath = path.join(repoRoot, `.bench-iso-win-${process.pid}.mjs`);
  fs.writeFileSync(
    harnessPath,
    `
import { performance } from "node:perf_hooks";
import { createDurableInteractiveRuntime } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "dist/cli/compat-pi.js")).href)};
import { InteractiveMode, parseArgs, SessionManager, initTheme } from "@earendil-works/pi-coding-agent";

const t0 = performance.now();
const cwd = process.argv[2];
const agentDir = process.argv[3];
const sessionId = process.argv[4];
const sm = SessionManager.create(cwd, undefined, { id: sessionId });
const parsed = parseArgs(["--no-mcp", "--no-skills", "--no-themes", "--offline"]);
const { runtime } = await createDurableInteractiveRuntime({
  cwd,
  agentDir,
  sessionManager: sm,
  parsed,
  ensureFabricExtension: true,
  packageCommandOutput: "capture",
});
initTheme("dark", false);
class NullTerm {
  columns = 160; rows = 48; kittyProtocolActive = false;
  start(onInput) { this.onInput = onInput; setTimeout(() => onInput?.("\\x1b[?62;c"), 5); }
  stop() {} async drainInput() {} write() {} moveBy() {} hideCursor() {} showCursor() {}
  clearLine() {} clearFromCursor() {} clearScreen() {} setTitle() {} setProgress() {} setProgramStatus() {}
}
const mode = new InteractiveMode(runtime, { terminal: new NullTerm(), tuiMode: "main" });
await mode.init();
const bootMs = performance.now() - t0;
process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, bootMs, rssBytes: process.memoryUsage().rss }) + "\\n");
process.stdin.resume();
process.on("SIGTERM", async () => {
  mode.stop();
  await runtime.dispose();
  process.exit(0);
});
`,
    "utf8",
  );

  const children = [];
  const bootLatencies = [];
  try {
    for (let i = 0; i < count; i++) {
      const child = spawn(process.execPath, [harnessPath, workDir, agentDir, `iso-win-${i}`], {
        cwd: workDir,
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      children.push(child);
      const info = await new Promise((resolve, reject) => {
        let out = "";
        let err = "";
        const timer = setTimeout(() => reject(new Error(`Isolated window ${i} timeout: ${err}`)), 30_000);
        child.stdout.on("data", (d) => {
          out += d.toString("utf8");
          const nl = out.indexOf("\n");
          if (nl >= 0) {
            clearTimeout(timer);
            try {
              resolve(JSON.parse(out.slice(0, nl)));
            } catch (e) {
              reject(e);
            }
          }
        });
        child.stderr.on("data", (d) => {
          err += d.toString("utf8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Isolated window ${i} exited (${code}): ${err.slice(-400)}`));
        });
      });
      bootLatencies.push(round(info.bootMs));
    }

    // Sample live RSS of all `count` concurrent isolated processes simultaneously.
    const perProcessRss = children.map((c) => readPidRssBytes(c.pid));
    const totalRssBytes = perProcessRss.reduce((a, b) => a + b, 0);
    const avgPerWindowBytes = totalRssBytes / Math.max(1, count);
    bootLatencies.sort((a, b) => a - b);

    return {
      measuredWindows: count,
      totalRssMiB: mb(totalRssBytes),
      avgRssPerWindowMiB: mb(avgPerWindowBytes),
      projected10WindowsRssMiB: mb(avgPerWindowBytes * 10),
      projected20WindowsRssMiB: mb(avgPerWindowBytes * 20),
      bootMs: {
        p50: percentile(bootLatencies, 50),
        p95: percentile(bootLatencies, 95),
        max: round(bootLatencies[bootLatencies.length - 1] ?? 0),
      },
    };
  } finally {
    for (const child of children) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
    await Promise.all(
      children.map(
        (child) =>
          new Promise((resolve) => {
            const timer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {}
              resolve();
            }, 3_000);
            child.once("exit", () => {
              clearTimeout(timer);
              resolve();
            });
          }),
      ),
    );
    fs.rmSync(harnessPath, { force: true });
  }
}

// ============================================================================
// Main Benchmark Execution
// ============================================================================
const benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ui-host-bench-"));
const workDir = path.join(benchRoot, "work");
const agentDir = path.join(benchRoot, "agent");
const uiRuntimeDir = path.join(benchRoot, "ui-rt");
const daemonRuntimeDir = path.join(benchRoot, "daemon-rt");
const daemonStateDir = path.join(benchRoot, "daemon-state");
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(
  path.join(agentDir, "settings.json"),
  JSON.stringify({ quietStartup: true, hideThinkingBlock: false, defaultThinkingLevel: "high" }),
);

try {
  // --------------------------------------------------------------------------
  // Axis 1: Shared InteractiveHostServer Multi-Window Scaling (1..MAX_WINDOWS)
  // --------------------------------------------------------------------------
  const tHostBoot0 = performance.now();
  const hostServer = await InteractiveHostServer.start({
    agentDir,
    runtimeDir: uiRuntimeDir,
    buildHash: "bench-ui-host",
    idleExitMs: 0,
    skipPrewarm: true,
    modelRuntimeFactory: createOfflineModelRuntime,
  });
  const hostBootMs = round(performance.now() - tHostBoot0);
  global.gc?.();
  const hostIdleRssMiB = mb(process.memoryUsage().rss);

  const openWindows = [];
  const attachLatencies = [];
  const milestones = [];
  const targetPoints = new Set([1, 5, 10, 20, MAX_WINDOWS].filter((n) => n <= MAX_WINDOWS));

  for (let i = 1; i <= MAX_WINDOWS; i++) {
    const win = await openHostedWindow(hostServer, workDir, `hosted-win-${i}`, true);
    openWindows.push(win);
    attachLatencies.push(win.attachMs);
    if (targetPoints.has(i)) {
      global.gc?.();
      const mem = process.memoryUsage();
      milestones.push({
        windows: i,
        hostRssMiB: mb(mem.rss),
        hostHeapUsedMiB: mb(mem.heapUsed),
        incrementalRssMiB: round(mb(mem.rss) - hostIdleRssMiB),
        avgIncrementalPerWindowMiB: round((mb(mem.rss) - hostIdleRssMiB) / i),
        lastAttachMs: win.attachMs,
      });
    }
  }

  const warmLatencies = attachLatencies.slice(1).sort((a, b) => a - b);
  global.gc?.();
  const peakHostRssMiB = mb(process.memoryUsage().rss);
  const peakHostHeapMiB = mb(process.memoryUsage().heapUsed);
  const peakStatus = hostServer.status();

  // Keep 1 live hosted window open during the 2,000-agent benchmark below, close the rest.
  const liveWindowForSwarm = openWindows.shift();
  for (const win of openWindows) {
    await win.closeWindow();
  }
  await new Promise((r) => setTimeout(r, 100));
  global.gc?.();
  const afterCloseRssMiB = mb(process.memoryUsage().rss);
  const afterCloseHeapMiB = mb(process.memoryUsage().heapUsed);

  // Measure real thin proxy client process baseline RSS (pure Node, zero Pi SDK).
  const proxyRssSample = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "dist/cli/host/client.js")).href)}).then(() => { process.stdout.write(JSON.stringify({ rssBytes: process.memoryUsage().rss, bootMs: performance.now() }) + "\\n"); process.exit(0); })`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.once("exit", () => {
      try {
        resolve(JSON.parse(out.trim()));
      } catch {
        resolve({ rssBytes: 0, bootMs: 0 });
      }
    });
  });

  // Measure real isolated standalone native Pi windows for apples-to-apples comparison.
  const isolatedBaseline = await measureIsolatedStandaloneWindows(ISOLATED_WINDOWS, workDir, agentDir);

  // --------------------------------------------------------------------------
  // Axis 2: 2,000-Agent Scale Benchmark (Shared Daemon + Live Hosted UI)
  // --------------------------------------------------------------------------
  const models = createModels();
  const faux = fauxProvider({
    provider: "bench",
    models: [{ id: "fast", reasoning: false, input: ["text"] }],
    tokensPerSecond: 1_000_000,
  });
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: AGENT_COUNT + 64 }, () => () => fauxAssistantMessage("done")));

  const tDaemon0 = performance.now();
  const daemonServer = await FabricDaemonServer.start({
    agentDir,
    runtimeDir: daemonRuntimeDir,
    stateDir: daemonStateDir,
    buildHash: "bench-2k-agents",
    maxShards: SHARD_COUNT,
    shardSoftLimit: Math.max(1, Math.ceil(AGENT_COUNT / SHARD_COUNT)),
    idleExitMs: 0,
    contextRetentionMs: RETENTION_MS,
    documentRetentionMs: RETENTION_MS,
    inProcessShards: true,
    models,
    defaultModel: () => ({ provider: "bench", modelId: "fast" }),
    listModels: () => [
      {
        provider: "bench",
        id: "fast",
        name: "Bench Fast",
        key: "bench/fast",
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 4096,
        input: ["text"],
      },
    ],
  });
  const daemonBootMs = round(performance.now() - tDaemon0);

  const daemonClient = await FabricDaemonClient.connectExisting({
    agentDir,
    runtimeDir: daemonRuntimeDir,
    stateDir: daemonStateDir,
    buildHash: "bench-2k-agents",
    requestTimeoutMs: 60_000,
  });
  if (!daemonClient) throw new Error("Failed to connect to FabricDaemonServer");

  const tCreate0 = performance.now();
  const agentIds = new Array(AGENT_COUNT);
  const createLatencies = await runPool(
    Array.from({ length: AGENT_COUNT }, (_, i) => i),
    CONCURRENCY,
    async (idx) => {
      const created = await daemonClient.createConversation({
        id: `agent-${String(idx).padStart(4, "0")}`,
        kind: "agent",
        name: `agent-${idx}`,
        cwd: workDir,
        shardId: idx % SHARD_COUNT,
        model: "bench/fast",
        noTools: true,
        fullCodeMode: false,
        piExtensionsEnabled: false,
      });
      agentIds[idx] = created.id;
    },
  );
  const createTotalMs = round(performance.now() - tCreate0);

  const tTurns0 = performance.now();
  const turnLatencies = await runPool(agentIds, CONCURRENCY, async (conversationId, idx) => {
    await daemonClient.submit({
      conversationId,
      content: `Analyze shard item ${idx}`,
      requestId: `req-${idx}`,
    });
    const outcome = await daemonClient.wait(conversationId, 60_000);
    if (outcome.status !== "done") {
      throw new Error(`Agent ${conversationId} failed: ${outcome.error ?? outcome.reason}`);
    }
  });
  const turnsTotalMs = round(performance.now() - tTurns0);

  const peakDaemonStatus = await daemonClient.status();
  const peakCombinedRssMiB = mb(process.memoryUsage().rss);

  // Measure live hosted InteractiveMode + FabricDashboardSnapshotCache + FabricWidget at 2,000 agents.
  const benchBuildDir = fs.mkdtempSync(path.join(repoRoot, ".bench-ui-host-"));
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
  let uiAt2kMetrics;
  try {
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
      fg: (_c, t) => t,
      bg: (_c, t) => t,
      bold: (t) => t,
      italic: (t) => t,
      underline: (t) => t,
      strikethrough: (t) => t,
    };

    const now = Date.now();
    const activity = new FabricActivityStore();
    activity.start("run-2k", "2K Swarm");
    const synthAgents = Array.from({ length: AGENT_COUNT }, (_, i) => {
      const id = agentIds[i] ?? `agent-${i}`;
      activity.beginCall("run-2k", {
        callId: `call-${i}`,
        ref: "agents.spawn",
        kind: "agent",
        entityId: id,
        args: { name: `agent-${i}`, task: `Analyze shard item ${i}` },
      });
      return {
        id,
        name: `agent-${i}`,
        kind: "agent",
        status: "running",
        runner: "pi-durable",
        transport: "hosted",
        model: "bench/fast",
        thinking: "off",
        cwd: workDir,
        task: `Analyze shard item ${i}`,
        startedAt: now - (AGENT_COUNT - i) * 2,
        updatedAt: now,
        lastActivity: `Completed item ${i}`,
        turns: 1,
        usage: { input: 1200, output: 120, cost: 0.001 },
        runId: "run-2k",
        pendingMessages: false,
        local: true,
      };
    });
    const fakeState = {
      initialized: true,
      config: { mesh: { enabled: false }, ui: { enabled: true, widget: "auto", maxRows: 8, refreshMs: 250, eventHistory: 50 } },
      activity,
      agents: { listForUi: () => synthAgents, list: () => synthAgents },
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
      sessionLabel: () => "PF-2k",
      widgetDismissedAt: undefined,
    };
    const cache = new FabricDashboardSnapshotCache();
    const activityView = activity.createRunView();
    const retention = new FabricWidgetRetention();

    const coldSnap0 = performance.now();
    const currentSnapshot = createDashboardSnapshot(fakeState, [], undefined, activityView(false), cache, true);
    const snapshotColdMs = round(performance.now() - coldSnap0);
    retention.sync(currentSnapshot);

    const warmSnapSamples = [];
    for (let i = 0; i < 20; i++) {
      const w0 = performance.now();
      createDashboardSnapshot(fakeState, [], undefined, activityView(false), cache, true);
      warmSnapSamples.push(performance.now() - w0);
    }
    warmSnapSamples.sort((a, b) => a - b);

    const widget = new FabricWidget(
      plainTheme,
      () => currentSnapshot,
      8,
      () => 48,
      retention,
      {
        release: () => {},
        requestRender: () => {},
      },
    );

    const widgetRenderSamples = [];
    for (let i = 0; i < 40; i++) {
      const r0 = performance.now();
      widget.render(160);
      widgetRenderSamples.push(performance.now() - r0);
    }
    widgetRenderSamples.sort((a, b) => a - b);

    // Measure live keystroke-to-socket-output latency on the hosted SocketTerminal window!
    const keystrokeLatencies = [];
    for (let i = 0; i < 30; i++) {
      const ch = String.fromCharCode(97 + (i % 26));
      const k0 = performance.now();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 200);
        const off = liveWindowForSwarm.client.onMessage((msg) => {
          if (msg.type === "output") {
            clearTimeout(timer);
            off();
            resolve();
          }
        });
        liveWindowForSwarm.client.send({ type: "input", data: ch });
      });
      keystrokeLatencies.push(performance.now() - k0);
    }
    keystrokeLatencies.sort((a, b) => a - b);

    uiAt2kMetrics = {
      agentsInSnapshot: AGENT_COUNT,
      snapshotColdMs,
      snapshotWarmP50Ms: percentile(warmSnapSamples, 50),
      widgetRenderMs: {
        p50: percentile(widgetRenderSamples, 50),
        p95: percentile(widgetRenderSamples, 95),
        max: round(widgetRenderSamples[widgetRenderSamples.length - 1] ?? 0),
      },
      socketTerminalKeystrokeMs: {
        p50: percentile(keystrokeLatencies, 50),
        p95: percentile(keystrokeLatencies, 95),
        p99: percentile(keystrokeLatencies, 99),
      },
    };
  } finally {
    fs.rmSync(benchBuildDir, { recursive: true, force: true });
  }

  // Wait for idle retention eviction on the 2,000 durable conversations.
  await new Promise((r) => setTimeout(r, RETENTION_MS + 700));
  global.gc?.();
  const postEvictionStatus = await daemonClient.status();
  const postEvictionRssMiB = mb(process.memoryUsage().rss);
  const diskFootprintMiB = mb(dirSizeBytes(daemonStateDir));

  await liveWindowForSwarm.closeWindow();
  daemonClient.close();
  await daemonServer.close();
  await hostServer.close();

  const proxyClientRssMiB = mb(proxyRssSample.rssBytes);
  const shared10TotalMiB = round(
    (milestones.find((m) => m.windows === 10)?.hostRssMiB ?? peakHostRssMiB) + 10 * proxyClientRssMiB,
  );
  const shared20TotalMiB = round(peakHostRssMiB + MAX_WINDOWS * proxyClientRssMiB);

  const report = {
    meta: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      totalSystemMemGiB: round(os.totalmem() / (1024 * 1024 * 1024)),
      timestamp: new Date().toISOString(),
    },
    axis1_multiWindowInteractive: {
      hostBootMs,
      hostIdleRssMiB,
      sharedModelRuntimesAtPeak: peakStatus.sharedModelRuntimes,
      proxyClientImportMs: round(proxyRssSample.bootMs),
      proxyClientRssMiB,
      firstWindowAttachMs: attachLatencies[0] ?? 0,
      warmWindowAttachMs: {
        p50: percentile(warmLatencies, 50),
        p95: percentile(warmLatencies, 95),
        max: round(warmLatencies[warmLatencies.length - 1] ?? 0),
      },
      milestones,
      peakHostAtMaxWindows: {
        windows: MAX_WINDOWS,
        hostRssMiB: peakHostRssMiB,
        hostHeapUsedMiB: peakHostHeapMiB,
        totalWithThinClientsMiB: shared20TotalMiB,
      },
      afterClosingWindowsToOne: {
        hostRssMiB: afterCloseRssMiB,
        hostHeapUsedMiB: afterCloseHeapMiB,
      },
      isolatedStandaloneBaseline: isolatedBaseline,
      comparison: {
        total10WindowsSharedVsIsolatedMiB: {
          sharedHostPlus10Proxies: shared10TotalMiB,
          isolated10Processes: isolatedBaseline.projected10WindowsRssMiB,
          memoryReductionFactor: round(isolatedBaseline.projected10WindowsRssMiB / Math.max(1, shared10TotalMiB)),
        },
        total20WindowsSharedVsIsolatedMiB: {
          sharedHostPlus20Proxies: shared20TotalMiB,
          isolated20Processes: isolatedBaseline.projected20WindowsRssMiB,
          memoryReductionFactor: round(isolatedBaseline.projected20WindowsRssMiB / Math.max(1, shared20TotalMiB)),
        },
        warmWindowSpeedupFactor: round(
          isolatedBaseline.bootMs.p50 / Math.max(1, percentile(warmLatencies, 50)),
        ),
      },
    },
    axis2_twoThousandAgentsWithHostedUi: {
      agentCount: AGENT_COUNT,
      shards: SHARD_COUNT,
      concurrency: CONCURRENCY,
      daemonBootMs,
      createTotalMs,
      createPerSec: round((AGENT_COUNT * 1000) / Math.max(1, createTotalMs)),
      createLatencyMs: {
        p50: percentile(createLatencies, 50),
        p95: percentile(createLatencies, 95),
        p99: percentile(createLatencies, 99),
      },
      turnsTotalMs,
      turnsPerSec: round((AGENT_COUNT * 1000) / Math.max(1, turnsTotalMs)),
      turnLatencyMs: {
        p50: percentile(turnLatencies, 50),
        p95: percentile(turnLatencies, 95),
        p99: percentile(turnLatencies, 99),
      },
      peakCombinedRssMiB,
      postEvictionCombinedRssMiB: postEvictionRssMiB,
      peakDaemonReportedRssMiB: mb(peakDaemonStatus.totalRssBytes),
      postEvictionDaemonReportedRssMiB: mb(postEvictionStatus.totalRssBytes),
      sqliteWalDiskMiB: diskFootprintMiB,
      uiAt2kAgents: uiAt2kMetrics,
    },
  };

  const outPath =
    values.out ??
    (process.env.SUPERCOMPUTER_OUTPUT_DIR
      ? path.join(process.env.SUPERCOMPUTER_OUTPUT_DIR, "benchmark-interactive-host.json")
      : undefined);
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  fs.rmSync(benchRoot, { recursive: true, force: true });
}
