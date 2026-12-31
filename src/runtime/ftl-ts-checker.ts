import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path, { delimiter, isAbsolute, join } from "node:path";
import { collectGuestPayloadKeysFromCode, mayReferencePayloads } from "./guest-payload-refs.js";
import { wrapFabricGuestCode } from "./wrap-guest-code.js";
import type { FabricTypeCheckResult, FabricTypeError } from "./type-checker.js";

const FTL_TS_TIMEOUT_MS = 5_000;
const FTL_TS_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_CACHED_DECLARATIONS = 16;
const MAX_CONSECUTIVE_FAILURES = 2;

const TYPE_CORRECTNESS_CODES = new Set<number>([
  2339, 2551,
  2322, 2345, 2367,
  2531, 2532, 18047, 18048,
  7006, 7008, 7019, 7031, 7032, 7033, 7034,
]);

export type FtlTsCheckOutcome =
  | { ok: true; result: FabricTypeCheckResult }
  | { ok: false; reason: string; fatal?: boolean };

interface FtlTsWorkspace {
  rootDir: string;
  declsDir: string;
  cachedDecls: Map<string, string>;
  nextCallId: number;
}

const binaryCache = new Map<string, string | undefined>();
const failureCountByBinary = new Map<string, number>();
let workspace: FtlTsWorkspace | undefined;
let exitHookRegistered = false;

const isExecutableFile = (candidate: string, platform: NodeJS.Platform): boolean => {
  if (!candidate || candidate.includes("\0")) return false;
  try {
    accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
};

const executableNames = (name: string, platform: NodeJS.Platform): string[] => {
  if (platform !== "win32") return [name];
  if (/\.(?:exe|cmd|bat)$/i.test(name)) return [name];
  return [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name];
};

const looksLikePath = (value: string): boolean =>
  isAbsolute(value) || value.includes("/") || value.includes("\\");

export function resolveFtlTsBinary(options: {
  binary?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
} = {}): string | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const explicit = (options.binary ?? env.PI_FABRIC_FTL_TS_BINARY ?? "").trim();

  const useCache = options.env === undefined && options.platform === undefined && options.homeDir === undefined;
  const cacheKey = `${explicit}\0${env.PATH ?? ""}\0${env.FTLC_INSTALL ?? ""}\0${homeDir}`;
  if (useCache && binaryCache.has(cacheKey)) {
    return binaryCache.get(cacheKey);
  }

  let found: string | undefined;
  if (explicit) {
    if (explicit.includes("\0")) {
      found = undefined;
    } else if (looksLikePath(explicit)) {
      found = isExecutableFile(explicit, platform) ? explicit : undefined;
    } else if (!/\s/.test(explicit)) {
      for (const dir of (env.PATH ?? "").split(delimiter)) {
        if (!dir) continue;
        for (const name of executableNames(explicit, platform)) {
          const candidate = join(dir, name);
          if (isExecutableFile(candidate, platform)) {
            found = candidate;
            break;
          }
        }
        if (found) break;
      }
    }
  } else {
    const dirs: string[] = [];
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      if (dir) dirs.push(dir);
    }
    const ftlcInstall = (env.FTLC_INSTALL ?? "").trim();
    if (ftlcInstall) dirs.push(join(ftlcInstall, "bin"));
    if (homeDir) dirs.push(join(homeDir, ".ftlc", "bin"));

    const seen = new Set<string>();
    for (const dir of dirs) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      for (const name of executableNames("ftl-ts", platform)) {
        const candidate = join(dir, name);
        if (isExecutableFile(candidate, platform)) {
          found = candidate;
          break;
        }
      }
      if (found) break;
    }
  }

  if (useCache) binaryCache.set(cacheKey, found);
  return found;
}

export function isFtlTsCircuitOpen(binary: string): boolean {
  return (failureCountByBinary.get(binary) ?? 0) >= MAX_CONSECUTIVE_FAILURES;
}

const recordFtlTsFailure = (binary: string, fatal: boolean): void => {
  const prev = failureCountByBinary.get(binary) ?? 0;
  failureCountByBinary.set(binary, fatal ? MAX_CONSECUTIVE_FAILURES : prev + 1);
};

const recordFtlTsSuccess = (binary: string): void => {
  failureCountByBinary.delete(binary);
};

export function resetFtlTsStateForTests(): void {
  binaryCache.clear();
  failureCountByBinary.clear();
  disposeFtlTsWorkspace();
}

export function disposeFtlTsWorkspace(): void {
  if (!workspace) return;
  const dir = workspace.rootDir;
  workspace = undefined;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup.
  }
}

