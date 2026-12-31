import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { collectGuestPayloadKeysFromCode } from "../src/runtime/guest-payload-refs.js";
import { detectZeroVmPlan } from "../src/runtime/zero-vm-bypass.js";
import { LiteralCallScanner } from "../src/speculation/scanner.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Reference oracle using TypeScript's own parser for differential verification. */
const tsOraclePayloadKeys = (code: string): string[] => {
  const source = ts.createSourceFile("ref.ts", `async function __m() {\n${code}\n}`, ts.ScriptTarget.ES2022, false, ts.ScriptKind.TS);
  const keys = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "π") {
      keys.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...keys];
};

describe("Zero-dependency guest payload key scanner (differential vs tsc AST)", () => {
  const snippets = [
    'return π.body;',
    'return π.a + π.b + π.a;',
    'return "\\u03c0.fake" + \'π.alsoFake\' + `π.templateFake ${π.realInTemplate}`;',
    '// π.inLineComment\n/* π.inBlockComment */\nreturn π.visible;',
    'const re = /π\\.inRegex\\//g; return re.test(π.afterRegex);',
    'const ratio = 10 / 2; return π.afterDiv;',
    'const x = obj.π.notGlobal; const y = obj?.π.alsoNotGlobal; return π.realGlobal;',
    'return \\u03c0.escapedRoot + \\u{3c0}.\\u0065scapedProp;',
    'return π?.optionalKey;',
    'const t = `outer ${`${π.nestedTemplate}` + "π.ignored"}`; return t;',
    'const a = 1; const b = /[/]π.inCharClass/.test(π.afterCharClass); return b;',
    'return "no payloads here";',
  ];

  it.each(snippets)("matches tsc AST identically for: %s", (code) => {
    expect(collectGuestPayloadKeysFromCode(code)).toEqual(tsOraclePayloadKeys(code));
  });
});

describe("Lezer-based zero-VM bypass edge cases", () => {
  it("handles escapes, templates, numbers, comments, renamed keys, and string property keys", () => {
    expect(
      detectZeroVmPlan(`
        // leading comment
        const dir = "src";
        const limit = 1_000;
        const offset = -0;
        return await pi.grep({ pattern: "a\\nb\\t\\x41\\u0042", path: \`\${dir}/core\`, limit, "extra-key": true });
      `),
    ).toEqual({
      kind: "single",
      call: {
        ref: "pi.grep",
        args: { pattern: "a\nb\tAB", path: "src/core", limit: 1000, "extra-key": true },
      },
    });

    expect(
      detectZeroVmPlan(`
        const [first, second] = await Promise.all([
          pi.read("a.ts"),
          pi.read("b.ts"),
        ]);
        return { first, "renamed-key": second };
      `),
    ).toEqual({
      kind: "all_object",
      calls: [
        { ref: "pi.read", args: { path: "a.ts" } },
        { ref: "pi.read", args: { path: "b.ts" } },
      ],
      keys: ["first", "renamed-key"],
      bindingNames: ["first", "second"],
      propertyMap: [
        { key: "first", index: 0 },
        { key: "renamed-key", index: 1 },
      ],
    });
  });

  it("bails cleanly on syntax errors, shadowing, spreads, array holes, bigint, and memory.walk", () => {
    for (const code of [
      'return await pi.read("unclosed',
      'const pi = { read: () => 1 }; return await pi.read("a");',
      'return await pi.read(...args);',
      'return await Promise.all([pi.read("a"), , pi.read("b")]);',
      'return await pi.read({ path: "a", limit: 10n });',
      'return await memory.walk({ session: "s" });',
      'return await pi.read("a.ts", { offset: 1, ...rest });',
    ]) {
      expect(detectZeroVmPlan(code), code).toBeUndefined();
    }
  });
});

