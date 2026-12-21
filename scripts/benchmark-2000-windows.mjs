#!/usr/bin/env node
/**
 * 2,000 Concurrent Interactive Windows Scale Benchmark
 *
 * Launches S real `InteractiveHostServer` shard processes (default 8 shards × 256
 * max windows) and spawns W = 2,000 real native C11 `pi-fabric-tty` proxy OS
 * processes connected simultaneously over Binary v2 AF_UNIX sockets — so ALL
 * 2,000 native Pi `InteractiveMode` windows AND all 2,000 native C proxy clients
 * are alive and rendered at the exact same moment.
 *
 * Measures real Linux kernel memory accounting (`/proc/<pid>/smaps_rollup` PSS,
 * Private_Dirty, Shared_Clean, and `/proc/<pid>/status` VmRSS) across:
 *   - all 2,000 native C11 proxy client processes
 *   - all 8 UI host shard processes hosting the 2,000 live InteractiveMode windows
 *   - live keystroke-to-rendered-frame round-trip latency while all 2,000 windows are open
 *   - warm attach throughput and clean teardown/memory reclamation
 *
 * Usage:
 *   node scripts/benchmark-2000-windows.mjs --windows 2000 --shards 8 --max-windows 256 --concurrency 64 --out /path/to/out.json
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InteractiveHostClient } from "../dist/cli/host/client.js";
import { InteractiveHostServer } from "../dist/cli/host/server.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const selfPath = fileURLToPath(import.meta.url);

const { values } = parseArgs({
  options: {
    "shard-worker": { type: "boolean", default: false },
    "agent-dir": { type: "string" },
    "runtime-dir": { type: "string" },
    "build-hash": { type: "string" },
    "shard-index": { type: "string", default: "0" },
    "max-shards": { type: "string", default: "8" },
    windows: { type: "string", default: "2000" },
    shards: { type: "string", default: "8" },
    "max-windows": { type: "string", default: "256" },
    concurrency: { type: "string", default: "64" },
    "probe-count": { type: "string", default: "40" },
    "with-session": { type: "boolean", default: false },
    out: { type: "string" },
  },
});

if (values["shard-worker"]) {
  const createOfflineModelRuntime = async (agentDir) => {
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
      auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: { apiKey: "offline-key" } }) } },
    });
    await modelRuntime.setRuntimeApiKey("offline", "offline-key");
    await modelRuntime.getAvailable();
    return modelRuntime;
  };

  const server = await InteractiveHostServer.start({
    agentDir: values["agent-dir"],
    runtimeDir: values["runtime-dir"],
    buildHash: values["build-hash"],
    shardIndex: Number.parseInt(values["shard-index"], 10),
    maxShards: Number.parseInt(values["max-shards"], 10),
    maxWindows: Number.parseInt(values["max-windows"], 10),
    idleExitMs: 0,
    modelRuntimeFactory: createOfflineModelRuntime,
    skipPrewarm: false,
  });

  process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid, shardIndex: server.paths.shardIndex })}\n`);
  const stop = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await new Promise(() => {});
}

const TOTAL_WINDOWS = Math.max(1, Number.parseInt(values.windows, 10));
const SHARD_COUNT = Math.max(1, Number.parseInt(values.shards, 10));
const MAX_WINDOWS_PER_SHARD = Math.max(1, Number.parseInt(values["max-windows"], 10));
const CONCURRENCY = Math.max(1, Number.parseInt(values.concurrency, 10));
const PROBE_COUNT = Math.min(TOTAL_WINDOWS, Math.max(1, Number.parseInt(values["probe-count"], 10)));
const WITH_SESSION = Boolean(values["with-session"]);

const round = (n) => Math.round(n * 100) / 100;
const mb = (bytes) => Math.round((bytes / (1024 * 1024)) * 100) / 100;
const gb = (bytes) => Math.round((bytes / (1024 * 1024 * 1024)) * 1000) / 1000;
const percentile = (sorted, p) => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return round(sorted[idx]);
};

function readProcMemory(pid) {
  let rssBytes = 0;
  let pssBytes = 0;
  let privateDirtyBytes = 0;
  let sharedCleanBytes = 0;
  if (process.platform === "linux") {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
      if (m) rssBytes = Number(m[1]) * 1024;
    } catch {}
    try {
      const smaps = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      const pss = /^Pss:\s+(\d+)\s+kB/m.exec(smaps);
      const pd = /^Private_Dirty:\s+(\d+)\s+kB/m.exec(smaps);
      const sc = /^Shared_Clean:\s+(\d+)\s+kB/m.exec(smaps);
      if (pss) pssBytes = Number(pss[1]) * 1024;
      if (pd) privateDirtyBytes = Number(pd[1]) * 1024;
      if (sc) sharedCleanBytes = Number(sc[1]) * 1024;
    } catch {}
    if (pssBytes === 0) pssBytes = rssBytes;
  }
  return { rssBytes, pssBytes, privateDirtyBytes, sharedCleanBytes };
}

function resolveNativeBinary() {
  const osTag = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  const archTag = process.arch === "arm64" ? "arm64" : "x64";
  const ext = process.platform === "win32" ? ".exe" : "";
  const binPath = path.join(repoRoot, "dist", "bin", `pi-fabric-native-${osTag}-${archTag}${ext}`);
  if (!fs.existsSync(binPath)) {
    throw new Error(`Missing native proxy binary: ${binPath} (run 'bun run build' first)`);
  }
  return binPath;
}

async function spawnShard(opts) {
  const child = spawn(
    process.execPath,
    [
      "--expose-gc",
      selfPath,
      "--shard-worker",
      "--agent-dir",
      opts.agentDir,
      "--runtime-dir",
      opts.runtimeBase,
      "--build-hash",
      opts.buildHash,
      "--shard-index",
      String(opts.shardIndex),
      "--max-shards",
      String(opts.maxShards),
      "--max-windows",
      String(opts.maxWindows),
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, FORCE_COLOR: "3" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Shard ${opts.shardIndex} boot timeout: ${stderr}`)), 30_000);
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      if (buf.includes('"ready":true')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Shard ${opts.shardIndex} exited early (${code}): ${stderr}`));
    });
  });
  return { shardIndex: opts.shardIndex, child, pid: child.pid };
}

async function openNativeWindow(nativeBin, opts) {
  const t0 = performance.now();
  const argv = ["--no-extensions", "--offline", ...(opts.withSession ? [] : ["--no-session"])];
  const child = spawn(nativeBin, argv, {
    cwd: opts.cwd,
    env: {
      ...process.env,
      PI_FABRIC_DIST_DIR: path.join(repoRoot, "dist"),
      PI_FABRIC_UI_HOST_DIR: opts.runtimeBase,
      PI_CODING_AGENT_DIR: opts.agentDir,
      PI_FABRIC_UI_HOST_SHARDS: String(opts.maxShards),
      PI_FABRIC_UI_HOST_MAX_WINDOWS: String(opts.maxWindows),
      PI_FABRIC_NATIVE_ALLOW_NON_TTY: "1",
      PI_FABRIC_NODE: process.execPath,
      TERM: "xterm-256color",
      COLUMNS: "100",
      LINES: "30",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let renderedBytes = 0;
  let stderr = "";
  let onNextFrame = null;

  child.stderr.on("data", (buf) => {
    stderr += buf.toString("utf8");
  });

  const attachMs = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Window #${opts.index} render timeout (bytes=${renderedBytes}, stderr=${stderr})`));
    }, 30_000);
    const onData = (buf) => {
      renderedBytes += buf.length;
      if (onNextFrame) {
        const cb = onNextFrame;
        onNextFrame = null;
        cb();
      }
      if (renderedBytes >= 150) {
        clearTimeout(timer);
        resolve(performance.now() - t0);
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Window #${opts.index} exited prematurely (code=${code}, sig=${signal}): ${stderr}`));
    });
  });

  return {
    index: opts.index,
    child,
    pid: child.pid,
    attachMs,
    getRenderedBytes: () => renderedBytes,
    probeKeystroke: () =>
      new Promise((resolve, reject) => {
        const start = performance.now();
        const timer = setTimeout(() => {
          onNextFrame = null;
          reject(new Error(`Keystroke probe timeout on window #${opts.index}`));
        }, 10_000);
        onNextFrame = () => {
          clearTimeout(timer);
          resolve(performance.now() - start);
        };
        child.stdin.write("x");
      }),
  };
}

async function runPool(count, concurrency, fn) {
  const results = new Array(count);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, count) }, async () => {
    while (next < count) {
      const idx = next++;
      results[idx] = await fn(idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const nativeBin = resolveNativeBinary();
  const buildHash = fs.readFileSync(path.join(repoRoot, "dist", "cli", "host", "build-hash.txt"), "utf8").trim();
  const benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pf-bench2k-"));
  const agentDir = path.join(benchRoot, "agent");
  const workDir = path.join(benchRoot, "work");
  const runtimeBase = path.join(benchRoot, "ui");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const shards = [];
  const windows = [];

  try {
    console.log(
      `[bench-2000] Booting ${SHARD_COUNT} real UI host shard processes (maxWindows=${MAX_WINDOWS_PER_SHARD}/shard)...`,
    );
    const bootT0 = performance.now();
    const spawnedShards = await Promise.all(
      Array.from({ length: SHARD_COUNT }, (_, shardIndex) =>
        spawnShard({
          agentDir,
          runtimeBase,
          buildHash,
          shardIndex,
          maxShards: SHARD_COUNT,
          maxWindows: MAX_WINDOWS_PER_SHARD,
        }),
      ),
    );
    shards.push(...spawnedShards);
    const shardBootMs = performance.now() - bootT0;

    // Measure idle shard memory before opening any windows.
    const idleShardMem = shards.map((s) => ({ shardIndex: s.shardIndex, pid: s.pid, ...readProcMemory(s.pid) }));
    const idleShardsTotalRss = idleShardMem.reduce((a, m) => a + m.rssBytes, 0);
    const idleShardsTotalPss = idleShardMem.reduce((a, m) => a + m.pssBytes, 0);
    console.log(
      `[bench-2000] ${SHARD_COUNT} shards ready in ${round(shardBootMs)} ms (idle RSS=${mb(idleShardsTotalRss)} MiB, PSS=${mb(idleShardsTotalPss)} MiB)`,
    );

    // Measure Node proxy client baseline once for direct comparison on the same box.
    const nodeClientSample = await new Promise((resolve, reject) => {
      const clientUrl = pathToFileURL(path.join(repoRoot, "dist", "cli", "host", "client.js")).href;
      const c = spawn(
        process.execPath,
        [
          "-e",
          `import(${JSON.stringify(clientUrl)}).then(() => { process.stdout.write(JSON.stringify({ pid: process.pid, rssBytes: process.memoryUsage().rss }) + "\\n"); setTimeout(() => process.exit(0), 3000); })`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      c.stdout.on("data", (d) => {
        out += d.toString("utf8");
        if (out.includes("\n")) {
          const parsed = JSON.parse(out.trim());
          const mem = readProcMemory(parsed.pid);
          try {
            c.kill("SIGTERM");
          } catch {}
          resolve({ ...parsed, ...mem });
        }
      });
      c.once("error", reject);
    });

    console.log(
      `[bench-2000] Spawning ${TOTAL_WINDOWS} simultaneous native C11 pi-fabric-tty OS processes (concurrency=${CONCURRENCY}, withSession=${WITH_SESSION})...`,
    );
    const openT0 = performance.now();
    const opened = await runPool(TOTAL_WINDOWS, CONCURRENCY, async (idx) => {
      const win = await openNativeWindow(nativeBin, {
        index: idx,
        cwd: workDir,
        agentDir,
        runtimeBase,
        maxShards: SHARD_COUNT,
        maxWindows: MAX_WINDOWS_PER_SHARD,
        withSession: WITH_SESSION,
      });
      if ((idx + 1) % 250 === 0 || idx + 1 === TOTAL_WINDOWS) {
        console.log(`[bench-2000]   ${idx + 1}/${TOTAL_WINDOWS} live windows open (${round((performance.now() - openT0) / 1000)}s)`);
      }
      return win;
    });
    windows.push(...opened);
    const openWallMs = performance.now() - openT0;

    // Brief settle so all initial frames flush before memory + latency measurement.
    await new Promise((r) => setTimeout(r, 500));

    // Query live status from every shard over Unix sockets.
    const shardStatuses = [];
    for (let i = 0; i < SHARD_COUNT; i++) {
      const client = await InteractiveHostClient.connectExisting({
        agentDir,
        runtimeDir: runtimeBase,
        buildHash,
        shardIndex: i,
      });
      if (client) {
        try {
          shardStatuses.push(await client.status());
        } finally {
          client.close();
        }
      }
    }

    // Measure REAL kernel memory across ALL 8 shard processes AND ALL 2,000 native C11 client processes!
    const liveShardMem = shards.map((s) => ({ shardIndex: s.shardIndex, pid: s.pid, ...readProcMemory(s.pid) }));
    const liveClientMem = windows.map((w) => readProcMemory(w.pid));

    const shardsRssBytes = liveShardMem.reduce((a, m) => a + m.rssBytes, 0);
    const shardsPssBytes = liveShardMem.reduce((a, m) => a + m.pssBytes, 0);
    const shardsPrivateDirtyBytes = liveShardMem.reduce((a, m) => a + m.privateDirtyBytes, 0);

    const clientsRssBytes = liveClientMem.reduce((a, m) => a + m.rssBytes, 0);
    const clientsPssBytes = liveClientMem.reduce((a, m) => a + m.pssBytes, 0);
    const clientsPrivateDirtyBytes = liveClientMem.reduce((a, m) => a + m.privateDirtyBytes, 0);

    const combinedPssBytes = shardsPssBytes + clientsPssBytes;
    const combinedRssBytes = shardsRssBytes + clientsRssBytes;

    // Probe live keystroke-to-ANSI-frame latency across PROBE_COUNT windows while ALL 2,000 are live!
    const probeStep = Math.max(1, Math.floor(windows.length / PROBE_COUNT));
    const probeLatencies = [];
    for (let i = 0; i < windows.length && probeLatencies.length < PROBE_COUNT; i += probeStep) {
      probeLatencies.push(await windows[i].probeKeystroke());
    }
    probeLatencies.sort((a, b) => a - b);

    const attachLatencies = windows.map((w) => w.attachMs).sort((a, b) => a - b);
    const nativeBinBytes = fs.statSync(nativeBin).size;

    // Close all 2,000 windows cleanly via SIGTERM (forwarded over Binary v2 SIGNAL frame).
    console.log(`[bench-2000] Closing all ${TOTAL_WINDOWS} live windows...`);
    const closeT0 = performance.now();
    await Promise.all(
      windows.map(
        (w) =>
          new Promise((resolve) => {
            if (w.child.exitCode !== null) return resolve();
            const timer = setTimeout(() => {
              try {
                w.child.kill("SIGKILL");
              } catch {}
              resolve();
            }, 15_000);
            w.child.once("exit", () => {
              clearTimeout(timer);
              resolve();
            });
            try {
              w.child.kill("SIGTERM");
            } catch {}
          }),
      ),
    );
    const closeWallMs = performance.now() - closeT0;
    await new Promise((r) => setTimeout(r, 500));

    const postCloseShardMem = shards.map((s) => ({ shardIndex: s.shardIndex, pid: s.pid, ...readProcMemory(s.pid) }));
    const postCloseShardsRss = postCloseShardMem.reduce((a, m) => a + m.rssBytes, 0);
    const postCloseShardsPss = postCloseShardMem.reduce((a, m) => a + m.pssBytes, 0);

    const report = {
      timestamp: new Date().toISOString(),
      machine: {
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        totalMemGiB: gb(os.totalmem()),
        nodeVersion: process.version,
      },
      config: {
        windows: TOTAL_WINDOWS,
        shards: SHARD_COUNT,
        maxWindowsPerShard: MAX_WINDOWS_PER_SHARD,
        concurrency: CONCURRENCY,
        withSession: WITH_SESSION,
        nativeBinaryPath: path.basename(nativeBin),
        nativeBinaryKiB: round(nativeBinBytes / 1024),
      },
      timing: {
        shardBootMs: round(shardBootMs),
        openAllWallSec: round(openWallMs / 1000),
        openRateWindowsPerSec: round(TOTAL_WINDOWS / (openWallMs / 1000)),
        attachLatencyMs: {
          p50: percentile(attachLatencies, 50),
          p95: percentile(attachLatencies, 95),
          p99: percentile(attachLatencies, 99),
        },
        keystrokeAtFullScaleMs: {
          samples: probeLatencies.length,
          p50: percentile(probeLatencies, 50),
          p95: percentile(probeLatencies, 95),
          p99: percentile(probeLatencies, 99),
        },
        closeAllWallSec: round(closeWallMs / 1000),
      },
      distribution: shardStatuses.map((s) => ({
        shardIndex: s.shardIndex,
        pid: s.pid,
        activeWindows: s.activeWindows,
        sharedModelRuntimes: s.sharedModelRuntimes,
        rssMiB: mb(s.rssBytes),
        heapUsedMiB: mb(s.heapUsedBytes),
      })),
      memory: {
        idleShards: {
          totalRssMiB: mb(idleShardsTotalRss),
          totalPssMiB: mb(idleShardsTotalPss),
        },
        liveShards: {
          totalRssMiB: mb(shardsRssBytes),
          totalRssGiB: gb(shardsRssBytes),
          totalPssMiB: mb(shardsPssBytes),
          totalPssGiB: gb(shardsPssBytes),
          totalPrivateDirtyMiB: mb(shardsPrivateDirtyBytes),
          incrementalPssPerWindowMiB: round(mb(shardsPssBytes - idleShardsTotalPss) / TOTAL_WINDOWS),
        },
        liveNativeClients: {
          count: liveClientMem.length,
          totalRssMiB: mb(clientsRssBytes),
          totalPssMiB: mb(clientsPssBytes),
          totalPssGiB: gb(clientsPssBytes),
          totalPrivateDirtyMiB: mb(clientsPrivateDirtyBytes),
          avgRssPerClientKiB: round(clientsRssBytes / liveClientMem.length / 1024),
          avgPssPerClientKiB: round(clientsPssBytes / liveClientMem.length / 1024),
          avgPrivateDirtyPerClientKiB: round(clientsPrivateDirtyBytes / liveClientMem.length / 1024),
        },
        combined2000Windows: {
          totalPssMiB: mb(combinedPssBytes),
          totalPssGiB: gb(combinedPssBytes),
          totalRssMiB: mb(combinedRssBytes),
          totalRssGiB: gb(combinedRssBytes),
          perWindowEffectivePssMiB: round(mb(combinedPssBytes) / TOTAL_WINDOWS),
        },
        comparisonVsNodeProxy: {
          nodeClientPssMiB: mb(nodeClientSample.pssBytes),
          nodeClientRssMiB: mb(nodeClientSample.rssBytes),
          projected2000NodeClientsGiB: gb(nodeClientSample.pssBytes * TOTAL_WINDOWS),
          projected2000WithNodeProxyGiB: gb(shardsPssBytes + nodeClientSample.pssBytes * TOTAL_WINDOWS),
          clientRamReductionFactor: round((nodeClientSample.pssBytes * TOTAL_WINDOWS) / Math.max(1, clientsPssBytes)),
          totalRamReductionVsNodeProxyFactor: round(
            (shardsPssBytes + nodeClientSample.pssBytes * TOTAL_WINDOWS) / Math.max(1, combinedPssBytes),
          ),
        },
        postCloseShards: {
          totalRssMiB: mb(postCloseShardsRss),
          totalPssMiB: mb(postCloseShardsPss),
        },
      },
    };

    const json = `${JSON.stringify(report, null, 2)}\n`;
    const outPath =
      values.out ||
      (process.env.SUPERCOMPUTER_OUTPUT_DIR
        ? path.join(process.env.SUPERCOMPUTER_OUTPUT_DIR, "benchmark-2000-windows.json")
        : undefined);
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, json, "utf8");
      console.log(`[bench-2000] Wrote report to ${outPath}`);
    }
    console.log(json);
  } finally {
    for (const w of windows) {
      if (w.child.exitCode === null) {
        try {
          w.child.kill("SIGKILL");
        } catch {}
      }
    }
    await Promise.all(
      shards.map(
        (s) =>
          new Promise((resolve) => {
            if (s.child.exitCode !== null) return resolve();
            const timer = setTimeout(() => {
              try {
                s.child.kill("SIGKILL");
              } catch {}
              resolve();
            }, 5_000);
            s.child.once("exit", () => {
              clearTimeout(timer);
              resolve();
            });
            try {
              s.child.kill("SIGTERM");
            } catch {}
          }),
      ),
    );
    fs.rmSync(benchRoot, { recursive: true, force: true });
  }
}

await main();
