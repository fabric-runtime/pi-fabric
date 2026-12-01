#!/usr/bin/env node
/**
 * 2,000-agent scale benchmark for the shared sharded `pi-durable` daemon,
 * plus an apples-to-apples isolated `pi` + `pi-fabric` worker baseline on the
 * same host (`--baseline <N>`).
 *
 * Measures:
 * - Shared daemon:
 *   - Coordinator + shard boot time
 *   - Creating N durable conversations across S SQLite WAL shards
 *   - Completing N turns across all N conversations in bounded concurrent waves
 *   - Total RSS & heap footprint across all shards at peak and after idle eviction
 *   - SQLite WAL disk footprint on disk
 * - Isolated `pi` + `pi-fabric` baseline (`sharedDaemon.mode = "off"`):
 *   - Spawning B real isolated `dist/worker.js` -> `dist/durable/worker.js` agents
 *     concurrently on the same machine with the offline faux provider
 *   - Real process tree RSS (sampled from /proc/<pid>/status on Linux / ps on macOS),
 *     process count per agent, per-agent spawn+turn latency, throughput, disk footprint,
 *     and linear projection to N agents
 *
 * Writes structured JSON to `$SUPERCOMPUTER_OUTPUT_DIR/benchmark-shared-daemon.json`
 * when `SUPERCOMPUTER_OUTPUT_DIR` (or `--out`) is set.
 *
 * Usage:
 *   node --expose-gc scripts/benchmark-shared-daemon.mjs --agents 2000 --shards 8 --concurrency 64 --baseline 8
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { FabricDaemonClient } from "../dist/daemon/client.js";
import { FabricDaemonServer } from "../dist/daemon/server.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { values } = parseArgs({
  options: {
    agents: { type: "string", default: "2000" },
    shards: { type: "string", default: "8" },
    concurrency: { type: "string", default: "64" },
    "retention-ms": { type: "string", default: "1500" },
    baseline: { type: "string", default: "8" },
    out: { type: "string" },
  },
});

const AGENT_COUNT = Math.max(1, Number.parseInt(values.agents, 10));
const SHARD_COUNT = Math.max(1, Number.parseInt(values.shards, 10));
const CONCURRENCY = Math.max(1, Number.parseInt(values.concurrency, 10));
const RETENTION_MS = Math.max(100, Number.parseInt(values["retention-ms"], 10));
const BASELINE_COUNT = Math.max(0, Number.parseInt(values.baseline, 10));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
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

/**
 * Sample all descendant processes of `rootPid` (excluding `rootPid` itself)
 * returning `{ count, rssBytes }`. Uses `/proc` on Linux for fast, low-overhead
 * sampling and `ps` on macOS.
 */
function sampleDescendantProcesses(rootPid) {
  const childrenByParent = new Map();
  const rssByPid = new Map();

  if (process.platform === "linux") {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        const ppidMatch = /^PPid:\s+(\d+)/m.exec(status);
        const rssMatch = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
        if (!ppidMatch) continue;
        const ppid = Number(ppidMatch[1]);
        const list = childrenByParent.get(ppid) ?? [];
        list.push(pid);
        childrenByParent.set(ppid, list);
        if (rssMatch) rssByPid.set(pid, Number(rssMatch[1]) * 1024);
      } catch {
        // Process exited mid-scan.
      }
    }
  } else {
    try {
      const out = execFileSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" });
      for (const line of out.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 3) continue;
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const rssKb = Number(parts[2]);
        if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
        const list = childrenByParent.get(ppid) ?? [];
        list.push(pid);
        childrenByParent.set(ppid, list);
        rssByPid.set(pid, rssKb * 1024);
      }
    } catch {
      return { count: 0, rssBytes: 0 };
    }
  }

  const stack = [...(childrenByParent.get(rootPid) ?? [])];
  let count = 0;
  let rssBytes = 0;
  const seen = new Set();
  while (stack.length > 0) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    count += 1;
    rssBytes += rssByPid.get(pid) ?? 0;
    for (const child of childrenByParent.get(pid) ?? []) stack.push(child);
  }
  return { count, rssBytes };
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

