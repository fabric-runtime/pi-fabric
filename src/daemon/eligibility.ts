import fs from "node:fs";
import path from "node:path";
import { resolveAgentDir } from "../core/agent-dir.js";
import { DAEMON_ENV_SHARED, resolveDaemonPaths } from "./protocol.js";
import { readLiveDaemonOwner } from "./client.js";

export type FabricSharedDaemonMode = "auto" | "always" | "off";

export interface SharedDaemonEligibilityInput {
  mode: FabricSharedDaemonMode;
  autoStart: boolean;
  runner: string;
  transport: string;
  extensions: boolean;
  cwd: string;
  hasLaunchWrapper: boolean;
  hasCustomWorkerPath: boolean;
  durableWorkerRecovery: boolean;
  durableWorkerSession: boolean;
  hasChildSkills: boolean;
  hasSessionPins: boolean;
  agentDir?: string;
}

const isFabricExtensionSpec = (entry: unknown): boolean => {
  if (typeof entry !== "string") return false;
  const normalized = entry.replaceAll("\\", "/").toLowerCase();
  return normalized.includes("pi-fabric");
};

const readConfiguredExtensions = (settingsPath: string): string[] => {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { extensions?: unknown; packages?: unknown };
    const out: string[] = [];
    if (Array.isArray(parsed.extensions)) {
      for (const item of parsed.extensions) {
        if (typeof item === "string" && item.trim()) out.push(item.trim());
      }
    }
    if (Array.isArray(parsed.packages)) {
      for (const item of parsed.packages) {
        if (typeof item === "string" && item.trim()) out.push(item.trim());
        else if (item && typeof item === "object" && typeof (item as { source?: unknown }).source === "string") {
          out.push((item as { source: string }).source.trim());
        }
      }
    }
    return out;
  } catch {
    return [];
  }
};

/** Detect whether Pi settings declare non-Fabric third-party Pi ExtensionAPI extensions. */
export function hasThirdPartyPiExtensions(cwd: string, agentDir = resolveAgentDir()): boolean {
  const settingsPaths = [
    path.join(agentDir, "settings.json"),
    path.join(cwd, ".pi", "settings.json"),
  ];
  for (const file of settingsPaths) {
    const specs = readConfiguredExtensions(file);
    if (specs.some((spec) => !isFabricExtensionSpec(spec))) {
      return true;
    }
  }
  const projectExtDir = path.join(cwd, ".pi", "extensions");
  try {
    const entries = fs.readdirSync(projectExtDir);
    if (entries.some((name) => /\.(?:ts|js|mjs|cjs)$/.test(name))) return true;
  } catch {
    // No project extensions directory.
  }
  return false;
}

export function effectiveSharedDaemonMode(configured: FabricSharedDaemonMode): FabricSharedDaemonMode {
  const env = process.env[DAEMON_ENV_SHARED]?.trim().toLowerCase();
  if (env === "0" || env === "false" || env === "off") return "off";
  if (env === "1" || env === "true" || env === "always") return "always";
  if (env === "auto") return "auto";
  return configured;
}

/**
 * Decide whether a `pi-durable` participant launch should use the shared
 * sharded `pi-durable` daemon (Tier 1) or fall back to an isolated per-agent
 * worker process (Tier 2).
 */
export function shouldUseSharedDaemon(input: SharedDaemonEligibilityInput): boolean {
  const mode = effectiveSharedDaemonMode(input.mode);
  if (mode === "off") return false;
  if (input.runner !== "pi-durable") return false;
  if (input.transport !== "process" && input.transport !== "auto") return false;
  if (input.hasLaunchWrapper) return false;
  if (input.hasCustomWorkerPath) return false;

  if (mode === "always") return true;

  // Auto mode: fail safely to Tier 2 when legacy Pi-worker-only options or
  // third-party Pi ExtensionAPI extensions are present.
  if (input.durableWorkerRecovery || input.durableWorkerSession) return false;
  if (input.hasChildSkills || input.hasSessionPins) return false;
  if (input.extensions && hasThirdPartyPiExtensions(input.cwd, input.agentDir)) return false;

  if (input.autoStart) return true;
  // Without autoStart, only join if a live shared daemon is already up.
  const paths = resolveDaemonPaths({ ...(input.agentDir ? { agentDir: input.agentDir } : {}) });
  return readLiveDaemonOwner(paths) !== undefined;
}
