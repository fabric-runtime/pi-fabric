import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearExtensionClassifierCache,
  discoverAndClassifyPiExtensions,
} from "../src/daemon/extension-classifier.js";

const tempDirs: string[] = [];

afterEach(() => {
  clearExtensionClassifierCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function classifySource(source: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ext-classifier-"));
  tempDirs.push(root);
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "work");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const extFile = path.join(root, "ext.ts");
  fs.writeFileSync(extFile, source);
  return { extFile, summary: discoverAndClassifyPiExtensions(cwd, agentDir, { extraPaths: [extFile] }) };
}

describe("daemon extension classifier", () => {
  it("bridges an extension that only subscribes to session_start", () => {
    const { extFile, summary } = classifySource(
      `export default function (pi) {\n  pi.on("session_start", async (_event, ctx) => {\n    ctx.ui.setStatus("probe", "ready");\n  });\n}\n`,
    );
    expect(summary.extensions[0]?.capabilities.hasRuntimeHooks).toBe(true);
    expect(summary.extensions[0]?.disposition).toBe("BridgeScoped");
    expect(summary.scopedBridgePaths).toEqual([extFile]);
  });

  it("still skips an extension that registers only commands", () => {
    const { summary } = classifySource(
      `export default function (pi) {\n  pi.registerCommand("hello", { description: "hi", handler() {} });\n}\n`,
    );
    expect(summary.extensions[0]?.capabilities.hasRuntimeHooks).toBe(false);
    expect(summary.extensions[0]?.disposition).toBe("SkipUiOnly");
    expect(summary.scopedBridgePaths).toEqual([]);
  });
});