describe("Lezer-based LiteralCallScanner streaming & tainting stress tests", () => {
  it("handles character-by-character streaming without false emissions or duplicates", () => {
    const program = `
      const root = "src";
      const target = \`\${root}/index.ts\` as string;
      const a = await pi.read(target!);
      const b = await pi.grep({ pattern: "TODO", path: root satisfies string });
      const c = /pi\\.read\\("fake"\\)/.test(a);
      return { a, b, c };
    `;
    const scanner = new LiteralCallScanner();
    const collected = [];
    for (let i = 1; i <= program.length; i++) {
      collected.push(...scanner.push(program.slice(0, i)));
    }
    expect(collected).toEqual([
      { ref: "pi.read", args: { path: "src/index.ts" } },
      { ref: "pi.grep", args: { pattern: "TODO", path: "src" } },
    ]);
  });

  it("taints shadowed roots from imports, classes, nested blocks, and mutated consts", () => {
    expect(new LiteralCallScanner().push('import * as pi from "./fake"; pi.read("a.ts");')).toEqual([]);
    expect(new LiteralCallScanner().push('import { x as memory } from "./fake"; memory.recall({ query: "q" });')).toEqual([]);
    expect(new LiteralCallScanner().push('class state {} state.get();')).toEqual([]);
    expect(new LiteralCallScanner().push('const p = "a.ts"; p = "b.ts"; pi.read(p);')).toEqual([]);
    expect(new LiteralCallScanner().push('const n = 1; n++; pi.read({ path: "a.ts", limit: n });')).toEqual([]);
    expect(new LiteralCallScanner().push('const f = tools; tools.read({ path: "a.ts" });')).toEqual([]);
    expect(
      new LiteralCallScanner().push(`
        const p = "outer.ts";
        {
          const p = dynamicPath();
          await pi.read(p);
        }
        await pi.read(p);
      `),
    ).toEqual([{ ref: "pi.read", args: { path: "outer.ts" } }]);
  });
});

