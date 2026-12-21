import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { drainInteractiveHosts } from "../src/cli/daemon.js";
import { InteractiveHostClient, runReexec } from "../src/cli/host/client.js";
import { drainBlocker, resolveInstalledBuildHash, windowDrainBlocker, type WindowDrainSnapshot } from "../src/cli/host/drain.js";
import {
  createBinaryHostFrameDecoder,
  encodeBinaryHostMessage,
  resolveInteractiveHostPaths,
  type HostToClientMessage,
} from "../src/cli/host/protocol.js";
import { InteractiveHostServer } from "../src/cli/host/server.js";
import { isSessionBusy, registerSessionBusyProbe } from "../src/core/session-busy.js";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const idle: WindowDrainSnapshot = {
  starting: false,
  persisted: true,
  hasMessages: true,
  agentIdle: true,
  bashRunning: false,
  retrying: false,
  pendingMessages: 0,
  editorText: "",
  dialogOpen: false,
  selectorOpen: false,
  externalEditorOpen: false,
  fabricBusy: false,
};

describe("windowDrainBlocker", () => {
  it("lets an idle window with a saved session move", () => {
    expect(windowDrainBlocker(idle)).toBeUndefined();
  });

  it("lets an empty unsaved window move, since nothing is lost", () => {
    expect(windowDrainBlocker({ ...idle, persisted: false, hasMessages: false })).toBeUndefined();
  });

  it.each<[string, Partial<WindowDrainSnapshot>]>([
    ["window starting", { starting: true }],
    ["agent turn running", { agentIdle: false }],
    ["bash command running", { bashRunning: true }],
    ["retry pending", { retrying: true }],
    ["queued messages", { pendingMessages: 2 }],
    ["unsent editor text", { editorText: "half a thought" }],
    ["dialog open", { dialogOpen: true }],
    ["selector open", { selectorOpen: true }],
    ["external editor open", { externalEditorOpen: true }],
    ["fabric tasks or agents running", { fabricBusy: true }],
    ["unsaved conversation", { persisted: false, hasMessages: true }],
  ])("holds the window while %s", (reason, change) => {
    expect(windowDrainBlocker({ ...idle, ...change })).toBe(reason);
  });

  it("with now, interrupts running work but not a starting window, an open editor or an unsaved conversation", () => {
    expect(drainBlocker({ ...idle, agentIdle: false, bashRunning: true, editorText: "x", dialogOpen: true, fabricBusy: true }, true)).toBeUndefined();
    expect(drainBlocker({ ...idle, starting: true }, true)).toBe("window starting");
    expect(drainBlocker({ ...idle, externalEditorOpen: true }, true)).toBe("external editor open");
    expect(drainBlocker({ ...idle, persisted: false }, true)).toBe("unsaved conversation");
  });

  it("treats whitespace-only editor text as empty", () => {
    expect(windowDrainBlocker({ ...idle, editorText: "  \n" })).toBeUndefined();
  });
});

describe("session busy registry", () => {
  it("reports a session busy only while a registered probe says so", () => {
    let busy = true;
    const stop = registerSessionBusyProbe("sess-a", () => busy);
    cleanup.push(stop);
    expect(isSessionBusy("sess-a")).toBe(true);
    expect(isSessionBusy("sess-b")).toBe(false);
    busy = false;
    expect(isSessionBusy("sess-a")).toBe(false);
    busy = true;
    stop();
    expect(isSessionBusy("sess-a")).toBe(false);
  });

  it("treats a throwing probe as busy", () => {
    const stop = registerSessionBusyProbe("sess-c", () => {
      throw new Error("boom");
    });
    cleanup.push(stop);
    expect(isSessionBusy("sess-c")).toBe(true);
  });

  it("keeps a newer probe when an older one stops", () => {
    const stopOld = registerSessionBusyProbe("sess-d", () => false);
    const stopNew = registerSessionBusyProbe("sess-d", () => true);
    cleanup.push(stopNew);
    stopOld();
    expect(isSessionBusy("sess-d")).toBe(true);
  });

  it("follows a probe's current session id when given a function", () => {
    let id = "sess-e";
    const stop = registerSessionBusyProbe(() => id, () => true);
    cleanup.push(stop);
    expect(isSessionBusy("sess-e")).toBe(true);
    id = "sess-f";
    expect(isSessionBusy("sess-e")).toBe(false);
    expect(isSessionBusy("sess-f")).toBe(true);
  });
});

