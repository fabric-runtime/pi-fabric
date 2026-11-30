import fs from "node:fs";
import path from "node:path";
import { resolveAgentDir } from "../core/agent-dir.js";
import {
  decideSharedDaemonEligibility,
  type VerifiedDaemonEnvOverride,
} from "../verified/daemon.js";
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
  /** True when an external runner adapter (e.g. via `registerAgentRunner`) owns this runner. */
  hasExternalRunner?: boolean;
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

const readEnvOverride = (): VerifiedDaemonEnvOverride => {
  const env = process.env[DAEMON_ENV_SHARED]?.trim().toLowerCase();
  if (env === "0" || env === "false" || env === "off") return "off";
  if (env === "1" || env === "true" || env === "always") return "always";
  if (env === "auto") return "auto";
  return "none";
};

export function effectiveSharedDaemonMode(configured: FabricSharedDaemonMode): FabricSharedDaemonMode {
  return decideSharedDaemonEligibility({
    configuredMode: configured,
    envOverride: readEnvOverride(),
    runnerIsDurable: false,
    transportEligible: false,
    hasLaunchWrapper: false,
    hasCustomWorkerPath: false,
    hasExternalRunner: false,
    durableWorkerRecovery: false,
    durableWorkerSession: false,
    hasChildSkills: false,
    hasSessionPins: false,
    extensionsEnabled: false,
    hasThirdPartyExtensions: false,
    autoStart: false,
    liveOwnerPresent: false,
  }).effectiveMode;
}

/**
 * Decide whether a `pi-durable` participant launch should use the shared
 * sharded `pi-durable` daemon (Tier 1) or fall back to an isolated per-agent
 * worker process (Tier 2). Delegates directly to the compiled gdp-wired
 * `daemonEligibility` kernel.
 */
export function shouldUseSharedDaemon(input: SharedDaemonEligibilityInput): boolean {
  const envOverride = readEnvOverride();
  const effective = effectiveSharedDaemonMode(input.mode);
  // Avoid disk scans unless auto mode actually needs third-party/owner probes.
  const hasThirdParty =
    effective === "auto" && input.extensions
      ? hasThirdPartyPiExtensions(input.cwd, input.agentDir)
      : false;
  const liveOwnerPresent =
    effective === "auto" && !input.autoStart
      ? readLiveDaemonOwner(resolveDaemonPaths({ ...(input.agentDir ? { agentDir: input.agentDir } : {}) })) !== undefined
      : false;

  return decideSharedDaemonEligibility({
    configuredMode: input.mode,
    envOverride,
    runnerIsDurable: input.runner === "pi-durable",
    transportEligible: input.transport === "process" || input.transport === "auto",
    hasLaunchWrapper: input.hasLaunchWrapper,
    hasCustomWorkerPath: input.hasCustomWorkerPath,
    hasExternalRunner: input.hasExternalRunner === true,
    durableWorkerRecovery: input.durableWorkerRecovery,
    durableWorkerSession: input.durableWorkerSession,
    hasChildSkills: input.hasChildSkills,
    hasSessionPins: input.hasSessionPins,
    extensionsEnabled: input.extensions,
    hasThirdPartyExtensions: hasThirdParty,
    autoStart: input.autoStart,
    liveOwnerPresent,
  }).useSharedDaemon;
}
