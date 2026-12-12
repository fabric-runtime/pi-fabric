import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAgentDir } from "../core/agent-dir.js";
import {
  decideDaemonExtensionBridge,
  type VerifiedExtensionBridgeDisposition,
} from "../verified/daemon.js";

export interface ExtensionStaticCapabilities {
  isFabric: boolean;
  hasDurableExport: boolean;
  loadFailed: boolean;
  registersProvider: boolean;
  hasRuntimeHooks: boolean;
  hasCustomTools: boolean;
  hasCustomTuiRenderer: boolean;
}

export interface ClassifiedPiExtension {
  /** Original spec from settings.json or discovered file/dir path. */
  spec: string;
  /** Resolved local file or directory root when present on disk. */
  resolvedPath: string;
  /** Resolved Pi ExtensionAPI entry files (when present). */
  piEntryPaths: string[];
  /** Resolved native pi-durable extension module paths (`pkg.pi.durableExtensions`). */
  durableEntryPaths: string[];
  /** Static capability probe inputs fed into the verified `daemonExtensionBridge` kernel. */
  capabilities: ExtensionStaticCapabilities;
  /** Authoritative compiled disposition from `daemonExtensionBridge`. */
  disposition: VerifiedExtensionBridgeDisposition;
  /** Exact fallback bit from `daemonExtensionBridge`. */
  requiresFallback: boolean;
}

export interface ExtensionClassificationSummary {
  extensions: ClassifiedPiExtension[];
  /** Native `pi-durable` extension entry paths (`pi.durableExtensions`). */
  durableExtensionPaths: string[];
  /** Legacy Pi extension entry paths that share once per shard (provider-only). */
  providerOnlyPaths: string[];
  /** Legacy Pi extension entry paths bridged per active conversation. */
  scopedBridgePaths: string[];
  /** Extensions that require Tier-2 isolated fallback. */
  unsupportedExtensions: ClassifiedPiExtension[];
  /** True when at least one extension requires isolated fallback. */
  requiresFallback: boolean;
}

export interface ClassifyPiExtensionsOptions {
  /** Allow automatic Pi ExtensionAPI bridging (default true). */
  bridgeEnabled?: boolean;
  /** True for interactive TUI sessions; false for headless/child agents (default false). */
  isInteractive?: boolean;
  /** Extra explicit extension paths to classify alongside settings discovery. */
  extraPaths?: readonly string[];
}

const CODE_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs)$/;
const IGNORED_DIRS = new Set(["node_modules", ".git", "tests", "test", "__tests__", "docs", "media", "assets", ".next"]);

