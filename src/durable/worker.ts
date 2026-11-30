#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseDurableWorkerOptions } from "./worker-options.js";
import { durableTypeScriptNodeArgs } from "./node-runtime-options.js";
import { explainMissingInstall } from "../worker/missing-install.js";
import { installWorkerSdkHooks } from "./sdk-hooks.js";

try {
  // This process-only entry is never imported by extension registration.
  const options = parseDurableWorkerOptions(process.argv.slice(2));
  if (process.versions.bun) {
    // Bun cannot install Node's peer-resolution hooks. Keep the pinned SDK in
    // the package's required Node 24+ runtime; never inject ambient NODE_PATH.
    const interpreterArgs = process.env.PI_FABRIC_PARENT_RUN && !options.noExtensions && options.extensions.length > 0
      ? durableTypeScriptNodeArgs(process.env.PI_FABRIC_KERNEL)
      : [];
    const child = spawn("node", [...interpreterArgs, fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", error => reject(new Error(`Bun-launched durable workers require Node.js 24+ on PATH: ${error.message}`, { cause: error })));
      child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
    process.exitCode = code;
  } else {
    // Managed Pi installs omit host peers. Resolve all Pi peers through
    // pi-fabric-worker-sdk before importing any durable host/engine modules.
    installWorkerSdkHooks(import.meta.url);
    const { runDurableWorker } = await import("./worker-host.js");
    await runDurableWorker(options);
  }
} catch (caught) {
  const error = explainMissingInstall(caught, import.meta.url);
  process.stderr.write(`Durable Pi worker failed: ${error instanceof Error ? (error === caught ? error.stack ?? error.message : error.message) : String(error)}\n`);
  process.exitCode = 1;
}
