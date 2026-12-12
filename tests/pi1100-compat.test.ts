import { createModels } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { createPiExtensionBridge } from "../src/daemon/pi-extension-bridge.js";

it("shares pending namespaces across factories, preserves replacements and propagates failures", async () => {
  let resolveFirst!: () => void;
  let rejectSecond!: (error: Error) => void;
  const first = new Promise<void>(resolve => { resolveFirst = resolve; });
  const second = new Promise<void>((_, reject) => { rejectSecond = reject; });
  let reader!: ExtensionAPI;
  const bridge = await createPiExtensionBridge({
    agentDir: process.cwd(),
    defaultCwd: process.cwd(),
    discoverFromSettings: false,
    models: createModels(),
    builtInTools: new Map(),
    piExtensionFactories: [
      { factory(pi) {
        pi.registerPendingNamespace({ name: "files" }, first);
        pi.registerPendingNamespace({ name: "files" }, second);
      } },
      { factory(pi) { reader = pi; } },
    ],
  });
  expect(bridge.summary.errors).toEqual([]);
  resolveFirst();
  await first;
  await Promise.resolve();
  const entries = reader.getPendingNamespaces();
  expect(entries.map(entry => entry.namespace.name)).toEqual(["files"]);
  rejectSecond(new Error("offline"));
  await expect(entries[0]!.ready).rejects.toThrow("offline");
  expect(reader.getPendingNamespaces()).toEqual([]);
});
