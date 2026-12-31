import * as nodeModule from "node:module";
import { createRequire } from "node:module";
import path from "node:path";
import type ts from "typescript";
import type { FabricExecutorTypeCheckEngine } from "../config.js";
import {
  isFtlTsCircuitOpen,
  resolveFtlTsBinary,
  tryFtlTsTypeCheckFabricCode,
} from "./ftl-ts-checker.js";
import { collectGuestPayloadKeysFromCode, mayReferencePayloads } from "./guest-payload-refs.js";
import { wrapFabricGuestCode } from "./wrap-guest-code.js";

// Lazy third-party CJS load: when `ftl-ts` or Node's built-in `stripTypeScriptTypes`
// handles guest preparation, the ~70 MB `typescript` package is never loaded into V8.
const localRequire = createRequire(import.meta.url);
let cachedTs: typeof ts | undefined;
const loadTypeScript = (): typeof ts => {
  if (!cachedTs) {
    cachedTs = localRequire("typescript") as typeof ts;
  }
  return cachedTs;
};

/** Test/diagnostic helper: reports whether this process has loaded `typescript` via type-checker. */
export const isTypeScriptCompilerLoaded = (): boolean => cachedTs !== undefined;

type StripTypesFn = (code: string, options?: { mode?: "strip" | "transform" }) => string;
const stripTypeScriptTypesFn: StripTypesFn | undefined =
  typeof (nodeModule as { stripTypeScriptTypes?: unknown }).stripTypeScriptTypes === "function"
    ? ((nodeModule as { stripTypeScriptTypes: StripTypesFn }).stripTypeScriptTypes)
    : undefined;

const KNOWN_STANDARD_GLOBALS: ReadonlySet<string> = new Set([
  "pi", "tools", "nativeTools", "fabric", "mcp", "memory", "state", "mesh", "agents",
  "schema", "compact", "thinking", "decisions", "programs", "components", "tasks",
  "cache", "sessions", "prewalk", "jev", "extensions", "workflow", "council", "rlm",
  "budget", "program", "agent", "parallel", "pipeline", "phase", "log", "print",
  "console", "π", "Promise", "Array", "Object", "Map", "Set", "WeakMap", "WeakSet",
  "RegExp", "Date", "Math", "JSON", "Number", "String", "Boolean", "Error", "TypeError",
  "RangeError", "SyntaxError", "ReferenceError", "Symbol", "BigInt", "URL",
  "URLSearchParams", "TextEncoder", "TextDecoder", "Uint8Array", "Int32Array", "Buffer",
  "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "undefined", "null",
  "true", "false", "NaN", "Infinity", "globalThis", "structuredClone",
]);

// Re-export the zero-dep wrapper and a lazy transpile helper for existing importers.
export { wrapFabricGuestCode };
export type { FabricTranspileResult } from "./transpile.js";

export const transpileFabricCodeWithSourceMap = (
  code: string,
): { code: string; sourceMap?: string } => {
  const tsMod = loadTypeScript();
  const result = tsMod.transpileModule(wrapFabricGuestCode(code), {
    compilerOptions: {
      target: tsMod.ScriptTarget.ES2022,
      module: tsMod.ModuleKind.ESNext,
      sourceMap: true,
    },
  });
  return {
    code: result.outputText,
    ...(result.sourceMapText ? { sourceMap: result.sourceMapText } : {}),
  };
};

export interface FabricTypeError {
  line: number;
  column: number;
  message: string;
}

export interface FabricTypeCheckResult {
  errors: FabricTypeError[];
  javascript?: string;
  sourceMap?: string;
  payloadKeys?: readonly string[];
}

export interface FabricTypeCheckOptions {
  engine?: FabricExecutorTypeCheckEngine;
  ftlTsBinary?: string;
}

const TYPE_CORRECTNESS_CODES = new Set<number>([
  2339, 2551,
  2322, 2345, 2367,
  2531, 2532, 18047, 18048,
  7006, 7008, 7019, 7031, 7032, 7033, 7034,
]);

let nextCheckerId = 0;

export const normalizeTypeScriptPath = (fileName: string): string =>
  fileName.replaceAll("\\", "/");

let cachedCompilerOptions: ts.CompilerOptions | undefined;
let cachedLibDirectory: string | undefined;
const sharedLibFiles = new Map<string, ts.SourceFile>();

const getCompilerOptions = (tsMod: typeof ts): ts.CompilerOptions => {
  if (!cachedCompilerOptions) {
    cachedCompilerOptions = {
      target: tsMod.ScriptTarget.ES2022,
      module: tsMod.ModuleKind.ESNext,
      moduleResolution: tsMod.ModuleResolutionKind.NodeNext,
      strict: false,
      noImplicitAny: false,
      strictNullChecks: false,
      strictFunctionTypes: false,
      strictBindCallApply: false,
      alwaysStrict: false,
      strictPropertyInitialization: false,
      noImplicitThis: false,
      useUnknownInCatchVariables: false,
      noEmit: false,
      sourceMap: true,
      skipLibCheck: true,
      lib: ["lib.es2022.d.ts"],
    };
  }
  return cachedCompilerOptions;
};

