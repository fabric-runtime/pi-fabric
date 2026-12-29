import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, type Api, type Context, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
import { FABRIC_TOOL_PLACEMENT_EVENT, type FabricToolPlacementResultV1 } from "../src/protocol.js";

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

async function harness(
  ext: (pi: ExtensionAPI) => void,
  captured: Array<Record<string, string> | undefined>,
  reuseRoot?: string,
) {
  const root = reuseRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-bridge-hooks-"));
  if (!reuseRoot) cleanupDirs.push(root);
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const faux = fauxProvider({ provider: "probe", models: [{ id: "m1", reasoning: true }], tokensPerSecond: 100_000 });
  faux.setResponses(
    Array.from({ length: 4 }, () =>
      ((context: Context) => {
        const sys = context.messages?.find((m) => m.role === "system") as { sections?: Record<string, string> } | undefined;
        captured.push(sys?.sections ? { ...sys.sections } : undefined);
        return fauxAssistantMessage("done");
      }) as never,
    ),
  );
  const dirs = { agentDir: path.join(root, "agent"), runtimeDir: path.join(root, "run"), stateDir: path.join(root, "state") };
  const server = await FabricDaemonServer.start({
    ...dirs,
    buildHash: "test-bridge-hooks",
    maxShards: 1,
    idleExitMs: 0,
    inProcessShards: true,
    models: createModels(),
    listModels: () => [
      { provider: "probe", id: "m1", name: "m1", key: "probe/m1", reasoning: true, contextWindow: 128_000, maxTokens: 4096, input: ["text"] } as unknown as Model<Api> & { key: string },
    ],
    defaultModel: () => ({ provider: "probe", modelId: "m1" }),
    piExtensionFactories: [
      { name: "probe-provider", providerOnly: true, factory: (pi) => pi.registerProvider(faux.provider) },
      { name: "probe-ext", factory: ext },
    ],
  });
  const client = await FabricDaemonClient.connectExisting({ ...dirs, buildHash: "test-bridge-hooks" });
  if (!client) throw new Error("Failed to connect");
  return { client, server, root, workDir, close: async () => { await client.close(); await server.close(); } };
}

const place = (pi: ExtensionAPI, tools: string[]): FabricToolPlacementResultV1 | undefined => {
  let result: FabricToolPlacementResultV1 | undefined;
  pi.events.emit(FABRIC_TOOL_PLACEMENT_EVENT, { tools, reply: (r: FabricToolPlacementResultV1) => { result = r; } });
  return result;
};

