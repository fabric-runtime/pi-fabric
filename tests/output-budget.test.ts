import fs from "node:fs";
import os from "node:os";
import fsp, { rm, stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  boundModelOutput,
  MAX_FAILURE_MODEL_OUTPUT_CHARS,
  modelOutputBudget,
  outputFormatBudget,
} from "../src/output-budget.js";
import { truncateMiddle } from "../src/util.js";

describe("modelOutputBudget", () => {
  it("caps failures without reducing successful or stricter configured budgets", () => {
    expect(modelOutputBudget(50_000, true)).toBe(50_000);
    expect(modelOutputBudget(50_000, false)).toBe(MAX_FAILURE_MODEL_OUTPUT_CHARS);
    expect(modelOutputBudget(10_000, false)).toBe(10_000);
  });
});

describe("boundModelOutput", () => {
  it("leaves output under budget untouched", async () => {
    const writer = vi.fn(async () => "/tmp/full.txt");
    await expect(boundModelOutput("small", 1_000, "small", writer)).resolves.toEqual({
      text: "small",
      originalChars: 5,
      omittedChars: 0,
    });
    expect(writer).not.toHaveBeenCalled();
  });

  it("bounds visible text and links the complete artifact", async () => {
    const full = `start-${"x".repeat(4_000)}-end`;
    const writer = vi.fn(async () => "/tmp/pi-fabric-output/output.txt");
    const result = await boundModelOutput(full, 1_000, full, writer);

    expect(result.text.length).toBeLessThanOrEqual(1_000);
    expect(result.text).toContain("start-");
    expect(result.text).toContain("-end");
    expect(result.text).toContain("Full output (4010 chars) saved to:");
    expect(result.artifactPath).toBe("/tmp/pi-fabric-output/output.txt");
    expect(result.omittedChars).toBeGreaterThan(0);
    expect(writer).toHaveBeenCalledWith(full);
  });
  it("never cuts the artifact path when the budget barely fits the suffix", async () => {
    const full = "x".repeat(4_000);
    const artifactPath = "/tmp/pi-fabric-output/output.txt";
    const writer = vi.fn(async () => artifactPath);
    const result = await boundModelOutput(full, 100, full, writer);

    expect(result.text.length).toBeLessThanOrEqual(100);
    expect(result.text).toContain(artifactPath);
    expect(result.artifactPath).toBe(artifactPath);
    expect(result.omittedChars).toBeGreaterThan(0);
  });


  it("persists retrievable artifacts with private POSIX permissions", async () => {
    const result = await boundModelOutput("x".repeat(4_000), 1_000);
    expect(result.artifactPath).toBeDefined();
    const info = await stat(result.artifactPath!);
    if (process.platform !== "win32") {
      expect(info.mode & 0o777).toBe(0o600);
    }
    await rm(path.dirname(result.artifactPath!), { recursive: true, force: true });
  });

  it("removes the allocated directory when the real artifact write fails", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "output-failure-test-"));
    const tmp = vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    const write = vi.spyOn(fsp, "writeFile").mockRejectedValue(new Error("disk full"));
    try {
      const result = await boundModelOutput("x".repeat(4_000), 1_000);
      expect(result.artifactPath).toBeUndefined();
      expect(fs.readdirSync(tempRoot)).toEqual([]);
    } finally {
      write.mockRestore();
      tmp.mockRestore();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("stays bounded if artifact persistence fails", async () => {
    const writer = vi.fn(async () => { throw new Error("disk full"); });
    const result = await boundModelOutput("x".repeat(4_000), 1_000, undefined, writer);

    expect(result.text.length).toBeLessThanOrEqual(1_000);
    expect(result.artifactPath).toBeUndefined();
    expect(result.text).toContain("characters omitted by Pi Fabric");
  });

  it("emits a loud truncation marker with exact counts and byte-for-byte recoverable spill", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "output-spill-exact-"));
    const tmp = vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    const full = `HEAD\n${"line-αβγ-0123456789\n".repeat(250)}TAIL`;
    try {
      const result = await boundModelOutput(full, 1_000);

      expect(result.text.length).toBeLessThanOrEqual(1_000);
      expect(result.artifactPath).toBeDefined();
      expect(path.isAbsolute(result.artifactPath!)).toBe(true);
      const match = /\[OUTPUT TRUNCATED: (\d+) chars shown, (\d+) omitted\. Full output \((\d+) chars\) saved to: ([^\]]+)\]/.exec(result.text);
      expect(match).not.toBeNull();
      const shown = Number(match![1]);
      const omitted = Number(match![2]);
      const total = Number(match![3]);
      const spillPath = match![4]!;
      expect(total).toBe(full.length);
      expect(shown + omitted).toBe(full.length);
      expect(omitted).toBe(result.omittedChars);
      expect(spillPath).toBe(result.artifactPath);
      const middleMatch = /\.\.\. (\d+) characters omitted by Pi Fabric \.\.\./.exec(result.text);
      expect(middleMatch).not.toBeNull();
      expect(Number(middleMatch![1])).toBe(omitted);
      expect(fs.readFileSync(spillPath, "utf8")).toBe(full);
    } finally {
      tmp.mockRestore();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("creates no real spill file and no truncation marker when output fits within budget", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "output-no-spill-"));
    const tmp = vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    try {
      const exact = "a".repeat(500);
      const result = await boundModelOutput(exact, 500);
      expect(result).toEqual({ text: exact, originalChars: 500, omittedChars: 0 });
      expect(result.text).not.toContain("OUTPUT TRUNCATED");
      expect(result.text).not.toContain("saved to:");
      expect(fs.readdirSync(tempRoot)).toEqual([]);
    } finally {
      tmp.mockRestore();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("emits a loud spill-failure marker without throwing or losing the kept preview", async () => {
    const full = `START-${"z".repeat(4_000)}-END`;
    const writer = vi.fn(async () => { throw Object.assign(new Error("no space"), { code: "ENOSPC" }); });

    const normal = await boundModelOutput(full, 1_000, full, writer);
    expect(normal.text.length).toBeLessThanOrEqual(1_000);
    expect(normal.artifactPath).toBeUndefined();
    expect(normal.text).toContain("START-");
    expect(normal.text).toContain("-END");
    const match = /\[OUTPUT TRUNCATED: (\d+) of (\d+) chars shown, (\d+) omitted\. Spill to disk failed; full output could not be saved\.\]/.exec(normal.text);
    expect(match).not.toBeNull();
    expect(Number(match![2])).toBe(full.length);
    expect(Number(match![1]) + Number(match![3])).toBe(full.length);
    expect(Number(match![3])).toBe(normal.omittedChars);

    // Even when a pre-trimmed preview fits in maxChars, a spill failure still emits the marker.
    const preTrimmed = "section preview";
    const preTrimmedResult = await boundModelOutput(preTrimmed, 1_000, full, writer);
    expect(preTrimmedResult.text.length).toBeLessThanOrEqual(1_000);
    expect(preTrimmedResult.text).toContain(preTrimmed);
    expect(preTrimmedResult.text).toContain("[OUTPUT TRUNCATED:");
    expect(preTrimmedResult.text).toContain("Spill to disk failed");

    // Ultra-tight budgets degrade to a bounded marker instead of returning an empty string.
    const tiny = await boundModelOutput(full, 40, full, writer);
    expect(tiny.text.length).toBeGreaterThan(0);
    expect(tiny.text.length).toBeLessThanOrEqual(40);
    expect(tiny.text.startsWith("[OUTPUT TRUNCATED:")).toBe(true);
    expect(tiny.omittedChars).toBe(full.length);
  });

  it("uses a compact loud marker on tight budgets and respects every budget around digit boundaries", async () => {
    const full = "x".repeat(4_000);
    const artifactPath = "/tmp/pi-fabric-output/output.txt";
    const writer = vi.fn(async () => artifactPath);

    const tight = await boundModelOutput(full, 100, full, writer);
    expect(tight.text.length).toBeLessThanOrEqual(100);
    expect(tight.text).toBe(`[OUTPUT TRUNCATED: 0/4000 chars (4000 omitted); saved to: ${artifactPath}]`);
    expect(tight.omittedChars).toBe(4_000);

    const budgets = [1, 10, 40, 80, 100, 115, 130, 160, 180, 200];
    for (let b = 1130; b <= 1185; b += 1) budgets.push(b);
    for (const budget of budgets) {
      const bounded = await boundModelOutput(full, budget, full, writer);
      expect(bounded.text.length).toBeLessThanOrEqual(budget);
      const parsed = /\[OUTPUT TRUNCATED: (\d+) chars shown, (\d+) omitted\. Full output \(4000 chars\) saved to: /.exec(bounded.text);
      if (parsed) {
        expect(Number(parsed[1]) + Number(parsed[2])).toBe(4_000);
        expect(Number(parsed[2])).toBe(bounded.omittedChars);
      }
    }
  });
});

