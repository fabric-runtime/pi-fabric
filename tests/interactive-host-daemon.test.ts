import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InteractiveHostClient } from "../src/cli/host/client.js";
import type { HostToClientMessage, InteractiveHostWindowIdentity } from "../src/cli/host/protocol.js";
import { InteractiveHostServer } from "../src/cli/host/server.js";
import { openInteractiveDurableStorage } from "../src/durable/interactive-storage.js";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function createOfflineModelRuntime(agentDir: string): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({
    provider: "offline",
    models: [{ id: "test", reasoning: true, input: ["text", "image"] }],
    tokensPerSecond: 100_000,
  });
  faux.setResponses([() => fauxAssistantMessage("host reply")]);
  modelRuntime.registerNativeProvider({
    ...faux.provider,
    auth: {
      apiKey: {
        name: "Offline",
        resolve: async () => ({ auth: { apiKey: "offline-key" } }),
      },
    },
  });
  await modelRuntime.setRuntimeApiKey("offline", "offline-key");
  await modelRuntime.getAvailable();
  return modelRuntime;
}

interface AttachedHarness {
  client: InteractiveHostClient;
  ready: Extract<HostToClientMessage, { type: "ready" }>;
  output: () => string;
  waitForExit: (timeoutMs?: number) => Promise<Extract<HostToClientMessage, { type: "exit" }>>;
  waitForDetached: (timeoutMs?: number) => Promise<Extract<HostToClientMessage, { type: "detached" }>>;
  waitForMessage: <T extends HostToClientMessage["type"]>(
    type: T,
    timeoutMs?: number,
  ) => Promise<Extract<HostToClientMessage, { type: T }>>;
}