describe("daemon bridge hook state and prompt composition", () => {
  it("exposes the fabric_exec parameter schema through getAllTools", async () => {
    let params: unknown;
    const captured: Array<Record<string, string> | undefined> = [];
    const h = await harness((pi) => {
      pi.on("before_agent_start", () => {
        params = (pi.getAllTools().find((t) => t.name === "fabric_exec") as { parameters?: unknown } | undefined)?.parameters;
        return undefined;
      });
    }, captured);
    try {
      const conv = await h.client.createConversation({ kind: "session", cwd: h.workDir, fullCodeMode: true });
      await h.client.submit({ conversationId: conv.id, content: "hi" });
      expect((await h.client.wait(conv.id, 30_000)).status).toBe("done");
      expect((params as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}).toHaveProperty("code");
    } finally {
      await h.close();
    }
  }, 60_000);

  it("reports orchestration placement to hooks fired by a configure that turns full-code off", async () => {
    let seen: FabricToolPlacementResultV1 | undefined;
    const ext = (pi: ExtensionAPI) => {
      pi.on("thinking_level_select", () => {
        seen = place(pi, ["read", "fabric_exec"]);
      });
    };
    const first = await harness(ext, []);
    const conv = await first.client.createConversation({ kind: "session", cwd: first.workDir, fullCodeMode: true });
    await first.close();
    // A restarted daemon has no cached bridge state for the conversation.
    const h = await harness(ext, [], first.root);
    try {
      await h.client.configure({ conversationId: conv.id, fullCodeMode: false, thinking: "low" });
      expect(seen?.mode).toBe("orchestration");
    } finally {
      await h.close();
    }
  }, 60_000);

  it("does not report model-only fabric_exec as program-callable after configure narrows tools", async () => {
    let seen: FabricToolPlacementResultV1 | undefined;
    let seenDefault: FabricToolPlacementResultV1 | undefined;
    const h = await harness((pi) => {
      pi.on("thinking_level_select", () => {
        seen = place(pi, ["read", "fabric_exec"]);
        pi.events.emit(FABRIC_TOOL_PLACEMENT_EVENT, {
          reply: (r: FabricToolPlacementResultV1) => { seenDefault = r; },
        });
      });
    }, []);
    try {
      const conv = await h.client.createConversation({ kind: "session", cwd: h.workDir, fullCodeMode: true });
      await h.client.configure({ conversationId: conv.id, tools: ["read"], thinking: "low" });
      expect(seen?.tools.fabric_exec).toBe("model");
      expect(seen?.programCallable ?? []).not.toContain("fabric_exec");
      expect(seenDefault?.tools.read).toBe("program");
      expect(seenDefault?.tools.write).toBe("unavailable");
    } finally {
      await h.close();
    }
  }, 60_000);

  it("carries fabric_exec parameters into cached state when configure enables full-code mode", async () => {
    let params: unknown;
    const h = await harness((pi) => {
      pi.on("thinking_level_select", () => {
        params = (pi.getAllTools().find((t) => t.name === "fabric_exec") as { parameters?: unknown } | undefined)?.parameters;
      });
    }, []);
    try {
      const conv = await h.client.createConversation({ kind: "session", cwd: h.workDir, fullCodeMode: false });
      // Prime the cached bridge state in orchestration mode.
      await h.client.configure({ conversationId: conv.id, thinking: "low" });
      expect(params).toBeUndefined();
      // Switching to full-code mode must populate fabric_exec.parameters before hooks run.
      await h.client.configure({ conversationId: conv.id, fullCodeMode: true, thinking: "medium" });
      expect((params as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}).toHaveProperty("code");
    } finally {
      await h.close();
    }
  }, 60_000);

  it("keeps in-place edits to the seeded environment section when the hook returns undefined", async () => {
    const captured: Array<Record<string, string> | undefined> = [];
    const h = await harness((pi) => {
      pi.on("before_agent_start", (ev) => {
        const sections = (ev as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions?.sections;
        if (sections?.environment !== undefined) sections.environment += "\nEXTRA-ENV-GUIDANCE";
        return undefined;
      });
    }, captured);
    try {
      const conv = await h.client.createConversation({ kind: "agent", name: "worker-x", cwd: h.workDir, fullCodeMode: true });
      await h.client.submit({ conversationId: conv.id, content: "hi" });
      expect((await h.client.wait(conv.id, 30_000)).status).toBe("done");
      expect(captured[0]?.["pi-extension-system"] ?? "").toContain("EXTRA-ENV-GUIDANCE");
    } finally {
      await h.close();
    }
  }, 60_000);

  const editStyles: Array<[string, (ev: unknown) => unknown]> = [
    [
      "returned systemPrompt",
      (ev) => ({ systemPrompt: ((ev as { systemPrompt?: string }).systemPrompt ?? "").replace("OLD-MIDDLE-LINE", "NEW-MIDDLE-LINE") }),
    ],
    [
      "in-place systemPromptOptions.sections.environment",
      (ev) => {
        const sections = (ev as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions?.sections;
        if (sections?.environment !== undefined) sections.environment = sections.environment.replace("OLD-MIDDLE-LINE", "NEW-MIDDLE-LINE");
        return undefined;
      },
    ],
  ];
  for (const [style, edit] of editStyles) {
    it(`replaces a middle line of the conversation system prompt in place via ${style}`, async () => {
      const captured: Array<Record<string, string> | undefined> = [];
      let hookRuns = 0;
      const h = await harness((pi) => {
        pi.on("before_agent_start", (ev) => {
          hookRuns++;
          return edit(ev) as undefined;
        });
      }, captured);
      try {
        const conv = await h.client.createConversation({
          kind: "agent",
          name: "worker-y",
          cwd: h.workDir,
          fullCodeMode: true,
          systemPrompt: "FIRST-PROMPT-LINE\nOLD-MIDDLE-LINE\nLAST-PROMPT-LINE",
          schema: { type: "object", properties: { verdict: { type: "string" } } },
        });
        await h.client.submit({ conversationId: conv.id, content: "hi" });
        expect((await h.client.wait(conv.id, 30_000)).status).toBe("done");
        expect(captured).toHaveLength(1);
        expect(hookRuns).toBe(1);
        const sections = captured[0] ?? {};
        const all = Object.values(sections).join("\n");
        const count = (needle: string) => all.split(needle).length - 1;
        expect(count("OLD-MIDDLE-LINE")).toBe(0);
        expect(count("NEW-MIDDLE-LINE")).toBe(1);
        expect(count("FIRST-PROMPT-LINE")).toBe(1);
        expect(count("LAST-PROMPT-LINE")).toBe(1);
        expect(count("Participant identity: worker-y")).toBe(1);
        expect(count(`Current working directory: ${h.workDir}`)).toBe(1);
        expect(count("Your final response must contain only JSON matching this schema")).toBe(1);
        // The edit lands in the environment section, in its original position.
        expect(sections.environment ?? "").toMatch(/FIRST-PROMPT-LINE\nNEW-MIDDLE-LINE\nLAST-PROMPT-LINE/);
        expect(sections["pi-extension-system"]).toBeUndefined();
      } finally {
        await h.close();
      }
    }, 60_000);
  }

  it("keeps a hook's appended text in pi-extension-system without repeating the environment", async () => {
    const captured: Array<Record<string, string> | undefined> = [];
    const h = await harness((pi) => {
      pi.on("before_agent_start", (ev) => {
        const sp = (ev as { systemPrompt?: string }).systemPrompt ?? "";
        return { systemPrompt: sp + "\nAPPENDED-TAIL" };
      });
    }, captured);
    try {
      const conv = await h.client.createConversation({ kind: "agent", name: "worker-z", cwd: h.workDir, fullCodeMode: true, systemPrompt: "BASE-LINE-ONE" });
      await h.client.submit({ conversationId: conv.id, content: "hi" });
      expect((await h.client.wait(conv.id, 30_000)).status).toBe("done");
      const sections = captured[0] ?? {};
      expect(sections["pi-extension-system"]).toBe("<pi-extension-system>\nAPPENDED-TAIL\n</pi-extension-system>");
      const all = Object.values(sections).join("\n");
      expect(all.split("Participant identity: worker-z").length - 1).toBe(1);
      expect(all.split("BASE-LINE-ONE").length - 1).toBe(1);
    } finally {
      await h.close();
    }
  }, 60_000);
});
