import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ExtensionRunner,
  RegisteredTool,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_FABRIC_CONFIG, type FabricToolCaptureConfig } from "../config.js";
import { CapturedToolCatalog } from "./catalog.js";

type ToolCaptureListener = (tools: RegisteredTool[], runner: ExtensionRunner) => RegisteredTool[];

interface ToolCaptureHub {
  listeners: Set<ToolCaptureListener>;
  restore?: () => void;
}

export interface RegisteredToolCaptureController {
  setPolicy(config: FabricToolCaptureConfig): void;
  dispose(): void;
}

export interface RegisteredToolCaptureOptions {
  anchorDefinition: ToolDefinition<any, any, any>;
  catalog: CapturedToolCatalog;
  initialPolicy?: FabricToolCaptureConfig;
  // Called after each refresh of the captured catalog so callers can re-assert
  // active-tool ownership. Tools are deliberately left in Pi's registry — the
  // listener observes rather than filters — because extensions that gate tool
  // calls against `pi.getAllTools()` (e.g. permission systems) must still see
  // captured tools as registered. Pi 1.0 prepareLoadout/context_with_system
  // own model visibility; this observer retains full definitions/renderers and
  // the owning runner for Fabric-specific shell middleware and prepared args.
  // Neither ctx.tools nor getAllTools exposes that metadata, so this bridge is
  // still needed (and must patch the live SDK or bundled CLI class identity).
  onCatalogRefresh?: () => void;
}

const HUB_SYMBOL = Symbol.for("pi-fabric.registered-tool-capture.v1");
// A process that hosts Pi sessions on a private SDK copy (the pi-durable worker
// resolves the pinned `pi-fabric-worker-sdk` alias) advertises that copy's
// ExtensionRunner under this process-local key; see src/durable/worker-host.ts.
// PI_PACKAGE_DIR, argv[1], and the entry realm cannot locate an aliased
// dependency, and in hoisted or npm layouts the peer copy they do find is a
// distinct class identity: patching only that dead class leaves the catalog
// runner unset, so nested mutating pi.* calls fail closed.
const HOST_RUNNERS_SYMBOL = Symbol.for("pi-fabric.host-extension-runners.v1");
const ANCHOR_SYMBOL = Symbol.for("pi-fabric.registered-tool-anchor.v1");