// TypeScript's own lib declarations are identical for every checker (the
// compiler options above are fixed), and parsed they are several megabytes.
// TypeScript's DocumentRegistry shares bound source files across programs the
// same way. Other files a guest program reaches stay per checker, so evicting
// a checker still releases them.
const isLibFile = (tsMod: typeof ts, fileName: string): boolean => {
  if (cachedLibDirectory === undefined) {
    cachedLibDirectory = `${normalizeTypeScriptPath(
      path.dirname(tsMod.getDefaultLibFilePath(getCompilerOptions(tsMod))),
    )}/`;
  }
  return normalizeTypeScriptPath(fileName).startsWith(cachedLibDirectory);
};

class FabricTypeChecker {
  readonly #ts: typeof ts;
  readonly #options: ts.CompilerOptions;
  readonly #guestFile: string;
  readonly #declarationFile: string;
  readonly #baseHost: ts.CompilerHost;
  readonly #stableFiles = new Map<string, ts.SourceFile>();
  readonly #declarationSource: ts.SourceFile;
  readonly #host: ts.CompilerHost;
  #sourceText = "";
  #sourceFile: ts.SourceFile;
  #program: ts.Program | undefined;

  constructor(readonly declarations: string) {
    const tsMod = loadTypeScript();
    const options = getCompilerOptions(tsMod);
    this.#ts = tsMod;
    this.#options = options;
    this.#baseHost = tsMod.createCompilerHost(options, true);
    const id = ++nextCheckerId;
    this.#guestFile = normalizeTypeScriptPath(path.resolve(`/__pi_fabric_guest_${id}.ts`));
    this.#declarationFile = normalizeTypeScriptPath(
      path.resolve(`/__pi_fabric_globals_${id}.d.ts`),
    );
    this.#sourceFile = tsMod.createSourceFile(
      this.#guestFile,
      "",
      tsMod.ScriptTarget.ES2022,
      true,
    );
    this.#declarationSource = tsMod.createSourceFile(
      this.#declarationFile,
      declarations,
      tsMod.ScriptTarget.ES2022,
      true,
    );
    const isGuestFile = (fileName: string): boolean =>
      this.#baseHost.getCanonicalFileName(normalizeTypeScriptPath(fileName)) ===
      this.#baseHost.getCanonicalFileName(this.#guestFile);
    const isDeclarationFile = (fileName: string): boolean =>
      this.#baseHost.getCanonicalFileName(normalizeTypeScriptPath(fileName)) ===
      this.#baseHost.getCanonicalFileName(this.#declarationFile);
    this.#host = {
      ...this.#baseHost,
      fileExists: (fileName) =>
        isGuestFile(fileName) ||
        isDeclarationFile(fileName) ||
        this.#baseHost.fileExists(fileName),
      readFile: (fileName) => {
        if (isGuestFile(fileName)) return this.#sourceText;
        if (isDeclarationFile(fileName)) return this.declarations;
        return this.#baseHost.readFile(fileName);
      },
      getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
        if (isGuestFile(fileName)) return this.#sourceFile;
        if (isDeclarationFile(fileName)) return this.#declarationSource;
        const files = isLibFile(this.#ts, fileName) ? sharedLibFiles : this.#stableFiles;
        const cached = files.get(fileName);
        if (cached) return cached;
        const source = this.#baseHost.getSourceFile(
          fileName,
          languageVersion,
          onError,
          shouldCreateNewSourceFile,
        );
        if (source) files.set(fileName, source);
        return source;
      },
    };
  }

  check(code: string, includeTypeCorrectness = false): FabricTypeCheckResult {
    const tsMod = this.#ts;
    this.#sourceText = wrapFabricGuestCode(code);
    this.#sourceFile = tsMod.createSourceFile(
      this.#guestFile,
      this.#sourceText,
      tsMod.ScriptTarget.ES2022,
      true,
    );
    const program = tsMod.createProgram({
      rootNames: [this.#declarationFile, this.#guestFile],
      options: this.#options,
      host: this.#host,
      ...(this.#program ? { oldProgram: this.#program } : {}),
    });
    this.#program = program;
    const diagnostics = [
      ...program.getSyntacticDiagnostics(this.#sourceFile),
      ...program
        .getSemanticDiagnostics(this.#sourceFile)
        .filter((diagnostic) => includeTypeCorrectness || !TYPE_CORRECTNESS_CODES.has(diagnostic.code)),
    ];
    const errors = diagnostics.map((diagnostic) => {
      const message = tsMod.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
      if (!diagnostic.file || diagnostic.start === undefined) {
        return { line: 0, column: 0, message };
      }
      const position = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
      return {
        line: Math.max(1, position.line),
        column: position.character + 1,
        message,
      };
    });
    if (errors.length > 0) return { errors };

    let javascript: string | undefined;
    let sourceMap: string | undefined;
    program.emit(this.#sourceFile, (fileName, content) => {
      if (fileName.endsWith(".js.map")) sourceMap = content;
      else if (fileName.endsWith(".js")) javascript = content;
    });
    return {
      errors,
      ...(javascript ? { javascript } : {}),
      ...(sourceMap ? { sourceMap } : {}),
      payloadKeys: mayReferencePayloads(code) ? collectGuestPayloadKeysFromCode(code) : [],
    };
  }
}

const checkerCache = new Map<string, FabricTypeChecker>();
const MAX_CHECKERS = 4;

const checkerFor = (declarations: string): FabricTypeChecker => {
  const cached = checkerCache.get(declarations);
  if (cached) {
    checkerCache.delete(declarations);
    checkerCache.set(declarations, cached);
    return cached;
  }
  const checker = new FabricTypeChecker(declarations);
  checkerCache.set(declarations, checker);
  while (checkerCache.size > MAX_CHECKERS) {
    const oldest = checkerCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    checkerCache.delete(oldest);
  }
  return checker;
};

const envEngineOverride = (): FabricExecutorTypeCheckEngine | undefined => {
  const raw = process.env.PI_FABRIC_TYPE_CHECK_ENGINE?.trim();
  if (raw === "tsc" || raw === "auto" || raw === "ftl-ts") return raw;
  return undefined;
};

const activeFtlTsBinary = (options?: FabricTypeCheckOptions): string | undefined => {
  const engine = envEngineOverride() ?? options?.engine ?? "tsc";
  if (engine === "tsc") return undefined;
  const binary = resolveFtlTsBinary({
    ...(options?.ftlTsBinary ? { binary: options.ftlTsBinary } : {}),
  });
  if (!binary || isFtlTsCircuitOpen(binary)) return undefined;
  return binary;
};

export const typeCheckFabricCode = (
  code: string,
  declarations: string,
  includeTypeCorrectness = false,
  options?: FabricTypeCheckOptions,
): FabricTypeCheckResult => {
  const ftlBinary = activeFtlTsBinary(options);
  if (ftlBinary) {
    const outcome = tryFtlTsTypeCheckFabricCode(code, declarations, includeTypeCorrectness, {
      binary: ftlBinary,
    });
    if (outcome.ok) return outcome.result;
  }
  return checkerFor(declarations).check(code, includeTypeCorrectness);
};

/** Pre-warm the cached TypeScript program for `declarations` while tool arguments stream. */
export const prewarmTypeChecker = (
  declarations: string,
  options?: FabricTypeCheckOptions,
): void => {
  // When ftl-ts handles checks out-of-process, avoid loading the ~70 MB JS
  // typescript compiler into V8 just to pre-warm an unused program.
  if (activeFtlTsBinary(options)) return;
  const existing = checkerCache.get(declarations);
  if (existing) return;
  try {
    checkerFor(declarations).check("return 0;", false);
  } catch {
    // Pre-warming is opportunistic; real execution will check normally.
  }
};

const JS_KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "default", "delete", "do", "else", "export", "extends", "false",
  "finally", "for", "function", "if", "import", "in", "instanceof", "let",
  "new", "null", "of", "return", "static", "super", "switch", "this", "throw",
  "true", "try", "typeof", "undefined", "var", "void", "while", "with", "yield",
]);

