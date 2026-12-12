import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it } from "vitest";
import { formatHostedResumeCommand } from "../src/cli/compat-pi.js";
import {
  clearExtensionClassifierCache,
  discoverAndClassifyPiExtensions,
} from "../src/daemon/extension-classifier.js";
import { createPiExtensionBridge } from "../src/daemon/pi-extension-bridge.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearExtensionClassifierCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pi 1.8.0 compatibility", () => {
  it("formats hosted resume commands for default, custom, and external session files", () => {
    expect(VERSION).toBe("1.10.0");
    const root = makeTempDir("pf-pi180-resume-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "work");
    // Exercise quoted paths on every platform, including Windows backslashes.
    const customDir = path.join(root, "custom sessions");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(customDir, { recursive: true });

    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const defaultManager = SessionManager.create(cwd);
      defaultManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
      expect(formatHostedResumeCommand(defaultManager, agentDir, agentDir)).toBe(
        `pi-fabric --session ${defaultManager.getSessionId()}`,
      );

      const customManager = SessionManager.create(cwd, customDir);
      customManager.appendMessage({ role: "user", content: "custom", timestamp: Date.now() });
      const customFile = customManager.getSessionFile()!;
      expect(formatHostedResumeCommand(customManager, agentDir, agentDir)).toBe(
        `pi-fabric --session-dir ${JSON.stringify(customDir)} --session ${customManager.getSessionId()}`,
      );

      // Pi 1.8.0: SessionManager.open(file) without sessionDir uses cwd's default
      // session directory for new sessions, so resume must pass the external path.
      const openedExternal = SessionManager.open(customFile);
      expect(openedExternal.getCustomSessionDir()).toBeUndefined();
      expect(openedExternal.usesDefaultSessionDir()).toBe(true);
      const externalCmd = formatHostedResumeCommand(openedExternal, agentDir, agentDir);
      expect(externalCmd).toBe(`pi-fabric --session ${JSON.stringify(customFile)}`);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
  });

  it("classifies appendUsage as a runtime hook and bridges pi.appendUsage() calls", async () => {
    const root = makeTempDir("pf-pi180-usage-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const extFile = path.join(root, "usage-ext.ts");
    fs.writeFileSync(
      extFile,
      `export default function (pi) {
        pi.registerCommand("record-usage", {
          description: "Record synthetic usage",
          handler() {
            pi.appendUsage({ kind: "subagent", provider: "test", model: "m", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, note: "worker" });
          },
        });
      }\n`,
    );

    const summary = discoverAndClassifyPiExtensions(cwd, agentDir, { extraPaths: [extFile] });
    expect(summary.extensions[0]?.capabilities.hasRuntimeHooks).toBe(true);

    let recordedEntries: unknown[] = [];
    const bridge = await createPiExtensionBridge({
      agentDir,
      defaultCwd: cwd,
      models: createModels(),
      builtInTools: new Map(),
      discoverFromSettings: false,
      piExtensionFactories: [
        {
          name: "usage-bridge-test",
          factory: (pi) => {
            pi.registerCommand("record-usage", {
              description: "Record synthetic usage",
              async handler(_args, ctx) {
                pi.appendUsage({
                  kind: "subagent",
                  provider: "test",
                  model: "fixture",
                  usage: {
                    input: 10,
                    output: 5,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 15,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                  note: "explorer",
                });
                recordedEntries = [...ctx.sessionManager.getEntries()];
              },
            });
          },
        },
      ],
    });

    const result = await bridge.runCommand(
      1 as never,
      {
        externalId: "conv-usage-1",
        kind: "session",
        name: "usage-test",
        cwd,
        fullCodeMode: true,
        recursive: false,
        approvalMode: "allow",
        createdAt: Date.now(),
      },
      "record-usage",
      "",
      BACKGROUND_CONTEXT,
    );
    expect(result.handled).toBe(true);
    expect(recordedEntries).toEqual([
      expect.objectContaining({
        type: "usage",
        kind: "subagent",
        provider: "test",
        model: "fixture",
        note: "explorer",
      }),
    ]);
  });
});
