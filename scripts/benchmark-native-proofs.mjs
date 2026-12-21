// Run with Bun and the source checkout matching the pinned gdp-wired release.
// Diagnostic only. The FFI API does not run the DSL's preflight and translation checks.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { proveSteps } from "gdp-wired";
import { modules } from "../proofs/index.ts";

const [root, library] = process.argv.slice(2);
if (!root || !library) throw new Error("Expected gdp-wired source directory and release library path");
const source = path => pathToFileURL(resolve(root, path)).href;
const { loadNativeBridge } = await import(source("core/rust-bridge.ts"));
const { checkStepLaws } = await import(source("kernel/kernel.ts"));
const bridge = loadNativeBridge(resolve(library));
const version = (await Bun.file("node_modules/gdp-wired/package.json").json()).version;
if (bridge.version().version !== version) throw new Error("gdp-wired version mismatch");

let checked = 0, total = 0;
for (const module of modules) {
  for (const { id, rule, laws = [], stepLaws = [] } of module.kernels()) {
    if (!rule || !stepLaws.length) continue;
    total++;
    const start = performance.now();
    const baseline = proveSteps(rule, laws, stepLaws, { from: "any" });
    if (!baseline.proven || !baseline.checked || baseline.assumes) throw new Error(id);
    const mid = performance.now();
    try {
      // Match proveStepsIn's sum expansion and include implied type invariants.
      const expanded = rule.withSumsOf(laws, stepLaws);
      const machine = expanded.machine;
      const invariants = [...expanded.kindLaws().filter(k => !laws.some(l => l.name === k.name)), ...laws];
      const v = bridge.proveStepLaws(machine, invariants, stepLaws);
      if (!v.proven || !v.checked || v.assumes?.length || !v.stepProof ||
          !checkStepLaws(machine, invariants, stepLaws, v.stepProof)) {
        throw new Error(v.why ?? v.stuck ?? "no replayable step proof");
      }
      checked++;
      console.log(id, "TS ms", (mid - start).toFixed(1), "FFI + replay ms", (performance.now() - mid).toFixed(1));
    } catch (error) {
      console.error(id, error.message);
    }
  }
}
console.log(checked, "of", total, "step proofs replayed");
if (!total || checked !== total) process.exitCode = 1;