const FORBIDDEN_HOST_GLOBALS = new Set([
  "process", "require", "module", "exports", "global", "Buffer",
  "__dirname", "__filename", "window", "document", "fetch", "eval", "Function",
]);

/** Replace string/template literals and comments with spaces for safe lexical scanning. */
const stripStringsAndComments = (source: string): string => {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\") i++;
        i++;
      }
      i++;
      out += " \"\" ";
      continue;
    }
    if (ch === "`") {
      // Keep `${ ... }` expressions visible by blanking only template text chunks.
      i++;
      out += " ";
      while (i < n && source[i] !== "`") {
        if (source[i] === "\\") { i += 2; continue; }
        if (source[i] === "$" && source[i + 1] === "{") {
          out += " (";
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            const c = source[i]!;
            if (c === "{") depth++;
            else if (c === "}") {
              depth--;
              if (depth === 0) { i++; break; }
            }
            out += c;
            i++;
          }
          out += ") ";
          continue;
        }
        i++;
      }
      i++;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
};

/**
 * Fast TypeScript preparation using Node 22.13+'s built-in C++ SWC
 * `module.stripTypeScriptTypes` + a lightweight lexical root guard.
 * Falls back cleanly to full `typeCheckFabricCode` (preferring `ftl-ts` when
 * configured/available, else `tsc`) on any syntax error, unsupported TS
 * construct (enums/namespaces/parameter properties), or suspect/unavailable
 * global reference so diagnostics stay 100% faithful.
 */
