import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { encodeWireMessage, NdjsonDecoder, type DaemonPendingApproval } from "../src/daemon/protocol.js";
import { FabricDaemonServer } from "../src/daemon/server.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createOfflineModels(handler: (context: { messages: Array<{ role?: string; content?: unknown }> }) => ReturnType<typeof fauxAssistantMessage>) {
  const models = createModels();
  const faux = fauxProvider({
    provider: "offline",
    models: [
      { id: "fast", reasoning: true, input: ["text", "image"] },
      { id: "alt", reasoning: false, input: ["text"] },
    ],
    tokensPerSecond: 100_000,
  });
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 200 }, () => handler));
  return {
    models,
    faux,
    listModels: () => [
      {
        provider: "offline",
        id: "fast",
        name: "Offline Fast",
        key: "offline/fast",
        reasoning: true,
        contextWindow: 128_000,
        maxTokens: 8_192,
        input: ["text", "image"],
      },
      {
        provider: "offline",
        id: "alt",
        name: "Offline Alt",
        key: "offline/alt",
        reasoning: false,
        contextWindow: 64_000,
        maxTokens: 4_096,
        input: ["text"],
      },
    ],
    defaultModel: () => ({ provider: "offline", modelId: "fast" }),
  };
}

function lastMessageText(messages: Array<{ role?: string; content?: unknown }>): string {
  const last = messages.at(-1);
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
      .map((b) => b.text)
      .join("");
  }
  return "";
}

async function startTestDaemon(
  offline: ReturnType<typeof createOfflineModels>,
  overrides: Partial<Parameters<typeof FabricDaemonServer.start>[0]> = {},
) {
  const root = makeTempDir("pf-daemon-test-");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "run");
  const stateDir = path.join(root, "state");
  const server = await FabricDaemonServer.start({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash: "testbuild01",
    maxShards: 4,
    shardSoftLimit: 2,
    idleExitMs: 0,
    inProcessShards: true,
    models: offline.models,
    listModels: offline.listModels,
    defaultModel: offline.defaultModel,
    ...overrides,
  });
  cleanups.push(async () => {
    await server.close();
  });
  const client = await FabricDaemonClient.connectExisting({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash: "testbuild01",
  });
  expect(client).toBeDefined();
  cleanups.push(() => client!.close());
  return { root, agentDir, runtimeDir, stateDir, server, client: client! };
}