describe("truncateMiddle", () => {
  it("reports the true omitted character count including marker width", () => {
    const source = `A${"m".repeat(3_998)}Z`;
    const truncated = truncateMiddle(source, 1_000);
    expect(truncated.length).toBeLessThanOrEqual(1_000);
    const match = /\n\n\.\.\. (\d+) characters omitted by Pi Fabric \.\.\.\n\n/.exec(truncated);
    expect(match).not.toBeNull();
    const reportedOmitted = Number(match![1]);
    const keptChars = truncated.length - match![0].length;
    expect(reportedOmitted).toBeGreaterThan(0);
    expect(keptChars + reportedOmitted).toBe(source.length);
  });

  it("never exceeds maxChars when maxChars is smaller than the marker and preserves surrogate pairs", () => {
    const astral = "🚀".repeat(200);
    expect(truncateMiddle(astral, 20).length).toBeLessThanOrEqual(20);
    expect(truncateMiddle(astral, 1).length).toBeLessThanOrEqual(1);
    expect(truncateMiddle(astral, 0)).toBe("");
    for (const budget of [20, 61, 62, 63, 99, 100, 101]) {
      const cut = truncateMiddle(astral, budget);
      expect(cut.length).toBeLessThanOrEqual(budget);
      expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});

describe("outputFormatBudget and boundModelOutput edge cases", () => {
  it("preserves the suffix reserve across small maxChars and high reservedChars", () => {
    expect(outputFormatBudget(400, 0)).toBe(144);
    expect(outputFormatBudget(1_500, 1_100)).toBe(144);
    expect(outputFormatBudget(1_500, 1_400)).toBe(1_244);
    expect(outputFormatBudget(100, 0)).toBe(0);
  });

  it("preserves UTF-16 surrogate pairs and handles NaN or empty visible text safely", async () => {
    const astral = "🧪".repeat(600);
    const writer = vi.fn(async () => "/tmp/pi-fabric-output/output.txt");
    for (const budget of [25, 110, 180, 251, 252, 253, 401]) {
      const bounded = await boundModelOutput(astral, budget, astral, writer);
      expect(bounded.text.length).toBeLessThanOrEqual(budget);
      expect(bounded.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }

    const emptyVisible = await boundModelOutput("", 400, astral, writer);
    expect(emptyVisible.text.startsWith("[OUTPUT TRUNCATED:")).toBe(true);
    expect(emptyVisible.text.length).toBeLessThanOrEqual(400);

    const nanBudget = await boundModelOutput("abcd", Number.NaN, "abcd", writer);
    expect(nanBudget.text.length).toBeLessThanOrEqual(1);
  });
});