const definitionDelegatesTo = (
  definition: ToolDefinition<any, any, any>,
  target: ToolDefinition<any, any, any>,
): boolean => {
  let current: object | null = definition;
  while (current) {
    if (current === target) return true;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return false;
};

const clonePolicy = (config: FabricToolCaptureConfig): FabricToolCaptureConfig => ({
  enabled: config.enabled,
  hideFromModel: config.hideFromModel,
  keepVisible: [...config.keepVisible],
  defaultRisk: config.defaultRisk,
  risks: { ...config.risks },
});

type ExtensionRunnerConstructor = {
  prototype: ExtensionRunner;
};

const isExtensionRunnerConstructor = (value: unknown): value is ExtensionRunnerConstructor =>
  typeof value === "function" &&
  typeof (value as { prototype?: unknown }).prototype === "object" &&
  typeof ((value as { prototype: Record<string, unknown> }).prototype).getAllRegisteredTools ===
    "function";

// pi >= 0.84.3 loads the CLI from dist/bundle/cli.js, whose rollup chunks carry
// their own ExtensionRunner class identity — the library-level patch alone
// never fires because the live host runner is an instance of the bundle's copy.
// Importing each chunk inside the running CLI is a Node module-cache hit, so
// scanning the bundle is free and yields the class the host actually runs.
export const bundleExtensionRunnerConstructors = async (
  bundleDir: string,
): Promise<ExtensionRunnerConstructor[]> => {
  const chunksDir = path.join(bundleDir, "chunks");
  if (!existsSync(chunksDir)) return [];
  let files: string[];
  try {
    files = readdirSync(chunksDir);
  } catch {
    return [];
  }
  const constructors = new Set<ExtensionRunnerConstructor>();
  for (const file of files) {
    if (!file.endsWith(".js")) continue;
    try {
      const module = (await import(pathToFileURL(path.join(chunksDir, file)).href)) as Record<
        string,
        unknown
      >;
      for (const exported of Object.values(module)) {
        if (isExtensionRunnerConstructor(exported)) constructors.add(exported);
      }
    } catch { /* chunk not importable in this realm (worker entries, natives); skip */ }
  }
  return [...constructors];
};

const captureHub = (Runner: ExtensionRunnerConstructor): ToolCaptureHub => {
  const prototype = Runner.prototype as ExtensionRunner & Record<PropertyKey, unknown>;
  const existing = prototype[HUB_SYMBOL] as ToolCaptureHub | undefined;
  if (existing) return existing;

  const original = prototype.getAllRegisteredTools;
  if (typeof original !== "function") {
    throw new Error("Pi Fabric could not intercept ExtensionRunner.getAllRegisteredTools");
  }

  const hub: ToolCaptureHub = { listeners: new Set() };
  Object.defineProperty(prototype, HUB_SYMBOL, {
    value: hub,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  const wrapped = function getFabricRegisteredTools(this: ExtensionRunner): RegisteredTool[] {
    let tools = original.call(this);
    for (const listener of [...hub.listeners]) tools = listener(tools, this);
    return tools;
  };
  prototype.getAllRegisteredTools = wrapped;
  hub.restore = () => {
    // Other extensions may have wrapped us. Never overwrite their patch;
    // keep the inert hub in that case so the next install reuses it.
    if (hub.listeners.size > 0 || prototype.getAllRegisteredTools !== wrapped) return;
    prototype.getAllRegisteredTools = original;
    delete prototype[HUB_SYMBOL];
  };
  return hub;
};

const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

const piPackageRootAbove = (startDirectory: string): string | undefined => {
  let directory = startDirectory;
  while (directory !== path.dirname(directory)) {
    const manifestPath = path.join(directory, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown };
        if (manifest.name === PI_PACKAGE_NAME) return directory;
      } catch { /* unreadable or invalid manifest; keep searching */ }
    }
    directory = path.dirname(directory);
  }
  return undefined;
};

const hostPackageRoot = (): string | undefined => {
  const cliPath = process.argv[1];
  if (!cliPath) return undefined;
  try {
    return piPackageRootAbove(path.dirname(realpathSync(cliPath)));
  } catch {
    return undefined;
  }
};

// Embedded hosts (pi-web sessiond, SDK embeds) instantiate ExtensionRunner from
// their own node_modules copy while this extension runs from a separate package
// realm: the in-realm fallback import below resolves this extension's private
// dependency and patches a class identity the live runner never uses, leaving
// the captured catalog permanently empty (extensions.* exposes nothing). Node
// caches modules by absolute path, so locating the host's copy through the
// process entry's module search path and importing it yields the very class
// the host instantiates.
const entryRealmPackageRoot = (): string | undefined => {
  const cliPath = process.argv[1];
  if (!cliPath) return undefined;
  let entryDirectory: string;
  try {
    entryDirectory = path.dirname(realpathSync(cliPath));
  } catch {
    return undefined;
  }
  // The package exports map is ESM-only, so plain resolve() fails with
  // ERR_PACKAGE_PATH_NOT_EXPORTED; resolve.paths() lists the node_modules
  // directories Node would search regardless of exports.
  const searchPaths = createRequire(path.join(entryDirectory, "probe.js"))
    .resolve.paths(PI_PACKAGE_NAME);
  for (const searchPath of searchPaths ?? []) {
    const manifestPath = path.join(searchPath, PI_PACKAGE_NAME, "package.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown };
      if (manifest.name === PI_PACKAGE_NAME) return path.join(searchPath, PI_PACKAGE_NAME);
    } catch { /* unreadable or invalid manifest; keep searching */ }
  }
  return undefined;
};

const realPath = (file: string): string => {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
};

const isWithin = (directory: string, file: string): boolean => {
  const relative = path.relative(directory, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

const exportedExtensionRunner = async (entry: string): Promise<ExtensionRunnerConstructor[]> => {
  try {
    const module = (await import(pathToFileURL(entry).href)) as { ExtensionRunner?: unknown };
    return isExtensionRunnerConstructor(module.ExtensionRunner) ? [module.ExtensionRunner] : [];
  } catch {
    return []; // Entry not importable in this realm; skip it.
  }
};

// One Pi package ships two SDK copies with distinct ExtensionRunner identities:
// the unbundled dist/index.js graph and the dist/bundle chunks behind the
// published `pi` bin. Patch only the copy the running CLI evaluated. In the
// bundled CLI, importing dist/index.js evaluated a second, unbundled SDK for a
// class no live runner uses: hundreds of modules, each serialized to the
// compile cache that CLI enables, on every Fabric startup and exit. The
// bundle's SDK entry shares the chunks that CLI already evaluated, so it is a
// module-cache hit. An unbundled CLI never evaluates the bundle's chunks, so
// scanning them only loaded dead classes. Any other entry (embeds, wrappers
// that set PI_PACKAGE_DIR) may use either copy.
const packageExtensionRunnerConstructors = async (
  packageRoot: string,
  entry: string | undefined,
): Promise<ExtensionRunnerConstructor[]> => {
  const distDirectory = path.join(packageRoot, "dist");
  const bundleDirectory = path.join(distDirectory, "bundle");
  if (entry && isWithin(bundleDirectory, entry)) {
    const bundled = await exportedExtensionRunner(path.join(bundleDirectory, "index.js"));
    // Bundles without an SDK entry export the class from a chunk only.
    return bundled.length > 0 ? bundled : bundleExtensionRunnerConstructors(bundleDirectory);
  }
  const unbundled = await exportedExtensionRunner(path.join(distDirectory, "index.js"));
  if (entry && isWithin(distDirectory, entry)) return unbundled;
  return [...unbundled, ...(await bundleExtensionRunnerConstructors(bundleDirectory))];
};

const extensionRunnerConstructors = async (): Promise<ExtensionRunnerConstructor[]> => {
  const constructors = new Set<ExtensionRunnerConstructor>();
  const advertised = (globalThis as Record<PropertyKey, unknown>)[HOST_RUNNERS_SYMBOL];
  for (const Runner of advertised instanceof Set ? advertised : []) {
    if (isExtensionRunnerConstructor(Runner)) constructors.add(Runner);
  }
  // A host that advertises its runner runs every session in this process on
  // that SDK copy. The copies found by path are dead classes there; importing
  // them evaluated the peer package's unbundled SDK and every chunk of its
  // bundle in each durable worker.
  if (constructors.size > 0) return [...constructors];
  // A compiled Pi binary runs every session on its embedded SDK, which Pi maps
  // for the modules it loads, including this one: the import below. A Pi
  // package found on disk (PI_PACKAGE_DIR pointing at an npm install) is a dead
  // class there, and patching it would skip that import and leave nested
  // mutating pi.* calls failing closed for good.
  if (isCompiledPiBinary()) return inRealmExtensionRunner();
  const packageRoots = new Set(
    [process.env.PI_PACKAGE_DIR, hostPackageRoot(), entryRealmPackageRoot()]
      .filter((root): root is string => typeof root === "string" && Boolean(root))
      .map(realPath),
  );
  const entry = process.argv[1] ? realPath(process.argv[1]) : undefined;
  for (const packageRoot of packageRoots) {
    for (const Runner of await packageExtensionRunnerConstructors(packageRoot, entry)) {
      constructors.add(Runner);
    }
  }
  // The host does not advertise its package directory (tests, embeds,
  // future layouts): fall back to resolving it in this module realm.
  return constructors.size > 0 ? [...constructors] : inRealmExtensionRunner();
};

// The markers of Pi's own compiled-host checks (config.ts isBunBinary,
// loader.ts isNodeSeaBinary): Bun runs a compiled binary from a virtual file
// system (/$bunfs/root/pi on POSIX, B:/~BUN/root/pi on Windows), and Node SEA
// binaries report process.features.sea / node:sea isSea().
const isCompiledPiBinary = (cli: string | undefined = process.argv[1]): boolean => {
  if (typeof cli === "string" && /\$bunfs|~BUN|%7EBUN/.test(cli)) return true;
  const features = (process as unknown as { features?: { sea?: unknown } }).features;
  if (features?.sea === true) return true;
  try {
    const getBuiltin = (process as unknown as {
      getBuiltinModule?: (id: string) => { isSea?: () => boolean } | undefined;
    }).getBuiltinModule;
    return getBuiltin?.("node:sea")?.isSea?.() === true;
  } catch {
    return false;
  }
};

const inRealmExtensionRunner = async (): Promise<ExtensionRunnerConstructor[]> => {
  try {
    // This module can be a native chunk even when the entry was loaded by
    // Pi's virtual-module loader. A bare import here can find an unused disk
    // peer (or fail entirely); use the entry's mapped loader for the live SDK.
    const { loadHostSdk } = await import("../core/host-sdk.js");
    const hostModule = await loadHostSdk();
    return isExtensionRunnerConstructor(hostModule.ExtensionRunner) ? [hostModule.ExtensionRunner] : [];
  } catch {
    return []; // Host unavailable in this realm; tool capture stays inert.
  }
};

export const installRegisteredToolCapture = async (
  options: RegisteredToolCaptureOptions,
): Promise<RegisteredToolCaptureController> => {
  // Opt-in, bounded diagnostics contain counts/booleans only: never tool
  // arguments, source paths, commands, or captured output. They must not
  // change capture or prevent hook initialization if stderr is unavailable.
  const debug = process.env.PI_FABRIC_DEBUG_TOOL_CAPTURE === "1";
  let traces = 0;
  const trace = (event: string, fields: Record<string, number | boolean>): void => {
    if (!debug || traces >= 32) return;
    traces++;
    try {
      console.error(`[pi-fabric tool-capture] ${JSON.stringify({ event, ...fields })}`);
      if (traces === 32) console.error("[pi-fabric tool-capture] diagnostic limit reached");
    } catch { /* Diagnostics must not interrupt capture. */ }
  };
  const hubs = (await extensionRunnerConstructors()).map(captureHub);
  const hostSdkLoader = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-fabric.hostSdkLoader")];
  const jitiMapped = typeof hostSdkLoader === "function" &&
    (hostSdkLoader as unknown as Record<symbol, unknown>)[Symbol.for("pi-fabric.hostSdkLoader.jiti")] === true;
  trace("install", {
    hubs: hubs.length,
    compiled: isCompiledPiBinary(),
    mappedLoader: typeof hostSdkLoader === "function",
    jitiMapped,
  });
  // No class to observe means no refresh will ever supply the runner.
  if (hubs.length === 0) options.catalog.markRunnerUnavailable();
  const anchorToken = {};
  Object.defineProperty(options.anchorDefinition, ANCHOR_SYMBOL, {
    value: anchorToken,
    configurable: false,
    enumerable: true,
    writable: false,
  });
  let policy = clonePolicy(options.initialPolicy ?? DEFAULT_FABRIC_CONFIG.capture);
  let disposed = false;

  const listener: ToolCaptureListener = (tools, runner) => {
    if (disposed) return tools;
    const anchor = tools.find(
      (tool) =>
        (tool.definition as unknown as Record<PropertyKey, unknown>)[ANCHOR_SYMBOL] ===
          anchorToken || definitionDelegatesTo(tool.definition, options.anchorDefinition),
    );
    trace("refresh", { tools: tools.length, anchor: Boolean(anchor) });
    if (!anchor) return tools;

    options.catalog.replace(tools, runner, policy, anchor.sourceInfo.path);
    options.onCatalogRefresh?.();
    return tools;
  };

  for (const hub of hubs) hub.listeners.add(listener);
  return {
    setPolicy(config) {
      policy = clonePolicy(config);
      if (!policy.enabled) options.catalog.clear();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      trace("dispose", { captured: options.catalog.size });
      for (const hub of hubs) {
        hub.listeners.delete(listener);
        hub.restore?.();
      }
      options.catalog.clear();
    },
  };
};
