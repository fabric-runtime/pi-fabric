import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonShard } from "../src/daemon/shard.js";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
import type { DaemonUiPromptRequest } from "../src/daemon/protocol.js";
import { DecisionStore } from "../src/decisions/store.js";
import { MeshStore } from "../src/mesh/store.js";
import { FABRIC_QUESTION_RENDERER_REGISTER_EVENT, type FabricQuestionRenderInputV1 } from "../src/protocol.js";
import { rmTempSync } from "./fixtures/temp-cleanup.js";

// External (AgentManager) children of a daemon conversation with
// agents.childQuestions "route": their dialogs reach the parent conversation's
// interactive client, or become project decisions when no client is attached.

const fakePi = path.resolve("tests/fixtures/fake-pi-rpc-question.mjs");
const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const savedEnv = { bin: process.env.PI_FABRIC_PI_BINARY, log: process.env.FAKE_PI_QUESTION_LOG };

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  for (const root of roots.splice(0)) rmTempSync(root);
  if (savedEnv.bin === undefined) delete process.env.PI_FABRIC_PI_BINARY;
  else process.env.PI_FABRIC_PI_BINARY = savedEnv.bin;
  if (savedEnv.log === undefined) delete process.env.FAKE_PI_QUESTION_LOG;
  else process.env.FAKE_PI_QUESTION_LOG = savedEnv.log;
});

const waitFor = async <T>(probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 20_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const answers = (log: string): Array<Record<string, unknown>> =>
  fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

const setup = async (options: {
  questionRenderers: boolean;
  remote?: boolean;
  piExtensionFactories?: Array<{ name: string; factory: (pi: any) => void }>;
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-daemon-child-q-"));
  roots.push(root);
  const workDir = path.join(root, "work");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.chmodSync(fakePi, 0o755);
  const log = path.join(root, "answers.jsonl");
  process.env.PI_FABRIC_PI_BINARY = fakePi;
  process.env.FAKE_PI_QUESTION_LOG = log;
  // The daemon resolves the built worker entry; run the source worker under
  // Bun instead (as AgentManager does for a .ts worker) so the test does not
  // depend on dist/.
  const wrapper = path.join(root, "source-worker-wrapper.mjs");
  fs.writeFileSync(
    wrapper,
    [
      "import { spawnSync } from 'node:child_process';",
      "const [cmd, ...args] = process.argv.slice(2);",
      "const index = args.findIndex((arg) => arg.replaceAll('\\\\', '/').endsWith('/worker.js'));",
      "if (index >= 0) args[index] = " + JSON.stringify(path.resolve("src/worker.ts")) + ";",
      "const res = spawnSync(index >= 0 ? 'bun' : cmd, args, { stdio: 'inherit' });",
      "process.exit(res.status ?? 1);",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(agentDir, "fabric.json"),
    JSON.stringify({
      agents: {
        childQuestions: "route",
        childQuestionTimeoutMs: 30_000,
        launchWrapper: [process.execPath, wrapper],
      },
      ui: { questionRenderers: options.questionRenderers },
    }),
  );

  const models = createModels();
  const faux = fauxProvider({ provider: "offline", models: [{ id: "m1", reasoning: false }], tokensPerSecond: 100_000 });
  models.setProvider(faux.provider);
  faux.setResponses(
    Array.from({ length: 20 }, () => (ctx: { messages: Array<{ role?: string }> }) =>
      ctx.messages.at(-1)?.role === "toolResult"
        ? fauxAssistantMessage("parent-done")
        : fauxAssistantMessage(
            [fauxToolCall("fabric_exec", {
              code: `const child = await agents.run({ name: "asker", runner: "pi", task: "ASK" });\nreturn child.status;`,
            })],
            { stopReason: "toolUse" },
          )),
  );

  // Capture the real coordinator bridge from shard zero. A JS model would
  // force every shard in-process, so drive spawnAgent directly for shard one.
  const open = vi.spyOn(DaemonShard, "open");
  cleanups.push(() => { open.mockRestore(); });
  if (options.remote) {
    const renderer = path.join(agentDir, "renderer.ts");
    fs.writeFileSync(renderer, `export default function (pi) {
      pi.on("session_start", () => pi.events.emit("${FABRIC_QUESTION_RENDERER_REGISTER_EVENT}", {
        version: 1, name: "decline", render: () => undefined,
      }));
    }`);
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ extensions: [renderer] }));
  }
  const paths = { agentDir, runtimeDir: path.join(root, "run"), stateDir: path.join(root, "state"), buildHash: "childq01" };
  const server = await FabricDaemonServer.start({
    ...paths,
    maxShards: options.remote ? 2 : 1,
    idleExitMs: 0,
    ...(!options.remote ? {
      inProcessShards: true,
      models,
      defaultModel: () => ({ provider: "offline", modelId: "m1" }),
    } : {}),
    ...(options.piExtensionFactories ? { piExtensionFactories: options.piExtensionFactories } : {}),
  });
  cleanups.push(() => server.close());
  const client = await FabricDaemonClient.connectExisting(paths);
  cleanups.push(() => client!.close());
  const bridge = open.mock.calls[0]![0].bridge;
  open.mockRestore();
  const saved = process.execArgv;
  if (options.remote) process.execArgv = ["--import", "jiti/register"];
  try {
    const parent = await client!.createConversation({ cwd: workDir, kind: "session", fullCodeMode: true, shardId: options.remote ? 1 : 0 });
    return { client: client!, parent, workDir, log, bridge };
  } finally {
    process.execArgv = saved;
  }
};

