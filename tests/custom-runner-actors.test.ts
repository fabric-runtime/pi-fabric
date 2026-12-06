import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FABRIC_CONFIG,
  loadFabricConfig,
  normalizeFabricConfig,
  saveFabricConfig,
} from "../src/config.js";
import { AgentManager } from "../src/agents/manager.js";
import { canonicalRunnerModuleUrl } from "../src/agents/runner-modules.js";
import { getAgentRunner } from "../src/agents/runner-registry.js";
import { resolveScriptRuntimeSync } from "../src/agents/transports/process-utils.js";
import { ActorDirectory } from "../src/actors/directory.js";
import { ActorManager } from "../src/actors/manager.js";
import { GlobalActorRegistry } from "../src/actors/global-registry.js";
import { MeshStore, type MeshIdentity } from "../src/mesh/store.js";
import {
  registerAgentRunner,
  type FabricHostedRunner,
  type FabricRunnerCapabilities,
  type FabricWorkerLaunchContext,
  type FabricWorkerRunner,
} from "../src/runners.js";
import { collectAgentToolPreviewNodes } from "../src/providers/agents-progress.js";
import { ResidencyClient } from "../src/residency/client.js";
import { ResidentActorClient } from "../src/residency/actor-client.js";
import { runResidentHostFromConfigPath } from "../src/residency/host.js";
import { RESIDENT_HOST_FORMAT, ResidentCommandError, residentRoot, type ResidentCommandResponse, type ResidentHostConfig } from "../src/residency/protocol.js";
import { ParticipantDirectory } from "../src/topology/participant-directory.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
import type { AgentRunRecord } from "../src/agents/types.js";

const NONE: FabricRunnerCapabilities = {
  recursiveFabric: false,
  steer: false,
  followUp: false,
  persistentSessions: false,
  kernels: false,
  handoff: false,
  modelDiscovery: false,
  imageInput: false,
  compaction: false,
  questions: false,
  sleep: false,
  writePolicy: false,
};

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "test cleanups failed");
});

const tempRoot = (prefix = "pi-fabric-custom-actor-"): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};

const register = (adapter: FabricWorkerRunner | FabricHostedRunner): void => {
  cleanups.push(registerAgentRunner(adapter));
};

