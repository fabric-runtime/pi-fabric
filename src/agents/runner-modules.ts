import { pathToFileURL } from "node:url";

export const RUNNER_MODULE_SPECIFIER_PATTERN = /^(?:\/|[A-Za-z]:[\\/]|file:)/;
export const MAX_RUNNER_MODULE_SPECIFIER_CHARS = 4_096;

export const isValidRunnerModuleSpecifier = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= MAX_RUNNER_MODULE_SPECIFIER_CHARS &&
  !value.includes("\0") &&
  RUNNER_MODULE_SPECIFIER_PATTERN.test(value);

// Process-wide cache on globalThis so duplicate copies of pi-fabric in one
// process share the same deduplicated runner module loads.
const LOADED_MODULES_SYMBOL = Symbol.for("pi-fabric.runnerModules.v1");
const moduleHost = globalThis as unknown as Record<symbol, Map<string, Promise<void>> | undefined>;
const loadedModules: Map<string, Promise<void>> =
  moduleHost[LOADED_MODULES_SYMBOL] ?? (moduleHost[LOADED_MODULES_SYMBOL] = new Map());

export const loadRunnerModule = (specifier: string): Promise<void> => {
  if (!isValidRunnerModuleSpecifier(specifier)) {
    return Promise.reject(
      new Error(`Fabric runner module must be an absolute path or file: URL: ${String(specifier)}`),
    );
  }
  const url = specifier.startsWith("file:") ? specifier : pathToFileURL(specifier).href;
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
  await Promise.all(specifiers.map((specifier) => loadRunnerModule(specifier)));
};
