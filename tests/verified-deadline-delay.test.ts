import { readFileSync } from "node:fs";
import { verifyTsSource } from "gdp-wired/ts-fn-verify";
import { expect, it } from "vitest";
import { deadlineDelay } from "../src/runtime/deadline-delay.js";

it("proves the shared timer clamp and detects a missing upper bound", () => {
  const source = readFileSync(new URL("../src/runtime/deadline-delay.ts", import.meta.url), "utf8");
  const verify = (code: string) => verifyTsSource(code).functions.find(f => f.fnName === "deadlineDelay")!;
  const result = verify(source);
  expect(result.unsupported).toEqual([]);
  expect(result.contract.ensures).toHaveLength(4);
  expect(result.obligations.length).toBeGreaterThan(0);
  expect(result.allProved && result.allChecked).toBe(true);

  const mutant = verify(source.replace("return 2147483647", "return remaining"));
  const witness = mutant.obligations.find(o => !o.proven && o.counterexample)?.counterexample;
  expect(witness?.remaining).toBeGreaterThan(2_147_483_647);
  expect(deadlineDelay(witness!.remaining!)).toBe(2_147_483_647);
}, 15_000);

it("preserves fractional delays and clamps expired and oversized timers", () => {
  for (const ms of [-1, -0, 0, 0.5, 1, 2_147_483_647, 2_147_483_648, Infinity]) {
    expect(deadlineDelay(ms)).toBe(Math.min(2_147_483_647, Math.max(0, ms)));
  }
});