function runIsolatedWorker(options) {
  const { id, name, task, cwd, runDir, env } = options;
  fs.mkdirSync(runDir, { recursive: true });
  const taskFile = path.join(runDir, "task.txt");
  const statusFile = path.join(runDir, "status.json");
  const lifecycleFile = path.join(runDir, "lifecycle.jsonl");
  const logFile = path.join(runDir, "log.jsonl");
  fs.writeFileSync(taskFile, task, "utf8");

  const args = [
    path.join(repoRoot, "dist/worker.js"),
    "--id", id,
    "--name", name,
    "--runner", "pi-durable",
    "--task-file", taskFile,
    "--status-file", statusFile,
    "--lifecycle-file", lifecycleFile,
    "--log-file", logFile,
    "--cwd", cwd,
    "--pi-binary", "pi",
    "--claude-binary", "claude",
    "--veda-binary", "veda",
    "--veda-backend", "auto",
    "--veda-persona", "default",
    "--timeout-ms", "120000",
    "--depth", "1",
    "--full-code-mode", "false",
    "--extensions", "true",
    "--tools", JSON.stringify(["read"]),
    "--granted-risks", "[]",
    "--transport", "process",
    "--persist-session", "false",
    "--model-admission", "strict",
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Isolated worker ${id} exited ${code}: ${stderr.slice(-500)}`));
        return;
      }
      const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
      if (status.status !== "completed") {
        reject(new Error(`Isolated worker ${id} status=${status.status}: ${status.error ?? stderr.slice(-500)}`));
        return;
      }
      resolve(status);
    });
  });
}

/**
 * Measure the current isolated `pi` + `pi-fabric` path:
 * spawns real `dist/worker.js` -> `dist/durable/worker.js` subprocesses on this
 * exact machine with the offline faux provider.
 */
async function measureIsolatedBaseline(sampleCount) {
  const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pf-isolated-baseline-"));
  const cwd = path.join(baseRoot, "work");
  const runsRoot = path.join(baseRoot, "runs");
  const agentDir = path.join(baseRoot, "agent");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(runsRoot, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });

  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      extensions: [path.join(repoRoot, "tests/fixtures/durable-pi-extension.ts")],
      defaultProvider: "durable-offline",
      defaultModel: "test",
      compaction: { enabled: false },
      retry: { enabled: false },
    }),
    "utf8",
  );

  const workerEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    DURABLE_TEST_FAUX_MODULE: import.meta.resolve("@earendil-works/pi-ai/providers/faux"),
    PI_FABRIC_SHARED_DAEMON: "0",
  };

  let peakConcurrentRssBytes = 0;
  let peakConcurrentProcesses = 0;
  let singlePeakRssBytes = 0;
  let singlePeakProcesses = 0;

  try {
    // 1. Single isolated agent measurement (clean per-agent RSS, process count, latency).
    const singleSampler = setInterval(() => {
      const s = sampleDescendantProcesses(process.pid);
      if (s.rssBytes > singlePeakRssBytes) singlePeakRssBytes = s.rssBytes;
      if (s.count > singlePeakProcesses) singlePeakProcesses = s.count;
    }, 25);
    const singleStart = performance.now();
    await runIsolatedWorker({
      id: "isolated-single",
      name: "isolated-single",
      task: "isolated-single-ping",
      cwd,
      runDir: path.join(runsRoot, "single"),
      env: workerEnv,
    });
    const singleMs = performance.now() - singleStart;
    clearInterval(singleSampler);
    const singleDiskBytes = dirSizeBytes(runsRoot);

    // 2. Concurrent wave of `sampleCount` isolated agents on the same box.
    const batchSampler = setInterval(() => {
      const s = sampleDescendantProcesses(process.pid);
      if (s.rssBytes > peakConcurrentRssBytes) peakConcurrentRssBytes = s.rssBytes;
      if (s.count > peakConcurrentProcesses) peakConcurrentProcesses = s.count;
    }, 25);
    const waveStart = performance.now();
    const waveLatencies = [];
    await Promise.all(
      Array.from({ length: sampleCount }, async (_, i) => {
        const t0 = performance.now();
        await runIsolatedWorker({
          id: `isolated-wave-${i}`,
          name: `isolated-${i}`,
          task: `isolated-wave-${i}`,
          cwd,
          runDir: path.join(runsRoot, `wave-${i}`),
          env: workerEnv,
        });
        waveLatencies.push(performance.now() - t0);
      }),
    );
    const waveTotalMs = performance.now() - waveStart;
    clearInterval(batchSampler);
    waveLatencies.sort((a, b) => a - b);

    const totalDiskBytes = dirSizeBytes(runsRoot);
    const perAgentDiskBytes = Math.round(totalDiskBytes / (sampleCount + 1));
    const measuredPerAgentRssBytes =
      peakConcurrentRssBytes > 0 ? peakConcurrentRssBytes / sampleCount : singlePeakRssBytes;
    const perAgentRssMiB = Number((measuredPerAgentRssBytes / (1024 * 1024)).toFixed(1));
    const singleRssMiB = Number((singlePeakRssBytes / (1024 * 1024)).toFixed(1));
    const perAgentProcesses = singlePeakProcesses || 2;
    const wavePerSec = Number(((sampleCount / waveTotalMs) * 1000).toFixed(2));
    const totalRamGiB = os.totalmem() / (1024 ** 3);
    const maxConcurrentOnThisBox =
      measuredPerAgentRssBytes > 0 ? Math.floor((os.totalmem() * 0.85) / measuredPerAgentRssBytes) : 0;

    return {
      sampleCount,
      singleAgent: {
        wallMs: Number(singleMs.toFixed(1)),
        peakRssMiB: singleRssMiB,
        processes: perAgentProcesses,
        diskKiB: Number((singleDiskBytes / 1024).toFixed(1)),
      },
      concurrentWave: {
        agents: sampleCount,
        totalMs: Number(waveTotalMs.toFixed(1)),
        turnsPerSec: wavePerSec,
        p50Ms: percentile(waveLatencies, 50),
        p95Ms: percentile(waveLatencies, 95),
        peakTotalRssMiB: Number((peakConcurrentRssBytes / (1024 * 1024)).toFixed(1)),
        peakRssPerAgentMiB: perAgentRssMiB,
        peakProcesses: peakConcurrentProcesses,
        diskPerAgentKiB: Number((perAgentDiskBytes / 1024).toFixed(1)),
      },
      projected2000: {
        processes: perAgentProcesses * AGENT_COUNT,
        concurrentRssGiB: Number(((measuredPerAgentRssBytes * AGENT_COUNT) / (1024 ** 3)).toFixed(1)),
        sequentialAtWaveRateSec: Number((AGENT_COUNT / wavePerSec).toFixed(1)),
        diskMiB: Number(((perAgentDiskBytes * AGENT_COUNT) / (1024 * 1024)).toFixed(1)),
        previousMaxConcurrentCap: 32,
        hostRamGiB: Number(totalRamGiB.toFixed(1)),
        estimatedMaxConcurrentBeforeOomOnThisHost: maxConcurrentOnThisBox,
      },
    };
  } finally {
    fs.rmSync(baseRoot, { recursive: true, force: true });
  }
}

// Run isolated baseline first (clean process memory before loading 2,000 shared conversations).
const isolatedBaseline = BASELINE_COUNT > 0 ? await measureIsolatedBaseline(BASELINE_COUNT) : undefined;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-scale-bench-"));
const agentDir = path.join(root, "agent");
const runtimeDir = path.join(root, "run");
const stateDir = path.join(root, "state");
const workDir = path.join(root, "work");
fs.mkdirSync(workDir, { recursive: true });

const models = createModels();
const faux = fauxProvider({
  provider: "bench",
  models: [{ id: "instant", reasoning: false }],
  tokensPerSecond: 1_000_000,
});
models.setProvider(faux.provider);
faux.setResponses(
  Array.from({ length: AGENT_COUNT + 64 }, () => (ctx) => {
    const last = ctx.messages.at(-1);
    const text = typeof last?.content === "string" ? last.content : "ok";
    return fauxAssistantMessage(`ack:${text}`);
  }),
);

let server;
let client;
try {
  const bootStart = performance.now();
  server = await FabricDaemonServer.start({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash: "bench2000",
    maxShards: SHARD_COUNT,
    shardSoftLimit: Math.max(1, Math.ceil(AGENT_COUNT / SHARD_COUNT)),
    idleExitMs: 0,
    contextRetentionMs: RETENTION_MS,
    documentRetentionMs: RETENTION_MS,
    inProcessShards: true,
    models,
    listModels: () => [
      {
        provider: "bench",
        id: "instant",
        name: "Bench Instant",
        key: "bench/instant",
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 4_096,
        input: ["text"],
      },
    ],
    defaultModel: () => ({ provider: "bench", modelId: "instant" }),
  });

  client = await FabricDaemonClient.connectExisting({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash: "bench2000",
    requestTimeoutMs: 60_000,
  });
  const bootMs = performance.now() - bootStart;
  const baselineMem = process.memoryUsage();

  // Phase 1: Create AGENT_COUNT durable conversations spread across SHARD_COUNT shards.
  const indices = Array.from({ length: AGENT_COUNT }, (_, i) => i);
  const createStart = performance.now();
  const convIds = new Array(AGENT_COUNT);
  const createLatencies = await runPool(indices, CONCURRENCY, async (i) => {
    const summary = await client.createConversation({
      id: `agent-${String(i).padStart(4, "0")}`,
      kind: "agent",
      name: `worker-${i}`,
      cwd: workDir,
      shardId: i % SHARD_COUNT,
      fullCodeMode: true,
    });
    convIds[i] = summary.id;
  });
  const createTotalMs = performance.now() - createStart;

  // Phase 2: Submit + settle 1 full durable turn on every single conversation!
  const turnStart = performance.now();
  const turnLatencies = await runPool(convIds, CONCURRENCY, async (id, i) => {
    await client.submit({ conversationId: id, content: `ping-${i}` });
    const res = await client.wait(id, 60_000);
    if (res.status !== "done") {
      throw new Error(`Conversation ${id} failed to settle: ${JSON.stringify(res)}`);
    }
  });
  const turnTotalMs = performance.now() - turnStart;

  const peakStatus = await client.status();
  const peakMem = process.memoryUsage();

  // Phase 3: Wait past idle retention window and trigger GC if available to observe eviction.
  await new Promise((r) => setTimeout(r, RETENTION_MS + 500));
  if (typeof global.gc === "function") global.gc();
  await new Promise((r) => setTimeout(r, 200));
  const afterEvictStatus = await client.status();
  const afterEvictMem = process.memoryUsage();
  const sqliteBytes = dirSizeBytes(stateDir);

  const report = {
    timestamp: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    totalRamGiB: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
    config: {
      agents: AGENT_COUNT,
      shards: SHARD_COUNT,
      concurrency: CONCURRENCY,
      retentionMs: RETENTION_MS,
      baselineSample: BASELINE_COUNT,
    },
    ...(isolatedBaseline ? { isolatedBaseline } : {}),
    sharedDaemon: {
      bootMs: Number(bootMs.toFixed(2)),
      create: {
        totalMs: Number(createTotalMs.toFixed(2)),
        perSec: Number(((AGENT_COUNT / createTotalMs) * 1000).toFixed(1)),
        p50Ms: percentile(createLatencies, 50),
        p95Ms: percentile(createLatencies, 95),
        p99Ms: percentile(createLatencies, 99),
      },
      turns: {
        totalMs: Number(turnTotalMs.toFixed(2)),
        perSec: Number(((AGENT_COUNT / turnTotalMs) * 1000).toFixed(1)),
        p50Ms: percentile(turnLatencies, 50),
        p95Ms: percentile(turnLatencies, 95),
        p99Ms: percentile(turnLatencies, 99),
      },
      memory: {
        baselineRssMiB: Number((baselineMem.rss / (1024 * 1024)).toFixed(1)),
        peakRssMiB: Number((peakMem.rss / (1024 * 1024)).toFixed(1)),
        peakHeapUsedMiB: Number((peakMem.heapUsed / (1024 * 1024)).toFixed(1)),
        peakRssPerAgentKiB: Number(((peakMem.rss - baselineMem.rss) / AGENT_COUNT / 1024).toFixed(1)),
        afterEvictRssMiB: Number((afterEvictMem.rss / (1024 * 1024)).toFixed(1)),
        afterEvictHeapUsedMiB: Number((afterEvictMem.heapUsed / (1024 * 1024)).toFixed(1)),
        daemonReportedTotalRssMiB: Number((peakStatus.totalRssBytes / (1024 * 1024)).toFixed(1)),
      },
      shards: afterEvictStatus.shards.map((s) => ({
        shardId: s.shardId,
        totalConversations: s.totalConversations,
        activeConversations: s.activeConversations,
      })),
      storage: {
        sqliteTotalMiB: Number((sqliteBytes / (1024 * 1024)).toFixed(2)),
        sqlitePerAgentKiB: Number((sqliteBytes / AGENT_COUNT / 1024).toFixed(1)),
      },
    },
  };

  const outPath =
    values.out ??
    (process.env.SUPERCOMPUTER_OUTPUT_DIR
      ? path.join(process.env.SUPERCOMPUTER_OUTPUT_DIR, "benchmark-shared-daemon.json")
      : undefined);
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  client?.close();
  await server?.close();
  fs.rmSync(root, { recursive: true, force: true });
}
