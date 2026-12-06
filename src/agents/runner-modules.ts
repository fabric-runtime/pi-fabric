import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MAX_RUNNER_MODULE_ENTRIES = 64;
export const MAX_RUNNER_MODULE_SPECIFIER_CHARS = 4_096;
const ABS_PATH_SPECIFIER_PATTERN = /^(?:\/|[A-Za-z]:[\\/])/;
const ABS_FILE_URL_PREFIX_PATTERN = /^file:\/\/(?:\/|localhost\/)/i;
const ABS_FILE_URL_PATHNAME_PATTERN = /^\/(?:[A-Za-z]:\/|[^/])/;

export const isValidRunnerModuleSpecifier = (value: unknown): value is string => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_RUNNER_MODULE_SPECIFIER_CHARS ||
    value.includes("\0")
  ) {
    return false;
  }
  if (value.startsWith("file:")) {
    if (!ABS_FILE_URL_PREFIX_PATTERN.test(value)) return false;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "file:") return false;
      if (parsed.hostname !== "" && parsed.hostname !== "localhost") return false;
      if (parsed.search !== "" || parsed.hash !== "") return false;
      return ABS_FILE_URL_PATHNAME_PATTERN.test(parsed.pathname);
    } catch {
      return false;
    }
  }
  // Reject UNC/network share paths (`//host/share`, `\\host\share`).
  if (value.startsWith("//") || value.startsWith("\\\\")) return false;
  return ABS_PATH_SPECIFIER_PATTERN.test(value);
};

// Process-wide cache on globalThis so duplicate copies of pi-fabric in one
// process share the same deduplicated runner module loads.
const LOADED_MODULES_SYMBOL = Symbol.for("pi-fabric.runnerModules.v1");
const moduleHost = globalThis as unknown as Record<symbol, Map<string, Promise<void>> | undefined>;
const loadedModules: Map<string, Promise<void>> =
  moduleHost[LOADED_MODULES_SYMBOL] ?? (moduleHost[LOADED_MODULES_SYMBOL] = new Map());

const WINDOWS_EXTENDED_PREFIX_RE = /^\\\\\?\\(?=[A-Za-z]:\\)/;

const stripWindowsExtendedPrefix = (value: string): string =>
  process.platform === "win32" ? value.replace(WINDOWS_EXTENDED_PREFIX_RE, "") : value;

const isWindowsUncOrExtendedPath = (value: string): boolean =>
  process.platform === "win32" && value.startsWith("\\\\");

// Node reports a module's real path in import.meta.url, so a runner that
// registers residentModule from it names /private/var/... on macOS (or an
// expanded long path / canonical case on Windows) while fabric.json may name
// /var/..., an 8.3 alias, or a symlinked directory. Resolve symlinks and native
// canonical paths so all spellings compare equal and load once; keep the plain
// resolved path when the file is missing.
const realModulePath = (filePath: string): string => {
  const resolved = path.resolve(filePath);
  try {
    const nativeReal = stripWindowsExtendedPrefix(fs.realpathSync.native(resolved));
    if (!isWindowsUncOrExtendedPath(nativeReal)) return nativeReal;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return resolved;
  }
  try {
    const real = fs.realpathSync(resolved);
    if (!isWindowsUncOrExtendedPath(real)) return real;
  } catch {
    // Keep the plain resolved path when the target cannot be resolved.
  }
  return resolved;
};

export const canonicalRunnerModuleUrl = (specifier: string): string => {
  if (specifier.startsWith("file:")) {
    try {
      return pathToFileURL(realModulePath(fileURLToPath(specifier))).href;
    } catch {
      return new URL(specifier).href;
    }
  }
  return pathToFileURL(realModulePath(specifier)).href;
};

export const loadRunnerModule = (specifier: string): Promise<void> => {
  if (!isValidRunnerModuleSpecifier(specifier)) {
    return Promise.reject(
      new Error(`Fabric runner module must be an absolute path or file: URL: ${String(specifier)}`),
    );
  }
  const url = canonicalRunnerModuleUrl(specifier);
  let pending = loadedModules.get(url);
  if (!pending) {
    pending = import(url).then(() => undefined);
    loadedModules.set(url, pending);
    pending.catch(() => {
      if (loadedModules.get(url) === pending) loadedModules.delete(url);
    });
  }
  return pending;
};

export const loadRunnerModules = async (specifiers?: readonly string[]): Promise<void> => {
  if (!specifiers || specifiers.length === 0) return;
  const results = await Promise.allSettled(specifiers.map((specifier) => loadRunnerModule(specifier)));
  const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const summary = failures
      .map((reason) => (reason instanceof Error ? reason.message : String(reason)))
      .join("; ");
    throw new AggregateError(failures, summary);
  }
};
