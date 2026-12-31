import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  disposeFtlTsWorkspace,
  isFtlTsCircuitOpen,
  parseFtlTsDiagnostics,
  resetFtlTsStateForTests,
  resolveFtlTsBinary,
  tryFtlTsTypeCheckFabricCode,
} from "../src/runtime/ftl-ts-checker.js";
import { GUEST_TYPE_DECLARATIONS, guestTypeDeclarations } from "../src/runtime/guest-types.js";
import { QuickJsRuntime } from "../src/runtime/quickjs-runtime.js";
import { fastTypeCheckFabricCode, typeCheckFabricCode } from "../src/runtime/type-checker.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

/** Create a cross-platform executable Node stub script for testing ftl-ts process contracts. */
const makeNodeStub = (dir: string, name: string, jsBody: string): string => {
  if (process.platform === "win32") {
    const scriptPath = path.join(dir, `${name}.mjs`);
    const cmdPath = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(scriptPath, jsBody);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return cmdPath;
  }
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, `#!${process.execPath}\n${jsBody}`, { mode: 0o755 });
  return scriptPath;
};

afterEach(() => {
  resetFtlTsStateForTests();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ftl-ts binary discovery & diagnostic parsing", () => {
  it("resolves binaries safely and rejects shell-injection or non-executable values", () => {
    const dir = makeTempDir("ftl-resolve-");
    const binDir = path.join(dir, "bin");
    const ftlcRoot = path.join(dir, "ftlc");
    const ftlcBin = path.join(ftlcRoot, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(ftlcBin, { recursive: true });

    const binName = process.platform === "win32" ? "ftl-ts.exe" : "ftl-ts";
    const pathBin = path.join(binDir, binName);
    const installBin = path.join(ftlcBin, binName);
    fs.writeFileSync(pathBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(installBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // Reject shell arguments and NUL bytes in bare names.
    expect(resolveFtlTsBinary({ binary: "ftl-ts --evil", env: { PATH: binDir }, homeDir: dir })).toBeUndefined();
    expect(resolveFtlTsBinary({ binary: "ftl-ts\0x", env: { PATH: binDir }, homeDir: dir })).toBeUndefined();
    // Reject directories.
    expect(resolveFtlTsBinary({ binary: binDir, env: { PATH: "" }, homeDir: dir })).toBeUndefined();
    // Resolve explicit absolute path.
    expect(resolveFtlTsBinary({ binary: pathBin, env: { PATH: "" }, homeDir: dir })).toBe(pathBin);
    // Resolve from PATH.
    expect(resolveFtlTsBinary({ env: { PATH: binDir }, homeDir: dir })).toBe(pathBin);
    // Resolve from FTLC_INSTALL/bin.
    expect(resolveFtlTsBinary({ env: { PATH: "", FTLC_INSTALL: ftlcRoot }, homeDir: dir })).toBe(installBin);
    // Resolve from ~/.ftlc/bin.
    const homeBinDir = path.join(dir, ".ftlc", "bin");
    fs.mkdirSync(homeBinDir, { recursive: true });
    const homeBin = path.join(homeBinDir, binName);
    fs.writeFileSync(homeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(resolveFtlTsBinary({ env: { PATH: "" }, homeDir: dir })).toBe(homeBin);
  });

  it("parses classic, pretty, Windows-path, and multiline TypeScript diagnostics", () => {
    const parsed = parseFtlTsDiagnostics([
      "guest.ts(2,18): error TS2345: Argument of type '{ args: {}; }' is not assignable.",
      "  Property 'ref' is missing in type '{ args: {}; }'.",
      "    Required by 'FabricToolsCallArgs'.",
      "C:\\tmp\\c-1\\guest.ts:4:9 - error TS2304: Cannot find name 'missing'.",
    ].join("\n"));

    expect(parsed.hasUnattributedDiagnostic).toBe(false);
    expect(parsed.diagnostics).toEqual([
      {
        file: "guest.ts",
        line: 2,
        column: 18,
        code: 2345,
        message: "Argument of type '{ args: {}; }' is not assignable.\nProperty 'ref' is missing in type '{ args: {}; }'.\nRequired by 'FabricToolsCallArgs'.",
      },
      {
        file: "C:\\tmp\\c-1\\guest.ts",
        line: 4,
        column: 9,
        code: 2304,
        message: "Cannot find name 'missing'.",
      },
    ]);

    const unattributed = parseFtlTsDiagnostics("error TS5023: Unknown compiler option '--bogus'.\n");
    expect(unattributed.hasUnattributedDiagnostic).toBe(true);
  });
});

describe("ftl-ts guest checker contracts & fail-safe fallbacks", () => {
  it("accepts valid emit, filters TYPE_CORRECTNESS_CODES, and extracts payload keys", () => {
    const dir = makeTempDir("ftl-stub-ok-");
    const stub = makeNodeStub(
      dir,
      "fake-ftl-ok",
      `
import fs from "node:fs";
import path from "node:path";
const cwd = process.cwd();
const guest = fs.readFileSync(path.join(cwd, "guest.ts"), "utf8");
fs.mkdirSync(path.join(cwd, "out"), { recursive: true });
fs.writeFileSync(path.join(cwd, "out", "guest.js"), guest.replace(/:\\s*string/g, ""));
fs.writeFileSync(path.join(cwd, "out", "guest.js.map"), JSON.stringify({ version: 3, file: "guest.js", sources: ["../guest.ts"], mappings: "AAAA" }));
if (guest.includes("SUPPRESSED_TC_ERR")) {
  process.stdout.write("guest.ts(2,7): error TS2322: Type 'number' is not assignable to type 'string'.\\n");
  process.exit(2);
}
if (guest.includes("HARD_ERR")) {
  process.stdout.write("guest.ts(2,8): error TS2304: Cannot find name 'HARD_ERR'.\\n");
  process.exit(2);
}
process.exit(0);
`,
    );

    const ok = tryFtlTsTypeCheckFabricCode(
      'const body: string = π.body; return body;',
      GUEST_TYPE_DECLARATIONS,
      false,
      { binary: stub },
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.result.errors).toEqual([]);
      expect(ok.result.javascript).toContain("__piFabricMain");
      expect(ok.result.sourceMap).toContain("guest.js");
      expect(ok.result.payloadKeys).toEqual(["body"]);
    }

    // Suppressed TYPE_CORRECTNESS_CODES error passes when includeTypeCorrectness=false...
    const suppressed = tryFtlTsTypeCheckFabricCode(
      'const x: string = 1; // SUPPRESSED_TC_ERR\nreturn x;',
      GUEST_TYPE_DECLARATIONS,
      false,
      { binary: stub },
    );
    expect(suppressed.ok).toBe(true);
    if (suppressed.ok) {
      expect(suppressed.result.errors).toEqual([]);
      expect(suppressed.result.javascript).toContain("__piFabricMain");
    }

    // ...and surfaces when includeTypeCorrectness=true.
    const surfaced = tryFtlTsTypeCheckFabricCode(
      'const x: string = 1; // SUPPRESSED_TC_ERR\nreturn x;',
      GUEST_TYPE_DECLARATIONS,
      true,
      { binary: stub },
    );
    expect(surfaced.ok).toBe(true);
    if (surfaced.ok) {
      expect(surfaced.result.errors).toEqual([
        { line: 1, column: 7, message: "Type 'number' is not assignable to type 'string'." },
      ]);
    }

    // Hard functional error always surfaces with adjusted line number.
    const hard = tryFtlTsTypeCheckFabricCode("return HARD_ERR;", GUEST_TYPE_DECLARATIONS, false, { binary: stub });
    expect(hard.ok).toBe(true);
    if (hard.ok) {
      expect(hard.result.errors).toEqual([
        { line: 1, column: 8, message: "Cannot find name 'HARD_ERR'." },
      ]);
    }
  });

  it("falls back safely to tsc on non-guest diagnostics, missing emit, timeout, and exit 70 crash", () => {
    const dir = makeTempDir("ftl-stub-fail-");

    // 1. Non-guest diagnostic (declaration error) -> fail safe to tsc, circuit stays closed.
    const nonGuestStub = makeNodeStub(
      dir,
      "fake-ftl-nonguest",
      `process.stdout.write("../decls/abc.d.ts(10,1): error TS1005: ';' expected.\\n"); process.exit(2);\n`,
    );
    const nonGuest = tryFtlTsTypeCheckFabricCode("return 1;", GUEST_TYPE_DECLARATIONS, false, { binary: nonGuestStub });
    expect(nonGuest.ok).toBe(false);
    expect(isFtlTsCircuitOpen(nonGuestStub)).toBe(false);
    // Through typeCheckFabricCode, fallback to tsc succeeds transparently.
    const recoveredNonGuest = typeCheckFabricCode("return 1;", GUEST_TYPE_DECLARATIONS, false, {
      engine: "ftl-ts",
      ftlTsBinary: nonGuestStub,
    });
    expect(recoveredNonGuest.errors).toEqual([]);
    expect(recoveredNonGuest.javascript).toContain("__piFabricMain");

    // 2. Exit 0 with missing emitted JS -> falls back safely to tsc.
    const missingEmitStub = makeNodeStub(dir, "fake-ftl-noemit", `process.exit(0);\n`);
    const missingEmit = tryFtlTsTypeCheckFabricCode("return 1;", GUEST_TYPE_DECLARATIONS, false, { binary: missingEmitStub });
    expect(missingEmit).toEqual({ ok: false, reason: "missing-emitted-js" });

    // 3. Exit 70 internal compiler crash -> falls back to tsc AND opens circuit breaker immediately.
    const crashStub = makeNodeStub(dir, "fake-ftl-crash", `process.stderr.write("internal crash\\n"); process.exit(70);\n`);
    const crashed = tryFtlTsTypeCheckFabricCode("return 1;", GUEST_TYPE_DECLARATIONS, false, { binary: crashStub });
    expect(crashed.ok).toBe(false);
    expect(isFtlTsCircuitOpen(crashStub)).toBe(true);
    const recoveredCrash = typeCheckFabricCode("return 1;", GUEST_TYPE_DECLARATIONS, false, {
      engine: "ftl-ts",
      ftlTsBinary: crashStub,
    });
    expect(recoveredCrash.errors).toEqual([]);

    // 4. Timeout -> killed and returns { ok: false, reason: "timeout" }.
    const slowStub = makeNodeStub(dir, "fake-ftl-slow", `setTimeout(() => {}, 10000);\n`);
    const timedOut = tryFtlTsTypeCheckFabricCode("return 1;", GUEST_TYPE_DECLARATIONS, false, {
      binary: slowStub,
      timeoutMs: 120,
    });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.reason).toBe("timeout");
  });

  it("handles repeated checks with distinct declarations cleanly without leaking call directories", () => {
    const dir = makeTempDir("ftl-stub-clean-");
    const markerFile = path.join(dir, "last-cwd.txt");
    const stub = makeNodeStub(
      dir,
      "fake-ftl-clean",
      `
import fs from "node:fs";
import path from "node:path";
const cwd = process.cwd();
fs.writeFileSync(${JSON.stringify(markerFile)}, path.dirname(cwd));
fs.mkdirSync(path.join(cwd, "out"), { recursive: true });
fs.writeFileSync(path.join(cwd, "out", "guest.js"), fs.readFileSync(path.join(cwd, "guest.ts"), "utf8"));
process.exit(0);
`,
    );

    // Run 20 distinct declarations (exceeds MAX_CACHED_DECLARATIONS=16 to exercise LRU eviction).
    for (let i = 0; i < 20; i++) {
      const res = tryFtlTsTypeCheckFabricCode(
        `return ${i};`,
        `${GUEST_TYPE_DECLARATIONS}\n// decl-${i}`,
        false,
        { binary: stub },
      );
      expect(res.ok).toBe(true);
    }

    const wsRoot = fs.readFileSync(markerFile, "utf8");
    const entries = fs.readdirSync(wsRoot);
    // Zero per-call `c-*` directories left behind.
    expect(entries.filter((e) => e.startsWith("c-"))).toEqual([]);
    // Cached declarations bounded by LRU cap (16).
    const decls = fs.readdirSync(path.join(wsRoot, "decls"));
    expect(decls.length).toBeLessThanOrEqual(16);

    disposeFtlTsWorkspace();
    expect(fs.existsSync(wsRoot)).toBe(false);
  });

  const realFtlTs = resolveFtlTsBinary();

  it.skipIf(!realFtlTs)("matches tsc diagnostics and QuickJS stack remapping when real ftl-ts is installed", async () => {
    const ftlBin = realFtlTs!;
    const parityCases: Array<[string, string, boolean]> = [
      ['const t = await pi.read({ path: "README.md" }); return t.length;', GUEST_TYPE_DECLARATIONS, false],
      ['return pi.bash({ cmd: "watch", monitor: {} });', GUEST_TYPE_DECLARATIONS, false],
      ['await agents.handoff({ model: "p/m", cwd: "x" }); return 1;', GUEST_TYPE_DECLARATIONS, false],
      ['return memory.expand({ session: "s", befroe: 2 });', GUEST_TYPE_DECLARATIONS, false],
      ['return memory.recall({ query: "x" });', guestTypeDeclarations(false, { excludeGlobals: ["memory"] }), false],
      ['await pi.read({ path: 42 }); return "ok";', GUEST_TYPE_DECLARATIONS, false],
      ['await tools.call({ args: {} });\nawait tools.list({ envelope: "yes" });', guestTypeDeclarations(true), true],
    ];

    for (const [code, decls, incTC] of parityCases) {
      const tscRes = typeCheckFabricCode(code, decls, incTC, { engine: "tsc" });
      const ftlRes = typeCheckFabricCode(code, decls, incTC, { engine: "ftl-ts", ftlTsBinary: ftlBin });
      expect(ftlRes.errors.map((e) => [e.line, e.column]), code).toEqual(
        tscRes.errors.map((e) => [e.line, e.column]),
      );
      if (tscRes.errors.length === 0) {
        expect(ftlRes.javascript, code).toBeTruthy();
        expect(ftlRes.sourceMap, code).toBeTruthy();
      }
    }

    // Fast mode error fallback routes cleanly through ftl-ts.
    const fastFallback = fastTypeCheckFabricCode("return definitelyMissingGlobal();", GUEST_TYPE_DECLARATIONS, {
      engine: "ftl-ts",
      ftlTsBinary: ftlBin,
    });
    expect(fastFallback.errors.length).toBeGreaterThan(0);

    // QuickJS execution + stack trace remapping parity with multiline TS constructs.
    const throwCode = [
      "interface Box { label: string; }",
      'const b: Box = { label: "ok" };',
      'const fail = (x: Box): never => { throw new Error("boom-" + x.label); };',
      "return fail(b);",
    ].join("\n");
    const tscThrow = typeCheckFabricCode(throwCode, GUEST_TYPE_DECLARATIONS, false, { engine: "tsc" });
    const ftlThrow = typeCheckFabricCode(throwCode, GUEST_TYPE_DECLARATIONS, false, { engine: "ftl-ts", ftlTsBinary: ftlBin });
    expect(ftlThrow.errors).toEqual([]);

    const qjs = new QuickJsRuntime();
    try {
      const baseOpts = { timeoutMs: 5_000, memoryLimitBytes: 64 * 1024 * 1024 };
      const rTsc = await qjs.execute(throwCode, async () => undefined, {
        ...baseOpts,
        ...(tscThrow.javascript ? { transpiledCode: tscThrow.javascript } : {}),
        ...(tscThrow.sourceMap ? { transpiledSourceMap: tscThrow.sourceMap } : {}),
      });
      const rFtl = await qjs.execute(throwCode, async () => undefined, {
        ...baseOpts,
        ...(ftlThrow.javascript ? { transpiledCode: ftlThrow.javascript } : {}),
        ...(ftlThrow.sourceMap ? { transpiledSourceMap: ftlThrow.sourceMap } : {}),
      });
      expect(rFtl.terminationReason).toBe("runtime_error");
      expect(rFtl.error).toBe(rTsc.error);
    } finally {
      qjs.dispose();
    }
  });
});