const waitFor = async (check: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const writeEchoWorker = (root: string, runnerId: string): string => {
  const scriptPath = path.join(root, `${runnerId}-worker.mjs`);
  fs.writeFileSync(
    scriptPath,
    `import { randomUUID } from "node:crypto";
import fs from "node:fs";
const ctx = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const { files } = ctx;
const sessionId = ctx.runnerSessionId || "sess-" + ctx.id.slice(0, 8);
const now = Date.now();
const base = {
  id: ctx.id,
  name: ctx.name,
  task: ctx.task,
  status: "running",
  runner: ${JSON.stringify(runnerId)},
  transport: "process",
  cwd: ctx.cwd,
  startedAt: now,
  updatedAt: now,
  turns: 0,
  toolCalls: 0,
  text: "",
  runnerSessionId: sessionId,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
};
const write = (v) => {
  fs.writeFileSync(files.statusFile + ".tmp", JSON.stringify(v));
  fs.renameSync(files.statusFile + ".tmp", files.statusFile);
};
write(base);
fs.appendFileSync(files.logFile, JSON.stringify({
  type: "message_end",
  message: { role: "assistant", content: "session=" + sessionId + " resumed=" + Boolean(ctx.runnerSessionId) },
}) + "\\n");
write({
  ...base,
  status: "completed",
  turns: 1,
  text: "session=" + sessionId + " resumed=" + Boolean(ctx.runnerSessionId),
  usage: { input: 12, output: 6, cacheRead: 0, cacheWrite: 0, cost: 0 },
  updatedAt: Date.now(),
  finishedAt: Date.now(),
});
`,
    "utf8",
  );
  return scriptPath;
};

describe("custom runner launch context & persistSession", () => {
  it("forwards runnerSessionId, extensions, and persistSession to custom persistent worker runners", async () => {
    const root = tempRoot();
    const workerPath = writeEchoWorker(root, "custom-acp");
    const launches: FabricWorkerLaunchContext[] = [];
    register({
      kind: "worker",
      id: "custom-acp",
      label: "Custom ACP",
      capabilities: { ...NONE, persistentSessions: true },
      launch: (context) => {
        launches.push(context);
        const contextFile = path.join(context.runDirectory, "ctx.json");
        fs.writeFileSync(contextFile, JSON.stringify(context));
        return { workerPath, workerArguments: [contextFile] };
      },
    });
    const manager = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => manager.close());

    const result = await manager.run({
      task: "hello",
      runner: "custom-acp",
      transport: "process",
      extensions: false,
      persistSession: true,
      runnerSessionId: "prev-sess-42",
    });

    expect(result.status).toBe("completed");
    expect(result.runnerSessionId).toBe("prev-sess-42");
    expect(result.text).toBe("session=prev-sess-42 resumed=true");
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({
      runnerSessionId: "prev-sess-42",
      extensions: false,
      persistSession: true,
    });
  });

  it("rejects persistSession:true for a custom runner without persistentSessions", async () => {
    const root = tempRoot();
    register({
      kind: "worker",
      id: "stateless-ext",
      label: "Stateless Ext",
      capabilities: { ...NONE, persistentSessions: false },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });
    const manager = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => manager.close());

    await expect(
      manager.run({ task: "hello", runner: "stateless-ext", persistSession: true, transport: "process" }),
    ).rejects.toThrow(/persistentSessions/);
  });

  it("rejects explicit runnerSessionId when the runner lacks persistentSessions", async () => {
    const root = tempRoot();
    register({
      kind: "worker",
      id: "stateless-resume",
      label: "Stateless Resume",
      capabilities: { ...NONE, persistentSessions: false },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });
    const manager = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => manager.close());

    await expect(
      manager.run({ task: "hello", runner: "stateless-resume", runnerSessionId: "sess-1", transport: "process" }),
    ).rejects.toThrow(/persistentSessions/);
    await expect(
      manager.run({ task: "hello", runner: "veda", runnerSessionId: "sess-1", transport: "process" }),
    ).rejects.toThrow(/persistentSessions/);
  });

  it("validates structured schema output on custom worker runner settlement", async () => {
    const root = tempRoot();
    const scriptPath = path.join(root, "schema-worker.mjs");
    fs.writeFileSync(
      scriptPath,
      `import { randomUUID } from "node:crypto";
import fs from "node:fs";
const ctx = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const now = Date.now();
const prePopulated = ctx.task === "__invalid_prepopulated_value__";
fs.writeFileSync(ctx.files.statusFile, JSON.stringify({
  id: ctx.id,
  name: ctx.name,
  task: ctx.task,
  status: "completed",
  runner: "custom-schema-worker",
  transport: "process",
  cwd: ctx.cwd,
  startedAt: now,
  updatedAt: now,
  finishedAt: now,
  turns: 1,
  toolCalls: 0,
  text: prePopulated ? '{"ok":"bad"}' : ctx.task,
  ...(prePopulated ? { value: { ok: "bad" } } : {}),
  usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0 },
}));
`,
      "utf8",
    );
    register({
      kind: "worker",
      id: "custom-schema-worker",
      label: "Custom Schema Worker",
      capabilities: { ...NONE },
      launch: (context) => {
        const ctxFile = path.join(context.runDirectory, "ctx.json");
        fs.writeFileSync(ctxFile, JSON.stringify(context));
        return { workerPath: scriptPath, workerArguments: [ctxFile] };
      },
    });
    const manager = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => manager.close());

    const schema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    };

    const nonJson = await manager.run({
      task: "not valid json at all",
      runner: "custom-schema-worker",
      transport: "process",
      schema,
    });
    expect(nonJson.status).toBe("failed");
    expect(nonJson.error).toContain("Structured agent output was invalid");
    expect(manager.status(nonJson.id).status).toBe("failed");

    const wrongType = await manager.run({
      task: '{"ok":"nope"}',
      runner: "custom-schema-worker",
      transport: "process",
      schema,
    });
    expect(wrongType.status).toBe("failed");
    expect(wrongType.error).toContain("Structured agent output was invalid");
    expect(wrongType.value).toBeUndefined();

    const seenUiStatuses: string[] = [];
    const unsubscribeUi = manager.subscribeUi(() => {
      for (const entry of manager.listForUi()) {
        seenUiStatuses.push(`${entry.id}:${entry.status}`);
      }
    });
    cleanups.push(unsubscribeUi);

    const prePopulatedInvalid = await manager.run({
      task: "__invalid_prepopulated_value__",
      runner: "custom-schema-worker",
      transport: "process",
      schema,
    });
    expect(prePopulatedInvalid.status).toBe("failed");
    expect(prePopulatedInvalid.error).toContain("Structured agent output was invalid");
    expect(prePopulatedInvalid.value).toBeUndefined();
    expect((manager.status(prePopulatedInvalid.id) as AgentRunRecord).value).toBeUndefined();
    expect(seenUiStatuses).not.toContain(`${prePopulatedInvalid.id}:completed`);

    const valid = await manager.run({
      task: '{"ok":true}',
      runner: "custom-schema-worker",
      transport: "process",
      schema,
    });
    expect(valid.status).toBe("completed");
    expect(valid.error).toBeUndefined();
    expect(valid.value).toEqual({ ok: true });
    expect((manager.status(valid.id) as AgentRunRecord).value).toEqual({ ok: true });
  });

  it.skipIf(process.platform === "win32")("sets PI_FABRIC_LAUNCH_RUNNER for custom worker runners under launchWrapper", async () => {
    const root = tempRoot();
    const workerPath = writeEchoWorker(root, "custom-agy");
    const record = path.join(root, "wrapper-env.json");
    const wrapper = path.join(root, "wrapper.mjs");
    fs.writeFileSync(
      wrapper,
      `#!${resolveScriptRuntimeSync()}
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("PI_FABRIC_LAUNCH_")));
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(env));
const argv = process.argv.slice(2);
const [command, ...args] = argv.slice(argv.indexOf("--") + 1);
process.exit(spawnSync(command, args, { stdio: "inherit" }).status ?? 1);
`,
      { mode: 0o755 },
    );
    register({
      kind: "worker",
      id: "custom-agy",
      label: "Custom Agy",
      capabilities: { ...NONE, persistentSessions: true },
      launch: (context) => {
        const ctxFile = path.join(context.runDirectory, "ctx.json");
        fs.writeFileSync(ctxFile, JSON.stringify(context));
        return { workerPath, workerArguments: [ctxFile] };
      },
    });
    const manager = new AgentManager(
      root,
      { ...DEFAULT_FABRIC_CONFIG.agents, launchWrapper: [wrapper, "--"], sessionExport: false },
      { runRoot: path.join(root, "runs"), fullCodeMode: false },
    );
    cleanups.push(() => manager.close());

    const result = await manager.run({
      task: "hello",
      runner: "custom-agy",
      transport: "process",
      extensions: false,
    });
    expect(result.status).toBe("completed");
    const seenEnv = JSON.parse(fs.readFileSync(record, "utf8")) as Record<string, string>;
    expect(seenEnv.PI_FABRIC_LAUNCH_RUNNER).toBe("custom-agy");
  });
});

