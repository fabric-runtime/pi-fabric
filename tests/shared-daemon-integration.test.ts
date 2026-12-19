import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentManager } from "../src/agents/manager.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { FabricDaemonClient } from "../src/daemon/client.js";
import {
  hasThirdPartyPiExtensions,
  shouldUseSharedDaemon,
  type SharedDaemonEligibilityInput,
} from "../src/daemon/eligibility.js";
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

describe("Shared daemon eligibility matrix", () => {
  it("routes eligible pi-durable runs to Tier 1 and falls back for third-party extensions or overrides", () => {
    const project = makeTempDir("pf-elig-proj-");
    const agentDir = makeTempDir("pf-elig-agent-");

    const baseInput = (overrides: Partial<SharedDaemonEligibilityInput> = {}): SharedDaemonEligibilityInput => ({
      mode: "auto",
      autoStart: true,
      runner: "pi-durable",
      transport: "process",
      extensions: true,
      cwd: project,
      hasLaunchWrapper: false,
      hasCustomWorkerPath: false,
      durableWorkerRecovery: false,
      durableWorkerSession: false,
      hasChildSkills: false,
      hasSessionPins: false,
      agentDir,
      ...overrides,
    });

    // Clean environment with no third-party extensions -> eligible!
    expect(hasThirdPartyPiExtensions(project, agentDir)).toBe(false);
    expect(shouldUseSharedDaemon(baseInput())).toBe(true);

    // Custom workerPath -> falls back to worker process (preserves test isolation).
    expect(shouldUseSharedDaemon(baseInput({ hasCustomWorkerPath: true }))).toBe(false);

    // Explicit mode: "off" disables daemon.
    expect(shouldUseSharedDaemon(baseInput({ mode: "off" }))).toBe(false);

    // Env override disables daemon.
    const prevEnv = process.env.PI_FABRIC_SHARED_DAEMON;
    try {
      process.env.PI_FABRIC_SHARED_DAEMON = "0";
      expect(shouldUseSharedDaemon(baseInput())).toBe(false);
    } finally {
      if (prevEnv === undefined) delete process.env.PI_FABRIC_SHARED_DAEMON;
      else process.env.PI_FABRIC_SHARED_DAEMON = prevEnv;
    }

    // Non-Fabric extension in settings.json -> auto falls back to isolated worker, "always" still routes.
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ extensions: ["/tmp/some-third-party-ext.ts"] }),
      "utf8",
    );
    expect(hasThirdPartyPiExtensions(project, agentDir)).toBe(true);
    expect(shouldUseSharedDaemon(baseInput())).toBe(false);
    expect(shouldUseSharedDaemon(baseInput({ mode: "always" }))).toBe(true);

    // Only pi-fabric in settings.json does NOT count as a third-party extension.
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ extensions: ["/Users/dev/pi-fabric/dist/extension-bootstrap.js"] }),
      "utf8",
    );
    expect(hasThirdPartyPiExtensions(project, agentDir)).toBe(false);
    expect(shouldUseSharedDaemon(baseInput())).toBe(true);
  });
});

