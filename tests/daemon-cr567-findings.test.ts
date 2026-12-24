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
  const root = reuseRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-cr567-"));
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
    buildHash: "test-cr567",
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
      { name: "cr567-ext", factory: ext },
    ],
  });
  const client = await FabricDaemonClient.connectExisting({ ...dirs, buildHash: "test-cr567" });
  if (!client) throw new Error("Failed to connect");
  return { client, server, root, workDir, close: async () => { await client.close(); await server.close(); } };
}

const place = (pi: ExtensionAPI, tools: string[]): FabricToolPlacementResultV1 | undefined => {
  let result: FabricToolPlacementResultV1 | undefined;
  pi.events.emit(FABRIC_TOOL_PLACEMENT_EVENT, { tools, reply: (r: FabricToolPlacementResultV1) => { result = r; } });
  return result;
};

describe("daemon bridge CodeRabbit findings", () => {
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
    const h = await harness((pi) => {
      pi.on("thinking_level_select", () => {
        seen = place(pi, ["read", "fabric_exec"]);
      });
    }, []);
    try {
      const conv = await h.client.createConversation({ kind: "session", cwd: h.workDir, fullCodeMode: true });
      await h.client.configure({ conversationId: conv.id, tools: ["read"], thinking: "low" });
      expect(seen?.tools.fabric_exec).toBe("model");
      expect(seen?.programCallable ?? []).not.toContain("fabric_exec");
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

  it("does not repeat unchanged environment lines when a hook edits the base prompt", async () => {
    const captured: Array<Record<string, string> | undefined> = [];
    const h = await harness((pi) => {
      pi.on("before_agent_start", (ev) => {
        const sp = (ev as { systemPrompt?: string }).systemPrompt ?? "";
        return { systemPrompt: sp + "\nEDITED-TAIL" };
      });
    }, captured);
    try {
      const conv = await h.client.createConversation({ kind: "agent", name: "worker-y", cwd: h.workDir, fullCodeMode: true, systemPrompt: "BASE-LINE-ONE" });
      await h.client.submit({ conversationId: conv.id, content: "hi" });
      expect((await h.client.wait(conv.id, 30_000)).status).toBe("done");
      const all = Object.values(captured[0] ?? {}).join("\n");
      expect(all).toContain("EDITED-TAIL");
      expect(all.split("Participant identity: worker-y").length - 1).toBe(1);
    } finally {
      await h.close();
    }
  }, 60_000);
});
