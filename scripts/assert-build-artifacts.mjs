#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// --dist checks a staged build before scripts/build-dist.mjs swaps it in.
// Package targets still name ./dist/; they are resolved inside this directory.
const { values: options } = parseArgs({ options: { dist: { type: "string", default: "dist" } } });
const dist = resolve(root, options.dist);
const inDist = (target) => join(dist, target.replace(/^\.\/dist\//, ""));
const stable = [
  "index.js",
  "extension-bootstrap.js",
  "memory.js",
  "mcp.js",
  "agents.js",
  "jev.js",
  "protocol.js",
  "scope.js",
  "window.js",
  "core/provider-operations.js",
  "worker.js",
  "durable/worker.js",
  "daemon.js",
  "daemon/bootstrap.js",
  "daemon/shard-bootstrap.js",
  "durable-host.js",
  "durable-extension.js",
  "durable-extension-wasm.js",
  "residency/host.js",
  "compaction/hook.js",
  "core/action-registry.js",
  "entropy/index.js",
  "memory/digest.js",
  "memory/search.js",
  "memory/discovery.js",
  "memory/normalize.js",
  "memory/file-worker.js",
  "memory/worker-provider.js",
  "providers/memory-provider.js",
  "cli/index.js",
  "cli/host/bootstrap.js",
];
const lazy = [
  "extension.js",
  "extension-copy.js",
  "durable/worker-host.js",
  "native-discovery.js",
  "native-tool-catalog.js",
  "native-image-artifacts.js",
  "memory/extractive-history.js",
  "cli/mesh.js",
  "cli/decisions.js",
  "cli/args.js",
  "cli/daemon.js",
  "cli/headless.js",
  "cli/tui.js",
  "cli/compat-pi.js",
  "cli/host/client.js",
  "cli/host/server.js",
  "cli/host/socket-terminal.js",
  "daemon/client.js",
  "daemon/eligibility.js",
  "daemon/extension-classifier.js",
  "daemon/hosted-runner.js",
  "daemon/pi-extension-bridge.js",
  "daemon/runner-factory.js",
  "daemon/server.js",
  "daemon/shard.js",
  "daemon/shard-worker.js",
  "commands/fabric-handler.js",
  "topology/peer-settle.js",
  "core/prompt-guidance.js",
  "agents/claude-cli.js",
  "agents/compact-control.js",
  "agents/result.js",
  "agents/veda-cli.js",
  "agents/agent-files.js",
  "agents/child-skills.js",
  "agents/provider-bridge.js",
  "agents/runner-modules.js",
  "agents/model-pin-guard.js",
  "core/host-sdk.js",
  "fabric-runtime-state.js",
  "components/configuration.js",
  "providers/jev-provider.js",
  "jev/client.js",
  "jev/observation.js",
  "runtime/core-override-guest-types.js",
  "runtime/dynamic-guest-types.js",
  "runtime/guest-types.js",
  "runtime/node-process-runtime.js",
  "runtime/typescript-kernel.js",
  "runtime/cpython-runtime.js",
  "runtime/monty-runtime.js",
  "runtime/quickjs-runtime.js",
  "runtime/zero-vm-bypass.js",
  "runtime/exec-journal.js",
  "runtime/transpile.js",
  "runtime/type-checker.js",
  "speculation/scanner.js",
  "speculation/python-scanner.js",
  "ui/dashboard.js",
  "ui/shell-tasks.js",
  "ui/image-overlays.js",
  "ui/languages/bend.js",
  "ui/conversation.js",
  "ui/conversation-host.js",
  "ui/conversation-targets.js",
  "ui/conversation-chrome.js",
  "ui/conversation-native-reader.js",
  "ui/model-picker.js",
  "ui/word-diff/line-emphasis.js",
  "ui/settings.js",
  "worker/event-projection.js",
  "worker/options.js",
  "worker/prompt-lifecycle.js",
  "worker/recovery-watchdog.js",
  "worker/result.js",
  "worker/run-record.js",
  "worker/session-export.js",
];
const entries = [...stable, ...lazy];
const declarations = entries.map((file) => file.replace(/\.js$/, ".d.ts"));
const required = [
  ...entries,
  ...entries.map((file) => `${file}.map`),
  ...declarations,
  ...declarations.map((file) => `${file}.map`),
];
const missing = required.filter((file) => !existsSync(join(dist, file)));
if (missing.length > 0) throw new Error(`Missing build artifacts:\n${missing.join("\n")}`);

// Inference can choose the private worker alias when package-manager layouts
// deduplicate it with the development host. Public declarations must bind to
// the embedding application's peer SDK, including older supported hosts.
for (const file of ["index.d.ts", "extension-bootstrap.d.ts", "core/host-sdk-runtime.d.ts"]) {
  if (readFileSync(join(dist, file), "utf8").includes("pi-fabric-worker-sdk")) {
    throw new Error(`Host-facing declaration imports the private worker SDK: ${file}`);
  }
}

const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const targets = (value) => typeof value === "string" ? [value]
  : value && typeof value === "object" ? Object.values(value).flatMap(targets) : [];
// Pi packages Fabric bundles load through their node_modules resource paths
// (Pi's packages.md); they are not part of Fabric's compiled graph.
const hostPackages = ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"];
const bundled = manifest.bundledDependencies ?? [];
const bundledEntry = (target) => /^\.\/node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(target);
const ownExtensions = (manifest.pi?.extensions ?? []).filter((target) => !bundledEntry(target));
for (const name of bundled) {
  if (!/^\d+\.\d+\.\d+$/.test(manifest.dependencies?.[name] ?? "")) {
    throw new Error(`Bundled Pi package ${name} must be an exact runtime dependency`);
  }
  const bundledManifestPath = join(root, "node_modules", name, "package.json");
  if (!existsSync(bundledManifestPath)) throw new Error(`Bundled Pi package is not installed: ${name}`);
  const bundledManifest = JSON.parse(readFileSync(bundledManifestPath, "utf8"));
  for (const host of hostPackages) {
    if (bundledManifest.dependencies?.[host] !== undefined) {
      throw new Error(`Bundled Pi package ${name} must declare host package ${host} as a peer, not a dependency`);
    }
  }
}
for (const target of manifest.pi?.extensions ?? []) {
  const match = bundledEntry(target);
  if (!match) continue;
  const [, name, file] = match;
  if (!bundled.includes(name)) throw new Error(`Extension entry ${target} is not a bundled dependency`);
  const declared = (JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).pi?.extensions ?? [])
    .map((entry) => entry.replace(/^\.\//, ""));
  if (!declared.includes(file) || !existsSync(join(root, target))) {
    throw new Error(`Bundled extension entry ${target} is not declared by ${name}`);
  }
}
for (const target of targets([manifest.main, manifest.types, manifest.exports, ownExtensions, manifest.bin])) {
  if (!target.startsWith("./dist/") || target.split("/").includes("..") || !existsSync(inDist(target))) {
    throw new Error(`Missing or unpackaged public entrypoint: ${target}`);
  }
}
const receiptPath = "verified/generated/manifest.json";
const sourceReceipt = readFileSync(join(root, "src", receiptPath));
if (!sourceReceipt.equals(readFileSync(join(dist, receiptPath)))) {
  throw new Error("Bundled verified artifact receipt differs from source");
}
for (const [source, expected] of Object.entries(JSON.parse(sourceReceipt).outputs)) {
  const artifact = source.replace(/^src\//, "dist/");
  const actual = createHash("sha256").update(readFileSync(inDist(`./${artifact}`))).digest("hex");
  if (actual !== expected) throw new Error(`Bundled verified artifact differs: ${artifact}`);
}
// The prover is a build-time dependency: Fabric ships only the compiled kernels.
const distFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? distFiles(join(dir, entry.name)) : entry.name.endsWith(".js") ? [join(dir, entry.name)] : []);
for (const file of distFiles(dist)) {
  if (/(?:from\s*|import\s*\(\s*)["']gdp-wired(?:\/[^"']*)?["']/.test(readFileSync(file, "utf8"))) {
    throw new Error(`Published bundle loads the gdp-wired prover: ${file}`);
  }
}

const chunks = join(dist, "chunks");
const chunkFiles = existsSync(chunks)
  ? readdirSync(chunks).filter((file) => file.endsWith(".js"))
  : [];
if (chunkFiles.length === 0) throw new Error("Build did not produce dynamic chunks");
for (const chunk of chunkFiles) {
  if (!existsSync(join(chunks, `${chunk}.map`))) {
    throw new Error(`Missing source map for chunk ${chunk}`);
  }
}

const staticImport = /(?:import|export)\s+(?:[^"'()]*?\s+from\s+)?["']([^"']+)["']/g;
const staticClosure = (roots) => {
  const visited = new Set();
  const stack = [...roots];
  while (stack.length > 0) {
    const file = stack.pop();
    if (!file || visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(staticImport)) {
      const specifier = match[1];
      if (specifier?.startsWith(".")) stack.push(resolve(dirname(file), specifier));
    }
  }
  return visited;
};

// Bootstrap diagnostics must survive missing runtime dependencies.
// cli/compat-pi.js must also stay free of static external imports so
// runInteractivePiCli can install worker SDK resolve hooks first.
for (const file of staticClosure([
  join(dist, "worker.js"),
  join(dist, "durable/worker.js"),
  join(dist, "daemon/bootstrap.js"),
  join(dist, "daemon/shard-bootstrap.js"),
  join(dist, "cli/host/bootstrap.js"),
  join(dist, "cli/compat-pi.js"),
])) {
  for (const match of readFileSync(file, "utf8").matchAll(staticImport)) {
    if (!match[1].startsWith(".") && !match[1].startsWith("node:")) {
      throw new Error(`Worker bootstrap imports an external package: ${match[1]}`);
    }
  }
}
// pi-fabric/durable-extension runs in hosts with no Pi and no Node (Cloudflare Workers): its whole
// graph, dynamic imports included, may reach only these packages and never a node: built-in.
const durableExtensionPackages = new Set(["typebox", "typescript", "@jitl/quickjs-singlefile-mjs-release-sync", "quickjs-emscripten-core", "@earendil-works/pi-codemode/declarations"]);
const anyImport = /(?:(?:import|export)\s+(?:[^"'()]*?\s+from\s+)?|import\s*\(\s*)["']([^"']+)["']/g;
{
  const visited = new Set();
  const stack = [join(dist, "durable-extension.js")];
  while (stack.length > 0) {
    const file = stack.pop();
    if (!file || visited.has(file)) continue;
    visited.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(anyImport)) {
      const specifier = match[1];
      if (specifier.startsWith(".")) stack.push(resolve(dirname(file), specifier));
      else if (!durableExtensionPackages.has(specifier)) {
        throw new Error(`durable-extension graph imports ${specifier} (from ${file.slice(dist.length + 1)}); allowed: ${[...durableExtensionPackages].join(", ")}`);
      }
    }
  }
}
const validator = readFileSync(join(dist, "worker/result.js"), "utf8");
if ([...validator.matchAll(staticImport)].length || /\bimport\s*\(/.test(validator)) {
  throw new Error("Worker validator must be self-contained");
}
// Measure the entry Pi actually loads, including its bootstrap target
// (dist/extension.js) and every shared static chunk.
const startupFiles = staticClosure([...ownExtensions.map(inDist), join(dist, "extension.js")]);
const startupBytes = [...startupFiles].reduce((sum, file) => sum + Buffer.byteLength(readFileSync(file)), 0);
if (startupBytes > 1000 * 1024 || startupFiles.size > 41) {
  throw new Error(`Startup static graph grew beyond its budget: ${startupBytes} bytes in ${startupFiles.size} files`);
}
const optionalPackages = ["diff", "yaml", "@lezer/python", "@lezer/javascript", "shiki", "@shikijs/langs", "@shikijs/themes", "typescript", "mcporter", "jev-fabric", "@earendil-works/pi-durable", "@earendil-works/chord", "pi-fabric-worker-sdk"];
for (const file of startupFiles) {
  for (const match of readFileSync(file, "utf8").matchAll(staticImport)) {
    if (optionalPackages.some(name => match[1] === name || match[1]?.startsWith(`${name}/`))) {
      throw new Error(`Startup eagerly imports optional dependency ${match[1]} from ${file}`);
    }
  }
}
// Pi loads this graph as native ESM, where jiti's virtual host modules never
// apply: a runtime SDK import (including the bare `import "pkg"` left by an
// inline `type` specifier) evaluates a second, unbundled SDK in the bundled CLI.
for (const file of startupFiles) {
  for (const match of readFileSync(file, "utf8").matchAll(staticImport)) {
    if (match[1] === "@earendil-works/pi-coding-agent" || match[1]?.startsWith("@earendil-works/pi-coding-agent/")) {
      throw new Error(`Startup imports the Pi SDK at runtime from ${file}; use import type or src/core/host-sdk.ts`);
    }
  }
}
// extension-bootstrap.js throws before chunk load on compiled hosts so jiti
// re-enters its virtualModules realm for that tiny file alone (#342).
const bootstrapStaticImports = [...readFileSync(join(dist, "extension-bootstrap.js"), "utf8").matchAll(staticImport)];
if (bootstrapStaticImports.length > 0) {
  throw new Error(
    `extension-bootstrap.js must have no static imports (would evaluate before compiled-host jiti delegation): ${bootstrapStaticImports.map((match) => match[1]).join(", ")}`,
  );
}
// The same holds after startup. Managed installs omit host peers, so a bare SDK
// import in a natively loaded lazy module has nothing on disk to resolve: the
// first fabric_exec failed with "Cannot find package". Only the durable worker,
// whose resolution hook maps the SDK, and the public durable-host entry, which
// runs inside the embedding host's own Pi installation, may import it by name.
const sdkSpecifier = (specifier) =>
  specifier === "@earendil-works/pi-coding-agent" || specifier?.startsWith("@earendil-works/pi-coding-agent/");
const dynamicImport = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
const sdkHookedEntries = new Set([
  "durable/worker.js",
  "durable/worker-host.js",
  "durable-host.js",
  "daemon.js",
  "daemon/bootstrap.js",
  "daemon/shard-bootstrap.js",
  "daemon/pi-extension-bridge.js",
  "daemon/server.js",
  "daemon/shard.js",
  "daemon/shard-worker.js",
  "cli/compat-pi.js",
  "cli/host/bootstrap.js",
  "cli/host/server.js",
]);
const hostGraph = staticClosure(entries
  .filter((file) => !sdkHookedEntries.has(file))
  .map((file) => join(dist, file)));
for (const file of hostGraph) {
  const source = readFileSync(file, "utf8");
  if ([...source.matchAll(staticImport)].some((match) => sdkSpecifier(match[1]))) {
    throw new Error(`${file} imports the Pi SDK by name at runtime; use import type or src/core/host-sdk-runtime.ts`);
  }
  // The loader's own mapped-host fallback and the entry's lazy loader thunk
  // for compiled-binary hosts. Capture must use that loader, not a disk peer.
  if ([...source.matchAll(dynamicImport)].some((match) => sdkSpecifier(match[1])) &&
    !source.includes("// src/core/host-sdk.ts") &&
    !source.includes("// src/extension-bootstrap.ts")) {
    throw new Error(`${file} imports the Pi SDK by name at runtime; use loadHostSdk from src/core/host-sdk.ts`);
  }
}
// The operation interpreter must load only when an action is dispatched.
if ([...startupFiles].some(file => /class ProviderOperations|Fabric provider operation denied/.test(readFileSync(file, "utf8")))) {
  throw new Error("Provider operation interpreter escaped into the startup graph");
}

const initialSource = [...startupFiles]
  .map((file) => readFileSync(file, "utf8"))
  .join("\n");
for (const forbidden of ["src/extension-copy.ts", "src/native-discovery.ts", "src/memory/extractive-history.ts", "src/memory/extractive-index.ts", "src/entropy/compiler.ts", "src/entropy/trial.ts", "src/fabric-runtime-state.ts", "src/core/model-resolution.ts", "src/core/host-sdk-runtime.ts", "src/prewalk/handoff.ts", "src/jev/client.ts", "src/ui/languages/bend.ts", "src/ui/settings.ts", "src/ui/conversation.ts", "src/ui/conversation-chrome.ts", "src/ui/image-overlays.ts", "src/ui/word-diff/line-emphasis.ts", "src/compaction/projections.ts", "src/commands/fabric-handler.ts", "src/core/system-guidance.ts", "src/audit/trace.ts", "src/ui/kitty-viewport.ts", "src/agents/agent-files.ts", "src/agents/runner-modules.ts", "mcporter", "src/durable-host.ts", "src/durable/session.ts", "src/daemon.ts", "src/daemon/server.ts", "src/daemon/shard.ts"]) {
  if (initialSource.includes(forbidden)) {
    throw new Error(`Startup static graph contains lazy module marker: ${forbidden}`);
  }
}
// The `pi-fabric` bin is standalone: an executable entry that never loads the extension.
const cliEntry = join(dist, "cli/index.js");
if (!readFileSync(cliEntry, "utf8").startsWith("#!/usr/bin/env node\n")) {
  throw new Error("pi-fabric CLI entry lost its node shebang");
}
const posixLauncher = join(dist, "cli/pi-fabric");
if (!existsSync(posixLauncher) || !readFileSync(posixLauncher, "utf8").startsWith("#!/bin/sh\n")) {
  throw new Error("pi-fabric POSIX launcher missing or lost its /bin/sh shebang");
}
const buildHashStamp = join(dist, "cli/host/build-hash.txt");
if (!existsSync(buildHashStamp) || !/^[0-9a-f]{12}$/.test(readFileSync(buildHashStamp, "utf8").trim())) {
  throw new Error("pi-fabric interactive host build-hash.txt missing or invalid");
}
for (const file of [
  ...staticClosure([cliEntry]),
  ...staticClosure([join(dist, "cli/mesh.js")]),
  ...staticClosure([join(dist, "cli/decisions.js")]),
  ...staticClosure([join(dist, "cli/args.js")]),
  ...staticClosure([join(dist, "cli/daemon.js")]),
  ...staticClosure([join(dist, "cli/headless.js")]),
  ...staticClosure([join(dist, "cli/tui.js")]),
  ...staticClosure([join(dist, "cli/host/client.js")]),
]) {
  if (file === join(dist, "index.js") || readFileSync(file, "utf8").includes("src/fabric-runtime-state.ts")) {
    throw new Error(`pi-fabric CLI statically reaches the extension graph: ${file}`);
  }
}
const lazyFiles = staticClosure(lazy.map((file) => join(dist, file)));
const lazySource = [...lazyFiles].map((file) => readFileSync(file, "utf8")).join("\n");
const mandatoryPowerShellFactoryImport =
  /import\s*\{[^}]*\bcreatePowerShellToolDefinition\b[^}]*\}\s*from\s*["']@earendil-works\/pi-coding-agent["']/s;
if (mandatoryPowerShellFactoryImport.test(lazySource)) {
  throw new Error(
    "Optional Pi PowerShell factory must be accessed through the module namespace",
  );
}
for (const expected of ["src/fabric-runtime-state.ts", "src/ui/settings.ts", 'import("mcporter")']) {
  if (!lazySource.includes(expected)) {
    throw new Error(`Expected lazy entry marker not found: ${expected}`);
  }
}

for (const file of entries) {
  const checked = spawnSync(process.execPath, ["--check", join(dist, file)], { encoding: "utf8" });
  if (checked.status !== 0) throw new Error(checked.stderr || `Syntax check failed: ${file}`);
}
const processBootEntries = new Set(["worker.js", "durable/worker.js", "daemon/bootstrap.js", "daemon/shard-bootstrap.js", "cli/host/bootstrap.js"]);
await Promise.all(
  stable.filter((file) => !processBootEntries.has(file)).map((file) =>
    import(pathToFileURL(join(dist, file)).href),
  ),
);
console.log(
  `build artifacts and lazy startup graph verified (${startupFiles.size} startup files, ${startupBytes} startup bytes, ${lazy.length} stable lazy entries, ${chunkFiles.length} chunks)`,
);
