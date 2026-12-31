#!/usr/bin/env node
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";

// scripts/build-dist.mjs passes a staging directory beside dist/ and swaps it
// in once the build is verified. Same depth as dist/, so relative source map
// paths are identical after the move.
const { values: options } = parseArgs({ options: { outdir: { type: "string", default: "dist" } } });
const outdir = options.outdir;
if (!/^[\w.-]+$/.test(outdir) || /^\.+$/.test(outdir)) throw new Error(`--outdir must be a directory directly under the package root: ${outdir}`);

const primaryEntryPoints = [
  "src/index.ts",
  "src/extension-bootstrap.ts",
  "src/memory.ts",
  "src/mcp.ts",
  "src/agents.ts",
  // Runner adapter registration; never reachable from the extension entry.
  "src/runners.ts",
  // Opt-in durable Pi adapter; never reachable from the extension entry.
  "src/durable.ts",
  // Public `pi-fabric/daemon`: shared sharded pi-durable daemon server, client, and pluggable hooks.
  "src/daemon.ts",
  // Public `pi-fabric/durable-host`: embeds a durable AgentSession in a host process.
  // Imports the Pi SDK by name (the host's peer); never reachable from the extension entry.
  "src/durable-host.ts",
  // fabric_exec as a pi-durable registry extension for hosts without Pi.
  "src/durable-extension.ts",
  // Build-time helper for Worker hosts; not imported by the durable-extension entry.
  "src/durable-extension-wasm.ts",
  "src/jev.ts",
  "src/assessment.ts",
  // Public `pi-fabric/scope`; also the extension's first-use scope parser.
  "src/scope.ts",
  // Public `pi-fabric/window`: a shared-host window's own terminal variables, for extensions.
  "src/window.ts",
  "src/protocol.ts",
  "src/worker.ts",
  // Full Pi-compatible durable process host; never in extension registration.
  "src/durable/worker.ts",
  // Shared sharded pi-durable daemon coordinator and forked shard worker; never in extension registration.
  "src/daemon/bootstrap.ts",
  "src/daemon/shard-bootstrap.ts",
  "src/residency/host.ts",
  "src/residency/launcher.ts",
  "src/residency/pi-entry.ts",
  "src/residency/actor-client.ts",
  "src/compaction/hook.ts",
  "src/core/action-registry.ts",
  "src/entropy/index.ts",
  "src/memory/digest.ts",
  "src/memory/search.ts",
  "src/memory/discovery.ts",
  "src/memory/normalize.ts",
  "src/memory/file-worker.ts",
  "src/memory/worker-provider.ts",
  "src/providers/memory-provider.ts",
  // Standalone `pi-fabric` bin and shared interactive UI host bootstrap; never reachable from the extension entry.
  "src/cli/index.ts",
  "src/cli/host/bootstrap.ts",
];