export const fastTypeCheckFabricCode = (
  code: string,
  declarations: string,
  options: {
    unavailableGlobals?: readonly string[];
    providerGlobals?: readonly string[];
    includeTypeCorrectness?: boolean;
    engine?: FabricExecutorTypeCheckEngine;
    ftlTsBinary?: string;
  } = {},
): FabricTypeCheckResult => {
  const checkOptions: FabricTypeCheckOptions = {
    ...(options.engine ? { engine: options.engine } : {}),
    ...(options.ftlTsBinary ? { ftlTsBinary: options.ftlTsBinary } : {}),
  };
  if (!stripTypeScriptTypesFn || options.includeTypeCorrectness === true) {
    return typeCheckFabricCode(code, declarations, options.includeTypeCorrectness ?? false, checkOptions);
  }
  const wrapped = wrapFabricGuestCode(code);
  let javascript: string;
  try {
    javascript = stripTypeScriptTypesFn(wrapped, { mode: "strip" });
  } catch {
    return typeCheckFabricCode(code, declarations, false, checkOptions);
  }
  const unavailable = new Set(options.unavailableGlobals ?? []);
  const allowedGlobals = new Set(KNOWN_STANDARD_GLOBALS);
  for (const name of options.providerGlobals ?? []) allowedGlobals.add(name);
  for (const name of unavailable) allowedGlobals.delete(name);

  const scrubbed = stripStringsAndComments(javascript);

  // Collect locally bound identifiers (decls, function params, catch vars) so
  // ordinary local code never triggers an unnecessary fallback.
  const locals = new Set<string>(["__piFabricMain"]);
  const addBindingList = (raw: string): void => {
    for (const part of raw.split(",")) {
      const name = part.trim().split(/[:=\s]/)[0]?.replace(/^\.\.\./, "").replace(/^[{\[]+/, "");
      if (name && /^[a-zA-Z_$][\w$]*$/.test(name) && !JS_KEYWORDS.has(name)) locals.add(name);
    }
  };
  const declRe = /\b(?:const|let|var|function|class)\s+(?:\{([^}]+)\}|\[([^\]]+)\]|([a-zA-Z_$][\w$]*))/g;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(scrubbed)) !== null) {
    if (m[3]) locals.add(m[3]);
    else addBindingList(m[1] ?? m[2] ?? "");
  }
  const paramRe = /(?:function\s*[a-zA-Z_$]*\s*|catch\s*)\(([^)]*)\)|\(\s*([^)]*)\s*\)\s*=>|([a-zA-Z_$][\w$]*)\s*=>/g;
  while ((m = paramRe.exec(scrubbed)) !== null) {
    if (m[3]) locals.add(m[3]);
    else addBindingList(m[1] ?? m[2] ?? "");
  }

  // 1. Any forbidden host global (process, require, Buffer, fetch, ...) falls back to full check.
  const identRe = /(?:^|[^\w$.])([a-zA-Z_$][\w$]*)\b/g;
  while ((m = identRe.exec(scrubbed)) !== null) {
    const id = m[1]!;
    if (FORBIDDEN_HOST_GLOBALS.has(id) && !locals.has(id)) {
      return typeCheckFabricCode(code, declarations, false, checkOptions);
    }
  }

  // 2. Dotted roots (`foo.bar` or `foo.bar(...)`): unknown or unavailable root falls back to full check.
  const dottedRootRe = /(?:^|[^\w$.])([a-zA-Z_$][\w$]*)\s*\.\s*[a-zA-Z_$]/g;
  while ((m = dottedRootRe.exec(scrubbed)) !== null) {
    const root = m[1]!;
    if (!JS_KEYWORDS.has(root) && !allowedGlobals.has(root) && !locals.has(root)) {
      return typeCheckFabricCode(code, declarations, false, checkOptions);
    }
  }

  // 3. Bare function calls (`foo(...)`): unknown or unavailable callable falls back to full check.
  const bareCallRe = /(?:^|[^\w$.])([a-zA-Z_$][\w$]*)\s*\(/g;
  while ((m = bareCallRe.exec(scrubbed)) !== null) {
    const callee = m[1]!;
    if (!JS_KEYWORDS.has(callee) && !allowedGlobals.has(callee) && !locals.has(callee)) {
      return typeCheckFabricCode(code, declarations, false, checkOptions);
    }
  }

  const payloadKeys = mayReferencePayloads(code) ? collectGuestPayloadKeysFromCode(code) : [];
  return { errors: [], javascript, payloadKeys };
};