describe("reexec wire message", () => {
  it("round-trips through the binary host frame", () => {
    const message: HostToClientMessage = {
      type: "reexec",
      cwd: "/work/projé",
      argv: ["--agent-dir", "/a b", "--session", "/s/x.jsonl"],
    };
    const decoded = createBinaryHostFrameDecoder().push(encodeBinaryHostMessage(message));
    expect(decoded).toEqual([message]);
  });
});

describe("resolveInstalledBuildHash", () => {
  it("follows the pi-fabric on PATH to its package build hash", () => {
    const root = makeTempDir("pf-installed-");
    const pkg = path.join(root, "pkg");
    fs.mkdirSync(path.join(pkg, "dist", "cli", "host"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "pi-fabric", version: "9.9.9" }));
    fs.writeFileSync(path.join(pkg, "dist", "cli", "host", "build-hash.txt"), "abcdef123456\n");
    fs.writeFileSync(path.join(pkg, "dist", "cli", "pi-fabric"), "#!/bin/sh\n", { mode: 0o755 });
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.symlinkSync(path.join(pkg, "dist", "cli", "pi-fabric"), path.join(bin, "pi-fabric"));

    expect(resolveInstalledBuildHash({ PATH: `${path.join(root, "empty")}${path.delimiter}${bin}` })).toBe("abcdef123456");
    expect(resolveInstalledBuildHash({ PATH: path.join(root, "empty") })).toBeUndefined();
  });
});