// Every package-local dynamic import is also an entry point. Its stable output
// path lets a session that loaded the previous index resolve delayed modules
// after the installed package is replaced, while preserving lazy evaluation.
const lazyEntryPoints = [
  "src/extension.ts",
  "src/extension-copy.ts",
  // Herdr agent status; loaded at the first agent run inside Herdr.
  "src/agents/herdr-status.ts",
  // Configured custom runner module preloader; loaded lazily when agents.runnerModules is non-empty.
  "src/agents/runner-modules.ts",
  "src/durable/worker-host.ts",
  // Durable interactive session factory; loaded after compat-pi installs worker SDK hooks.
  "src/durable/session.ts",
  "src/type-error-guidance.ts",
  "src/native-discovery.ts",
  "src/native-tool-catalog.ts",
  "src/native-image-artifacts.ts",
  "src/memory/extractive-history.ts",
  "src/memory/history-paging.ts",
  "src/cli/mesh.ts",
  "src/cli/decisions.ts",
  "src/cli/args.ts",
  "src/cli/daemon.ts",
  "src/cli/headless.ts",
  "src/cli/tui.ts",
  "src/cli/compat-pi.ts",
  "src/cli/host/client.ts",
  "src/cli/host/server.ts",
  "src/cli/host/socket-terminal.ts",
  // Shared sharded pi-durable daemon modules; loaded lazily on first daemon/agent use.
  "src/daemon/client.ts",
  "src/daemon/eligibility.ts",
  "src/daemon/extension-classifier.ts",
  "src/daemon/hosted-runner.ts",
  "src/daemon/pi-extension-bridge.ts",
  "src/daemon/runner-factory.ts",
  "src/daemon/server.ts",
  "src/daemon/shard.ts",
  "src/daemon/shard-worker.ts",
  "src/agents/manager.ts",
  "src/config.ts",
  "src/thinking-control.ts",
  "src/compaction/owner.ts",
  "src/compaction/claim-events.ts",
  "src/compaction/orphan-repair.ts",
  // /fabric subcommands; the command registers without them.
  "src/commands/fabric-handler.ts",
  // Peer queuing protocol; loaded at the first peer request.
  "src/topology/peer-settle.ts",
  // System prompt builders; loaded at the first agent start.
  "src/core/prompt-guidance.ts",
  // Clipboard bytes enter the initial user message, on first pasted input only.
  "src/core/pasted-images.ts",
  "src/core/permission-queue.ts",
  "src/decisions/command.ts",
  "src/decisions/events.ts",
  "src/programs/host.ts",
  "src/core/provider-operations.ts",
  "src/agents/claude-cli.ts",
  "src/agents/compact-control.ts",
  "src/agents/result.ts",
  "src/agents/veda-cli.ts",
  // Named agent files and the YAML parser they load; first use of agent: or agents.definitions().
  "src/agents/agent-files.ts",
  // Child skills option; loaded when agents.run or agents.spawn first names skills.
  "src/agents/child-skills.ts",
  // Also loaded by the worker as a Pi extension (-e) for confined children.
  "src/agents/write-guard.ts",
  // Also loaded by the worker (-e) so extensions: false children keep
  // extension-registered model providers.
  "src/agents/provider-bridge.ts",
  // The running Pi CLI's own SDK entry, for the bridge and the conversation UI.
  "src/core/host-sdk.ts",
  // Loaded by the worker as a Pi extension (-e) for exact-model children.
  "src/agents/model-pin-guard.ts",
  "src/fabric-runtime-state.ts",
  "src/components/configuration.ts",
  "src/providers/jev-provider.ts",
  "src/jev/client.ts",
  "src/jev/observation.ts",
  "src/jev-fabric/client.ts",
  "src/jev-fabric/registry.ts",
  "src/jev-fabric/operations.ts",
  "src/jev-fabric/resolve.ts",
  "src/jev-fabric/serve.ts",
  "src/runtime/core-override-guest-types.ts",
  "src/runtime/dynamic-guest-types.ts",
  "src/runtime/guest-types.ts",
  "src/runtime/node-process-runtime.ts",
  "src/runtime/typescript-kernel.ts",
  "src/runtime/cpython-runtime.ts",
  "src/runtime/monty-runtime.ts",
  "src/runtime/quickjs-runtime.ts",
  "src/runtime/zero-vm-bypass.ts",
  "src/runtime/exec-journal.ts",
  "src/runtime/transpile.ts",
  "src/runtime/type-checker.ts",
  "src/speculation/scanner.ts",
  "src/speculation/python-scanner.ts",
  "src/ui/dashboard.ts",
  "src/ui/shell-tasks.ts",
  "src/ui/image-overlays.ts",
  "src/ui/languages/bend.ts",
  "src/ui/conversation.ts",
  "src/ui/conversation-host.ts",
  "src/ui/conversation-targets.ts",
  "src/ui/conversation-chrome.ts",
  "src/ui/conversation-native-reader.ts",
  "src/ui/model-picker.ts",
  // Word-diff matcher; core tool rendering loads it at the first diff.
  "src/ui/word-diff/line-emphasis.ts",
  "src/ui/settings.ts",
  "src/ui/permissions.ts",
  "src/worker/event-projection.ts",
  "src/worker/model-control.ts",
  "src/worker/options.ts",
  "src/worker/prompt-lifecycle.ts",
  "src/worker/questions.ts",
  "src/worker/recovery-watchdog.ts",
  "src/worker/result.ts",
  "src/worker/run-record.ts",
  "src/worker/session-export.ts",
];

const result = await build({
  entryPoints: [...primaryEntryPoints, ...lazyEntryPoints],
  outdir,
  outbase: "src",
  entryNames: "[dir]/[name]",
  chunkNames: "chunks/[name]-[hash]",
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  target: "node24",
  splitting: true,
  sourcemap: true,
  metafile: true,
  logLevel: "info",
});

// tsc does not copy input .d.ts files; ship the generated kernel ABI and receipt.
mkdirSync(`${outdir}/verified/generated`, { recursive: true });
const receiptPath = "src/verified/generated/manifest.json";
const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
for (const source of Object.keys(receipt.outputs)) {
  if (!/^src\/verified\/generated\/[a-z-]+\.(?:js|d\.ts)$/.test(source)) {
    throw new Error(`Unexpected verified artifact path: ${source}`);
  }
  copyFileSync(source, source.replace(/^src\//, `${outdir}/`));
}
copyFileSync(receiptPath, `${outdir}/verified/generated/manifest.json`);

const bundledPackages = Object.keys(result.metafile.inputs).filter((input) =>
  input.includes("node_modules/"),
);
if (bundledPackages.length > 0) {
  throw new Error(`Package code was bundled unexpectedly:\n${bundledPackages.join("\n")}`);
}

// Only the standalone worker gets a private, stateless TypeBox validator.
// Pi deliberately omits physical host peers; the extension graph above must
// continue to use Pi's mapped TypeBox, never this isolated artifact.
const workerResult = await build({
  entryPoints: ["src/worker/result.ts"],
  outfile: `${outdir}/worker/result.js`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  metafile: true,
  banner: { js: "// Worker-only TypeBox validator. MIT (c) 2017-2026 Haydn Paterson; see THIRD_PARTY_NOTICES.md." },
});
for (const input of Object.keys(workerResult.metafile.inputs)) {
  if (input.includes("node_modules/") && !input.includes("node_modules/typebox/")) {
    throw new Error(`Unexpected worker validator dependency: ${input}`);
  }
}
if (Object.values(workerResult.metafile.outputs).some(output => output.imports.length > 0)) {
  throw new Error("Worker validator must be self-contained");
}

const unstableLazyImports = Object.entries(result.metafile.outputs).flatMap(
  ([output, metadata]) =>
    metadata.imports
      .filter(
        (entry) =>
          entry.kind === "dynamic-import" &&
          !entry.external &&
          entry.path.includes("/chunks/"),
      )
      .map((entry) => `${output} -> ${entry.path}`),
);
if (unstableLazyImports.length > 0) {
  throw new Error(
    `Package-local dynamic imports must use stable entry paths:\n${unstableLazyImports.join("\n")}`,
  );
}
