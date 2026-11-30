#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { installWorkerSdkHooks } from "../durable/sdk-hooks.js";
import { explainMissingInstall } from "../worker/missing-install.js";

const parseArg = (argv: string[], flag: string): string | undefined => {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
};

try {
  if (process.versions.bun) {
    // Keep Node 24+ peer-resolution hooks isolated in a real Node process.
    const child = spawn("node", [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", (error) => reject(new Error(`Shared pi-fabric daemon requires Node.js 24+ on PATH: ${error.message}`, { cause: error })));
      child.once("exit", (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
    });
    process.exitCode = code;
  } else {
    installWorkerSdkHooks(import.meta.url);
    const argv = process.argv.slice(2);
    const agentDir = parseArg(argv, "--agent-dir");
    const runtimeDir = parseArg(argv, "--runtime-dir");
    const stateDir = parseArg(argv, "--state-dir");
    const buildHash = parseArg(argv, "--build-hash");
    const maxShardsRaw = parseArg(argv, "--max-shards");
    const idleExitRaw = parseArg(argv, "--idle-exit-ms");
    const contextRetentionRaw = parseArg(argv, "--context-retention-ms");
    const documentRetentionRaw = parseArg(argv, "--document-retention-ms");

    const { FabricDaemonServer } = await import("./server.js");
    const server = await FabricDaemonServer.start({
      ...(agentDir ? { agentDir } : {}),
      ...(runtimeDir ? { runtimeDir } : {}),
      ...(stateDir ? { stateDir } : {}),
      ...(buildHash ? { buildHash } : {}),
      ...(maxShardsRaw ? { maxShards: Number.parseInt(maxShardsRaw, 10) } : {}),
      ...(idleExitRaw ? { idleExitMs: Number.parseInt(idleExitRaw, 10) } : {}),
      ...(contextRetentionRaw ? { contextRetentionMs: Number.parseInt(contextRetentionRaw, 10) } : {}),
      ...(documentRetentionRaw ? { documentRetentionMs: Number.parseInt(documentRetentionRaw, 10) } : {}),
    });

    const shutdown = () => {
      void server.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
} catch (caught) {
  const error = explainMissingInstall(caught, import.meta.url);
  process.stderr.write(`pi-fabric daemon failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
}
