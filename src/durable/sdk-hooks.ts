import module from "node:module";
import { pathToFileURL } from "node:url";

const SDK_NAME = "@earendil-works/pi-coding-agent";
const PEERS = ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-tui", "typebox"];

let installed = false;

/**
 * Resolve Pi SDK and peer imports through Fabric's pinned `pi-fabric-worker-sdk`
 * alias inside standalone Node 24+ worker and daemon processes. Must be called
 * before importing any module that touches Pi SDK or durable engine code.
 */
export function installWorkerSdkHooks(parentUrl: string): void {
  if (installed) return;
  if (Number.parseInt(process.versions.node, 10) < 24) {
    throw new Error("Durable Pi workers and daemon require Node.js 24+");
  }
  const sdkEntry = import.meta.resolve("pi-fabric-worker-sdk");
  let typeboxEntry: string | null | undefined;
  const separators = (value: string) => (process.platform === "win32" ? value.replaceAll("\\", "/") : value);
  const repairTypeboxAlias = (specifier: string): module.ResolveFnOutput | undefined => {
    if (typeboxEntry === undefined) {
      try {
        typeboxEntry = module.createRequire(sdkEntry).resolve("typebox");
      } catch {
        typeboxEntry = null;
      }
    }
    if (!typeboxEntry) return undefined;
    const prefix = `${separators(typeboxEntry)}/`;
    const candidate = separators(specifier);
    if (!candidate.startsWith(prefix) || candidate.length === prefix.length) return undefined;
    try {
      const file = module.createRequire(typeboxEntry).resolve(`typebox/${candidate.slice(prefix.length)}`);
      return { url: pathToFileURL(file).href, shortCircuit: true };
    } catch {
      return undefined;
    }
  };

  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === SDK_NAME || specifier.startsWith(`${SDK_NAME}/`)) {
        return nextResolve(`pi-fabric-worker-sdk${specifier.slice(SDK_NAME.length)}`, { ...context, parentURL: parentUrl });
      }
      if (PEERS.some((name) => specifier === name || specifier.startsWith(`${name}/`))) {
        return nextResolve(specifier, { ...context, parentURL: sdkEntry });
      }
      const repaired = repairTypeboxAlias(specifier);
      if (repaired) return repaired;
      return nextResolve(specifier, context);
    },
  });
  installed = true;
}