const ensureWorkspace = (): FtlTsWorkspace => {
  if (workspace && existsSync(workspace.rootDir) && existsSync(workspace.declsDir)) {
    return workspace;
  }
  const rootDir = mkdtempSync(join(tmpdir(), "pi-fabric-ftl-"));
  const declsDir = join(rootDir, "decls");
  mkdirSync(declsDir, { recursive: true });
  if (process.platform !== "win32") {
    try {
      chmodSync(rootDir, 0o700);
      chmodSync(declsDir, 0o700);
    } catch {
      // Ignore chmod errors on restrictive filesystems.
    }
  }
  workspace = {
    rootDir,
    declsDir,
    cachedDecls: new Map(),
    nextCallId: 0,
  };
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", () => {
      disposeFtlTsWorkspace();
    });
  }
  return workspace;
};

const ensureCachedDeclarationFile = (ws: FtlTsWorkspace, declarations: string): string => {
  const hash = createHash("sha256").update(declarations).digest("hex").slice(0, 32);
  const existing = ws.cachedDecls.get(hash);
  if (existing && existsSync(existing)) {
    ws.cachedDecls.delete(hash);
    ws.cachedDecls.set(hash, existing);
    return existing;
  }
  const filePath = join(ws.declsDir, `${hash}.d.ts`);
  writeFileSync(filePath, declarations, { mode: 0o600 });
  ws.cachedDecls.set(hash, filePath);
  while (ws.cachedDecls.size > MAX_CACHED_DECLARATIONS) {
    const oldestKey = ws.cachedDecls.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldestPath = ws.cachedDecls.get(oldestKey);
    ws.cachedDecls.delete(oldestKey);
    if (oldestPath) {
      try {
        rmSync(oldestPath, { force: true });
      } catch {
        // Ignore transient cleanup failure.
      }
    }
  }
  return filePath;
};

interface ParsedFtlDiagnostic {
  file: string;
  line: number;
  column: number;
  code: number;
  message: string;
}

// Match both classic `file(line,col): error TS1234: msg` and pretty `file:line:col - error TS1234: msg`.
const DIAGNOSTIC_HEADER_RE = /^(.+?)(?:\((\d+),(\d+)\)|:(\d+):(\d+)\s*-):?\s*error TS(\d+):\s*(.*)$/;

export function parseFtlTsDiagnostics(output: string): {
  diagnostics: ParsedFtlDiagnostic[];
  hasUnattributedDiagnostic: boolean;
} {
  const diagnostics: ParsedFtlDiagnostic[] = [];
  let hasUnattributedDiagnostic = false;
  let current: ParsedFtlDiagnostic | undefined;

  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) {
      current = undefined;
      continue;
    }
    const match = DIAGNOSTIC_HEADER_RE.exec(rawLine);
    if (match) {
      current = {
        file: match[1]!.trim(),
        line: Number(match[2] ?? match[4]),
        column: Number(match[3] ?? match[5]),
        code: Number(match[6]),
        message: match[7]!,
      };
      diagnostics.push(current);
      continue;
    }
    if (/^error TS\d+:/.test(rawLine)) {
      hasUnattributedDiagnostic = true;
      current = undefined;
      continue;
    }
    // Continuation lines of a multi-line TypeScript diagnostic are indented.
    if (current && /^\s+/.test(rawLine)) {
      current.message += `\n${rawLine.trim()}`;
      continue;
    }
    current = undefined;
  }

  return { diagnostics, hasUnattributedDiagnostic };
}

const isGuestFile = (reportedFile: string, guestFileName: string): boolean => {
  const normalized = reportedFile.replaceAll("\\", "/");
  return normalized === guestFileName || normalized.endsWith(`/${guestFileName}`);
};

/**
 * Type-check and emit a Fabric guest program using an external `ftl-ts` binary.
 *
 * Designed to fail safe: any binary error, crash, timeout, non-guest diagnostic
 * (e.g. TS 7 disagreement on generated declarations), or missing JS emit returns
 * `{ ok: false }` so the caller transparently falls back to canonical `tsc`.
 */