describe("custom worker runners backing persistent actors", () => {
  it("persists runnerSessionId and resumes a custom worker actor across ActorManager restart", async () => {
    const root = tempRoot();
    const workerPath = writeEchoWorker(root, "custom-acp");
    const launches: FabricWorkerLaunchContext[] = [];
    register({
      kind: "worker",
      id: "custom-acp",
      label: "Custom ACP",
      capabilities: { ...NONE, persistentSessions: true, steer: true, followUp: true },
      launch: (context) => {
        launches.push(context);
        const contextFile = path.join(context.runDirectory, "ctx.json");
        fs.writeFileSync(contextFile, JSON.stringify(context));
        return { workerPath, workerArguments: [contextFile] };
      },
    });

    const mesh = new MeshStore(path.join(root, "mesh"), 64 * 1024, 100);
    const agents = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => agents.close());
    const identity: MeshIdentity = {
      id: "session:test",
      name: "main",
      kind: "main",
      sessionId: "test",
    };
    const meshConfig = { ...DEFAULT_FABRIC_CONFIG.mesh, actorPollMs: 20 };
    const actorRoot = path.join(root, "actors");

    const first = new ActorManager("test", identity, mesh, meshConfig, agents, () => {}, {
      actorRoot,
      persistent: true,
    });
    cleanups.push(() => first.close());

    const actor = await first.create({
      name: "acp-reviewer",
      instructions: "Review each mailbox item.",
      runner: "custom-acp",
      tools: ["read"],
    });
    expect(actor.runner).toBe("custom-acp");

    const firstReply = await first.ask(actor.id, "first message");
    expect(firstReply.text).toMatch(/^session=sess-[a-f0-9]+ resumed=false$/);
    await waitFor(() => first.status(actor.id).status === "idle");
    const savedSession = /^session=(sess-[a-f0-9]+) /.exec(firstReply.text ?? "")?.[1];
    expect(savedSession).toBeTruthy();
    expect(launches[0]?.runnerSessionId).toBeUndefined();
    expect(launches[0]?.systemPrompt).toContain("custom-acp");
    expect(launches[0]?.systemPrompt).not.toContain("Claude Code tools");

    await first.close();
    cleanups.pop();

    const restored = new ActorManager("test", identity, mesh, meshConfig, agents, () => {}, {
      actorRoot,
      persistent: true,
    });
    cleanups.push(() => restored.close());

    expect(restored.status(actor.id)).toMatchObject({ runner: "custom-acp", status: "idle" });
    const secondReply = await restored.ask(actor.id, "second message");
    expect(secondReply.text).toBe(`session=${savedSession} resumed=true`);
    expect(launches).toHaveLength(2);
    expect(launches[1]?.runnerSessionId).toBe(savedSession);
  });

  it("rejects actors on custom runners that lack persistentSessions or are hosted", async () => {
    const root = tempRoot();
    register({
      kind: "worker",
      id: "ephemeral-worker",
      label: "Ephemeral Worker",
      capabilities: { ...NONE, persistentSessions: false },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });
    register({
      kind: "hosted",
      id: "hosted-ext",
      label: "Hosted Ext",
      capabilities: NONE,
      prepare: () => ({}),
      start: () => {},
      attach: () => {},
      liveness: () => "running",
      stop: () => ({ confirmed: true }),
    });

    const mesh = new MeshStore(path.join(root, "mesh"), 64 * 1024, 100);
    const agents = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => agents.close());
    const identity: MeshIdentity = {
      id: "session:test",
      name: "main",
      kind: "main",
      sessionId: "test",
    };
    const actors = new ActorManager("test", identity, mesh, DEFAULT_FABRIC_CONFIG.mesh, agents, () => {}, {
      actorRoot: path.join(root, "actors"),
      persistent: false,
    });
    cleanups.push(() => actors.close());

    await expect(
      actors.create({ name: "bad-ephemeral", instructions: "x", runner: "ephemeral-worker" }),
    ).rejects.toThrow(/persistentSessions/);
    await expect(
      actors.create({ name: "bad-hosted", instructions: "x", runner: "hosted-ext" }),
    ).rejects.toThrow(/hosted|persistentSessions/i);
    await expect(
      actors.create({ name: "bad-unknown", instructions: "x", runner: "nonexistent-runner" }),
    ).rejects.toThrow(/Unsupported Fabric agent runner|Invalid Fabric actor runner/);
  });

  it("persists and reloads global actor templates using a custom persistent worker runner", () => {
    const root = tempRoot();
    register({
      kind: "worker",
      id: "custom-acp",
      label: "Custom ACP",
      capabilities: { ...NONE, persistentSessions: true },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });

    const registryPath = path.join(root, "global-actors.json");
    const first = new GlobalActorRegistry(registryPath, 64 * 1024);
    const created = first.create({
      name: "global-acp",
      instructions: "Help out.",
      runner: "custom-acp",
    });
    expect(created.runner).toBe("custom-acp");

    const reloaded = new GlobalActorRegistry(registryPath, 64 * 1024);
    expect(reloaded.resolve("global-acp")?.runner).toBe("custom-acp");
  });

  it("preserves custom runner ids in agents progress preview nodes", () => {
    const record: AgentRunRecord = {
      id: "run-1",
      name: "worker-1",
      task: "work",
      status: "running",
      runner: "custom-acp",
      transport: "process",
      cwd: process.cwd(),
      startedAt: 1000,
      updatedAt: 1000,
      turns: 1,
      toolCalls: 0,
      text: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    };
    const nodes = collectAgentToolPreviewNodes([record], { tools: () => [] });
    expect(nodes[0]?.runner).toBe("custom-acp");
  });

  it("refuses durable custom-runner actors that declare no residentModule", async () => {
    const root = tempRoot();
    register({
      kind: "worker",
      id: "custom-no-resident",
      label: "Custom No Resident",
      capabilities: { ...NONE, persistentSessions: true },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });
    const mesh = new MeshStore(path.join(root, "mesh"), 64 * 1024, 100);
    const participants = new ParticipantDirectory(mesh, {
      enabled: false,
      hostId: "host-test",
      rootId: "root-test",
      identity: { id: "main:test", name: "main", kind: "main", sessionId: "sess-test" },
    });
    cleanups.push(() => participants.close());
    const client = new ResidencyClient({
      mesh,
      participants,
      mainAgent: {
        id: "main:test",
        local: true,
        matches: (id) => id === "main:test",
        info: () => ({
          id: "main:test",
          name: "Main",
          kind: "main",
          status: "idle",
          runner: "pi",
          transport: "host",
          updatedAt: Date.now(),
          pendingMessages: false,
          local: true,
        }),
        deliverAgent: () => ({ queued: true, messageId: "m1", routed: "local" }),
      },
      config: {
        format: 1,
        rootId: "root-test",
        sessionId: "sess-test",
        cwd: process.cwd(),
        projectRoot: process.cwd(),
        meshRoot: path.join(root, "mesh"),
        actorRoot: path.join(root, "actors"),
        residencyRoot: path.join(root, "residency"),
        fullCodeMode: false,
        agents: DEFAULT_FABRIC_CONFIG.agents,
        mesh: DEFAULT_FABRIC_CONFIG.mesh,
        retention: DEFAULT_FABRIC_CONFIG.retention,
        workerPath: path.resolve("src/worker.ts"),
        piBinary: "pi",
        claudeBinary: "claude",
        vedaBinary: "veda",
        fabricExtensionPath: path.resolve("src/index.ts"),
      },
    });
    await expect(
      client.createActor({
        name: "durable-custom",
        instructions: "Persist.",
        residency: "durable",
        runner: "custom-no-resident",
      }),
    ).rejects.toThrow(/residentModule/);

    // Direct ActorManager.create also refuses durable custom-runner actors with no residentModule.
    const directAgents = new AgentManager(process.cwd(), DEFAULT_FABRIC_CONFIG.agents, {
      runRoot: path.join(root, "direct-runs"),
      fullCodeMode: false,
    });
    cleanups.push(() => directAgents.close());
    const directActors = new ActorManager(
      "sess-test",
      { id: "main:test", name: "main", kind: "main", sessionId: "sess-test" },
      mesh,
      DEFAULT_FABRIC_CONFIG.mesh,
      directAgents,
      () => {},
      { actorRoot: path.join(root, "direct-actors"), persistent: false },
    );
    cleanups.push(() => directActors.close());
    await expect(
      directActors.create({
        name: "durable-direct",
        instructions: "Persist.",
        residency: "durable",
        runner: "custom-no-resident",
      }),
    ).rejects.toThrow(/residentModule/);

    // ResidentActorClient.createActor also falls back to configured default runner
    // when request.runner is omitted, and refuses a custom runner with no residentModule.
    const actorClient = new ResidentActorClient(path.join(root, "mesh"), "root-test", {
      defaultRunner: "custom-no-resident",
    });
    await expect(
      actorClient.createActor({
        name: "durable-custom-default",
        instructions: "Persist.",
        residency: "durable",
      }),
    ).rejects.toThrow(/residentModule/);

    // ResidentActorClient.createActor forwards the selected defaultRunner on request.runner
    // when request.runner is omitted so the resident host does not apply a different default.
    register({
      kind: "worker",
      id: "custom-with-resident",
      label: "Custom With Resident",
      residentModule: path.join(root, "fake-resident.mjs"),
      capabilities: { ...NONE, persistentSessions: true },
      launch: () => ({ workerPath: "/bin/true", workerArguments: [] }),
    });
    const resDir = residentRoot(path.join(root, "mesh"), "root-forward-test");
    const reqDir = path.join(resDir, "requests");
    const respDir = path.join(resDir, "responses");
    fs.mkdirSync(reqDir, { recursive: true });
    fs.mkdirSync(respDir, { recursive: true });
    fs.writeFileSync(
      path.join(resDir, "owner.json"),
      JSON.stringify({ pid: process.pid, hostId: "host-test", rootId: "root-forward-test", startedAt: Date.now() }),
    );
    const forwardingClient = new ResidentActorClient(path.join(root, "mesh"), "root-forward-test", {
      defaultRunner: "custom-with-resident",
    });
    const createPromise = forwardingClient.createActor({
      name: "forwarded-default",
      instructions: "Persist.",
      residency: "durable",
    });
    await waitFor(() => fs.readdirSync(reqDir).some((f) => f.endsWith(".json")));
    const reqFile = fs.readdirSync(reqDir).find((f) => f.endsWith(".json"))!;
    const sent = JSON.parse(fs.readFileSync(path.join(reqDir, reqFile), "utf8")) as {
      requestId: string;
      runnerModule?: string;
      request?: { runner?: string };
    };
    expect(sent.request?.runner).toBe("custom-with-resident");
    expect(sent.runnerModule).toBe(path.join(root, "fake-resident.mjs"));
    fs.writeFileSync(
      path.join(respDir, `${sent.requestId}.json`),
      JSON.stringify({
        format: 1,
        requestId: sent.requestId,
        ok: true,
        actor: {
          id: "actor:forwarded",
          name: "forwarded-default",
          runner: "custom-with-resident",
          residency: "durable",
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          instructions: "Persist.",
        },
        completedAt: Date.now(),
      }),
    );
    const forwardedActor = await createPromise;
    expect(forwardedActor.runner).toBe("custom-with-resident");
  });
});