describe("runReexec", () => {
  const withBin = (bin: string) => {
    const previous = process.env.PI_FABRIC_REEXEC_BIN;
    process.env.PI_FABRIC_REEXEC_BIN = bin;
    cleanup.push(() => {
      if (previous === undefined) delete process.env.PI_FABRIC_REEXEC_BIN;
      else process.env.PI_FABRIC_REEXEC_BIN = previous;
    });
  };
  const fakeBin = (root: string, record: string) => {
    const script = path.join(root, "fake-pi-fabric.cjs");
    fs.writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(record)},
      [process.cwd(), ...process.argv.slice(2), ""].join("\\n"));
      process.exit(7);`);
    withBin(process.execPath);
    return script;
  };

  it("runs the installed pi-fabric in the session cwd and returns its exit code", () => {
    const root = fs.realpathSync(makeTempDir("pf-reexec-"));
    const record = path.join(root, "record.txt");
    const script = fakeBin(root, record);
    const cwd = path.join(root, "work dir");
    fs.mkdirSync(cwd);

    expect(runReexec([script, "--session", "/s/a b.jsonl"], cwd)).toBe(7);
    expect(fs.readFileSync(record, "utf8")).toBe(`${cwd}\n--session\n/s/a b.jsonl\n`);
  });

  it("falls back to the current directory when the session cwd is gone", () => {
    const root = fs.realpathSync(makeTempDir("pf-reexec-gone-"));
    const record = path.join(root, "record.txt");
    const script = fakeBin(root, record);

    expect(runReexec([script, "--session", "/s/x.jsonl"], path.join(root, "missing"))).toBe(7);
    expect(fs.readFileSync(record, "utf8").split("\n")[0]).toBe(fs.realpathSync(process.cwd()));
  });

  it("prints a quoted resume command when pi-fabric cannot start", () => {
    const root = makeTempDir("pf-reexec-fail-");
    withBin(path.join(root, "no-such-bin"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    cleanup.push(() => stderr.mockRestore());

    expect(runReexec(["--session", "/s/it's.jsonl"], root)).toBe(1);
    const written = stderr.mock.calls.map((call) => String(call[0])).join("");
    expect(written).toContain("pi-fabric '--session' '/s/it'\\''s.jsonl'");
  });
});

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
  // The faux provider consumes one response per turn; leave room for several windows.
  faux.setResponses(Array.from({ length: 8 }, () => () => fauxAssistantMessage("host reply")));
  modelRuntime.registerNativeProvider({
    ...faux.provider,
    auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: { apiKey: "offline-key" } }) } },
  });
  await modelRuntime.setRuntimeApiKey("offline", "offline-key");
  await modelRuntime.getAvailable();
  return modelRuntime;
}

interface Harness {
  client: InteractiveHostClient;
  ready: Extract<HostToClientMessage, { type: "ready" }>;
  output: () => string;
  seen: HostToClientMessage[];
  waitFor: <T extends HostToClientMessage["type"]>(type: T, timeoutMs?: number) => Promise<Extract<HostToClientMessage, { type: T }>>;
  waitForOutput: (text: string, timeoutMs?: number) => Promise<void>;
}

async function attach(
  server: InteractiveHostServer,
  cwd: string,
  argv: string[],
  extra: { windowId?: string } = {},
): Promise<Harness> {
  const client = await InteractiveHostClient.connectExisting({
    agentDir: server.paths.agentDir,
    runtimeDir: server.paths.runtimeDir,
    buildHash: server.paths.buildHash,
  });
  if (!client) throw new Error("Failed to connect to InteractiveHostServer");
  cleanup.push(() => client.close());
  let out = "";
  const seen: HostToClientMessage[] = [];
  const listeners = new Set<() => void>();
  client.onMessage((msg) => {
    if (msg.type === "output") out += msg.data;
    seen.push(msg);
    for (const fn of [...listeners]) fn();
  });
  const until = (check: () => boolean, label: string, timeoutMs = 15_000) =>
    new Promise<void>((resolve, reject) => {
      if (check()) return resolve();
      const timer = setTimeout(() => {
        listeners.delete(fn);
        reject(new Error(`Timed out waiting for ${label}`));
      }, timeoutMs);
      const fn = () => {
        if (!check()) return;
        clearTimeout(timer);
        listeners.delete(fn);
        resolve();
      };
      listeners.add(fn);
    });
  const waitFor = async <T extends HostToClientMessage["type"]>(type: T, timeoutMs?: number) => {
    await until(() => seen.some((m) => m.type === type), `host message ${type}`, timeoutMs);
    return seen.find((m) => m.type === type) as Extract<HostToClientMessage, { type: T }>;
  };
  client.send({ type: "attach", argv, cwd, columns: 120, rows: 40, ...extra });
  setTimeout(() => client.send({ type: "input", data: "\x1b[?62;c" }), 10);
  const ready = await waitFor("ready");
  return {
    client,
    ready,
    output: () => out,
    seen,
    waitFor,
    waitForOutput: (text, timeoutMs) => until(() => out.includes(text), JSON.stringify(text), timeoutMs),
  };
}

const baseFlags = ["--no-extensions", "--no-mcp", "--no-skills", "--no-themes", "--offline"];

async function startServer(prefix: string, extra: Partial<Parameters<typeof InteractiveHostServer.start>[0]> = {}) {
  const root = makeTempDir(prefix);
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "work");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const server = await InteractiveHostServer.start({
    agentDir,
    runtimeDir: path.join(root, "rt"),
    buildHash: "build-old",
    idleExitMs: 0,
    skipPrewarm: true,
    modelRuntimeFactory: createOfflineModelRuntime,
    drainPollMs: 20,
    installedBuildHash: () => undefined,
    ...extra,
  });
  cleanup.push(() => server.close());
  return { server, agentDir, cwd };
}

async function chat(win: Harness): Promise<void> {
  win.client.send({ type: "input", data: "hello\r" });
  await win.waitForOutput("host reply");
  // Let the turn settle and the session file flush.
  await sleep(200);
}

describe("InteractiveHostServer drain", () => {
  it("moves an idle window to a reexec of its saved session, then closes the empty host", async () => {
    const { server, agentDir, cwd } = await startServer("pf-drain-idle-");
    const win = await attach(server, cwd, [...baseFlags, "--session-id", "drain-idle"]);
    await chat(win);
    const sessionFile = server.status().windows[0]?.sessionFile;
    expect(sessionFile).toBeTruthy();

    expect(server.drain()).toEqual({ windows: 1 });
    const reexec = await win.waitFor("reexec");
    expect(reexec.cwd).toBe(cwd);
    expect(reexec.argv).toEqual(["--agent-dir", path.resolve(agentDir), "--session", sessionFile]);
    expect(win.seen.some((m) => m.type === "exit")).toBe(false);
    expect(server.status().activeWindows).toBe(0);

    // The session lease is released: the file reopens in a fresh window right away.
    await sleep(100);
    expect(fs.existsSync(server.paths.socketPath)).toBe(false);
  });

  it("holds a window with unsent editor text until the editor is empty", async () => {
    const { server, cwd } = await startServer("pf-drain-busy-");
    const win = await attach(server, cwd, [...baseFlags, "--session-id", "drain-busy"]);
    await chat(win);
    win.client.send({ type: "input", data: "draft" });
    await win.waitForOutput("draft");

    server.drain();
    await sleep(300);
    expect(win.seen.some((m) => m.type === "reexec")).toBe(false);
    expect(server.status()).toMatchObject({ activeWindows: 1, draining: true });

    win.client.send({ type: "input", data: "\x7f".repeat(5) });
    await win.waitFor("reexec");
    expect(server.status().activeWindows).toBe(0);
  });

  it("moves a busy window at once with now", async () => {
    const { server, cwd } = await startServer("pf-drain-now-");
    const win = await attach(server, cwd, [...baseFlags, "--session-id", "drain-now"]);
    await chat(win);
    win.client.send({ type: "input", data: "draft" });
    await win.waitForOutput("draft");

    server.drain({ now: true });
    await win.waitFor("reexec", 3_000);
  });

  it("leaves detached windows in place and keeps the host for them", async () => {
    const { server, cwd } = await startServer("pf-drain-detached-");
    const win = await attach(server, cwd, [...baseFlags, "--session-id", "drain-detached"]);
    await chat(win);
    win.client.send({ type: "detach" });
    await win.waitFor("detached");

    expect(server.drain()).toEqual({ windows: 0 });
    await sleep(200);
    expect(server.status().detachedWindows).toBe(1);
    expect(fs.existsSync(server.paths.socketPath)).toBe(true);
  });

  it("moves a reattached window once its terminal is back", async () => {
    const { server, cwd } = await startServer("pf-drain-reattach-");
    const win = await attach(server, cwd, [...baseFlags, "--session-id", "drain-reattach"]);
    await chat(win);
    win.client.send({ type: "detach" });
    await win.waitFor("detached");
    expect(server.drain()).toEqual({ windows: 0 });
    await sleep(100);
    expect(server.status().detachedWindows).toBe(1);

    const back = await attach(server, cwd, [], { windowId: win.ready.windowId });
    expect(back.ready.reattached).toBe(true);
    await back.waitFor("reexec");
    await sleep(100);
    expect(fs.existsSync(server.paths.socketPath)).toBe(false);
  });

  it("settles startup after a command-line extension command that adds no user message", async () => {
    const { server, cwd } = await startServer("pf-drain-slash-");
    const ext = path.join(cwd, "noop-command.mjs");
    fs.writeFileSync(
      ext,
      'export default (pi) => pi.registerCommand("noop", { description: "noop", handler: async (_args, ctx) => ctx.ui.notify("noop ran") });\n',
    );
    const win = await attach(server, cwd, [...baseFlags, "-e", ext, "--session-id", "drain-slash", "/noop"]);
    await win.waitForOutput("noop ran");
    server.drain({ now: true });
    await win.waitFor("reexec", 3_000);
  });

  it("reopens the moved session in a host of the new build without a journal clash", async () => {
    const { server, agentDir, cwd } = await startServer("pf-drain-reopen-");
    const win = await attach(server, cwd, [...baseFlags, "--session-id", "drain-reopen"]);
    await chat(win);
    server.drain();
    const reexec = await win.waitFor("reexec");

    const next = await InteractiveHostServer.start({
      agentDir,
      runtimeDir: path.join(path.dirname(agentDir), "rt-new"),
      buildHash: "build-new",
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: createOfflineModelRuntime,
      installedBuildHash: () => undefined,
    });
    cleanup.push(() => next.close());
    const reopened = await attach(next, reexec.cwd, [...baseFlags, ...reexec.argv]);
    await reopened.waitForOutput("host reply");
    expect(reopened.output()).not.toContain("Durable journal");
    expect(next.status().windows[0]?.sessionFile).toBe(reexec.argv.at(-1));
  });

  it("keeps a window that attached after the drain began, so an old-build client cannot loop", async () => {
    const { server, cwd } = await startServer("pf-drain-exempt-");
    const first = await attach(server, cwd, [...baseFlags, "--session-id", "drain-exempt-a"]);
    await chat(first);
    first.client.send({ type: "input", data: "draft" });
    await first.waitForOutput("draft");
    server.drain();

    const late = await attach(server, cwd, [...baseFlags, "--session-id", "drain-exempt-b"]);
    await chat(late);
    first.client.send({ type: "input", data: "\x7f".repeat(5) });
    await first.waitFor("reexec");
    await sleep(200);
    expect(late.seen.some((m) => m.type === "reexec")).toBe(false);
    expect(server.status().activeWindows).toBe(1);
    expect(fs.existsSync(server.paths.socketPath)).toBe(true);
  });

  it("carries --no-session across the move for an empty in-memory window", async () => {
    const { server, cwd } = await startServer("pf-drain-nosession-");
    const win = await attach(server, cwd, [...baseFlags, "--no-session"]);
    server.drain();
    const reexec = await win.waitFor("reexec");
    expect(reexec.argv).toContain("--no-session");
    expect(reexec.argv).not.toContain("--session");
  });

  it("holds an in-memory window that has a conversation, even with now", async () => {
    const { server, cwd } = await startServer("pf-drain-unsaved-");
    const win = await attach(server, cwd, [...baseFlags, "--no-session"]);
    await chat(win);
    server.drain({ now: true });
    await sleep(300);
    expect(win.seen.some((m) => m.type === "reexec")).toBe(false);
    expect(server.status().activeWindows).toBe(1);
  });

  it("accepts a drain_host request over the socket", async () => {
    const { server, cwd } = await startServer("pf-drain-request-");
    const win = await attach(server, cwd, [...baseFlags, "--session-id", "drain-request"]);
    await chat(win);

    const control = await InteractiveHostClient.connectExisting({
      agentDir: server.paths.agentDir,
      runtimeDir: server.paths.runtimeDir,
      buildHash: server.paths.buildHash,
    });
    if (!control) throw new Error("no control client");
    cleanup.push(() => control.close());
    expect(await control.drainHost({ now: false })).toEqual({ windows: 1 });
    await win.waitFor("reexec");
  });

  it("finds live hosts of other builds for the same agent dir, skipping its own build", async () => {
    const root = makeTempDir("pf-drain-scan-");
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    // Keep the socket path short: scan dir sits directly under tmpdir.
    const scanDir = fs.mkdtempSync(path.join(tmpdir(), "pfd-"));
    cleanup.push(() => fs.rmSync(scanDir, { recursive: true, force: true }));
    const ownLeaf = path.basename(resolveInteractiveHostPaths({ agentDir, buildHash: "build-new" }).runtimeDir);
    const prefix = ownLeaf.slice(0, ownLeaf.lastIndexOf("-") + 1);
    const common = {
      agentDir,
      idleExitMs: 0,
      skipPrewarm: true,
      modelRuntimeFactory: createOfflineModelRuntime,
      installedBuildHash: () => undefined,
    };
    const old = await InteractiveHostServer.start({
      ...common,
      runtimeDir: path.join(scanDir, `${prefix}build-ol`),
      buildHash: "build-old",
    });
    cleanup.push(() => old.close());
    const same = await InteractiveHostServer.start({
      ...common,
      runtimeDir: path.join(scanDir, `${prefix}build-ne`),
      buildHash: "build-new",
    });
    cleanup.push(() => same.close());
    fs.mkdirSync(path.join(scanDir, "pf-ui-0-00000000-build-ol"));

    const hosts = await InteractiveHostClient.connectOtherBuilds({
      agentDir,
      buildHash: "build-new",
      searchDirs: [scanDir],
    });
    for (const h of hosts) cleanup.push(() => h.client.close());
    expect(hosts.map((h) => h.buildHash)).toEqual(["build-old"]);
    expect(await hosts[0]!.client.drainHost()).toEqual({ windows: 0 });
  });

  it("starts draining when a different build is installed, but only if it began as the installed build", async () => {
    let installed: string | undefined = "build-old";
    const { server, cwd } = await startServer("pf-drain-watch-", {
      buildWatchMs: 20,
      installedBuildHash: () => installed,
    });
    const win = await attach(server, cwd, [...baseFlags, "--session-id", "drain-watch"]);
    await chat(win);
    await sleep(100);
    expect(win.seen.some((m) => m.type === "reexec")).toBe(false);

    installed = "build-new";
    await win.waitFor("reexec", 3_000);

    const dev = await startServer("pf-drain-dev-", { buildWatchMs: 20, installedBuildHash: () => "build-other" });
    const devWin = await attach(dev.server, dev.cwd, [...baseFlags, "--session-id", "drain-dev"]);
    await sleep(200);
    expect(devWin.seen.some((m) => m.type === "reexec")).toBe(false);
    expect(dev.server.status().draining).toBe(false);
  });
});

describe("drainInteractiveHosts", () => {
  const fakeHost = (buildHash: string, status: Record<string, unknown>) => {
    const calls: string[] = [];
    const client = {
      status: async () => status as never,
      drainHost: async (opts: { now?: boolean }) => {
        calls.push(opts.now ? "drain-now" : "drain");
        return { windows: 2 };
      },
      close: () => calls.push("close"),
    };
    return { host: { client, buildHash, runtimeDir: `/tmp/pf-ui-${buildHash}` }, calls };
  };

  it("skips hosts that predate drain support instead of waiting for a reply they never send", async () => {
    const old = fakeHost("old", { activeWindows: 3 });
    const fresh = fakeHost("new", { activeWindows: 2, draining: false });
    const results = await drainInteractiveHosts([old.host, fresh.host], { now: true });
    expect(results).toEqual([
      { buildHash: "old", runtimeDir: "/tmp/pf-ui-old", unsupported: true },
      { buildHash: "new", runtimeDir: "/tmp/pf-ui-new", windows: 2 },
    ]);
    expect(old.calls).toEqual(["close"]);
    expect(fresh.calls).toEqual(["drain-now", "close"]);
  });
});
