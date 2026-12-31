import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDist, resolveDeclarationStep, swapIntoPlace } from "../scripts/build-dist.mjs";
import { findFtlTsExecutable, resolveTsCompiler } from "../scripts/resolve-ts-compiler.mjs";

const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const packageRoot = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-build-dist-"));
  temporary.push(dir);
  fs.mkdirSync(path.join(dir, "dist"));
  fs.writeFileSync(path.join(dir, "dist", "index.js"), "old");
  fs.writeFileSync(path.join(dir, "dist", "removed.js"), "old");
  return dir;
};
const node = (source: string): string[] => [process.execPath, "-e", source];
const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((name) => name.startsWith(".dist-"));

describe("build-dist", () => {
  it("keeps the previous dist/ loadable while the build runs, then replaces it", () => {
    const dir = packageRoot();
    buildDist({
      root: dir,
      steps: (outdir) => [
        node(`if (require("node:fs").readFileSync("dist/index.js", "utf8") !== "old") process.exit(3)`),
        node(`const fs = require("node:fs"); fs.mkdirSync(${JSON.stringify(outdir)}); fs.writeFileSync(${JSON.stringify(`${outdir}/index.js`)}, "new")`),
        node(`if (require("node:fs").readFileSync("dist/index.js", "utf8") !== "old") process.exit(4)`),
      ],
    });
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("new");
    expect(fs.existsSync(path.join(dir, "dist", "removed.js"))).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  });

  it("leaves the previous dist/ untouched when a step fails", () => {
    const dir = packageRoot();
    expect(() => buildDist({
      root: dir,
      steps: (outdir) => [
        node(`const fs = require("node:fs"); fs.mkdirSync(${JSON.stringify(outdir)}); fs.writeFileSync(${JSON.stringify(`${outdir}/index.js`)}, "half")`),
        node("process.exit(2)"),
      ],
    })).toThrow("dist/ was left as it was");
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("old");
    expect(fs.existsSync(path.join(dir, "dist", "removed.js"))).toBe(true);
    expect(leftovers(dir)).toEqual([]);
  });

  it("creates dist/ when there is none", () => {
    const dir = packageRoot();
    fs.rmSync(path.join(dir, "dist"), { recursive: true });
    buildDist({
      root: dir,
      steps: (outdir) => [node(`require("node:fs").mkdirSync(${JSON.stringify(outdir)}); require("node:fs").writeFileSync(${JSON.stringify(`${outdir}/index.js`)}, "new")`)],
    });
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("new");
  });

  it("removes staging directories of dead builds and keeps those of running ones", () => {
    const dir = packageRoot();
    const dead = path.join(dir, ".dist-build-2147483646");
    const running = path.join(dir, `.dist-build-${process.ppid}`);
    for (const stale of [dead, running]) fs.mkdirSync(stale);
    buildDist({ root: dir, steps: (outdir) => [node(`require("node:fs").mkdirSync(${JSON.stringify(outdir)})`)] });
    expect(fs.existsSync(dead)).toBe(false);
    expect(fs.existsSync(running)).toBe(true);
  });

  it("puts the previous dist/ back when installing the staged build keeps failing", () => {
    const dir = packageRoot();
    const stage = path.join(dir, ".dist-build-1");
    fs.mkdirSync(stage);
    const rename = (from: string, to: string): void => {
      if (from === stage) throw Object.assign(new Error("busy"), { code: "EPERM" });
      fs.renameSync(from, to);
    };
    expect(() => swapIntoPlace(dir, stage, { attempts: 3, delayMs: 1, rename })).toThrow("busy");
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("old");
    expect(leftovers(dir)).toEqual([".dist-build-1"]);
  });

  it("puts back a dist/ that a dead build retired before removing its leftovers", () => {
    const dir = packageRoot();
    const retired = path.join(dir, ".dist-old-2147483646-0");
    fs.renameSync(path.join(dir, "dist"), retired);
    expect(() => buildDist({ root: dir, steps: () => [node("process.exit(2)")] })).toThrow("dist/ was left as it was");
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("old");
    expect(leftovers(dir)).toEqual([]);
  });

  it("swaps in again when a concurrent build restored dist/ between the renames", () => {
    const dir = packageRoot();
    const stage = path.join(dir, ".dist-build-1");
    fs.mkdirSync(stage);
    fs.writeFileSync(path.join(stage, "index.js"), "new");
    let raced = false;
    const rename = (from: string, to: string): void => {
      if (!raced && from === stage) {
        raced = true;
        fs.mkdirSync(path.join(dir, "dist"));
        fs.writeFileSync(path.join(dir, "dist", "index.js"), "other");
      }
      fs.renameSync(from, to);
    };
    swapIntoPlace(dir, stage, { delayMs: 1, rename });
    expect(raced).toBe(true);
    expect(fs.readFileSync(path.join(dir, "dist", "index.js"), "utf8")).toBe("new");
    expect(leftovers(dir)).toEqual([]);
  });

  it("is what the package build runs, with no step that deletes dist/ first", () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const build = manifest.scripts.build as string;
    expect(build).toContain("node scripts/build-dist.mjs");
    expect(build).not.toMatch(/rmSync|rm -rf|rimraf/);
    // Release prepack must stay pinned to canonical tsc even if PI_FABRIC_TSC is set.
    expect(manifest.scripts.prepack).toContain("scripts/typecheck.mjs --compiler=tsc");
    expect(manifest.scripts.prepack).toContain("scripts/build-dist.mjs --compiler=tsc");
  });

  it("resolves tsc by default and supports opt-in ftl-ts / auto compiler selection", () => {
    const dir = packageRoot();
    const binDir = path.join(dir, "bin");
    const ftlcHome = path.join(dir, "ftlc-home");
    const ftlcBinDir = path.join(ftlcHome, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(ftlcBinDir, { recursive: true });
    const fakeFtlName = process.platform === "win32" ? "ftl-ts.exe" : "ftl-ts";
    const fakeFtl = path.join(binDir, fakeFtlName);
    fs.writeFileSync(fakeFtl, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const fakeHomeFtl = path.join(ftlcBinDir, fakeFtlName);
    fs.writeFileSync(fakeHomeFtl, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const emptyEnv = { PATH: "" };
    // Default is always canonical tsc.
    expect(resolveTsCompiler({ env: emptyEnv, homeDir: dir, tscPath: "/tsc.js" })).toEqual({
      kind: "tsc",
      command: process.execPath,
      argsPrefix: ["/tsc.js"],
    });
    // Auto falls back cleanly to tsc when ftl-ts is absent.
    expect(resolveTsCompiler({ requested: "auto", env: emptyEnv, homeDir: dir, tscPath: "/tsc.js" }).kind).toBe("tsc");
    // Auto picks ftl-ts from PATH when present.
    expect(resolveTsCompiler({ requested: "auto", env: { PATH: binDir }, homeDir: dir, tscPath: "/tsc.js" })).toEqual({
      kind: "ftl-ts",
      command: fakeFtl,
      argsPrefix: [],
    });
    // Auto picks ftl-ts from FTLC_INSTALL/bin when not on PATH.
    expect(findFtlTsExecutable({ env: { PATH: "", FTLC_INSTALL: ftlcHome }, homeDir: dir })).toBe(fakeHomeFtl);
    // Explicit CLI --compiler=tsc overrides PI_FABRIC_TSC=ftl-ts.
    expect(resolveTsCompiler({
      requested: "tsc",
      env: { PATH: binDir, PI_FABRIC_TSC: "ftl-ts" },
      homeDir: dir,
      tscPath: "/tsc.js",
    }).kind).toBe("tsc");
    // Explicit ftl-ts fails loudly when unavailable.
    expect(() => resolveTsCompiler({ requested: "ftl-ts", env: emptyEnv, homeDir: dir, tscPath: "/tsc.js" })).toThrow(/no executable 'ftl-ts' binary was found/i);
    // Invalid selector fails loudly.
    expect(() => resolveTsCompiler({ requested: "bogus-compiler", env: emptyEnv, homeDir: dir, tscPath: "/tsc.js" })).toThrow(/Invalid TypeScript compiler/);
    // Declaration step uses the resolved compiler cleanly.
    expect(resolveDeclarationStep(".dist-stage", { requested: "auto", env: { PATH: binDir }, homeDir: dir })).toEqual([
      fakeFtl, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", ".dist-stage",
    ]);
  });
});