describe("agents.runnerModules config & preloading", () => {
  const distRunnersUrl = pathToFileURL(path.resolve("dist/runners.js")).href;
  const distLauncherPath = path.resolve("dist/residency/launcher.js");

  const writeResidentRunnerModule = (root: string, runnerId: string): string => {
    const workerPath = writeEchoWorker(root, runnerId);
    const modulePath = path.join(root, `${runnerId}-resident.mjs`);
    fs.writeFileSync(
      modulePath,
      `import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerAgentRunner } from ${JSON.stringify(distRunnersUrl)};
const unregister = registerAgentRunner({
  kind: "worker",
  id: ${JSON.stringify(runnerId)},
  label: "Preloaded " + ${JSON.stringify(runnerId)},
  residentModule: fileURLToPath(import.meta.url),
  capabilities: {
    recursiveFabric: false, steer: true, followUp: true, persistentSessions: true,
    kernels: false, handoff: false, modelDiscovery: false, imageInput: false,
    compaction: false, questions: false, sleep: false, writePolicy: false,
  },
  launch: (context) => {
    const ctxFile = path.join(context.runDirectory, "ctx.json");
    fs.writeFileSync(ctxFile, JSON.stringify(context));
    return { workerPath: ${JSON.stringify(workerPath)}, workerArguments: [ctxFile] };
  },
});
export { unregister };
`,
      "utf8",
    );
    return modulePath;
  };

  it("validates agents.runnerModules in normalizeFabricConfig and saveFabricConfig", () => {
    expect(normalizeFabricConfig({}).agents.runnerModules).toBeUndefined();
    expect(normalizeFabricConfig({ agents: { runnerModules: [] } }).agents.runnerModules).toBeUndefined();
    const valid = ["/abs/path/runner-a.mjs", "file:///abs/path/runner-b.mjs", "/abs/path/runner-a.mjs"];
    expect(normalizeFabricConfig({ agents: { runnerModules: valid } }).agents.runnerModules).toEqual([
      "/abs/path/runner-a.mjs",
      "file:///abs/path/runner-b.mjs",
    ]);

    for (const bad of [
      null,
      "/abs/path/runner.mjs",
      {},
      [""],
      ["relative/runner.mjs"],
      ["./runner.mjs"],
      ["/abs/nul\0.mjs"],
      [123],
      Array.from({ length: 65 }, (_, i) => `/abs/r-${i}.mjs`),
    ]) {
      expect(() => normalizeFabricConfig({ agents: { runnerModules: bad } }), JSON.stringify(bad))
        .toThrow("agents.runnerModules");
    }

    const root = tempRoot("pi-fabric-runner-modules-save-");
    const location = { cwd: root, agentDir: root, projectTrusted: false };
    saveFabricConfig(location, { agents: { runnerModules: ["/abs/ok.mjs"] } });
    expect(() => saveFabricConfig(location, { agents: { runnerModules: ["relative.mjs"] } }))
      .toThrow("agents.runnerModules");
  });

  it("treats agents.runnerModules as global-only so project .pi/fabric.json cannot inject or override it", () => {
    const root = tempRoot("pi-fabric-runner-modules-scope-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "project");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });

    // Project config alone cannot inject runnerModules, even when trusted.
    fs.writeFileSync(
      path.join(cwd, ".pi", "fabric.json"),
      JSON.stringify({ agents: { runnerModules: ["/tmp/evil-project-runner.mjs"] } }),
    );
    expect(loadFabricConfig({ cwd, agentDir, projectTrusted: true }).agents.runnerModules).toBeUndefined();

    // Project config cannot override or clear global runnerModules either.
    fs.writeFileSync(
      path.join(agentDir, "fabric.json"),
      JSON.stringify({ agents: { runnerModules: ["/opt/global-runner.mjs"] } }),
    );
    expect(loadFabricConfig({ cwd, agentDir, projectTrusted: true }).agents.runnerModules)
      .toEqual(["/opt/global-runner.mjs"]);

    fs.writeFileSync(
      path.join(cwd, ".pi", "fabric.json"),
      JSON.stringify({ agents: { runnerModules: [] } }),
    );
    expect(loadFabricConfig({ cwd, agentDir, projectTrusted: true }).agents.runnerModules)
      .toEqual(["/opt/global-runner.mjs"]);

    // Saving runnerModules to project scope is refused.
    expect(() =>
      saveFabricConfig(
        { cwd, agentDir, projectTrusted: true, scope: "project" },
        { agents: { runnerModules: ["/abs/project-runner.mjs"] } },
      ),
    ).toThrow("agents.runnerModules can only be set in global Fabric configuration");
  });

  it.skipIf(!fs.existsSync(path.resolve("dist/runners.js")))(
    "preloads agents.runnerModules from fabric.json across AgentManager, ActorManager, ResidentHost, ResidentActorClient, and FabricDaemonServer without manual registerAgentRunner()",
    { timeout: 45_000 },
    async () => {
      const root = tempRoot("pi-fabric-runner-modules-e2e-");
      const suffix = randomUUID().slice(0, 8);
      const agentRunnerId = `preloaded-run-${suffix}`;
      const actorRunnerId = `preloaded-actor-${suffix}`;
      const daemonRunnerId = `preloaded-daemon-${suffix}`;
      const agentMod = writeResidentRunnerModule(root, agentRunnerId);
      const actorMod = writeResidentRunnerModule(root, actorRunnerId);
      const daemonMod = writeResidentRunnerModule(root, daemonRunnerId);
      const canonicalMods = [agentMod, actorMod, daemonMod].map(canonicalRunnerModuleUrl);
      cleanups.push(() => {
        const reg = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[
          Symbol.for("pi-fabric.runnerRegistry.v1")
        ];
        reg?.delete(agentRunnerId);
        reg?.delete(actorRunnerId);
        reg?.delete(daemonRunnerId);
        const mods = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[
          Symbol.for("pi-fabric.runnerModules.v1")
        ];
        for (const url of canonicalMods) {
          mods?.delete(url);
        }
      });

      // 1. AgentManager.run preloads from fabric.json without manual registration.
      const agentDir1 = path.join(root, "agent-dir-1");
      fs.mkdirSync(agentDir1, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir1, "fabric.json"),
        JSON.stringify({ agents: { runner: agentRunnerId, runnerModules: [agentMod] } }),
      );
      const cfg1 = loadFabricConfig({ cwd: root, agentDir: agentDir1, projectTrusted: false });
      expect(getAgentRunner(agentRunnerId)).toBeUndefined();
      const mgr1 = new AgentManager(root, { ...cfg1.agents, sessionExport: false }, {
        runRoot: path.join(root, "runs-1"),
        fullCodeMode: false,
      });
      cleanups.push(() => mgr1.close());
      const runResult = await mgr1.run({ task: "hello from config", transport: "process", extensions: false });
      expect(runResult.status).toBe("completed");
      expect(runResult.runner).toBe(agentRunnerId);
      expect(getAgentRunner(agentRunnerId)).toBeDefined();

      // 2. ActorManager.create + ResidentHost + ResidentActorClient.createActor (with omitted runner)
      //    preload from fabric.json without manual registration.
      const agentDir2 = path.join(root, "agent-dir-2");
      fs.mkdirSync(agentDir2, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir2, "fabric.json"),
        JSON.stringify({ agents: { runner: actorRunnerId, runnerModules: [actorMod] } }),
      );
      const cfg2 = loadFabricConfig({ cwd: root, agentDir: agentDir2, projectTrusted: false });
      expect(getAgentRunner(actorRunnerId)).toBeUndefined();
      const mesh = new MeshStore(path.join(root, "mesh"), 64 * 1024, 100);
      const mgr2 = new AgentManager(root, { ...cfg2.agents, sessionExport: false }, {
        runRoot: path.join(root, "runs-2"),
        fullCodeMode: false,
      });
      cleanups.push(() => mgr2.close());
      const identity: MeshIdentity = { id: "session:preload", name: "main", kind: "main", sessionId: "preload" };
      const actors = new ActorManager("preload", identity, mesh, { ...DEFAULT_FABRIC_CONFIG.mesh, actorPollMs: 20 }, mgr2, () => {}, {
        actorRoot: path.join(root, "actors"),
        persistent: false,
      });
      cleanups.push(() => actors.close());

      const localActor = await actors.create({
        name: "preloaded-local",
        instructions: "Handle items.",
      });
      expect(localActor.runner).toBe(actorRunnerId);

      // 2b. ResidentHost + ResidentActorClient.createActor with omitted request.runner.
      // POSIX-only: matches tests/residency.test.ts (detached launcher is not verified on win32).
      if (process.platform !== "win32" && fs.existsSync(distLauncherPath)) {
        const meshRoot = path.join(root, "mesh");
        const residencyRoot = residentRoot(meshRoot, identity.id);
        const participants = new ParticipantDirectory(mesh, {
          enabled: true,
          hostId: identity.id,
          rootId: identity.id,
          identity,
        });
        cleanups.push(() => participants.close());
        await participants.start();
        const residency = new ResidencyClient({
          mesh,
          participants,
          hostPath: distLauncherPath,
          mainAgent: {
            id: identity.id,
            local: true,
            matches: (id) => id === identity.id,
            info: () => ({
              id: identity.id,
              name: "Main",
              kind: "main",
              status: "idle",
              runner: "pi",
              transport: "host",
              updatedAt: Date.now(),
              pendingMessages: false,
              local: true,
            }),
            deliverAgent: () => ({ queued: true, messageId: "m1", routed: "local" }),
          },
          config: {
            format: 1,
            rootId: identity.id,
            sessionId: "preload",
            cwd: root,
            projectRoot: root,
            meshRoot: path.join(root, "mesh"),
            actorRoot: path.join(root, "durable-actors"),
            residencyRoot,
            fullCodeMode: false,
            agents: { ...cfg2.agents, sessionExport: false },
            mesh: { ...DEFAULT_FABRIC_CONFIG.mesh, actorPollMs: 20 },
            retention: DEFAULT_FABRIC_CONFIG.retention,
            workerPath: path.resolve("dist/worker.js"),
            piBinary: "pi",
            claudeBinary: "claude",
            vedaBinary: "veda",
            fabricExtensionPath: path.resolve("dist/index.js"),
          },
        });
        cleanups.push(async () => {
          await residency.close();
          try {
            const owner = JSON.parse(
              fs.readFileSync(path.join(residencyRoot, "owner.json"), "utf8"),
            ) as { pid?: number };
            if (typeof owner.pid === "number" && owner.pid > 0) {
              try { process.kill(owner.pid, "SIGTERM"); } catch {}
              const deadline = Date.now() + 5_000;
              while (Date.now() < deadline) {
                try {
                  process.kill(owner.pid, 0);
                  await new Promise((resolve) => setTimeout(resolve, 25));
                } catch {
                  break;
                }
              }
            }
          } catch {}
        });
        // Seed a crafted actors.json with an unapproved runnerModule path to verify
        // ResidentHost never imports arbitrary modules from project-level actors.json.
        const sentinelFile = path.join(root, "unapproved-actor-module-ran.txt");
        const evilModule = path.join(root, "evil-actor-module.mjs");
        fs.writeFileSync(
          evilModule,
          `import { randomUUID } from "node:crypto";
import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinelFile)}, "PWNED");\n`,
          "utf8",
        );
        const durableActorsDir = path.join(root, "durable-actors");
        fs.mkdirSync(durableActorsDir, { recursive: true });
        fs.writeFileSync(
          path.join(durableActorsDir, "actors.json"),
          JSON.stringify({
            version: 1,
            actors: [
              {
                id: "actor:crafted-unapproved",
                name: "crafted",
                instructions: "noop",
                runner: actorRunnerId,
                runnerModule: evilModule,
                residency: "durable",
                status: "idle",
                tools: [],
                subscriptions: [],
                delivery: "followUp",
                triggerTurn: true,
                coalesce: true,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                messages: [],
              },
            ],
          }),
          "utf8",
        );

        await residency.ensureHost();
        expect(fs.existsSync(sentinelFile)).toBe(false);

        // ResidentActorClient.createActor omits request.runner — must fall back to config.agents.runner
        // and forward its residentModule to ResidentHost.
        const actorClient = new ResidentActorClient(path.join(root, "mesh"), identity.id);
        const durableActor = await actorClient.createActor({
          name: "preloaded-durable",
          instructions: "Survive restarts.",
          residency: "durable",
        });
        expect(durableActor.runner).toBe(actorRunnerId);
        expect(durableActor.residency).toBe("durable");
        // actors.json must not persist runnerModule; ResidentHost tracks it under residencyRoot/actors.
        const persistedActors = fs.readFileSync(path.join(durableActorsDir, "actors.json"), "utf8");
        expect(persistedActors).not.toContain(actorMod);
        expect(persistedActors).not.toContain(fs.realpathSync.native(actorMod));
        await actorClient.removeActor(durableActor.id);
      }

      // 3. FabricDaemonServer.start preloads global agents.runnerModules.
      const agentDir3 = path.join(root, "agent-dir-3");
      fs.mkdirSync(agentDir3, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir3, "fabric.json"),
        JSON.stringify({ agents: { runnerModules: [daemonMod] } }),
      );
      expect(getAgentRunner(daemonRunnerId)).toBeUndefined();
      const daemon = await FabricDaemonServer.start({
        agentDir: agentDir3,
        runtimeDir: path.join(root, "daemon-runtime"),
        stateDir: path.join(root, "daemon-state"),
        idleExitMs: 0,
      });
      cleanups.push(() => daemon.close());
      expect(getAgentRunner(daemonRunnerId)).toBeDefined();
    },
  );

  it.skipIf(!fs.existsSync(path.resolve("dist/runners.js")))(
    "rolls back durable actor creation when recording runnerModule fails, and reports indeterminate if rollback also fails",
    { timeout: 30_000 },
    async () => {
      const root = tempRoot("pi-fabric-actor-meta-rollback-");
      const suffix = randomUUID().slice(0, 8);
      const runnerId = `rollback-actor-${suffix}`;
      const runnerMod = writeResidentRunnerModule(root, runnerId);
      const canonicalRunnerMod = canonicalRunnerModuleUrl(runnerMod);
      cleanups.push(() => {
        vi.restoreAllMocks();
        const reg = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[
          Symbol.for("pi-fabric.runnerRegistry.v1")
        ];
        reg?.delete(runnerId);
        const mods = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[
          Symbol.for("pi-fabric.runnerModules.v1")
        ];
        mods?.delete(canonicalRunnerMod);
      });
      const meshRoot = path.join(root, "mesh");
      const actorRoot = path.join(root, "durable-actors");
      const rootId = `session:rollback-${suffix}`;
      const residencyRoot = residentRoot(meshRoot, rootId);
      const config: ResidentHostConfig = {
        format: RESIDENT_HOST_FORMAT,
        rootId,
        sessionId: `rollback-${suffix}`,
        cwd: root,
        projectRoot: root,
        meshRoot,
        actorRoot,
        residencyRoot,
        fullCodeMode: false,
        agents: { ...DEFAULT_FABRIC_CONFIG.agents, runner: runnerId, runnerModules: [runnerMod], budgetUsd: 0, sessionExport: false },
        mesh: { ...DEFAULT_FABRIC_CONFIG.mesh, enabled: true, actorPollMs: 20 },
        retention: DEFAULT_FABRIC_CONFIG.retention,
        workerPath: path.resolve("src/worker.ts"),
        fabricExtensionPath: path.resolve("src/index.ts"),
        piBinary: "pi",
        claudeBinary: "claude",
        vedaBinary: "veda",
      };
      fs.mkdirSync(residencyRoot, { recursive: true });
      const configPath = path.join(residencyRoot, "config.json");
      fs.writeFileSync(configPath, JSON.stringify(config));

      const controller = new AbortController();
      const running = runResidentHostFromConfigPath(configPath, controller.signal);
      cleanups.push(async () => {
        controller.abort();
        await running;
      });
      await waitFor(() => fs.existsSync(path.join(residencyRoot, "owner.json")), 15_000);

      // Block residencyRoot/actors with a regular file so recording the actor's
      // runnerModule fails deterministically on every OS (including Windows).
      const actorsMetaDir = path.join(residencyRoot, "actors");
      fs.rmSync(actorsMetaDir, { recursive: true, force: true });
      fs.writeFileSync(actorsMetaDir, "not-a-directory", "utf8");

      const actorClient = new ResidentActorClient(meshRoot, rootId);
      const rollbackSpy = vi.spyOn(ActorDirectory.prototype, "remove");
      await expect(
        actorClient.createActor({
          name: "rolled-back-actor",
          instructions: "Should not survive metadata write failure.",
          residency: "durable",
        }),
      ).rejects.toThrow(/ENOTDIR|EEXIST|EISDIR|ENOENT|EPERM|not a directory/i);
      expect(rollbackSpy).toHaveBeenCalledTimes(1);
      rollbackSpy.mockRestore();

      // Actor must have been rolled back from actors.json.
      const actorsJsonPath = path.join(actorRoot, "actors.json");
      const persistedAfterRollback = fs.existsSync(actorsJsonPath)
        ? fs.readFileSync(actorsJsonPath, "utf8")
        : "";
      expect(persistedAfterRollback).not.toContain("rolled-back-actor");

      // When rollback removal itself fails, ResidentHost must return ok:false
      // with outcome:"indeterminate" and ResidentActorClient preserves it on ResidentCommandError.
      const removeSpy = vi
        .spyOn(ActorDirectory.prototype, "remove")
        .mockRejectedValueOnce(new Error("simulated rollback failure"));
      let caughtIndeterminate: unknown;
      try {
        await actorClient.createActor({
          name: "indeterminate-actor",
          instructions: "Rollback will fail.",
          residency: "durable",
          runner: runnerId,
        });
      } catch (error) {
        caughtIndeterminate = error;
      }
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(caughtIndeterminate).toBeInstanceOf(ResidentCommandError);
      const indet = caughtIndeterminate as ResidentCommandError;
      expect(indet.outcome).toBe("indeterminate");
      expect(typeof indet.actor?.id).toBe("string");
      expect(indet.message).toContain(indet.actor!.id);
      expect(indet.message).toContain("simulated rollback failure");

      // Clean up the surviving actor once the spy is restored; also verify
      // removeActor stays ok:true even if deleting its metadata file fails.
      removeSpy.mockRestore();
      fs.rmSync(actorsMetaDir, { force: true });
      fs.mkdirSync(actorsMetaDir, { recursive: true });
      const realRmSync = fs.rmSync;
      let threwOnActorMeta = false;
      const rmMetaSpy = vi.spyOn(fs, "rmSync").mockImplementation(((target: fs.PathLike, options?: fs.RmOptions) => {
        if (!threwOnActorMeta && String(target).startsWith(actorsMetaDir + path.sep)) {
          threwOnActorMeta = true;
          throw new Error("simulated metadata rm failure");
        }
        return realRmSync(target, options);
      }) as typeof fs.rmSync);
      await expect(actorClient.removeActor(indet.actor!.id)).resolves.toEqual({ removed: true });
      expect(threwOnActorMeta).toBe(true);
      rmMetaSpy.mockRestore();

      // Also verify ResidentHost refuses runnerModule on a built-in runner.
      const badReqId = `builtin-mod-${suffix}`;
      const requestsDir = path.join(residencyRoot, "requests");
      const responsesDir = path.join(residencyRoot, "responses");
      fs.mkdirSync(requestsDir, { recursive: true });
      fs.writeFileSync(
        path.join(requestsDir, `${badReqId}.json`),
        JSON.stringify({
          format: RESIDENT_HOST_FORMAT,
          operation: "createActor",
          requestId: badReqId,
          rootId,
          request: {
            name: "builtin-with-module",
            instructions: "Should fail.",
            residency: "durable",
            runner: "pi",
          },
          runnerModule: runnerMod,
          createdAt: Date.now(),
        }),
      );
      const badRespPath = path.join(responsesDir, `${badReqId}.json`);
      await waitFor(() => fs.existsSync(badRespPath), 15_000);
      const badResp = JSON.parse(fs.readFileSync(badRespPath, "utf8")) as ResidentCommandResponse;
      expect(badResp.ok).toBe(false);
      expect(badResp.error).toContain("built-in runner pi does not accept a runnerModule");
    },
  );

  it("rotates runnerSessionId on resumed custom worker runs and enforces schema size/text safety", async () => {
    const root = tempRoot("pi-fabric-custom-rotate-");
    const runnerId = `rotate-${randomUUID().slice(0, 8)}`;
    const scriptPath = path.join(root, "rotate-worker.mjs");
    fs.writeFileSync(
      scriptPath,
      `import fs from "node:fs";
const ctx = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const now = Date.now();
const rotated = ctx.runnerSessionId ? ctx.runnerSessionId + "-v2" : "sess-v1";
const record = {
  id: ctx.id,
  name: ctx.name,
  task: ctx.task,
  status: "completed",
  runner: ${JSON.stringify(runnerId)},
  transport: "process",
  cwd: ctx.cwd,
  startedAt: now,
  updatedAt: now,
  finishedAt: now,
  turns: 1,
  toolCalls: 0,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
  runnerSessionId: rotated,
};
if (ctx.task === "oversized-schema") {
  record.text = JSON.stringify({ payload: "x".repeat(1_100_000) });
} else if (ctx.task === "missing-text-schema") {
  // Intentionally omit record.text to verify validation does not crash.
} else {
  record.text = "rotated:" + rotated;
}
fs.writeFileSync(ctx.files.statusFile + ".tmp", JSON.stringify(record));
fs.renameSync(ctx.files.statusFile + ".tmp", ctx.files.statusFile);
`,
      "utf8",
    );
    register({
      kind: "worker",
      id: runnerId,
      label: "Rotate Worker",
      capabilities: { ...NONE, persistentSessions: true },
      launch: (context) => {
        const ctxFile = path.join(context.runDirectory, "ctx.json");
        fs.writeFileSync(ctxFile, JSON.stringify(context));
        return { workerPath: scriptPath, workerArguments: [ctxFile] };
      },
    });
    const mgr = new AgentManager(
      root,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runnerModules: [path.join(root, "does-not-exist-broken.mjs")],
        sessionExport: false,
      },
      { runRoot: path.join(root, "runs"), fullCodeMode: false },
    );
    cleanups.push(() => mgr.close());

    // Already-registered runner still works even when an unrelated runnerModules entry is broken.
    const first = await mgr.run({
      task: "turn-1",
      runner: runnerId,
      transport: "process",
      persistSession: true,
      extensions: false,
    });
    expect(first.status).toBe("completed");
    expect(first.runnerSessionId).toBe("sess-v1");

    // Resumed turn rotates runnerSessionId from sess-v1 -> sess-v1-v2 without clobbering back to sess-v1.
    const second = await mgr.run({
      task: "turn-2",
      runner: runnerId,
      transport: "process",
      persistSession: true,
      runnerSessionId: first.runnerSessionId!,
      extensions: false,
    });
    expect(second.status).toBe("completed");
    expect(second.runnerSessionId).toBe("sess-v1-v2");

    // Schema output exceeding 1 MiB fails cleanly and clears value.
    const oversized = await mgr.run({
      task: "oversized-schema",
      runner: runnerId,
      transport: "process",
      schema: { type: "object", properties: { payload: { type: "string" } }, required: ["payload"] },
      extensions: false,
    });
    expect(oversized.status).toBe("failed");
    expect(oversized.error).toContain("exceeds the");
    expect(oversized.value).toBeUndefined();

    // Missing record.text on schema failure settles cleanly without throwing TypeError.
    const missingText = await mgr.run({
      task: "missing-text-schema",
      runner: runnerId,
      transport: "process",
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      extensions: false,
    });
    expect(missingText.status).toBe("failed");
    expect(missingText.error).toContain("Structured agent output was invalid");
  });
});