describe("TypeScript-free QuickJS hot path isolation (fresh Node process)", () => {
  it("runs speculation, zero-VM bypass, fast/ftl-ts typecheck, and QuickJS without loading typescript", () => {
    const distDir = path.join(root, "dist");
    // Only assert against dist/ when the compiled bundle exists (always true after `bun run build`).
    if (!fs.existsSync(path.join(distDir, "runtime/type-checker.js"))) return;

    const dir = makeTempDir("fabric-no-ts-");
    const stubPath = process.platform === "win32"
      ? path.join(dir, "fake-ftl.cmd")
      : path.join(dir, "fake-ftl");
    if (process.platform === "win32") {
      const mjs = path.join(dir, "fake-ftl.mjs");
      fs.writeFileSync(mjs, `
import fs from "node:fs";
import path from "node:path";
const cwd = process.cwd();
const src = fs.readFileSync(path.join(cwd, "guest.ts"), "utf8");
fs.mkdirSync(path.join(cwd, "out"), { recursive: true });
fs.writeFileSync(path.join(cwd, "out", "guest.js"), src.replace(/:\\s*string/g, ""));
if (src.includes("UNKNOWN_IDENT")) {
  process.stdout.write("guest.ts(2,8): error TS2304: Cannot find name 'UNKNOWN_IDENT'.\\n");
  process.exit(2);
}
process.exit(0);
`);
      fs.writeFileSync(stubPath, `@echo off\r\n"${process.execPath}" "${mjs}" %*\r\n`);
    } else {
      fs.writeFileSync(stubPath, `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const cwd = process.cwd();
const src = fs.readFileSync(path.join(cwd, "guest.ts"), "utf8");
fs.mkdirSync(path.join(cwd, "out"), { recursive: true });
fs.writeFileSync(path.join(cwd, "out", "guest.js"), src.replace(/:\\s*string/g, ""));
if (src.includes("UNKNOWN_IDENT")) {
  process.stdout.write("guest.ts(2,8): error TS2304: Cannot find name 'UNKNOWN_IDENT'.\\n");
  process.exit(2);
}
process.exit(0);
`, { mode: 0o755 });
    }

    const script = `
import assert from "node:assert/strict";
import Module from "node:module";
import { LiteralCallScanner } from ${JSON.stringify(path.join(distDir, "speculation/scanner.js"))};
import { detectZeroVmPlan } from ${JSON.stringify(path.join(distDir, "runtime/zero-vm-bypass.js"))};
import { GUEST_TYPE_DECLARATIONS } from ${JSON.stringify(path.join(distDir, "runtime/guest-types.js"))};
import {
  fastTypeCheckFabricCode,
  isTypeScriptCompilerLoaded,
  prewarmTypeChecker,
  typeCheckFabricCode,
} from ${JSON.stringify(path.join(distDir, "runtime/type-checker.js"))};
import { QuickJsRuntime } from ${JSON.stringify(path.join(distDir, "runtime/quickjs-runtime.js"))};

const stub = ${JSON.stringify(stubPath)};

// 1. Speculation scanner
const scanner = new LiteralCallScanner();
const spec = scanner.push('const p = "README.md"; await pi.read(p);');
assert.equal(spec.length, 1);
assert.equal(spec[0].ref, "pi.read");

// 2. Zero-VM bypass
const zvm = detectZeroVmPlan('return await pi.write("out.txt", π.body);', { strings: { body: "hi" } });
assert.equal(zvm?.kind, "single");

// 3. Prewarm skips JS tsc when ftl-ts is active
prewarmTypeChecker(GUEST_TYPE_DECLARATIONS, { engine: "ftl-ts", ftlTsBinary: stub });

// 4. Full check via ftl-ts
const fullOk = typeCheckFabricCode('const s: string = π.msg; return await pi.read({ path: s });', GUEST_TYPE_DECLARATIONS, false, {
  engine: "ftl-ts",
  ftlTsBinary: stub,
});
assert.deepEqual(fullOk.errors, []);
assert.deepEqual(fullOk.payloadKeys, ["msg"]);

// 5. Fast check valid + error fallback through ftl-ts
const fastOk = fastTypeCheckFabricCode('const s: string = "a.ts"; return await pi.read({ path: s });', GUEST_TYPE_DECLARATIONS, {
  engine: "ftl-ts",
  ftlTsBinary: stub,
});
assert.deepEqual(fastOk.errors, []);

const fastErr = fastTypeCheckFabricCode('return UNKNOWN_IDENT();', GUEST_TYPE_DECLARATIONS, {
  engine: "ftl-ts",
  ftlTsBinary: stub,
});
assert.equal(fastErr.errors.length, 1);

// 6. QuickJS execution with transpiledCode + π payload
const qjs = new QuickJsRuntime();
try {
  const execRes = await qjs.execute(
    'const s: string = π.msg; return await pi.read({ path: s });',
    async (_ref, args) => "ok:" + String(args.path),
    {
      timeoutMs: 5000,
      memoryLimitBytes: 64 * 1024 * 1024,
      strings: { msg: "hello.txt" },
      transpiledCode: fullOk.javascript,
      transpiledSourceMap: fullOk.sourceMap,
    },
  );
  assert.equal(execRes.terminationReason, "completed");
  assert.equal(execRes.value, "ok:hello.txt");
} finally {
  qjs.dispose();
}

// 7. Verify the typescript npm package was NEVER loaded into this Node process!
assert.equal(isTypeScriptCompilerLoaded(), false, "type-checker loaded typescript");
const loadedTsKeys = Object.keys(Module._cache || {}).filter((k) => /[\\\\/]node_modules[\\\\/]typescript[\\\\/]/.test(k));
assert.deepEqual(loadedTsKeys, [], "CJS cache loaded typescript: " + loadedTsKeys.join(", "));
console.log("HOT_PATH_TS_FREE_OK");
`;

    const res = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "--eval", script], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(res.error).toBeUndefined();
    expect(res.status, res.stderr || res.stdout).toBe(0);
    expect(res.stdout).toContain("HOT_PATH_TS_FREE_OK");
  }, 30_000);
});