describe("AgentManager integration with shared daemon hosted runner", () => {
  it("runs one-shot agents and reuses persistent actor conversations across turns", async () => {
    const root = makeTempDir("pf-mgr-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 50 }, () => (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
        const userCount = ctx.messages.filter((m) => m.role === "user").length;
        const last = ctx.messages.at(-1);
        const text =
          typeof last?.content === "string"
            ? last.content
            : Array.isArray(last?.content)
              ? last.content
                  .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
                  .map((b) => b.text)
                  .join("")
              : "";
        if (last?.role === "toolResult") {
          return fauxAssistantMessage(`after-tool:${text}`);
        }
        if (text.includes("trigger-bash")) {
          return fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" })], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage(`turn#${userCount}:${text}`);
      }),
    );

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "mgrtest01",
      maxShards: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "test",
          name: "Offline Test",
          key: "offline/test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "mgrtest01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const manager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      {
        runRoot: runsDir,
        fullCodeMode: false,
        sharedDaemon: {
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "mgrtest01",
          client: client!,
        },
      },
    );
    cleanups.push(() => manager.close());

    // 1. One-shot pi-durable agent completes on the shared daemon with zero subprocesses.
    const oneShot = await manager.run({
      task: "hello agent",
      name: "scout",
      runner: "pi-durable",
    });
    expect(oneShot.status).toBe("completed");
    expect(oneShot.text).toBe("turn#1:hello agent");
    expect(oneShot.transport).toBe("hosted");

    // 2. Persistent actor reuses the SAME durable conversation (`actor:<actorId>`) across turns!
    const actorTurn1 = await manager.run({
      task: "first actor message",
      name: "worker-actor",
      actorId: "actor-42",
      actorName: "worker-actor",
      runner: "pi-durable",
    });
    expect(actorTurn1.status).toBe("completed");
    expect(actorTurn1.text).toBe("turn#1:first actor message");

    const actorTurn2 = await manager.run({
      task: "second actor message",
      name: "worker-actor",
      actorId: "actor-42",
      actorName: "worker-actor",
      runner: "pi-durable",
    });
    expect(actorTurn2.status).toBe("completed");
    // Second turn sees BOTH user messages in the same persistent durable conversation!
    expect(actorTurn2.text).toBe("turn#2:second actor message");

    // Confirm the daemon holds exactly 1 conversation for actor-42 (`actor:actor-42`).
    const actorConv = await client!.getConversation("actor:actor-42");
    expect(actorConv.kind).toBe("actor");
    expect(actorConv.id).toBe("actor:actor-42");
  });

  it("uses the shared daemon when passed the packaged default workerPath (or a symlink), but stays off for custom workers (#504)", async () => {
    const root = makeTempDir("pf-daemon-workerpath-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 20 }, () => () => fauxAssistantMessage("daemon-ok")),
    );
    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "wpcheck01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "test",
          name: "Offline Test",
          key: "offline/test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "wpcheck01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const defaultWorkerPath = path.resolve("src/worker.js");
    const defaultManager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "auto" },
      },
      {
        runRoot: runsDir,
        fullCodeMode: false,
        workerPath: defaultWorkerPath,
        sharedDaemon: {
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "wpcheck01",
          client: client!,
        },
      },
    );
    cleanups.push(() => defaultManager.close());

    const viaDefault = await defaultManager.run({
      task: "packaged worker path",
      name: "default-worker",
      runner: "pi-durable",
    });
    expect(viaDefault.status).toBe("completed");
    expect(viaDefault.transport).toBe("hosted");

    if (process.platform !== "win32") {
      const symlinkDir = path.join(root, "sym");
      fs.symlinkSync(path.resolve("src"), symlinkDir, "dir");
      const symlinkManager = new AgentManager(
        workDir,
        {
          ...DEFAULT_FABRIC_CONFIG.agents,
          runner: "pi-durable",
          sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "auto" },
        },
        {
          runRoot: runsDir,
          fullCodeMode: false,
          workerPath: path.join(symlinkDir, "worker.js"),
          sharedDaemon: {
            agentDir,
            runtimeDir,
            stateDir,
            buildHash: "wpcheck01",
            client: client!,
          },
        },
      );
      cleanups.push(() => symlinkManager.close());
      const viaSymlink = await symlinkManager.run({
        task: "symlinked worker path",
        name: "symlink-worker",
        runner: "pi-durable",
      });
      expect(viaSymlink.status).toBe("completed");
      expect(viaSymlink.transport).toBe("hosted");
    }

    // A genuinely different custom worker path must NOT route to the shared daemon.
    const customWorkerPath = path.join(root, "custom-worker.mjs");
    fs.writeFileSync(customWorkerPath, "process.exit(1);\n");
    const customManager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      {
        runRoot: runsDir,
        fullCodeMode: false,
        workerPath: customWorkerPath,
        sharedDaemon: {
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "wpcheck01",
          client: client!,
        },
      },
    );
    cleanups.push(() => customManager.close());
    const beforeCount = (await client!.listConversations({ kind: "agent" })).conversations.length;
    const customRun = await customManager.run({
      task: "custom worker stays off daemon",
      name: "custom-worker",
      runner: "pi-durable",
    });
    expect(customRun.transport).toBe("process");
    const afterCount = (await client!.listConversations({ kind: "agent" })).conversations.length;
    expect(afterCount).toBe(beforeCount);
  });

  it("keeps one shared daemon client across concurrent first-use runs", async () => {
    const root = makeTempDir("pf-mgr-concurrent-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 20 }, () => (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
        const last = ctx.messages.at(-1);
        const text = typeof last?.content === "string" ? last.content : "";
        return fauxAssistantMessage(`concurrent-ok:${text}`);
      }),
    );
    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "conc0001",
      maxShards: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "test",
          name: "Offline Test",
          key: "offline/test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
    });
    cleanups.push(() => server.close());

    // No injected client: the runner connects lazily, reproducing concurrent first use.
    const manager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      {
        runRoot: runsDir,
        fullCodeMode: false,
        sharedDaemon: { agentDir, runtimeDir, stateDir, buildHash: "conc0001" },
      },
    );
    cleanups.push(() => manager.close());

    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        manager.run({ task: `concurrent ${index}`, name: `scout-${index}`, runner: "pi-durable" }),
      ),
    );
    for (const result of results) {
      expect(result.status).toBe("completed");
      expect(result.transport).toBe("hosted");
    }
    await manager.close();

    const probe = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "conc0001",
    });
    expect(probe).toBeDefined();
    cleanups.push(() => probe!.close());
    // Only the probe itself remains connected; leaked runners would add one client each.
    expect((await probe!.status()).connectedClients).toBe(1);
  });
});