export function tryFtlTsTypeCheckFabricCode(
  code: string,
  declarations: string,
  includeTypeCorrectness: boolean,
  options: {
    binary: string;
    timeoutMs?: number;
  },
): FtlTsCheckOutcome {
  const binary = options.binary;
  if (isFtlTsCircuitOpen(binary)) {
    return { ok: false, reason: "circuit-open" };
  }

  let ws: FtlTsWorkspace;
  try {
    ws = ensureWorkspace();
  } catch (error) {
    return { ok: false, reason: `workspace-error:${error instanceof Error ? error.message : String(error)}` };
  }

  const callId = `${++ws.nextCallId}-${randomBytes(4).toString("hex")}`;
  const callDir = join(ws.rootDir, `c-${callId}`);
  const outDir = join(callDir, "out");
  const guestFileName = "guest.ts";
  const guestPath = join(callDir, guestFileName);
  const tsconfigPath = join(callDir, "tsconfig.json");

  try {
    const declPath = ensureCachedDeclarationFile(ws, declarations);
    const relDeclPath = path.relative(callDir, declPath).replaceAll("\\", "/");
    mkdirSync(callDir, { recursive: true });
    if (process.platform !== "win32") {
      try {
        chmodSync(callDir, 0o700);
      } catch {
        // Ignore chmod errors.
      }
    }
    writeFileSync(guestPath, wrapFabricGuestCode(code), { mode: 0o600 });
    writeFileSync(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          strict: false,
          sourceMap: true,
          skipLibCheck: true,
          lib: ["es2022"],
          outDir: "./out",
        },
        files: [relDeclPath, `./${guestFileName}`],
      }),
      { mode: 0o600 },
    );

    let status = 0;
    let output = "";
    try {
      output = execFileSync(binary, ["-p", tsconfigPath, "--pretty", "false"], {
        cwd: callDir,
        encoding: "utf8",
        timeout: options.timeoutMs ?? FTL_TS_TIMEOUT_MS,
        maxBuffer: FTL_TS_MAX_BUFFER,
        env: {
          ...process.env,
          NO_COLOR: "1",
          FORCE_COLOR: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException & {
        status?: number | null;
        signal?: NodeJS.Signals | null;
        stdout?: string | Buffer;
        stderr?: string | Buffer;
      };
      if (err.code === "ENOENT" || err.code === "EACCES" || err.code === "EPERM" || err.code === "ENOEXEC") {
        recordFtlTsFailure(binary, true);
        return { ok: false, reason: `spawn-${err.code}`, fatal: true };
      }
      if (err.code === "ETIMEDOUT") {
        recordFtlTsFailure(binary, false);
        return { ok: false, reason: "timeout", fatal: false };
      }
      if (err.signal) {
        recordFtlTsFailure(binary, true);
        return { ok: false, reason: `signal-${err.signal}`, fatal: true };
      }
      status = typeof err.status === "number" ? err.status : -1;
      output = `${String(err.stdout ?? "")}\n${String(err.stderr ?? "")}`;
    }

    // Per ftl-ts docs: 0 = ok, 2 = type/syntax errors, 1 = CLI/unsupported, 70 = internal crash.
    if (status !== 0 && status !== 2) {
      recordFtlTsFailure(binary, status === 70);
      return { ok: false, reason: `exit-${status}`, fatal: status === 70 };
    }

    const { diagnostics, hasUnattributedDiagnostic } = parseFtlTsDiagnostics(output);
    if (hasUnattributedDiagnostic) {
      return { ok: false, reason: "unattributed-diagnostic" };
    }
    if (status === 2 && diagnostics.length === 0) {
      recordFtlTsFailure(binary, false);
      return { ok: false, reason: "unparsed-error-output" };
    }

    // If any error came from tsconfig.json or the generated declarations file,
    // fall back to canonical tsc rather than leaking a TS 7 quirk to the user.
    for (const diag of diagnostics) {
      if (!isGuestFile(diag.file, guestFileName)) {
        return { ok: false, reason: `non-guest-diagnostic:${diag.code}` };
      }
    }

    const errors: FabricTypeError[] = diagnostics
      .filter((diag) => includeTypeCorrectness || !TYPE_CORRECTNESS_CODES.has(diag.code))
      .map((diag) => ({
        line: Math.max(1, diag.line - 1),
        column: Math.max(1, diag.column),
        message: diag.message,
      }));

    recordFtlTsSuccess(binary);

    if (errors.length > 0) {
      return { ok: true, result: { errors } };
    }

    const jsPath = join(outDir, "guest.js");
    const mapPath = join(outDir, "guest.js.map");
    if (!existsSync(jsPath)) {
      return { ok: false, reason: "missing-emitted-js" };
    }
    const javascript = readFileSync(jsPath, "utf8");
    const sourceMap = existsSync(mapPath) ? readFileSync(mapPath, "utf8") : undefined;
    if (!javascript) {
      return { ok: false, reason: "empty-emitted-js" };
    }

    return {
      ok: true,
      result: {
        errors: [],
        javascript,
        ...(sourceMap ? { sourceMap } : {}),
        payloadKeys: mayReferencePayloads(code) ? collectGuestPayloadKeysFromCode(code) : [],
      },
    };
  } catch (error) {
    return { ok: false, reason: `unexpected:${error instanceof Error ? error.message : String(error)}` };
  } finally {
    try {
      rmSync(callDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}
