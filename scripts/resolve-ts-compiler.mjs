import { accessSync, constants, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

const require = createRequire(import.meta.url);

function isExecutableFile(candidate, platform) {
  if (!candidate || candidate.includes("\0")) return false;
  try {
    accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function executableNames(name, platform) {
  if (platform !== "win32") return [name];
  if (/\.(?:exe|cmd|bat)$/i.test(name)) return [name];
  return [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name];
}

function looksLikePath(value) {
  return isAbsolute(value) || value.includes("/") || value.includes("\\");
}

/**
 * Locate an executable `ftl-ts` binary without invoking a shell.
 * Checks an explicit binary/path first, then `PI_FABRIC_FTL_TS_BINARY`,
 * `PATH`, `FTLC_INSTALL/bin`, and `~/.ftlc/bin`.
 */
export function findFtlTsExecutable({
  binary,
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const explicit = (binary ?? env.PI_FABRIC_FTL_TS_BINARY ?? "").trim();
  if (explicit) {
    if (/[\s\0]/.test(explicit) && !looksLikePath(explicit)) return undefined;
    if (looksLikePath(explicit)) {
      return isExecutableFile(explicit, platform) ? explicit : undefined;
    }
    const pathDirs = (env.PATH || "").split(delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      for (const name of executableNames(explicit, platform)) {
        const candidate = join(dir, name);
        if (isExecutableFile(candidate, platform)) return candidate;
      }
    }
    return undefined;
  }

  const dirs = [];
  for (const dir of (env.PATH || "").split(delimiter)) {
    if (dir) dirs.push(dir);
  }
  const ftlcInstall = (env.FTLC_INSTALL || "").trim();
  if (ftlcInstall) dirs.push(join(ftlcInstall, "bin"));
  if (homeDir) dirs.push(join(homeDir, ".ftlc", "bin"));

  const seen = new Set();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const name of executableNames("ftl-ts", platform)) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return undefined;
}

/**
 * Resolve the TypeScript compiler command for dev typecheck / declaration emit.
 *
 * Modes (`requested` CLI flag overrides `env.PI_FABRIC_TSC`; default `"tsc"`):
 * - `"tsc"`: canonical bundled `typescript/bin/tsc` (deterministic release oracle)
 * - `"auto"`: `ftl-ts` when installed and executable, else canonical `tsc`
 * - `"ftl-ts"`: require `ftl-ts` (throws if unavailable)
 * - absolute path to an executable: use that exact binary (throws if unavailable)
 */
export function resolveTsCompiler({
  requested,
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  execPath = process.execPath,
  tscPath = require.resolve("typescript/bin/tsc"),
} = {}) {
  const raw = (requested ?? env.PI_FABRIC_TSC ?? "tsc").trim();
  const mode = raw === "" ? "tsc" : raw;

  if (mode === "tsc") {
    return { kind: "tsc", command: execPath, argsPrefix: [tscPath] };
  }

  if (mode === "auto") {
    const ftl = findFtlTsExecutable({ env, platform, homeDir });
    if (ftl) return { kind: "ftl-ts", command: ftl, argsPrefix: [] };
    return { kind: "tsc", command: execPath, argsPrefix: [tscPath] };
  }

  if (mode === "ftl-ts") {
    const ftl = findFtlTsExecutable({ env, platform, homeDir });
    if (!ftl) {
      throw new Error(
        "TypeScript compiler 'ftl-ts' was requested, but no executable 'ftl-ts' binary was found on PATH, $FTLC_INSTALL/bin, or ~/.ftlc/bin. Install with `ftlc install ts` or use `--compiler=auto` / `--compiler=tsc`.",
      );
    }
    return { kind: "ftl-ts", command: ftl, argsPrefix: [] };
  }

  if (looksLikePath(mode)) {
    if (!isExecutableFile(mode, platform)) {
      throw new Error(`Requested TypeScript compiler path is not an executable file: ${mode}`);
    }
    return { kind: "ftl-ts", command: mode, argsPrefix: [] };
  }

  throw new Error(
    `Invalid TypeScript compiler selector '${mode}'. Expected 'tsc', 'auto', 'ftl-ts', or an executable path.`,
  );
}
