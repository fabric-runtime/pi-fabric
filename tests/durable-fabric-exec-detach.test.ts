import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { DurableAgent } from "../src/durable/agent.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { PiToolsProvider } from "../src/providers/pi-tools-provider.js";
import type { FabricActionDescriptor } from "../src/protocol.js";

const agents: DurableAgent[] = [];
const registries: ActionRegistry[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map(agent => agent.close().catch(() => undefined)));
  await Promise.all(registries.splice(0).map(registry => registry.close().catch(() => undefined)));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const writeAction: FabricActionDescriptor = {
  name: "write", description: "record an effect",
  inputSchema: { type: "object", properties: {}, additionalProperties: false }, risk: "write",
};
const effectful = 'await pi.read({ path: "sample.txt" });\nawait tools.call({ ref: "demo.write", args: {} });\nreturn "done";';

// fabric_exec with background: true, or after Ctrl+B, returns a handle while its
// program keeps running. The program starts inside the call's fence context and
// reaches its first effect only after the durable tool task is terminal.
async function detachedRun(journaled: boolean) {
  const root = mkdtempSync(join(tmpdir(), "fabric-detach-")); roots.push(root);
  writeFileSync(join(root, "sample.txt"), "fabric works\n");
  const journalDirectory = journaled ? join(root, "fabric-journal") : undefined;
  const events: string[] = [];
  const registry = new ActionRegistry(); registries.push(registry);
  registry.register(new PiToolsProvider(root, undefined, undefined));
  registry.register({
    name: "demo", description: "demo",
    async list() { return [writeAction]; },
    async describe(name) { return name === "write" ? writeAction : undefined; },
    async invoke() { events.push("invoke"); return "written"; },
  });
  const service = new FabricExecutionService(registry, structuredClone(DEFAULT_FABRIC_CONFIG));
  let release!: () => void;
  const started = new Promise<void>(resolve => { release = resolve; });
  let detached: ReturnType<FabricExecutionService["execute"]> | undefined;
  const program: AgentTool = {
    name: "fabric_exec", label: "fabric_exec", description: "program", parameters: Type.Object({}),
    execute: async toolCallId => {
      detached = started.then(() => service.execute({
        code: effectful, signal: undefined, parentToolCallId: toolCallId,
        context: { cwd: root, hasUI: false } as ExtensionContext, onPartial() {},
      }));
      return { content: [{ type: "text", text: "Detached as a background task." }], details: {} };
    },
  };
  const faux = fauxProvider({ tokensPerSecond: Infinity });
  const models = createModels(); models.setProvider(faux.provider);
  const agent = new DurableAgent({
    models, storage: new MemoryStorage(), runId: "run-detach", streamFn: models.streamSimple.bind(models),
    initialState: { model: faux.getModel(), tools: [program], systemPrompt: "Be helpful" },
    ...(journalDirectory ? { fabricJournalDirectory: journalDirectory } : {}),
  });
  agents.push(agent);
  faux.setResponses([fauxAssistantMessage(fauxToolCall("fabric_exec", {}, { id: "program" }), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
  await agent.prompt("go");
  release();
  return { result: await detached, events, journalDirectory };
}

describe("detached fabric_exec under a DurableAgent", () => {
  it("runs its effects after the durable tool task is terminal", async () => {
    const { result, events } = await detachedRun(false);
    expect(result).toMatchObject({ success: true, value: "done" });
    expect(events).toEqual(["invoke"]);
  });

  it("runs a journaled program after the call returned and leaves no journal behind", async () => {
    const { result, events, journalDirectory } = await detachedRun(true);
    expect(result).toMatchObject({ success: true, value: "done" });
    expect(events).toEqual(["invoke"]);
    expect(existsSync(journalDirectory!) ? readdirSync(journalDirectory!) : []).toEqual([]);
  });
});
