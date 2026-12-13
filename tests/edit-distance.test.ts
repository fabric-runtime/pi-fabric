import { expect, it } from "vitest";
import { editDistance } from "../src/util.js";

// Independent, unbounded reference over JavaScript string indices.
function reference(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) {
      next.push(Math.min(row[j + 1]! + 1, next[j]! + 1, row[j]! + Number(a[i] !== b[j])));
    }
    row = next;
  }
  return row[b.length]!;
}

it("matches exact and capped distances across word boundaries and scratch reuse", () => {
  let seed = 123;
  const sample = (length: number) => Array.from({ length }, () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return "abc"[seed >>> 30] ?? "d";
  }).join("");
  const pairs: [string, string][] = [
    ["", "🙂"], ["kitten", "sitting"], ["aé", "bb"], ["a", "🙂"],
    ["prefix-👩‍💻-end", "prefix-🧑-end"], ["a".repeat(1025), "b".repeat(1025)],
    ["x" + "a".repeat(70) + "b", "y" + "a".repeat(71) + "c"],
  ];
  for (const size of [0, 1, 2, 12, 30, 31, 32, 33, 64]) {
    for (let i = 0; i < 20; i++) pairs.push([sample(size), sample(size + i % 5)]);
    pairs.push(["x".repeat(size), "y".repeat(size)]);
    pairs.push(["é" + sample(size), sample(size) + "中"]);
  }
  for (const [a, b] of pairs) {
    const expected = reference(a, b);
    for (const limit of [Infinity, 0, 1, 3, Math.max(0, expected - 1), expected, expected + 1]) {
      const capped = Math.min(expected, limit + 1);
      expect(editDistance(a, b, limit)).toBe(capped);
      expect(editDistance(b, a, limit)).toBe(capped);
    }
  }
});
