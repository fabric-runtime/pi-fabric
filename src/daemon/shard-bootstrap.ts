#!/usr/bin/env node
import { installWorkerSdkHooks } from "../durable/sdk-hooks.js";
import { explainMissingInstall } from "../worker/missing-install.js";

const parseArg = (argv: string[], flag: string): string | undefined => {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
};

try {
  installWorkerSdkHooks(import.meta.url);
  const argv = process.argv.slice(2);
  const shardId = Number.parseInt(parseArg(argv, "--shard-id") ?? "0", 10);
  const dbPath = parseArg(argv, "--db-path");
  const agentDir = parseArg(argv, "--agent-dir");
  const defaultCwd = parseArg(argv, "--cwd");
  const contextRetentionRaw = parseArg(argv, "--context-retention-ms");
  const documentRetentionRaw = parseArg(argv, "--document-retention-ms");
  if (!dbPath || !agentDir) {
    throw new Error("shard-bootstrap requires --db-path and --agent-dir");
  }
  const { runShardWorker } = await import("./shard-worker.js");
  await runShardWorker({
    shardId: Number.isFinite(shardId) ? shardId : 0,
    dbPath,
    agentDir,
    ...(defaultCwd ? { defaultCwd } : {}),
    ...(contextRetentionRaw ? { contextRetentionMs: Number.parseInt(contextRetentionRaw, 10) } : {}),
    ...(documentRetentionRaw ? { documentRetentionMs: Number.parseInt(documentRetentionRaw, 10) } : {}),
  });
} catch (caught) {
  const error = explainMissingInstall(caught, import.meta.url);
  process.stderr.write(`pi-fabric shard worker failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
}
