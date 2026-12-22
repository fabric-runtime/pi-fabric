import { searchAsync } from "gdp-wired";
import { loadJs } from "gdp-wired/machine";
import { expect, it } from "vitest";
import { compactionKernels, cut, OPEN, REFUSED } from "../proofs/compaction.js";

it("replays an over-budget header found by WebGPU or CPU against both compaction policies", async () => {
  const broken = compactionKernels("budget is not checked")[0]!;
  const machine = broken.rule!.machine;
  const { run, backend, fallbackReason } = await searchAsync(machine, broken.laws![0]!, {
    depth: 1, bound: 1, backend: "auto",
  });
  if (!run) throw new Error(`Missing budget counterexample via ${backend}: ${fallbackReason ?? "no hit"}`);
  const { params, trace } = run;
  expect(trace).toHaveLength(1);
  expect(params.retained).toBeGreaterThan(params.budget!);
  for (const [model, expected] of [[machine, OPEN], [cut().machine, REFUSED]] as const) {
    const compiled = loadJs(model);
    const state = compiled.step(params, compiled.init(params), trace[0]!);
    expect(state.scalars.phase).toBe(expected);
  }
}, 15_000);