describe("Shared sharded pi-durable daemon", () => {
  it("rejects unknown and idle waits without starting a timeout", async () => {
    const { server, client, root } = await startTestDaemon(createOfflineModels(() => fauxAssistantMessage("ok")));
    const { id } = await client.createConversation({ cwd: root, kind: "session" });
    for (const [target, error] of [["missing", /not found/i], [id, /no settlement/i]] as const) {
      await expect(Promise.race([server.waitForSettlement(target), Promise.resolve("pending")])).rejects.toThrow(error);
    }
  });

  it.each(["disconnect", "shutdown"])("releases a pending waiter on %s", async (action) => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    offline.faux.setResponses([async () => { await blocked; return fauxAssistantMessage("answer"); }]);
    const { server, client, root } = await startTestDaemon(offline);
    const { id } = await client.createConversation({ cwd: root, kind: "session" });
    await client.submit({ conversationId: id, content: "hold" });
    const waits = vi.spyOn(server, "waitForSettlement");
    const request = client.wait(id).catch(() => undefined);
    await client.getConversation(id); // Same socket: the wait has been dispatched.
    const pending = waits.mock.results[0]!.value as ReturnType<typeof server.waitForSettlement>;
    const result = expect(pending).rejects.toThrow(action === "shutdown" ? /clos/i : /disconnect/i);
    try {
      if (action === "shutdown") void server.close();
      else client.close();
      await result;
    } finally {
      release();
      await request;
    }
  });

  it("publishes an agent's completed status before returning its settlement", async () => {
    const { client, root } = await startTestDaemon(createOfflineModels(() => fauxAssistantMessage("ok")));
    const { id } = await client.createConversation({ cwd: root, kind: "agent" });
    await client.submit({ conversationId: id, content: "answer" });
    expect((await client.wait(id)).status).toBe("done");
    expect((await client.getConversation(id)).status).toBe("completed");
  });

  it("returns the aborted settlement to a wait that starts after abort", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    offline.faux.setResponses([async (_context, options) => {
      const aborted = new Promise<void>((resolve) => {
        options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      started();
      await aborted;
      return fauxAssistantMessage("late");
    }]);
    const { client, root } = await startTestDaemon(offline);
    const { id } = await client.createConversation({ cwd: root, kind: "agent" });
    const input = await client.submit({ conversationId: id, content: "hold" });
    await running;
    await client.abort(id);
    expect(await client.wait(id)).toMatchObject({
      submissionId: input.submissionId,
      status: "unanswered",
      reason: "aborted",
    });
    expect((await client.getConversation(id)).status).toBe("stopped");
  });

  it("settles the first input while a queued follow-up remains running", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    let first!: () => void, second!: () => void;
    const a = new Promise<void>((resolve) => { first = resolve; });
    const b = new Promise<void>((resolve) => { second = resolve; });
    offline.faux.setResponses([
      async () => { await a; return fauxAssistantMessage("one"); },
      async () => { await b; return fauxAssistantMessage("two"); },
    ]);
    const { client, root, server } = await startTestDaemon(offline);
    const { id } = await client.createConversation({ cwd: root, kind: "session" });
    try {
      const input = await client.submit({ conversationId: id, content: "first" });
      await client.submit({ conversationId: id, content: "next", whenBusy: "followUp" });
      const waiting = server.waitForSettlement(id);
      first();
      expect(await waiting).toMatchObject({ submissionId: input.submissionId, text: "one" });
      expect((await client.listConversations()).conversations.find((c) => c.id === id)?.status).toBe("running");
      expect((await client.getConversation(id)).status).toBe("running");
      const next = server.waitForSettlement(id);
      second();
      expect((await next).text).toBe("two");
      expect((await client.getConversation(id)).status).toBe("idle");
    } finally {
      first();
      second();
    }
  });

  it("authenticates clients, spreads conversations across shards, streams Chord deltas, and survives restart", async () => {
    const offline = createOfflineModels((ctx) => {
      const prompt = lastMessageText(ctx.messages);
      return fauxAssistantMessage(`echo:${prompt}`);
    });
    const { agentDir, runtimeDir, stateDir, server, client } = await startTestDaemon(offline);
    const workDir = makeTempDir("pf-work-");

    // 1. Reject bad auth token on raw socket.
    const badAuthErr = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(server.paths.socketPath);
      const dec = new NdjsonDecoder();
      sock.on("connect", () => {
        sock.write(encodeWireMessage({ type: "req", id: 1, method: "hello", params: { token: "wrong", protocolVersion: 1 } }));
      });
      sock.on("data", (chunk) => {
        for (const msg of dec.push(chunk)) {
          if (msg.type === "res") {
            sock.destroy();
            resolve(msg.ok ? "ok" : (msg.error?.message ?? "err"));
          }
        }
      });
      sock.on("error", reject);
    });
    expect(badAuthErr).toContain("Invalid daemon authentication token");

    // 2. Create 5 conversations across shards (shardSoftLimit = 2, maxShards = 4).
    const createdIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const conv = await client.createConversation({
        cwd: workDir,
        name: `agent-${i}`,
        kind: i === 0 ? "session" : "agent",
      });
      createdIds.push(conv.id);
    }

    const status = await client.status();
    expect(status.totalConversations).toBe(5);
    expect(status.shards.length).toBeGreaterThanOrEqual(2);

    // 3. Watch conversation 0 and verify view_init + view_delta + submission_settled.
    let view: ConversationView | undefined;
    let deltaCount = 0;
    const watch = await client.watch(
      { conversationId: createdIds[0]!, window: { min: 20, max: 50 } },
      {
        onSnapshot: (v) => {
          view = v as ConversationView;
        },
        onDelta: (ops) => {
          deltaCount++;
          if (view) view = applyImmutable(view, ops as Op[]);
        },
      },
    );

    await client.submit({ conversationId: createdIds[0]!, content: "hello shared world" });
    const settled = await client.wait(createdIds[0]!, 10_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toBe("echo:hello shared world");
    expect(deltaCount).toBeGreaterThan(0);
    expect(view?.entries.length).toBeGreaterThanOrEqual(2);
    await watch.stop();

    // 4. Fork conversation 0 and verify independent branch.
    const firstEntryId = Number(view!.entries[0]!.id);
    const forked = await client.fork(createdIds[0]!, firstEntryId, undefined, "forked-branch");
    expect(forked.name).toBe("forked-branch");
    await client.submit({ conversationId: forked.id, content: "branch question" });
    const forkSettled = await client.wait(forked.id, 10_000);
    expect(forkSettled.text).toBe("echo:branch question");

    // 5. Prefix lookup + entries paging + bash execution.
    const byPrefix = await client.getConversation(createdIds[0]!.slice(0, 8));
    expect(byPrefix.id).toBe(createdIds[0]);
    const page = await client.entries({ conversationId: createdIds[0]!, limit: 10, order: "ascending" });
    expect(page.items.length).toBeGreaterThanOrEqual(2);
    const bash = await client.execBash({ cwd: workDir, command: "echo daemon-bash-ok" });
    expect(bash.exitCode).toBe(0);
    expect(bash.output).toContain("daemon-bash-ok");

    // 6. Restart daemon on the SAME SQLite stateDir and verify durability!
    client.close();
    await server.close();

    const restarted = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
      maxShards: 4,
      shardSoftLimit: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(async () => {
      await restarted.close();
    });
    const client2 = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
    });
    expect(client2).toBeDefined();
    cleanups.push(() => client2!.close());

    const afterRestart = await client2!.listConversations({ limit: 20 });
    expect(afterRestart.conversations.length).toBe(6); // 5 original + 1 fork
    const entriesAfter = await client2!.entries({ conversationId: createdIds[0]!, limit: 20, order: "ascending" });
    expect(entriesAfter.items.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(entriesAfter.items)).toContain("echo:hello shared world");
  });

  it("enforces writePolicy confinement and durable approval signals", async () => {
    const workDir = makeTempDir("pf-policy-work-");
    const targetFile = path.join(workDir, "note.txt");
    fs.writeFileSync(targetFile, "original", "utf8");

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`tool_done:${lastMessageText(ctx.messages)}`);
      }
      const prompt = lastMessageText(ctx.messages);
      if (prompt.includes("try-write")) {
        return fauxAssistantMessage([fauxToolCall("write", { path: targetFile, content: "mutated" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage("ok");
    });

    const { client } = await startTestDaemon(offline);

    // 1. Read-only conversation blocks write tool via writePolicyDenial.
    const readOnlyConv = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      writePolicy: { readOnly: true, writableRoots: [], shell: "deny" },
    });
    await client.submit({ conversationId: readOnlyConv.id, content: "try-write" });
    const roResult = await client.wait(readOnlyConv.id, 10_000);
    expect(roResult.status).toBe("done");
    expect(fs.readFileSync(targetFile, "utf8")).toBe("original");
    expect(roResult.text).toMatch(/read-only|denied|blocked/i);

    // 2. Interactive approvalMode: "ask" parks on DaemonApprovalSignal and wakes on answerApproval.
    const askConv = await client.createConversation({
      cwd: workDir,
      fullCodeMode: false,
      approvalMode: "ask",
    });

    const approvals: DaemonPendingApproval[] = [];
    const watch = await client.watch(
      { conversationId: askConv.id },
      {
        onApprovalRequest: (approval) => {
          approvals.push(approval);
          void client.answerApproval({
            conversationId: approval.conversationId,
            taskId: approval.taskId,
            key: approval.key,
            allow: true,
          });
        },
      },
    );

    await client.submit({ conversationId: askConv.id, content: "try-write" });
    const askResult = await client.wait(askConv.id, 10_000);
    await watch.stop();
    expect(askResult.status).toBe("done");
    expect(approvals.length).toBe(1);
    expect(approvals[0]!.toolName).toBe("write");
    expect(fs.readFileSync(targetFile, "utf8")).toBe("mutated");
  });

  it("runs fabric_exec with pi.read, mesh.put, and recursive agents.run across shards", async () => {
    const workDir = makeTempDir("pf-fabric-exec-");
    const sampleFile = path.join(workDir, "hello.txt");
    fs.writeFileSync(sampleFile, "hello from disk", "utf8");

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`final:${lastMessageText(ctx.messages)}`);
      }
      const prompt = lastMessageText(ctx.messages);
      if (prompt === "run-fabric-program") {
        const code = [
          `const text = await pi.read({ path: ${JSON.stringify(sampleFile)} });`,
          `await mesh.put({ key: "daemon/check", value: { ok: true, saw: String(text).trim() } });`,
          `const child = await agents.run({ name: "helper", task: "child-ping" });`,
          `return { file: String(text).trim(), childText: child.text };`,
        ].join("\n");
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
      }
      if (prompt === "child-ping") {
        return fauxAssistantMessage("child-pong");
      }
      return fauxAssistantMessage(`other:${prompt}`);
    });

    const { client } = await startTestDaemon(offline);
    const parent = await client.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
    });

    await client.submit({ conversationId: parent.id, content: "run-fabric-program" });
    const settled = await client.wait(parent.id, 15_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("hello from disk");
    expect(settled.text).toContain("child-pong");

    // Verify child conversation was registered in the daemon index.
    const { conversations } = await client.listConversations({ parentId: parent.id });
    expect(conversations.length).toBe(1);
    expect(conversations[0]!.name).toBe("helper");
  });

  it("routes non-pi-durable runner requests through AgentManager and honors agents.launchWrapper", async () => {
    const workDir = makeTempDir("pf-daemon-ext-work-");
    const root = makeTempDir("pf-daemon-ext-root-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(agentDir, { recursive: true });

    const wrapperMarker = path.join(root, "wrapper-env.json");
    const fakeWrapper = path.join(root, "fake-wrapper.mjs");
    fs.writeFileSync(
      fakeWrapper,
      [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        `fs.writeFileSync(${JSON.stringify(wrapperMarker)}, JSON.stringify({ cwd: process.env.PI_FABRIC_LAUNCH_CWD, runId: process.env.PI_FABRIC_LAUNCH_RUN_ID }));`,
        "const [cmd, ...args] = process.argv.slice(2);",
        "const res = spawnSync(cmd, args, { stdio: 'inherit' });",
        "process.exit(res.status ?? 1);",
      ].join("\n"),
      { mode: 0o755 },
    );

    const fakeClaude = path.join(root, "fake-claude.mjs");
    fs.writeFileSync(
      fakeClaude,
      [
        "#!/usr/bin/env node",
        "import readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.once('line', () => {",
        "  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-1', model: 'claude-sonnet-4-6' }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'external-claude-ok' }], usage: { input_tokens: 5, output_tokens: 3 } } }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'external-claude-ok', total_cost_usd: 0.001, num_turns: 1, usage: { input_tokens: 5, output_tokens: 3 } }) + '\\n');",
        "  rl.close();",
        "});",
      ].join("\n"),
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({
        agents: {
          notifyOnComplete: false,
          launchWrapper: [process.execPath, fakeWrapper],
          claude: { binary: fakeClaude, model: "claude/claude-sonnet-4-6" },
        },
      }),
      "utf8",
    );

    const offline = createOfflineModels((ctx) => {
      const last = ctx.messages.at(-1);
      if (last?.role === "toolResult") {
        return fauxAssistantMessage(`final:${lastMessageText(ctx.messages)}`);
      }
      const code = [
        `const child = await agents.run({ name: "ext-claude", runner: "claude", tools: ["read"], task: "hello" });`,
        `await agents.spawn({ name: "unattended", runner: "claude", tools: ["read"], task: "hello" });`,
        `const listed = await agents.list();`,
        `return { status: child.status, text: child.text, listedCount: listed.length };`,
      ].join("\n");
      return fauxAssistantMessage([fauxToolCall("fabric_exec", { code })], { stopReason: "toolUse" });
    });

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testext01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testext01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const parent = await client!.createConversation({
      cwd: workDir,
      kind: "session",
      fullCodeMode: true,
      recursive: true,
    });
    await client!.submit({ conversationId: parent.id, content: "run-external-child" });
    const settled = await client!.wait(parent.id, 20_000);
    expect(settled.status).toBe("done");
    expect(settled.text).toContain("external-claude-ok");
    expect(settled.text).toContain("completed");
    await vi.waitFor(async () => {
      expect(await server.status()).toMatchObject({ totalConversations: 3, activeConversations: 0 });
    }, { timeout: 10_000 });
    expect(fs.existsSync(wrapperMarker)).toBe(true);
    const seen = JSON.parse(fs.readFileSync(wrapperMarker, "utf8")) as { cwd?: string; runId?: string };
    expect(seen.cwd).toBe(fs.realpathSync(workDir));
    expect(typeof seen.runId).toBe("string");
  });

  it.skipIf(process.platform === "win32")("preserves the live daemon socket when a racing start fails (#505)", async () => {
    const offline = createOfflineModels(() => fauxAssistantMessage("ok"));
    const { agentDir, runtimeDir, stateDir, server } = await startTestDaemon(offline);

    // Even if owner.json is missing (the race window between listen() and owner
    // write), a second server start must refuse without unlinking the live socket.
    fs.rmSync(server.paths.ownerPath, { force: true });
    await expect(FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "testbuild01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
    })).rejects.toThrow(/already running|EADDRINUSE/i);

    expect(fs.existsSync(server.paths.socketPath)).toBe(true);
    // A fresh connection still reaches the surviving daemon.
    const reached = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection(server.paths.socketPath);
      sock.once("connect", () => { sock.destroy(); resolve(true); });
      sock.once("error", () => { sock.destroy(); resolve(false); });
    });
    expect(reached).toBe(true);
  });

  it.skipIf(process.platform === "win32" || !fs.existsSync(path.resolve("dist/daemon.js")))("serializes concurrent daemon cold starts onto one daemon without orphaning d.sock (#505)", async () => {
    const { FabricDaemonClient: DistDaemonClient } = await import(
      pathToFileURL(path.resolve("dist/daemon.js")).href
    ) as typeof import("../src/daemon.js");
    const root = makeTempDir("pf-daemon-cold-race-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const buildHash = "coldrace01";
    const opts = {
      agentDir,
      runtimeDir,
      stateDir,
      buildHash,
      maxShards: 1,
      idleExitMs: 0,
      startupTimeoutMs: 25_000,
    };

    const clients = await Promise.all(
      Array.from({ length: 6 }, () => DistDaemonClient.ensureConnected(opts)),
    );
    cleanups.push(async () => {
      await clients[0]!.shutdown().catch(() => undefined);
      for (const client of clients) client.close();
    });

    const statuses = await Promise.all(clients.map((client) => client.status()));
    const pids = new Set(statuses.map((status) => status.pid));
    expect(pids.size).toBe(1);

    const socketPath = path.join(runtimeDir, "d.sock");
    expect(fs.existsSync(socketPath)).toBe(true);
    const logPath = path.join(runtimeDir, "daemon.log");
    const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    expect(logText).not.toContain("EADDRINUSE");

    const lateClient = await DistDaemonClient.connectExisting(opts);
    expect(lateClient).toBeDefined();
    expect((await lateClient!.status()).pid).toBe([...pids][0]);
    lateClient!.close();
  }, 30_000);
});
