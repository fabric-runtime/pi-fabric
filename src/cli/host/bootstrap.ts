#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { installWorkerSdkHooks } from "../../durable/sdk-hooks.js";
import { explainMissingInstall } from "../../worker/missing-install.js";

const parseArg = (argv: string[], flag: string): string | undefined => {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
};

try {
  if (process.versions.bun) {
    // Keep Node 24+ module resolution hooks & node:sqlite isolated in a real Node process.
    const child = spawn("node", [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", (error) =>
        reject(new Error(`Shared pi-fabric interactive host requires Node.js 24+ on PATH: ${error.message}`, { cause: error })),
      );
      child.once("exit", (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
    });
    process.exitCode = code;
  } else {
    if (Number.parseInt(process.versions.node, 10) >= 24) {
      installWorkerSdkHooks(import.meta.url);
    }
    const argv = process.argv.slice(2);
    const agentDir = parseArg(argv, "--agent-dir");
    const runtimeDir = parseArg(argv, "--runtime-dir");
    const buildHash = parseArg(argv, "--build-hash");
    const shardIndexRaw = parseArg(argv, "--shard-index");
    const maxShardsRaw = parseArg(argv, "--max-shards");
    const maxWindowsRaw = parseArg(argv, "--max-windows");
    const idleExitRaw = parseArg(argv, "--idle-exit-ms");

    const { InteractiveHostServer } = await import("./server.js");
    const server = await InteractiveHostServer.start({
      ...(agentDir ? { agentDir } : {}),
      ...(runtimeDir ? { runtimeDir } : {}),
      ...(buildHash ? { buildHash } : {}),
      ...(shardIndexRaw !== undefined ? { shardIndex: Number.parseInt(shardIndexRaw, 10) } : {}),
      ...(maxShardsRaw !== undefined ? { maxShards: Number.parseInt(maxShardsRaw, 10) } : {}),
      ...(maxWindowsRaw !== undefined ? { maxWindows: Number.parseInt(maxWindowsRaw, 10) } : {}),
      ...(idleExitRaw !== undefined ? { idleExitMs: Number.parseInt(idleExitRaw, 10) } : {}),
    });

    const shutdown = () => {
      void server.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    process.on("uncaughtException", (error) => {
      process.stderr.write(
        `pi-fabric interactive host uncaughtException: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
      );
    });
  }
} catch (caught) {
  const error = explainMissingInstall(caught, import.meta.url);
  process.stderr.write(
    `pi-fabric interactive host failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
