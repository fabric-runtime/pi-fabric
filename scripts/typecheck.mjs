#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTsCompiler } from "./resolve-ts-compiler.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const passthrough = [];
let requested;

for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === "--compiler" && i + 1 < process.argv.length) {
    requested = process.argv[++i];
  } else if (arg.startsWith("--compiler=")) {
    requested = arg.slice("--compiler=".length);
  } else {
    passthrough.push(arg);
  }
}

const compiler = resolveTsCompiler({ requested });
const args = [...compiler.argsPrefix, "--noEmit", ...passthrough];
const result = spawnSync(compiler.command, args, { cwd: root, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? (result.signal ? 1 : 0));
