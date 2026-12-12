import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it } from "vitest";
import { createPiExtensionBridge } from "../src/daemon/pi-extension-bridge.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("bridged extension context mode", () => {
  it("reports the current watcher state when a client attaches after the context was created", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ext-mode-"));
    tempDirs.push(root);
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    let watching = false;
    const seen: string[] = [];
    const bridge = await createPiExtensionBridge({
      agentDir,
      defaultCwd: cwd,
      models: createModels(),
      builtInTools: new Map(),
      discoverFromSettings: false,
      hasInteractiveUi: () => watching,
      piExtensionFactories: [
        {
          name: "mode-probe",
          factory: (pi) => {
            pi.registerCommand("probe-mode", {
              description: "Record ctx.mode before and after a client attaches",
              async handler(_args, ctx) {
                seen.push(`${ctx.mode}/${ctx.hasUI}`);
                watching = true;
                seen.push(`${ctx.mode}/${ctx.hasUI}`);
              },
            });
          },
        },
      ],
    });

    const result = await bridge.runCommand(
      1 as never,
      {
        externalId: "conv-mode-1",
        kind: "session",
        name: "mode-test",
        cwd,
        fullCodeMode: true,
        recursive: false,
        approvalMode: "allow",
        createdAt: Date.now(),
      },
      "probe-mode",
      "",
      BACKGROUND_CONTEXT,
    );

    expect(result.handled).toBe(true);
    expect(seen).toEqual(["print/false", "rpc/true"]);
  });
});
