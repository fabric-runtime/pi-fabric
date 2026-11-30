#!/usr/bin/env node
/**
 * 2,000-agent scale benchmark for the shared sharded `pi-durable` daemon.
 *
 * Measures:
 * - Coordinator + shard boot time
 * - Creating N durable conversations across S SQLite WAL shards (wall time, ops/s, p50/p95)
 * - Completing N turns across all N conversations in bounded concurrent waves
 * - Total RSS & heap footprint across all shards at peak and after idle eviction
 * - SQLite WAL disk footprint on disk
 *
 * Writes structured JSON to `$SUPERCOMPUTER_OUTPUT_DIR/benchmark-shared-daemon.json`
 * when `SUPERCOMPUTER_OUTPUT_DIR` (or `--out`) is set.
 *
 * Usage:
 *   node scripts/benchmark-shared-daemon.mjs --agents 2000 --shards 8 --concurrency 64
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { FabricDaemonClient } from "../dist/daemon/client.js";
import { FabricDaemonServer } from "../dist/daemon/server.js";

const { values } = parseArgs({
  options: {
    agents: { type: "string", default: "2000" },
    shards: { type: "string", default: "8" },
    concurrency: { type: "string", default: "64" },
    "retention-ms": { type: "string", default: "1500" },
    out: { type: "string" },
  },
});

const AGENT_COUNT = Math.max(1, Number.parseInt(values.agents, 10));
const SHARD_COUNT = Math.max(1, Number.parseInt(values.shards, 10));
const CONCURRENCY = Math.max(1, Number.parseInt(values.concurrency, 10));
const RETENTION_MS = Math.max(100, Number.parseInt(values["retention-ms"], 10));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

function dirSizeBytes(dir) {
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
    config: {
      agents: AGENT_COUNT,
      shards: SHARD_COUNT,
      concurrency: CONCURRENCY,
      retentionMs: RETENTION_MS,
    },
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