async function attachWindow(
  server: InteractiveHostServer,
  options: {
    cwd: string;
    argv: string[];
    windowId?: string;
    columns?: number;
    rows?: number;
    windowIdentity?: InteractiveHostWindowIdentity;
  },
): Promise<AttachedHarness> {
  const client = await InteractiveHostClient.connectExisting({
    agentDir: server.paths.agentDir,
    runtimeDir: server.paths.runtimeDir,
    buildHash: server.paths.buildHash,
  });
  if (!client) throw new Error("Failed to connect to InteractiveHostServer");
  cleanup.push(() => client.close());

  let outputBuf = "";
  const seen: HostToClientMessage[] = [];
  const waiters: Array<(msg: HostToClientMessage) => boolean> = [];

  client.onMessage((msg) => {
    if (msg.type === "output") {
      outputBuf += msg.data;
    }
    seen.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!(msg)) waiters.splice(i, 1);
    }
  });

  const waitForMessage = <T extends HostToClientMessage["type"]>(
    type: T,
    timeoutMs = 15_000,
  ): Promise<Extract<HostToClientMessage, { type: T }>> => {
    const existing = seen.find((m): m is Extract<HostToClientMessage, { type: T }> => m.type === type);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for host message ${type}`)), timeoutMs);
      waiters.push((msg) => {
        if (msg.type === type) {
          clearTimeout(timer);
          resolve(msg as Extract<HostToClientMessage, { type: T }>);
          return true;
        }
        return false;
      });
    });
  };

  const readyPromise = waitForMessage("ready");
  client.send({
    type: "attach",
    argv: options.argv,
    cwd: options.cwd,
    columns: options.columns ?? 120,
    rows: options.rows ?? 40,
    ...(options.windowId ? { windowId: options.windowId } : {}),
    ...(options.windowIdentity ? { windowIdentity: options.windowIdentity } : {}),
  });
  // Answer DA1 probe immediately so InteractiveThemeController doesn't wait 100ms.
  setTimeout(() => client.send({ type: "input", data: "\x1b[?62;c" }), 10);

  const ready = await readyPromise;
  return {
    client,
    ready,
    output: () => outputBuf,
    waitForExit: (timeoutMs) => waitForMessage("exit", timeoutMs),
    waitForDetached: (timeoutMs) => waitForMessage("detached", timeoutMs),
    waitForMessage,
  };
}

describe("shared InteractiveHostServer + SocketTerminal", () => {
  it("hosts multiple native InteractiveMode windows sharing one ModelRuntime and isolates per-window /quit", async () => {
    const root = makeTempDir("pf-ui-host-multi-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd1 = path.join(root, "proj1");
    const cwd2 = path.join(root, "proj2");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd1, { recursive: true });
    fs.mkdirSync(cwd2, { recursive: true });

    let modelRuntimeCreations = 0;
    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-multi",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: async (dir) => {
        modelRuntimeCreations += 1;
        return createOfflineModelRuntime(dir);
      },
    });
    cleanup.push(() => server.close());

    const baseFlags = ["--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--offline"];
    const w1 = await attachWindow(server, { cwd: cwd1, argv: [...baseFlags, "--session-id", "win-one"] });
    const w2 = await attachWindow(server, { cwd: cwd2, argv: [...baseFlags, "--session-id", "win-two"] });
    const w3 = await attachWindow(server, { cwd: cwd1, argv: [...baseFlags, "--no-session"] });

    expect(w1.ready.sessionId).toBe("win-one");
    expect(w2.ready.sessionId).toBe("win-two");
    expect(w1.ready.windowId).not.toBe(w2.ready.windowId);
    expect(w1.output()).toContain("proj1");
    expect(w2.output()).toContain("proj2");

    // All 3 windows share ONE ModelRuntime inside the daemon.
    expect(modelRuntimeCreations).toBe(1);
    const statusBefore = server.status();
    expect(statusBefore.activeWindows).toBe(3);
    expect(statusBefore.sharedModelRuntimes).toBe(1);

    // Send /quit to Window #2 only: Window #2 exits cleanly & releases its SQLite lease,
    // while Windows #1 and #3 remain live inside the shared host daemon.
    const exit2Promise = w2.waitForExit();
    w2.client.send({ type: "input", data: "/quit\r" });
    const exit2 = await exit2Promise;
    expect(exit2.code).toBe(0);

    const statusAfterQuit = server.status();
    expect(statusAfterQuit.activeWindows).toBe(2);
    expect(statusAfterQuit.windows.map((w) => w.sessionId).sort()).toEqual([
      w3.ready.sessionId,
      "win-one",
    ].sort());

    // Verify Window #2's durable SQLite lease was released cleanly.
    const leaseCheck = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "win-two",
      persisted: true,
    });
    expect(leaseCheck.persistent).toBe(true);
    expect(leaseCheck.warning).toBeUndefined();
    await leaseCheck.close();

    // Verify Window #1's durable SQLite lease is STILL held (window is still alive).
    const activeLeaseCheck = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "win-one",
      persisted: true,
    });
    expect(activeLeaseCheck.persistent).toBe(false);
    expect(activeLeaseCheck.warning).toMatch(/in-memory durability/i);
    await activeLeaseCheck.close();

    // Closing Window #1's socket unexpectedly triggers clean teardown and releases its lease.
    w1.client.close();
    const deadline = Date.now() + 5_000;
    while (server.status().activeWindows > 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(server.status().activeWindows).toBe(1);

    const releasedWin1 = await openInteractiveDurableStorage({
      agentDir,
      sessionId: "win-one",
      persisted: true,
    });
    expect(releasedWin1.persistent).toBe(true);
    await releasedWin1.close();
  });

  it("gives each concurrent window its own terminal identity env and launch argv, in process and in child processes", async () => {
    const root = makeTempDir("pf-ui-host-identity-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd = path.join(root, "proj");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    // A window-identity probe extension: `/probe <label>` records what the session sees, waits
    // until the test releases it (so both windows are mid-command at once), then records again
    // and spawns a child process without an explicit env.
    const extensionPath = path.join(root, "identity-probe.mjs");
    fs.writeFileSync(
      extensionPath,
      `import { execFileSync } from "node:child_process";
export default function (pi) {
  pi.registerCommand("probe", {
    description: "window identity probe",
    handler: async (args) => {
      const hooks = globalThis.__pfWindowIdentityProbe;
      const label = String(args).trim();
      const before = process.env.TMUX_PANE;
      hooks.started(label);
      await hooks.barrier;
      const child = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.env.TMUX_PANE))"], { encoding: "utf8" });
      hooks.done(label, { before, after: process.env.TMUX_PANE, child, argv: [...process.argv] });
    },
  });
}
`,
    );

    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Map<string, () => void>();
    const finished = new Map<string, (value: unknown) => void>();
    const startedPromises = ["one", "two"].map((label) => new Promise<void>((resolve) => started.set(label, resolve)));
    const donePromises = ["one", "two"].map((label) => new Promise<unknown>((resolve) => finished.set(label, resolve)));
    const probeHolder = globalThis as typeof globalThis & { __pfWindowIdentityProbe?: unknown };
    probeHolder.__pfWindowIdentityProbe = {
      barrier,
      started: (label: string) => started.get(label)?.(),
      done: (label: string, value: unknown) => finished.get(label)?.(value),
    };
    cleanup.push(() => {
      delete probeHolder.__pfWindowIdentityProbe;
    });

    const previousPane = process.env.TMUX_PANE;
    process.env.TMUX_PANE = "%host";
    cleanup.push(() => {
      if (previousPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = previousPane;
    });

    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-identity",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: createOfflineModelRuntime,
    });
    cleanup.push(() => server.close());

    const argvFor = (label: string) => [
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-themes",
      "--offline",
      "-e",
      extensionPath,
      "--session-id",
      `win-${label}`,
    ];
    const clientArgv = (label: string) => ["/client/node", "/client/pi-fabric/dist/cli/index.js", ...argvFor(label)];
    const w1 = await attachWindow(server, {
      cwd,
      argv: argvFor("one"),
      windowIdentity: { env: { TMUX_PANE: "%1" }, envNames: [], argv: clientArgv("one") },
    });
    const w2 = await attachWindow(server, {
      cwd,
      argv: argvFor("two"),
      windowIdentity: { env: { TMUX_PANE: "%2" }, envNames: [], argv: clientArgv("two") },
    });

    w1.client.send({ type: "input", data: "/probe one\r" });
    w2.client.send({ type: "input", data: "/probe two\r" });
    await Promise.all(startedPromises);
    release();
    const [one, two] = await Promise.all(donePromises);

    expect(one).toEqual({ before: "%1", after: "%1", child: "%1", argv: clientArgv("one") });
    expect(two).toEqual({ before: "%2", after: "%2", child: "%2", argv: clientArgv("two") });
    // The host process itself keeps its own values.
    expect(process.env.TMUX_PANE).toBe("%host");
    expect(process.argv).not.toContain("win-one");
  });

  it("supports detaching a live interactive window and reattaching from a new socket", async () => {
    const root = makeTempDir("pf-ui-host-detach-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-detach",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: createOfflineModelRuntime,
    });
    cleanup.push(() => server.close());

    const w1 = await attachWindow(server, {
      cwd,
      argv: ["--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--offline", "--session-id", "detach-me"],
    });
    const windowId = w1.ready.windowId;

    // Detach Window #1: stays alive in detachedWindows, session lease stays held.
    const detachedPromise = w1.waitForDetached();
    w1.client.send({ type: "detach" });
    const detached = await detachedPromise;
    expect(detached.windowId).toBe(windowId);
    expect(server.status().activeWindows).toBe(0);
    expect(server.status().detachedWindows).toBe(1);

    // Reattach from a brand new socket client.
    const wReattached = await attachWindow(server, {
      cwd,
      argv: [],
      windowId,
      columns: 140,
      rows: 45,
    });
    expect(wReattached.ready.windowId).toBe(windowId);
    expect(wReattached.ready.sessionId).toBe("detach-me");
    expect(wReattached.ready.reattached).toBe(true);
    expect(server.status().activeWindows).toBe(1);
    expect(server.status().detachedWindows).toBe(0);

    // Quit the reattached window cleanly.
    const exitPromise = wReattached.waitForExit();
    wReattached.client.send({ type: "input", data: "/quit\r" });
    const exit = await exitPromise;
    expect(exit.code).toBe(0);
    expect(server.status().activeWindows).toBe(0);
  });

  it("forwards Ctrl+Z suspend/resume and Ctrl+G external editor requests over the socket", async () => {
    const root = makeTempDir("pf-ui-host-tty-ops-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    const cwd = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir,
      buildHash: "test-tty-ops",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: createOfflineModelRuntime,
    });
    cleanup.push(() => server.close());

    const win = await attachWindow(server, {
      cwd,
      argv: ["--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--offline", "--no-session"],
    });

    // Helper that waits for the NEXT matching message arriving after this call.
    const nextMessage = (
      predicate: (msg: HostToClientMessage) => boolean,
      label: string,
      timeoutMs = 10_000,
    ): Promise<HostToClientMessage> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
        const off = win.client.onMessage((msg) => {
          if (predicate(msg)) {
            clearTimeout(timer);
            off();
            resolve(msg);
          }
        });
      });

    // Trigger Ctrl+Z (0x1a) -> POSIX host must emit { type: "suspend" } and accept { type: "resumed" }.
    // Windows does not support SIGTSTP suspend and shows an informational status notice instead.
    if (process.platform !== "win32") {
      const suspendPromise = nextMessage((m) => m.type === "suspend", "suspend");
      win.client.send({ type: "input", data: "\x1a" });
      await suspendPromise;

      const resumedRawMode = nextMessage((m) => m.type === "raw_mode" && m.enabled, "raw_mode after resume");
      win.client.send({ type: "resumed", columns: 130, rows: 42 });
      await resumedRawMode;
      expect(server.status().windows[0]?.columns).toBe(130);
      expect(server.status().windows[0]?.rows).toBe(42);
    }

    // Trigger Ctrl+G (0x07) -> host must emit { type: "open_editor" } and accept { type: "editor_result" }.
    const editorPromise = nextMessage((m) => m.type === "open_editor", "open_editor");
    win.client.send({ type: "input", data: "\x07" });
    const editorReq = (await editorPromise) as Extract<HostToClientMessage, { type: "open_editor" }>;
    expect(editorReq.cwd).toBe(cwd);

    const postEditorRawMode = nextMessage((m) => m.type === "raw_mode" && m.enabled, "raw_mode after editor");
    win.client.send({
      type: "editor_result",
      id: editorReq.id,
      status: "complete",
      content: "edited externally",
    });
    await postEditorRawMode;

    // Cleanly exit once the TUI has restarted.
    const exitPromise = win.waitForExit();
    win.client.send({ type: "input", data: "\x15/quit\r" });
    const exit = await exitPromise;
    expect(exit.code).toBe(0);
  });

  it("spawns and stops the detached interactive host bootstrap daemon via InteractiveHostClient", async () => {
    const root = makeTempDir("pf-ui-host-spawn-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "rt");
    fs.mkdirSync(agentDir, { recursive: true });

    // Concurrent cold ensureConnected() calls serialize on start.lock and attach to the same PID.
    const [client, client2] = await Promise.all([
      InteractiveHostClient.ensureConnected({
        agentDir,
        runtimeDir,
        buildHash: "test-spawn-e2e",
        idleExitMs: 60_000,
      }),
      InteractiveHostClient.ensureConnected({
        agentDir,
        runtimeDir,
        buildHash: "test-spawn-e2e",
        idleExitMs: 60_000,
      }),
    ]);
    cleanup.push(async () => {
      try {
        await client.shutdownHost();
      } catch {
        // Already shut down.
      }
      client.close();
      client2.close();
    });

    const [status, status2] = await Promise.all([client.status(), client2.status()]);
    expect(status.pid).toBeGreaterThan(0);
    expect(status.pid).not.toBe(process.pid);
    expect(status2.pid).toBe(status.pid);
    expect(status.activeWindows).toBe(0);
    const logContent = fs.existsSync(client.paths.logPath)
      ? fs.readFileSync(client.paths.logPath, "utf8")
      : "";
    expect(logContent).not.toContain("EEXIST");

    client2.close();
    await client.shutdownHost();
    client.close();
  });
});
