import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { VERSION, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPiExtensionBridge } from "../src/daemon/pi-extension-bridge.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pi 1.10.0 compatibility", () => {
  it("reports outputSchema on bridged pi.getAllTools() and forwards ProviderModelConfig rank/label fields", async () => {
    expect(VERSION).toBe("1.10.0");
    const root = makeTempDir("pf-pi191-bridge-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const builtInRead = defineTool({
      name: "read",
      description: "Read file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      structuredOutputSchema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] },
      execute: async () => ({
        content: [{ type: "text", text: "ok" }],
        structuredOutput: { content: "ok" },
        isError: false,
      }),
    });
    const customOutputSchema = Type.Object({ count: Type.Number() });

    let observedTools: ToolInfo[] = [];
    const models = createModels();
    const bridge = await createPiExtensionBridge({
      agentDir,
      defaultCwd: cwd,
      models,
      builtInTools: new Map([["read", builtInRead]]),
      discoverFromSettings: false,
      piExtensionFactories: [
        {
          name: "pi191-probe",
          factory: (pi) => {
            pi.registerProvider("pi191-fallback", {
              api: "openai-completions",
              baseUrl: "https://example.invalid/v1",
              apiKey: "synthetic",
              models: [
                {
                  id: "ranked-model",
                  name: "Ranked Model",
                  reasoning: true,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 16_384,
                  rank: 5,
                  label: "preset",
                  samplingParamsByThinkingLevel: { high: { temperature: 0.2 } },
                },
              ],
            });
            pi.registerTool({
              name: "custom_counter",
              label: "Custom counter",
              description: "Counts items",
              parameters: Type.Object({}),
              outputSchema: customOutputSchema,
              async execute() {
                return { content: [{ type: "text", text: "1" }], structuredContent: { count: 1 }, details: {} };
              },
            });
            pi.registerCommand("inspect-tools", {
              description: "Inspect getAllTools() outputSchema",
              async handler() {
                observedTools = pi.getAllTools();
              },
            });
          },
        },
      ],
    });

    const registeredModel = bridge.wrappedModels.getModel("pi191-fallback", "ranked-model");
    expect(registeredModel).toBeDefined();
    expect(registeredModel?.rank).toBe(5);
    expect(registeredModel?.label).toBe("preset");
    expect(registeredModel?.samplingParamsByThinkingLevel).toEqual({ high: { temperature: 0.2 } });

    const res = await bridge.runCommand(
      1 as never,
      {
        externalId: "conv-pi191-1",
        kind: "session",
        name: "pi191-test",
        cwd,
        fullCodeMode: true,
        recursive: false,
        approvalMode: "allow",
        createdAt: Date.now(),
      },
      "inspect-tools",
      "",
      BACKGROUND_CONTEXT,
    );
    expect(res.handled).toBe(true);
    expect(observedTools.find((t) => t.name === "custom_counter")?.outputSchema).toEqual(customOutputSchema);
    expect(observedTools.find((t) => t.name === "read")?.outputSchema).toEqual({
      type: "object",
      properties: { content: { type: "string" } },
      required: ["content"],
    });
  });
});