const PROVIDER_RE = /\b(?:registerProvider|registerNativeProvider|registerVirtualModel)\s*\(/;
const RUNTIME_HOOK_RE =
  /["'](?:session_start|tool_call|tool_result|tool_execution_update|context|context_with_system|before_agent_start|agent_start|agent_end|agent_before_settle|agent_settled|session_before_compact|session_before_fork|session_before_tree|session_before_switch|session_info_changed|ui_prompt_start|ui_prompt_end|resources_discover|user_bash|input)["']|\bpi\.events\b|\bappendEntry\s*\(|\bappendUsage\s*\(|\bsendMessage\s*\(|\bsendUserMessage\s*\(|\bregisterMarkdownTransformer\s*\(/;
const CUSTOM_TOOL_RE = /\bregisterTool\s*\(/;
const CUSTOM_TUI_RE =
  /\bctx\.ui\.custom\s*\(|\bregisterToolRenderer\s*\(|\bregisterMessageRenderer\s*\(|\bregisterEntryRenderer\s*\(/;

interface CachedScan {
  mtimeMs: number;
  piEntryPaths: string[];
  durableEntryPaths: string[];
  capabilities: ExtensionStaticCapabilities;
}

const scanCache = new Map<string, CachedScan>();

const isFabricSpec = (spec: string, pkgName?: string): boolean => {
  if (pkgName) return pkgName.toLowerCase() === "pi-fabric";
  const normalized = spec.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  return (
    normalized === "pi-fabric" ||
    normalized.endsWith("/pi-fabric") ||
    normalized.endsWith("/pi-fabric/dist/extension-bootstrap.js") ||
    normalized.endsWith("/pi-fabric/dist/index.js") ||
    normalized.endsWith("/pi-fabric/src/extension.ts") ||
    normalized.endsWith("/pi-fabric/src/extension-bootstrap.ts")
  );
};

interface SettingsSpec {
  spec: string;
  baseDir: string;
}

function readSettingsSpecs(settingsPath: string): SettingsSpec[] {
  try {
    const raw = fs.readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as { extensions?: unknown; packages?: unknown };
    const baseDir = path.dirname(settingsPath);
    const out: SettingsSpec[] = [];
    if (Array.isArray(parsed.extensions)) {
      for (const item of parsed.extensions) {
        if (typeof item === "string" && item.trim()) {
          out.push({ spec: item.trim(), baseDir });
        }
      }
    }
    if (Array.isArray(parsed.packages)) {
      for (const item of parsed.packages) {
        if (typeof item === "string" && item.trim()) {
          out.push({ spec: item.trim(), baseDir });
        } else if (item && typeof item === "object" && typeof (item as { source?: unknown }).source === "string") {
          const src = (item as { source: string }).source.trim();
          if (src) out.push({ spec: src, baseDir });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

function discoverDirectoryExtensions(dir: string): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isFile()) {
      if (CODE_EXT_RE.test(entry.name)) out.push(full);
      continue;
    }
    if (entry.isDirectory()) {
      if (
        fs.existsSync(path.join(full, "package.json")) ||
        ["index.ts", "index.js", "index.mjs", "index.cjs"].some((idx) => fs.existsSync(path.join(full, idx)))
      ) {
        out.push(full);
      }
    }
  }
  return out;
}

function resolveSpecPath(spec: string, baseDir: string, agentDir: string): string | undefined {
  if (spec.startsWith("npm:") || spec.startsWith("git:") || spec.startsWith("https://") || spec.startsWith("http://")) {
    // Check Pi's managed npm directory for installed npm packages.
    if (spec.startsWith("npm:")) {
      const pkg = spec.slice(4).replace(/@[^/]+$/, "");
      const candidate = path.join(agentDir, "npm", "node_modules", pkg);
      if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
  }
  const expanded = spec === "~" ? os.homedir() : spec.startsWith("~/") ? path.join(os.homedir(), spec.slice(2)) : spec;
  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
  return resolved;
}

function collectSourceFiles(roots: readonly string[], maxFiles = 64): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (target: string, depth: number): void => {
    if (out.length >= maxFiles || depth > 5 || seen.has(target)) return;
    seen.add(target);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      return;
    }
    if (stat.isFile()) {
      if (CODE_EXT_RE.test(target)) out.push(target);
      return;
    }
    if (!stat.isDirectory()) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
      walk(path.join(target, entry.name), depth + 1);
    }
  };
  for (const r of roots) walk(r, 0);
  return out;
}

function expandEntryFiles(baseDir: string, rawEntries: readonly string[]): string[] {
  const resolved: string[] = [];
  for (const entry of rawEntries) {
    const target = path.resolve(baseDir, entry);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      continue;
    }
    if (stat.isFile()) {
      resolved.push(target);
    } else if (stat.isDirectory()) {
      const idx = ["index.ts", "index.js", "index.mjs", "index.cjs"]
        .map((n) => path.join(target, n))
        .find((p) => fs.existsSync(p));
      if (idx) {
        resolved.push(idx);
      } else {
        for (const f of discoverDirectoryExtensions(target)) resolved.push(f);
      }
    }
  }
  return resolved;
}

function scanExtensionTarget(spec: string, resolvedPath: string | undefined): CachedScan {
  if (isFabricSpec(spec)) {
    return {
      mtimeMs: 0,
      piEntryPaths: [],
      durableEntryPaths: [],
      capabilities: {
        isFabric: true,
        hasDurableExport: true,
        loadFailed: false,
        registersProvider: false,
        hasRuntimeHooks: false,
        hasCustomTools: false,
        hasCustomTuiRenderer: false,
      },
    };
  }
  if (!resolvedPath) {
    return {
      mtimeMs: 0,
      piEntryPaths: [],
      durableEntryPaths: [],
      capabilities: {
        isFabric: false,
        hasDurableExport: false,
        loadFailed: true,
        registersProvider: false,
        hasRuntimeHooks: false,
        hasCustomTools: false,
        hasCustomTuiRenderer: false,
      },
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    return {
      mtimeMs: 0,
      piEntryPaths: [],
      durableEntryPaths: [],
      capabilities: {
        isFabric: false,
        hasDurableExport: false,
        loadFailed: true,
        registersProvider: false,
        hasRuntimeHooks: false,
        hasCustomTools: false,
        hasCustomTuiRenderer: false,
      },
    };
  }

  const pkgPath = stat.isDirectory() ? path.join(resolvedPath, "package.json") : undefined;
  let mtimeMs = stat.mtimeMs;
  if (pkgPath) {
    try {
      mtimeMs = Math.max(mtimeMs, fs.statSync(pkgPath).mtimeMs);
    } catch {
      // No package.json in directory.
    }
  }

  const cached = scanCache.get(resolvedPath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached;
  }

  let pkg: { name?: string; pi?: { extensions?: string[]; durableExtensions?: string[] } } | undefined;
  if (pkgPath && fs.existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as typeof pkg;
    } catch {
      return {
        mtimeMs,
        piEntryPaths: [],
        durableEntryPaths: [],
        capabilities: {
          isFabric: false,
          hasDurableExport: false,
          loadFailed: true,
          registersProvider: false,
          hasRuntimeHooks: false,
          hasCustomTools: false,
          hasCustomTuiRenderer: false,
        },
      };
    }
  }

  if (isFabricSpec(resolvedPath, pkg?.name)) {
    const result: CachedScan = {
      mtimeMs,
      piEntryPaths: [],
      durableEntryPaths: [],
      capabilities: {
        isFabric: true,
        hasDurableExport: true,
        loadFailed: false,
        registersProvider: false,
        hasRuntimeHooks: false,
        hasCustomTools: false,
        hasCustomTuiRenderer: false,
      },
    };
    scanCache.set(resolvedPath, result);
    return result;
  }

  const durableRaw = Array.isArray(pkg?.pi?.durableExtensions)
    ? pkg.pi.durableExtensions.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const durableEntryPaths = stat.isDirectory() ? expandEntryFiles(resolvedPath, durableRaw) : [];

  let piEntryPaths: string[] = [];
  if (stat.isFile()) {
    piEntryPaths = [resolvedPath];
  } else if (Array.isArray(pkg?.pi?.extensions)) {
    piEntryPaths = expandEntryFiles(
      resolvedPath,
      pkg.pi.extensions.filter((x): x is string => typeof x === "string" && x.trim().length > 0),
    );
  } else {
    const idx = ["index.ts", "index.js", "index.mjs", "index.cjs"]
      .map((n) => path.join(resolvedPath, n))
      .find((p) => fs.existsSync(p));
    if (idx) piEntryPaths = [idx];
  }

  const scanRoots: string[] = [...piEntryPaths];
  if (stat.isDirectory()) {
    const srcDir = path.join(resolvedPath, "src");
    const extDir = path.join(resolvedPath, "extensions");
    if (fs.existsSync(srcDir)) scanRoots.push(srcDir);
    if (fs.existsSync(extDir)) scanRoots.push(extDir);
    if (scanRoots.length === 0) scanRoots.push(resolvedPath);
  }
  const files = collectSourceFiles(scanRoots, 64);

  let registersProvider = false;
  let hasRuntimeHooks = false;
  let hasCustomTools = false;
  let hasCustomTuiRenderer = false;
  let readAny = false;

  for (const file of files) {
    let text: string;
    try {
      const fstat = fs.statSync(file);
      if (fstat.size > 512 * 1024) continue;
      text = fs.readFileSync(file, "utf8");
      readAny = true;
    } catch {
      continue;
    }
    if (!registersProvider && PROVIDER_RE.test(text)) registersProvider = true;
    if (!hasRuntimeHooks && RUNTIME_HOOK_RE.test(text)) hasRuntimeHooks = true;
    if (!hasCustomTools && CUSTOM_TOOL_RE.test(text)) hasCustomTools = true;
    if (!hasCustomTuiRenderer && CUSTOM_TUI_RE.test(text)) hasCustomTuiRenderer = true;
    if (registersProvider && hasRuntimeHooks && hasCustomTools && hasCustomTuiRenderer) break;
  }

  const loadFailed =
    durableRaw.length > 0
      ? durableEntryPaths.length === 0
      : piEntryPaths.length === 0 && !readAny;

  const result: CachedScan = {
    mtimeMs,
    piEntryPaths,
    durableEntryPaths,
    capabilities: {
      isFabric: false,
      hasDurableExport: durableEntryPaths.length > 0,
      loadFailed,
      registersProvider,
      hasRuntimeHooks,
      hasCustomTools,
      hasCustomTuiRenderer,
    },
  };
  scanCache.set(resolvedPath, result);
  return result;
}

/**
 * Discover configured Pi extensions & packages (user + project) and classify
 * each through the formally verified `daemonExtensionBridge` policy kernel.
 */
export function discoverAndClassifyPiExtensions(
  cwd: string,
  agentDir = resolveAgentDir(),
  options: ClassifyPiExtensionsOptions = {},
): ExtensionClassificationSummary {
  const bridgeEnabled = options.bridgeEnabled ?? true;
  const isInteractive = options.isInteractive ?? false;

  const specs: Array<{ spec: string; resolvedPath?: string }> = [];
  const seenKeys = new Set<string>();
  const addTarget = (spec: string, resolvedPath?: string): void => {
    const key = resolvedPath ?? `spec:${spec}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    specs.push({ spec, ...(resolvedPath ? { resolvedPath } : {}) });
  };

  for (const settingsPath of [
    path.join(agentDir, "settings.json"),
    path.join(cwd, ".pi", "settings.json"),
  ]) {
    for (const item of readSettingsSpecs(settingsPath)) {
      addTarget(item.spec, resolveSpecPath(item.spec, item.baseDir, agentDir));
    }
  }
  for (const extDir of [
    path.join(agentDir, "extensions"),
    path.join(cwd, ".pi", "extensions"),
  ]) {
    for (const found of discoverDirectoryExtensions(extDir)) {
      addTarget(found, found);
    }
  }
  for (const extra of options.extraPaths ?? []) {
    if (!extra.trim()) continue;
    const resolved = path.isAbsolute(extra) ? extra : path.resolve(cwd, extra);
    addTarget(extra, resolved);
  }

  const extensions: ClassifiedPiExtension[] = [];
  const durableExtensionPaths: string[] = [];
  const providerOnlyPaths: string[] = [];
  const scopedBridgePaths: string[] = [];
  const unsupportedExtensions: ClassifiedPiExtension[] = [];

  for (const item of specs) {
    const scanned = scanExtensionTarget(item.spec, item.resolvedPath);
    const decision = decideDaemonExtensionBridge({
      isFabric: scanned.capabilities.isFabric,
      hasDurableExport: scanned.capabilities.hasDurableExport,
      loadFailed: scanned.capabilities.loadFailed,
      bridgeEnabled,
      isInteractive,
      registersProvider: scanned.capabilities.registersProvider,
      hasRuntimeHooks: scanned.capabilities.hasRuntimeHooks,
      hasCustomTools: scanned.capabilities.hasCustomTools,
      hasCustomTuiRenderer: scanned.capabilities.hasCustomTuiRenderer,
    });

    const classified: ClassifiedPiExtension = {
      spec: item.spec,
      resolvedPath: item.resolvedPath ?? item.spec,
      piEntryPaths: scanned.piEntryPaths,
      durableEntryPaths: scanned.durableEntryPaths,
      capabilities: scanned.capabilities,
      disposition: decision.disposition,
      requiresFallback: decision.requiresFallback,
    };
    extensions.push(classified);

    if (decision.disposition === "NativeDurable" && !scanned.capabilities.isFabric) {
      durableExtensionPaths.push(...scanned.durableEntryPaths);
    } else if (decision.disposition === "BridgeProviderOnly") {
      providerOnlyPaths.push(...scanned.piEntryPaths);
    } else if (decision.disposition === "BridgeScoped") {
      scopedBridgePaths.push(...scanned.piEntryPaths);
    } else if (decision.requiresFallback) {
      unsupportedExtensions.push(classified);
    }
  }

  return {
    extensions,
    durableExtensionPaths,
    providerOnlyPaths,
    scopedBridgePaths,
    unsupportedExtensions,
    requiresFallback: unsupportedExtensions.length > 0,
  };
}

/** Clear cached static classification entries (used by tests). */
export function clearExtensionClassifierCache(): void {
  scanCache.clear();
}