const watchPrompts = async (client: FabricDaemonClient, conversationId: string) => {
  const prompts: string[] = [];
  const cancelled: string[] = [];
  let show!: (prompt: DaemonUiPromptRequest) => void;
  const promise = new Promise<DaemonUiPromptRequest>((resolve) => { show = resolve; });
  await client.watch({ conversationId, interactiveUi: true }, {
    onUiPromptRequest(prompt) { prompts.push(prompt.requestId); show(prompt); },
    onUiPromptCancelled: (id) => cancelled.push(id),
  });
  return { shown: promise, prompts, cancelled };
};

describe("daemon external child questions", () => {
  it.each(["answer", "parent abort", "shard exits"])("routes a forked shard question: %s", async (outcome) => {
    const { client, parent, workDir, log, bridge } = await setup({ questionRenderers: true, remote: true });
    const shard = (await client.status()).shards.find((s) => s.shardId === parent.shardId)!;
    expect(shard.inProcess).toBe(false);
    expect(shard.pid).not.toBe(process.pid);
    const { shown, prompts, cancelled } = await watchPrompts(client, parent.id);
    const child = await bridge.spawnAgent({
      ...parent, externalId: parent.id, recursive: false, approvalMode: "allow",
    }, { name: "asker", runner: "pi", task: "ASK" });
    const prompt = await shown;
    expect(prompt).toMatchObject({ kind: "select", options: ["A", "B"] });
    const store = new DecisionStore(new MeshStore(path.join(workDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "test-operator", name: "test-operator", kind: "main" });
    const [decision] = await store.list({ status: "open" });
    expect(decision?.title).toContain("Pick");
    if (outcome === "answer") await client.answerUiPrompt({ requestId: prompt.requestId, value: "B" });
    else if (outcome === "parent abort") {
      await client.abort(parent.id);
      expect(cancelled).toEqual([prompt.requestId]);
      expect(await client.answerUiPrompt({ requestId: prompt.requestId, value: "A" })).toEqual({ accepted: false });
    } else process.kill(shard.pid, "SIGKILL");
    await bridge.waitAgent(child.id, 15_000);
    if (outcome === "shard exits") {
      await vi.waitFor(() => expect(cancelled).toEqual([prompt.requestId]));
      expect(await client.answerUiPrompt({ requestId: prompt.requestId, value: "A" })).toEqual({ accepted: false });
    }
    expect(await store.list()).toEqual([
      expect.objectContaining({ id: decision!.id, status: outcome === "answer" ? "answered" : "cancelled" }),
    ]);
    expect(prompts).toEqual([prompt.requestId]);
    expect(answers(log)).toEqual([expect.objectContaining(outcome === "answer" ? { value: "B" } : { cancelled: true })]);
  }, 45_000);

  it("rejects late TUI answers after parent abort", async () => {
    const { client, parent, log } = await setup({ questionRenderers: false, piExtensionFactories: [{ name: "ui", factory: () => {} }] });
    const { shown, prompts, cancelled } = await watchPrompts(client, parent.id);
    await client.submit({ conversationId: parent.id, content: "ask" });
    const { requestId } = await shown;
    await client.abort(parent.id);
    expect(await client.answerUiPrompt({ requestId, value: "B" })).toEqual({ accepted: false });
    expect(cancelled).toEqual([requestId]);
    expect(prompts).toEqual([requestId]);
    expect(answers(log).some((answer) => answer.value === "B")).toBe(false);
  }, 45_000);

  it("keeps renderer implementation out of the public protocol", async () => {
    const protocol = await import("../src/protocol.js");
    for (const key of ["FabricQuestionRenderers", "registerQuestionRendererFromEvent", "ACTION_POLICY_HOOK_NAME_PATTERN"]) {
      expect(protocol).not.toHaveProperty(key);
    }
  });
  it("raises a project decision when no interactive client is attached", async () => {
    const { client, parent, workDir, log } = await setup({ questionRenderers: false });
    await client.submit({ conversationId: parent.id, content: "ask" });

    const store = new DecisionStore(
      new MeshStore(path.join(workDir, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
      { id: "test-operator", name: "test-operator", kind: "main" },
    );
    const decision = await waitFor(async () => (await store.list({ status: "open" }))[0]);
    expect(decision.title).toContain("asker");
    expect(decision.title).toContain("Pick");
    const optionB = decision.options?.find((option) => option.label === "B");
    expect(optionB).toBeDefined();
    await store.answer(decision.id, { optionId: optionB!.id }, { answeredBy: "test", via: "test" });

    const settled = await client.wait(parent.id, 30_000);
    expect(settled.status).toBe("done");
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "B" })]);
  }, 60_000);

  it.each(["factory", "session_start"])("answers through a renderer registered at %s", async (when) => {
    const rendered: FabricQuestionRenderInputV1[] = [];
    const registrations: Array<{ ok: boolean }> = [];
    const rendererExt = (pi: any) => {
      const register = () => {
        pi.events.emit(FABRIC_QUESTION_RENDERER_REGISTER_EVENT, {
          version: 1,
          name: "test-renderer",
          render: (input: FabricQuestionRenderInputV1) => {
            rendered.push(input);
            const option = input.decision.options?.find((candidate) => candidate.label === "A");
            return { status: "answered", decisionId: input.decision.id, answer: { optionId: option!.id } };
          },
          respond: (result: { ok: boolean }) => registrations.push(result),
        });
      };
      if (when === "factory") register();
      else pi.on("session_start", register);
    };
    const { client, parent, log } = await setup({
      questionRenderers: true,
      piExtensionFactories: [{ name: "renderer-ext", factory: rendererExt }],
    });
    const prompts: DaemonUiPromptRequest[] = [];
    await client.watch({ conversationId: parent.id, interactiveUi: true }, { onUiPromptRequest: (prompt) => prompts.push(prompt) });

    await client.submit({ conversationId: parent.id, content: "ask" });
    const settled = await client.wait(parent.id, 30_000);
    expect(settled.status).toBe("done");
    expect(registrations[0]).toMatchObject({ ok: true });
    expect(rendered).toHaveLength(1);
    expect(rendered[0]!.surface).toBe("child-question");
    expect(rendered[0]!.decision.title).toContain("Pick");
    expect(prompts).toEqual([]);
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "A" })]);
  }, 60_000);

  it("asks the attached TUI directly and skips renderers when ui.questionRenderers is off", async () => {
    let renderCalls = 0;
    const rendererExt = (pi: any) => {
      pi.on("session_start", () => {
        pi.events.emit(FABRIC_QUESTION_RENDERER_REGISTER_EVENT, {
          version: 1,
          name: "test-renderer",
          render: () => {
            renderCalls++;
            return undefined;
          },
        });
      });
    };
    const { client, parent, log } = await setup({
      questionRenderers: false,
      piExtensionFactories: [{ name: "renderer-ext", factory: rendererExt }],
    });
    const prompts: DaemonUiPromptRequest[] = [];
    await client.watch(
      { conversationId: parent.id, interactiveUi: true },
      {
        onUiPromptRequest: (prompt) => {
          prompts.push(prompt);
          void client.answerUiPrompt({ requestId: prompt.requestId, value: "B" });
        },
      },
    );

    await client.submit({ conversationId: parent.id, content: "ask" });
    const settled = await client.wait(parent.id, 30_000);
    expect(settled.status).toBe("done");
    expect(renderCalls).toBe(0);
    expect(prompts).toEqual([expect.objectContaining({ kind: "select", options: ["A", "B"] })]);
    expect(answers(log)).toEqual([expect.objectContaining({ type: "extension_ui_response", id: "ui-1", value: "B" })]);
  }, 60_000);
});
