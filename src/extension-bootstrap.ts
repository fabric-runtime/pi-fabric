// Pi's registration entry excludes the public audit/entropy library barrels.
// Keep this file free of static value imports so compiled-host delegation to
// jiti never evaluates or duplicates the extension chunk graph.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { FabricManagedHostOptions } from "./managed-host.js";

export const FABRIC_MANAGED_HOST_VERSION = 2;
export type { FabricManagedHostOptions } from "./managed-host.js";

const HOST_SDK_LOADER_KEY = Symbol.for("pi-fabric.hostSdkLoader");
const HOST_SDK_LOADER_JITI_KEY = Symbol.for("pi-fabric.hostSdkLoader.jiti");
const JITI_IMPORT_KEY = Symbol.for("pi-fabric.jitiImport");
const JITI_REQUIRE_KEY = Symbol.for("pi-fabric.jitiRequire");

const isCompiledHost = (): boolean => {
  const cli = process.argv[1];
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

// Compiled Pi binaries expose the embedded host SDK only through jiti's
// virtualModules. Because this package is "type": "module", jiti tries native
// ESM import() first even with tryNative: false, falling back to its
// transformed realm (where dynamic import becomes jitiImport) only when native
// import throws. Since Pi 1.7.0 (--compile-autoload-package-json), native
// import of this file succeeds, leaving the SDK thunk as a native import that
// either fails on managed installs or loads an unused on-disk peer copy (#342).
//
// Throwing here only on a compiled host outside jiti forces jiti's fallback
// for this tiny bootstrap file alone. Inside the fallback, top-level await of
// ./extension.js runs through jitiImport (async: true), so native ESM still
// handles the extension graph when peers are on disk and falls back to jiti
// when peers are omitted (e.g. zero-peer managed installs).
declare const jitiImport: unknown;
const inJiti = typeof jitiImport === "function";
if (isCompiledHost() && !inJiti && typeof module !== "object") {
  throw new Error("pi-fabric: delegate extension-bootstrap to jiti virtualModules realm");
}
if (inJiti) {
  // Expose jiti's package-JSON-aware loaders to natively loaded chunks (such as
  // optional Shiki highlighting) on compiled hosts where Bun's native resolver
  // cannot follow package.json exports (#445). Read module.require rather than
  // calling bare require() so esbuild keeps extension-bootstrap free of static
  // helper imports.
  (globalThis as Record<symbol, unknown>)[JITI_IMPORT_KEY] ??=
    (specifier: string) => (jitiImport as (id: string) => Promise<unknown>)(specifier);
  const jitiModule = typeof module === "object" && module !== null
    ? (module as { require?: unknown })
    : undefined;
  if (typeof jitiModule?.require === "function") {
    const jitiRequire = jitiModule.require as (id: string) => unknown;
    (globalThis as Record<symbol, unknown>)[JITI_REQUIRE_KEY] ??=
      (specifier: string) => jitiRequire(specifier);
  }
}

const { createFabricExtension } = await import("./extension.js");

const hostSdkLoader = Object.assign(
  () => import("@earendil-works/pi-coding-agent"),
  { [HOST_SDK_LOADER_JITI_KEY]: inJiti },
);
(globalThis as Record<symbol, unknown>)[HOST_SDK_LOADER_KEY] ??= hostSdkLoader;

const fabric: (pi: ExtensionAPI, options?: { managedHost?: FabricManagedHostOptions }) => Promise<void> =
  createFabricExtension(import.meta.url);
export default fabric;
