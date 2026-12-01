import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installWorkerSdkHooks } from "../durable/sdk-hooks.js";

const HOST_RUNNERS_SYMBOL = Symbol.for("pi-fabric.host-extension-runners.v1");

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function isPiFabricSpec(raw: string, baseDir: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:npm:)?pi-fabric(?:@|$)/i.test(trimmed)) return true;
  if (trimmed.startsWith("npm:") || trimmed.startsWith("git:") || /^https?:\/\//i.test(trimmed)) {
    return /\/pi-fabric(?:\.git)?(?:[#@]|$)/i.test(trimmed);
  }
  const resolved = path.resolve(baseDir, expandHome(trimmed));
  try {
    const stat = fs.statSync(resolved);
    const pkgPath = stat.isDirectory() ? path.join(resolved, "package.json") : path.join(path.dirname(resolved), "..", "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: string };
      if (pkg.name === "pi-fabric") return true;
    }
  } catch {
    // Ignore unreadable candidate paths; Pi's own resource loader reports diagnostics.
  }
  return false;
}

function settingsDeclaresPiFabric(settingsPath: string): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
      packages?: Array<string | { source?: string }>;
      extensions?: string[];
    };
    const baseDir = path.dirname(settingsPath);
    for (const pkg of raw.packages ?? []) {
      const source = typeof pkg === "string" ? pkg : pkg?.source;
      if (typeof source === "string" && isPiFabricSpec(source, baseDir)) return true;
    }
    for (const ext of raw.extensions ?? []) {
      if (typeof ext === "string" && isPiFabricSpec(ext, baseDir)) return true;
    }
  } catch {
    // Missing or unreadable settings file.
  }
  return false;
}

function resolveSelfExtensionPath(): string {
  const jsPath = fileURLToPath(new URL("../extension-bootstrap.js", import.meta.url));
  if (fs.existsSync(jsPath)) return jsPath;
  const tsPath = fileURLToPath(new URL("../extension-bootstrap.ts", import.meta.url));
  return tsPath;
}

function extractInteractiveArgs(rawArgv: string[]): {
  piArgv: string[];
  cwdOverride?: string;
  agentDirOverride?: string;
  noExtensions: boolean;
  explicitFabricExtension: boolean;
} {
  const piArgv: string[] = [];
  let cwdOverride: string | undefined;
  let agentDirOverride: string | undefined;
  let noExtensions = false;
  let explicitFabricExtension = false;

  for (let i = 0; i < rawArgv.length; i++) {
    const arg = rawArgv[i]!;
    if (arg === "--compat-pi") continue;
    if (arg === "--cwd") {
      const next = rawArgv[++i];
      if (next) cwdOverride = path.resolve(next);
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      const value = arg.slice("--cwd=".length);
      if (value) cwdOverride = path.resolve(value);
      continue;
    }
    if (arg === "-ne" || arg === "--no-extensions") {
      noExtensions = true;
      piArgv.push(arg);
      continue;
    }
    if (arg === "--agent-dir" && rawArgv[i + 1]) {
      agentDirOverride = path.resolve(rawArgv[i + 1]!);
      piArgv.push(arg, rawArgv[++i]!);
      continue;
    }
    if (arg.startsWith("--agent-dir=")) {
      agentDirOverride = path.resolve(arg.slice("--agent-dir=".length));
      piArgv.push(arg);
      continue;
    }
    if ((arg === "-e" || arg === "--extension") && rawArgv[i + 1]) {
      const value = rawArgv[i + 1]!;
      if (isPiFabricSpec(value, process.cwd())) explicitFabricExtension = true;
      piArgv.push(arg, rawArgv[++i]!);
      continue;
    }
    if (arg.startsWith("--extension=")) {
      const value = arg.slice("--extension=".length);
      if (isPiFabricSpec(value, process.cwd())) explicitFabricExtension = true;
      piArgv.push(arg);
      continue;
    }
    piArgv.push(arg);
  }

  return {
    piArgv,
    ...(cwdOverride ? { cwdOverride } : {}),
    ...(agentDirOverride ? { agentDirOverride } : {}),
    noExtensions,
    explicitFabricExtension,
  };
}

/**
 * Launch Pi's native `InteractiveMode` CLI (`@earendil-works/pi-coding-agent` `main`)
 * with `pi-fabric` loaded natively so the interactive UI, thinking traces,
 * editor overlays, `/fabric` dashboard, `/hide-models`, and all user extensions
 * are 100% identical to `pi`, while spawned agents and persistent actors route
 * through Tier 1 (the shared sharded `pi-durable` daemon).
 */
export async function runInteractivePiCli(rawArgv: string[]): Promise<number> {
  installWorkerSdkHooks(import.meta.url);

  const { piArgv, cwdOverride, agentDirOverride, noExtensions, explicitFabricExtension } = extractInteractiveArgs(rawArgv);
  if (cwdOverride) process.chdir(cwdOverride);

  const [{ ExtensionRunner, getAgentDir, main }] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
  ]);

  // Advertise the pinned worker SDK's ExtensionRunner so Fabric's tool-capture
  // interceptor recognizes it across module realms.
  const holder = globalThis as typeof globalThis & { [HOST_RUNNERS_SYMBOL]?: Set<unknown> };
  (holder[HOST_RUNNERS_SYMBOL] ??= new Set()).add(ExtensionRunner);

  const effectiveAgentDir =
    agentDirOverride ??
    (process.env.PI_FABRIC_AGENT_DIR?.trim() ? path.resolve(expandHome(process.env.PI_FABRIC_AGENT_DIR.trim())) : undefined) ??
    getAgentDir();

  const finalArgv = [...piArgv];
  if (!agentDirOverride && process.env.PI_FABRIC_AGENT_DIR?.trim() && !process.env.PI_CODING_AGENT_DIR?.trim()) {
    finalArgv.unshift("--agent-dir", effectiveAgentDir);
  }

  // Ensure pi-fabric's extension is loaded in standalone `npx pi-fabric` installs
  // without duplicating it when already declared in user or project settings.
  const alreadyConfigured =
    explicitFabricExtension ||
    settingsDeclaresPiFabric(path.join(effectiveAgentDir, "settings.json")) ||
    settingsDeclaresPiFabric(path.join(process.cwd(), ".pi", "settings.json"));
  if (!noExtensions && !alreadyConfigured) {
    finalArgv.unshift("-e", resolveSelfExtensionPath());
  }

  await main(finalArgv);
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

/** Backwards-compatible alias kept for callers importing `runCompatPiCli`. */
export const runCompatPiCli = runInteractivePiCli;
