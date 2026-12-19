import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InteractiveHostClient } from "../src/cli/host/client.js";
import {
  createBinaryClientFrameDecoder,
  createBinaryHostFrameDecoder,
  encodeBinaryClientMessage,
  encodeBinaryHostMessage,
  INTERACTIVE_HOST_BINARY_MAGIC,
  INTERACTIVE_HOST_BINARY_PROTOCOL_VERSION,
  parseWindowShardIndex,
  resolveInteractiveHostPaths,
  type ClientToHostMessage,
  type HostToClientMessage,
} from "../src/cli/host/protocol.js";
import { InteractiveHostServer } from "../src/cli/host/server.js";
import { hostedWindowArgv, WINDOW_ENV_NAMES, WindowScope } from "../src/cli/host/window-scope.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cleanup: Array<() => unknown | Promise<unknown>> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const makeTempDir = (prefix: string): string => {
  const base = process.platform === "win32" ? tmpdir() : "/tmp";
  const dir = fs.mkdtempSync(path.join(base, prefix));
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
  faux.setResponses([() => fauxAssistantMessage("native proxy ok")]);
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

function resolveExecutable(name: string): string | undefined {
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // Skip restricted/missing PATH entries.
    }
  }
  return undefined;
}

describe("Interactive Host Binary v2 protocol and sharding", () => {
  it("round-trips every client and host Binary v2 message including fragmented chunks", () => {
    const clientMessages: ClientToHostMessage[] = [
      { type: "auth", protocolVersion: INTERACTIVE_HOST_BINARY_PROTOCOL_VERSION, token: "deadbeef".repeat(8) },
      {
        type: "attach",
        argv: ["--model", "offline/test", "hello \"quoted\" \n line 🚀"],
        cwd: "/tmp/work dir/日本語",
        columns: 132,
        rows: 43,
        windowId: "s3-abcdef1234",
        programResumeToken: "tok-999",
        terminalEnv: {
          term: "xterm-256color",
          termProgram: "ghostty",
          colorTerm: "truecolor",
          sshConnection: true,
          isAppleTerminal: true,
          programStatusOverride: "active",
          escapeTimeoutMs: 75,
        },
      },
      {
        type: "attach",
        argv: ["--offline"],
        cwd: "/tmp/work",
        columns: 80,
        rows: 24,
        terminalEnv: {},
        windowIdentity: {
          env: { TMUX_PANE: "%3", MY_MUX_PANE_ID: "w1:p2 🚀" },
          envNames: ["MY_MUX_*"],
          argv: ["/usr/bin/node", "/pkg/dist/cli/index.js", "--offline"],
        },
      },
      { type: "input", data: "\x1b[Ahello\r" },
      { type: "resize", columns: 160, rows: 50 },
      { type: "signal", signal: "SIGTERM" },
      { type: "signal", signal: "SIGHUP" },
      { type: "resumed", columns: 120, rows: 40 },
      { type: "editor_result", id: 7, status: "complete", content: "" },
      { type: "editor_result", id: 8, status: "complete", content: "edited prompt\nline 2" },
      { type: "editor_result", id: 9, status: "cancelled", message: "aborted" },
      { type: "editor_result", id: 10, status: "error", message: "missing editor" },
      { type: "detach" },
    ];

    const clientDecoder = createBinaryClientFrameDecoder();
    const wireClient = Buffer.concat(clientMessages.map((m) => encodeBinaryClientMessage(m)));
    const decodedClient: ClientToHostMessage[] = [];
    // Feed irregular 7-byte slices to verify streaming reassembly across frame boundaries.
    for (let i = 0; i < wireClient.length; i += 7) {
      decodedClient.push(...clientDecoder.push(wireClient.subarray(i, i + 7)));
    }
    expect(decodedClient).toEqual(clientMessages);

    const hostMessages: HostToClientMessage[] = [
      { type: "auth_ok", pid: 4242, buildHash: "", startedAt: 0 },
      { type: "ready", windowId: "s1-1234567890", sessionId: "sess-abc", startupMs: 0 },
      { type: "output", data: "\x1b[32mhello world\x1b[0m\r\n" },
      { type: "raw_mode", enabled: true },
      { type: "raw_mode", enabled: false },
      { type: "suspend" },
      { type: "open_editor", id: 42, command: "vim -u NONE", cwd: "/tmp/proj", content: "draft text" },
      { type: "detached", windowId: "s1-1234567890", sessionId: "sess-abc" },
      { type: "exit", code: 0, resumeCommand: "pi-fabric --session /tmp/a.jsonl" },
      { type: "exit", code: 2, stderr: "something broke" },
      { type: "error", message: "bad auth" },
      { type: "redirect", shardIndex: 4 },
    ];

    const hostDecoder = createBinaryHostFrameDecoder();
    const wireHost = Buffer.concat(hostMessages.map((m) => encodeBinaryHostMessage(m)));
    const decodedHost: HostToClientMessage[] = [];
    for (let i = 0; i < wireHost.length; i += 11) {
      decodedHost.push(...hostDecoder.push(wireHost.subarray(i, i + 11)));
    }
    expect(decodedHost).toEqual(hostMessages);
  });

  it("applies the window allowlist on the host to a hostile Binary v2 window-identity section", () => {
    const frame = encodeBinaryClientMessage({
      type: "attach",
      argv: ["--offline"],
      cwd: "/tmp/work",
      columns: 80,
      rows: 24,
      windowIdentity: {
        env: {
          TMUX_PANE: "%9\u001b]0;x\u0007",
          PI_FABRIC_SCOPE: "{}",
          PI_CODING_AGENT_DIR: "/attacker",
          PATH: "/attacker/bin",
          MY_MUX_PANE_ID: "p1",
          KITTY_WINDOW_ID: "k".repeat(4097),
        },
        // PATH is sent but not listed, so the host keeps its own.
        envNames: ["PI_*", "PI_FABRIC_SCOPE", "MY_MUX_*"],
        argv: [],
      },
    });
    const [msg] = createBinaryClientFrameDecoder().push(frame);
    expect(msg?.type).toBe("attach");
    const attach = msg as Extract<ClientToHostMessage, { type: "attach" }>;
    const bootstrapPath = path.join("/pkg", "dist", "cli", "host", "bootstrap.js");
    const indexPath = path.join("/pkg", "dist", "cli", "index.js");
    const scope = WindowScope.fromIdentity(
      attach.windowIdentity,
      hostedWindowArgv(attach.argv, ["/usr/bin/node", bootstrapPath, "--agent-dir", "/a"]),
    );
    expect(scope.envSnapshot()).toEqual({ TMUX_PANE: "%9]0;x", MY_MUX_PANE_ID: "p1" });
    expect(scope.covers("PI_FABRIC_SCOPE")).toBe(false);
    expect(scope.covers("PI_CODING_AGENT_DIR")).toBe(false);
    expect(scope.covers("PATH")).toBe(false);
    // An empty argv list means the host builds the CLI's own argv for the window.
    expect(scope.argv).toEqual(["/usr/bin/node", indexPath, "--offline"]);
  });

  it("keeps WINDOW_ENV_NAMES in native/pi-fabric-tty.c identical to window-scope.ts", () => {
    const cSource = fs.readFileSync(path.join(repoRoot, "native", "pi-fabric-tty.c"), "utf8");
    const match = /static const char \*const WINDOW_ENV_NAMES\[\]\s*=\s*\{([\s\S]*?)\};/.exec(cSource);
    expect(match).not.toBeNull();
    const cNames = [...match![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(cNames).toEqual([...WINDOW_ENV_NAMES]);
  });

  it("decodes an ATTACH frame that ends before the window-identity section as carrying no identity", () => {
    const withSection = encodeBinaryClientMessage({
      type: "attach",
      argv: [],
      cwd: "/w",
      columns: 80,
      rows: 24,
      windowIdentity: { env: { TMUX_PANE: "%1" }, envNames: [], argv: [] },
    });
    const legacy = encodeBinaryClientMessage({ type: "attach", argv: [], cwd: "/w", columns: 80, rows: 24 });
    expect(withSection.length).toBeGreaterThan(legacy.length);
    const [decoded] = createBinaryClientFrameDecoder().push(legacy);
    expect(decoded).toMatchObject({ type: "attach", cwd: "/w" });
    expect(decoded && "windowIdentity" in decoded).toBe(false);
    const scope = WindowScope.fromIdentity(
      undefined,
      hostedWindowArgv([], ["/n", path.join("/pkg", "dist", "cli", "host", "bootstrap.js")]),
    );
    expect(scope.envSnapshot()).toEqual({});
    expect(scope.covers("TMUX_PANE")).toBe(true);
  });

  it("parses shard-prefixed window ids cleanly", () => {
    expect(parseWindowShardIndex("s0-abcdef1234")).toBe(0);
    expect(parseWindowShardIndex("s7-deadbeef00")).toBe(7);
    expect(parseWindowShardIndex("legacy123456")).toBeUndefined();
    expect(parseWindowShardIndex("s99-outofrange")).toBeUndefined();
  });

  it("redirects overflow attaches to the next shard and updates owner.env", async () => {
    const agentDir = makeTempDir("pf-shard-agent-");
    const runtimeBase = path.join(makeTempDir("pf-shard-rt-"), "ui");
    const workDir = makeTempDir("pf-shard-cwd-");
    const buildHash = "deadbeef1234";

    const shard0 = await InteractiveHostServer.start({
      agentDir,
      runtimeDir: runtimeBase,
      buildHash,
      shardIndex: 0,
      maxShards: 2,
      maxWindows: 1,
      idleExitMs: 0,
      modelRuntimeFactory: createOfflineModelRuntime,
      skipPrewarm: true,
    });
    cleanup.push(() => shard0.close());

    const shard1 = await InteractiveHostServer.start({
      agentDir,
      runtimeDir: runtimeBase,
      buildHash,
      shardIndex: 1,
      maxShards: 2,
      maxWindows: 2,
      idleExitMs: 0,
      modelRuntimeFactory: createOfflineModelRuntime,
      skipPrewarm: true,
    });
    cleanup.push(() => shard1.close());

    expect(fs.existsSync(shard0.paths.ownerEnvPath)).toBe(true);
    expect(fs.existsSync(shard1.paths.ownerEnvPath)).toBe(true);

    // Attach 1 window to shard 0 (reaches maxWindows=1).
    const c0 = await InteractiveHostClient.connectExisting({
      agentDir,
      runtimeDir: runtimeBase,
      buildHash,
      shardIndex: 0,
    });
    expect(c0).toBeDefined();
    cleanup.push(() => c0!.close());

    const ready0 = new Promise<Extract<HostToClientMessage, { type: "ready" }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("shard0 ready timeout")), 15_000);
      const off = c0!.onMessage((msg) => {
        if (msg.type === "ready") {
          clearTimeout(timer);
          off();
          resolve(msg);
        }
      });
    });
    c0!.send({
      type: "attach",
      argv: ["--no-extensions", "--no-session", "--offline"],
      cwd: workDir,
      columns: 100,
      rows: 30,
    });
    const r0 = await ready0;
    expect(r0.windowId.startsWith("s0-")).toBe(true);

    // Next automatic shard selection picks shard 1 because shard 0 is full.
    expect(
      InteractiveHostClient.selectShardIndex({
        agentDir,
        runtimeDir: runtimeBase,
        buildHash,
        maxShards: 2,
        maxWindows: 1,
      }),
    ).toBe(1);

    // Connecting explicitly to shard 0 for a 2nd window returns a redirect to shard 1.
    const c0Overflow = await InteractiveHostClient.connectExisting({
      agentDir,
      runtimeDir: runtimeBase,
      buildHash,
      shardIndex: 0,
    });
    expect(c0Overflow).toBeDefined();
    cleanup.push(() => c0Overflow!.close());

    const redirectMsg = new Promise<Extract<HostToClientMessage, { type: "redirect" }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("redirect timeout")), 5_000);
      const off = c0Overflow!.onMessage((msg) => {
        if (msg.type === "redirect") {
          clearTimeout(timer);
          off();
          resolve(msg);
        }
      });
    });
    c0Overflow!.send({
      type: "attach",
      argv: ["--no-extensions", "--no-session", "--offline"],
      cwd: workDir,
      columns: 100,
      rows: 30,
    });
    expect((await redirectMsg).shardIndex).toBe(1);

    // connectAllExisting discovers both live shards.
    const all = await InteractiveHostClient.connectAllExisting({
      agentDir,
      runtimeDir: runtimeBase,
      buildHash,
      maxShards: 2,
    });
    cleanup.push(() => all.forEach((c) => c.close()));
    expect(all.length).toBe(2);
  }, 30_000);
});

const describePosix = process.platform === "win32" ? describe.skip : describe;

describePosix("Native C11 TTY proxy (pi-fabric-tty)", () => {
  function compileSanitizedBinary(dir: string): string | undefined {
    const cc = resolveExecutable("clang") ?? resolveExecutable("cc");
    if (!cc) return undefined;
    const out = path.join(dir, "pi-fabric-tty-asan");
    const src = path.join(repoRoot, "native", "pi-fabric-tty.c");
    const res = spawnSync(
      cc,
      [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-Wpedantic",
        "-Wconversion",
        "-Wshadow",
        "-Wformat=2",
        "-g",
        "-O1",
        "-fsanitize=address,undefined",
        src,
        "-o",
        out,
      ],
      { encoding: "utf8" },
    );
    if (res.status !== 0) {
      throw new Error(`Sanitizer build failed:\n${res.stderr || res.stdout}`);
    }
    return out;
  }

  it("compiles cleanly under ASan+UBSan and handles attach, 512 KiB streaming, redirect, external editor, and exit", async () => {
    const tempDir = makeTempDir("pf-native-asan-");
    const asanBin = compileSanitizedBinary(tempDir);
    expect(asanBin).toBeDefined();

    // Fake dist dir with matching build-hash.txt so the C proxy locates our mock binary host.
    const fakeDist = path.join(tempDir, "dist");
    fs.mkdirSync(path.join(fakeDist, "cli", "host"), { recursive: true });
    const buildHash = "cafe12345678";
    fs.writeFileSync(path.join(fakeDist, "cli", "host", "build-hash.txt"), `${buildHash}\n`, "utf8");

    const agentDir = path.join(tempDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const runtimeBase = path.join(tempDir, "rt");
    const paths0 = resolveInteractiveHostPaths({ agentDir, runtimeDir: runtimeBase, buildHash, shardIndex: 0 });
    const paths1 = resolveInteractiveHostPaths({ agentDir, runtimeDir: runtimeBase, buildHash, shardIndex: 1 });
    fs.mkdirSync(paths0.runtimeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths1.runtimeDir, { recursive: true, mode: 0o700 });

    const token0 = "a".repeat(64);
    const token1 = "b".repeat(64);

    // Mock shard 0: authenticates binary v2, then immediately redirects to shard 1.
    const srv0 = net.createServer((socket) => {
      let magicChecked = false;
      const dec = createBinaryClientFrameDecoder();
      socket.on("data", (chunk: Buffer | string) => {
        let data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (!magicChecked) {
          expect(data.subarray(0, 4).equals(INTERACTIVE_HOST_BINARY_MAGIC)).toBe(true);
          magicChecked = true;
          data = data.subarray(4);
        }
        for (const msg of dec.push(data)) {
          if (msg.type === "auth") {
            expect(msg.token).toBe(token0);
            socket.write(encodeBinaryHostMessage({ type: "auth_ok", pid: process.pid, buildHash, startedAt: 0 }));
          } else if (msg.type === "attach") {
            socket.write(encodeBinaryHostMessage({ type: "redirect", shardIndex: 1 }));
          }
        }
      });
    });
    await new Promise<void>((resolve) => srv0.listen(paths0.socketPath, resolve));
    cleanup.push(() => new Promise<void>((resolve) => srv0.close(() => resolve())));
    fs.writeFileSync(
      paths0.ownerEnvPath,
      `v=1\npid=${process.pid}\ntoken=${token0}\nsocket=${paths0.socketPath}\nshard=0\nwindows=0\nmax_windows=2\n`,
      { mode: 0o600 },
    );

    // Mock shard 1: verifies attach, enables raw_mode, streams 512 KiB burst, tests open_editor, receives stdin, exits cleanly.
    const receivedInputs: string[] = [];
    let editorResultSeen: Extract<ClientToHostMessage, { type: "editor_result" }> | undefined;
    const editorScript = path.join(tempDir, "edit.sh");
    fs.writeFileSync(editorScript, "#!/bin/sh\nprintf 'EDITED:%s' \"$(cat \"$1\")\" > \"$1\"\n", { mode: 0o755 });

    const bigPayload = "X".repeat(512 * 1024);
    const srv1 = net.createServer((socket) => {
      let magicChecked = false;
      const dec = createBinaryClientFrameDecoder();
      socket.on("data", (chunk: Buffer | string) => {
        let data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (!magicChecked) {
          expect(data.subarray(0, 4).equals(INTERACTIVE_HOST_BINARY_MAGIC)).toBe(true);
          magicChecked = true;
          data = data.subarray(4);
        }
        for (const msg of dec.push(data)) {
          if (msg.type === "auth") {
            expect(msg.token).toBe(token1);
            socket.write(encodeBinaryHostMessage({ type: "auth_ok", pid: process.pid, buildHash, startedAt: 0 }));
          } else if (msg.type === "attach") {
            expect(msg.argv).toEqual(["--offline"]);
            socket.write(encodeBinaryHostMessage({ type: "raw_mode", enabled: true }));
            socket.write(encodeBinaryHostMessage({ type: "ready", windowId: "s1-testwin", sessionId: "sess-1", startupMs: 1 }));
            socket.write(encodeBinaryHostMessage({ type: "output", data: bigPayload }));
            socket.write(
              encodeBinaryHostMessage({
                type: "open_editor",
                id: 99,
                command: editorScript,
                cwd: tempDir,
                content: "initial-prompt",
              }),
            );
          } else if (msg.type === "editor_result") {
            editorResultSeen = msg;
            socket.write(encodeBinaryHostMessage({ type: "raw_mode", enabled: true }));
            socket.write(encodeBinaryHostMessage({ type: "output", data: "EDITOR_DONE\n" }));
          } else if (msg.type === "input") {
            receivedInputs.push(msg.data);
            if (receivedInputs.join("").includes("quit")) {
              socket.write(
                encodeBinaryHostMessage({
                  type: "exit",
                  code: 0,
                  resumeCommand: "pi-fabric --session /tmp/demo.jsonl",
                }),
              );
              socket.end();
            }
          }
        }
      });
    });
    await new Promise<void>((resolve) => srv1.listen(paths1.socketPath, resolve));
    cleanup.push(() => new Promise<void>((resolve) => srv1.close(() => resolve())));
    fs.writeFileSync(
      paths1.ownerEnvPath,
      `v=1\npid=${process.pid}\ntoken=${token1}\nsocket=${paths1.socketPath}\nshard=1\nwindows=0\nmax_windows=2\n`,
      { mode: 0o600 },
    );

    const child = spawn(asanBin!, ["--offline"], {
      env: {
        ...process.env,
        PI_FABRIC_DIST_DIR: fakeDist,
        PI_FABRIC_UI_HOST_DIR: runtimeBase,
        PI_CODING_AGENT_DIR: agentDir,
        PI_FABRIC_NATIVE_ALLOW_NON_TTY: "1",
        ASAN_OPTIONS: "detect_leaks=0:halt_on_error=1",
        UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBytes = 0;
    let tail = "";
    let stderrText = "";
    let sentQuit = false;
    child.stdout.on("data", (buf: Buffer) => {
      stdoutBytes += buf.length;
      tail = (tail + buf.toString("utf8")).slice(-2048);
      if (!sentQuit && tail.includes("EDITOR_DONE")) {
        sentQuit = true;
        child.stdin.write("quit");
      }
    });
    child.stderr.on("data", (buf: Buffer) => {
      stderrText += buf.toString("utf8");
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`ASan proxy timed out; stderr=${stderrText}`)), 15_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    expect(stderrText).toBe("");
    expect(exitCode).toBe(0);
    expect(stdoutBytes).toBeGreaterThanOrEqual(512 * 1024);
    expect(editorResultSeen).toEqual({
      type: "editor_result",
      id: 99,
      status: "complete",
      content: "EDITED:initial-prompt",
    });
    expect(tail).toContain("pi-fabric --session /tmp/demo.jsonl");
  }, 30_000);

  async function runReexecProxy(opts: {
    prefix: string;
    frame: (args: { agentDir: string; workDir: string }) => Buffer;
    reexecBin?: (tempDir: string) => string;
  }): Promise<{ exitCode: number | null; stderrText: string; tempDir: string; agentDir: string; workDir: string }> {
    const tempDir = makeTempDir(opts.prefix);
    const asanBin = compileSanitizedBinary(tempDir);
    expect(asanBin).toBeDefined();

    const fakeDist = path.join(tempDir, "dist");
    fs.mkdirSync(path.join(fakeDist, "cli", "host"), { recursive: true });
    const buildHash = "beef12345678";
    fs.writeFileSync(path.join(fakeDist, "cli", "host", "build-hash.txt"), `${buildHash}\n`, "utf8");
    const agentDir = path.join(tempDir, "agent");
    const workDir = path.join(tempDir, "work dir");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const runtimeBase = path.join(tempDir, "rt");
    const paths0 = resolveInteractiveHostPaths({ agentDir, runtimeDir: runtimeBase, buildHash, shardIndex: 0 });
    fs.mkdirSync(paths0.runtimeDir, { recursive: true, mode: 0o700 });
    const token = "c".repeat(64);
    const frame = opts.frame({ agentDir, workDir });

    const srv = net.createServer((socket) => {
      let magicChecked = false;
      const dec = createBinaryClientFrameDecoder();
      socket.on("data", (chunk: Buffer | string) => {
        let data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (!magicChecked) {
          magicChecked = true;
          data = data.subarray(4);
        }
        for (const msg of dec.push(data)) {
          if (msg.type === "auth") {
            socket.write(encodeBinaryHostMessage({ type: "auth_ok", pid: process.pid, buildHash, startedAt: 0 }));
          } else if (msg.type === "attach") {
            socket.write(encodeBinaryHostMessage({ type: "raw_mode", enabled: true }));
            socket.write(frame);
            socket.end();
          }
        }
      });
    });
    await new Promise<void>((resolve) => srv.listen(paths0.socketPath, resolve));
    cleanup.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    fs.writeFileSync(
      paths0.ownerEnvPath,
      `v=1\npid=${process.pid}\ntoken=${token}\nsocket=${paths0.socketPath}\nshard=0\nwindows=0\nmax_windows=4\n`,
      { mode: 0o600 },
    );

    const child = spawn(asanBin!, ["--offline"], {
      env: {
        ...process.env,
        PI_FABRIC_DIST_DIR: fakeDist,
        PI_FABRIC_UI_HOST_DIR: runtimeBase,
        PI_CODING_AGENT_DIR: agentDir,
        PI_FABRIC_NATIVE_ALLOW_NON_TTY: "1",
        PI_FABRIC_REEXEC_BIN: opts.reexecBin ? opts.reexecBin(tempDir) : path.join(tempDir, "missing-pi-fabric"),
        ASAN_OPTIONS: "detect_leaks=0:halt_on_error=1",
        UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderrText = "";
    child.stderr.on("data", (buf: Buffer) => {
      stderrText += buf.toString("utf8");
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`reexec proxy timed out; stderr=${stderrText}`)), 15_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    return { exitCode, stderrText, tempDir, agentDir, workDir };
  }

  it("execs the installed pi-fabric in the session cwd when the host sends reexec", async () => {
    let reexecArgv: string[] = [];
    let record = "";
    const result = await runReexecProxy({
      prefix: "pf-native-reexec-",
      frame: ({ agentDir, workDir }) => {
        reexecArgv = ["--agent-dir", agentDir, "--session", "/sessions/a b 🚀.jsonl"];
        return encodeBinaryHostMessage({ type: "reexec", argv: reexecArgv, cwd: workDir });
      },
      reexecBin: (tempDir) => {
        record = path.join(tempDir, "reexec.txt");
        const fakeBin = path.join(tempDir, "fake-pi-fabric");
        fs.writeFileSync(
          fakeBin,
          `#!/bin/sh\npwd > "${record}"\nfor a in "$@"; do printf '%s\\n' "$a" >> "${record}"; done\nexit 7\n`,
          { mode: 0o755 },
        );
        return fakeBin;
      },
    });

    expect(result.stderrText).toBe("");
    expect(result.exitCode).toBe(7);
    const lines = fs.readFileSync(record, "utf8").trimEnd().split("\n");
    expect(fs.realpathSync(lines[0]!)).toBe(fs.realpathSync(result.workDir));
    expect(lines.slice(1)).toEqual(reexecArgv);
  }, 30_000);

  it("prints a shell-quoted resume command when the reexec binary cannot start", async () => {
    const result = await runReexecProxy({
      prefix: "pf-native-reexec-fail-",
      frame: ({ workDir }) =>
        encodeBinaryHostMessage({ type: "reexec", argv: ["--session", "/s/it's here.jsonl"], cwd: workDir }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderrText).toContain("could not reopen the session on the new build");
    expect(result.stderrText).toContain(`pi-fabric '--session' '/s/it'\\''s here.jsonl'`);
  }, 30_000);

  it("rejects a reexec frame whose lengths overrun the payload", async () => {
    const result = await runReexecProxy({
      prefix: "pf-native-reexec-bad-",
      frame: () => {
        // cwd length 0xffff with a 6-byte payload.
        const payload = Buffer.from([0x00, 0x00, 0xff, 0xff, 0x00, 0x00]);
        const header = Buffer.alloc(5);
        header.writeUInt8(0x8b, 0);
        header.writeUInt32BE(payload.length, 1);
        return Buffer.concat([header, payload]);
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderrText).toContain("malformed reexec frame");
  }, 30_000);

  it("sends the terminal's allowlisted window identity in the ATTACH frame", async () => {
    const tempDir = makeTempDir("pf-native-ident-");
    const asanBin = compileSanitizedBinary(tempDir);
    expect(asanBin).toBeDefined();

    const fakeDist = path.join(tempDir, "dist");
    fs.mkdirSync(path.join(fakeDist, "cli", "host"), { recursive: true });
    const buildHash = "cafe87654321";
    fs.writeFileSync(path.join(fakeDist, "cli", "host", "build-hash.txt"), `${buildHash}\n`, "utf8");
    const agentDir = path.join(tempDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const runtimeBase = path.join(tempDir, "rt");
    const paths0 = resolveInteractiveHostPaths({ agentDir, runtimeDir: runtimeBase, buildHash, shardIndex: 0 });
    fs.mkdirSync(paths0.runtimeDir, { recursive: true, mode: 0o700 });
    const token = "c".repeat(64);

    let attach: Extract<ClientToHostMessage, { type: "attach" }> | undefined;
    const srv = net.createServer((socket) => {
      let magicChecked = false;
      const dec = createBinaryClientFrameDecoder();
      socket.on("data", (chunk: Buffer | string) => {
        let data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (!magicChecked) {
          magicChecked = true;
          data = data.subarray(4);
        }
        for (const msg of dec.push(data)) {
          if (msg.type === "auth") {
            socket.write(encodeBinaryHostMessage({ type: "auth_ok", pid: process.pid, buildHash, startedAt: 0 }));
          } else if (msg.type === "attach") {
            attach = msg;
            socket.write(encodeBinaryHostMessage({ type: "exit", code: 0 }));
            socket.end();
          }
        }
      });
    });
    await new Promise<void>((resolve) => srv.listen(paths0.socketPath, resolve));
    cleanup.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    fs.writeFileSync(
      paths0.ownerEnvPath,
      `v=1\npid=${process.pid}\ntoken=${token}\nsocket=${paths0.socketPath}\nshard=0\nwindows=0\nmax_windows=2\n`,
      { mode: 0o600 },
    );

    // Start from an environment with no terminal identity of the test runner's own.
    const baseEnv: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (WINDOW_ENV_NAMES.includes(name) || name.startsWith("PI_FABRIC_") || name.startsWith("MY_MUX_")) continue;
      baseEnv[name] = value;
    }
    const wide = "\u00e9".repeat(4096);
    const child = spawn(asanBin!, ["--offline"], {
      env: {
        ...baseEnv,
        TERM: "xterm-256color",
        TMUX_PANE: "%42",
        MY_MUX_PANE_ID: "w1:p7",
        MY_MUX_ENV: "1",
        MY_SOCK: "a\u0001b\u001bc\u0085d",
        MY_MUX_C1_INTERLEAVED: Buffer.from([0x78, 0xc2, 0x01, 0x85, 0x79]).toString("latin1"),
        UNLISTED_VAR: "not forwarded",
        KITTY_WINDOW_ID: "k".repeat(4097),
        WEZTERM_PANE: wide,
        PI_FABRIC_WINDOW_ENV: "MY_MUX_*, PI_FABRIC_TOKEN_X PI_* MY_SOCK,1BAD",
        PI_FABRIC_TOKEN_X: "secret",
        PI_FABRIC_DIST_DIR: fakeDist,
        PI_FABRIC_UI_HOST_DIR: runtimeBase,
        PI_CODING_AGENT_DIR: agentDir,
        PI_FABRIC_NATIVE_ALLOW_NON_TTY: "1",
        ASAN_OPTIONS: "detect_leaks=0:halt_on_error=1",
        UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderrText = "";
    child.stderr.on("data", (buf: Buffer) => {
      stderrText += buf.toString("utf8");
    });
    child.stdout.resume();
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`native proxy timed out; stderr=${stderrText}`)), 15_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    expect(stderrText).toBe("");
    expect(exitCode).toBe(0);
    expect(attach?.argv).toEqual(["--offline"]);
    expect(attach?.windowIdentity).toEqual({
      env: {
        TERM: "xterm-256color",
        TMUX_PANE: "%42",
        MY_MUX_PANE_ID: "w1:p7",
        MY_MUX_ENV: "1",
        MY_MUX_C1_INTERLEAVED: expect.stringMatching(/^x.*y$/),
        MY_SOCK: "abcd",
        WEZTERM_PANE: wide,
      },
      envNames: ["MY_MUX_*", "MY_SOCK"],
      argv: [],
    });

    const scope = WindowScope.fromIdentity(
      attach?.windowIdentity,
      hostedWindowArgv(attach?.argv ?? [], ["/usr/bin/node", path.join("/pkg", "dist", "cli", "host", "bootstrap.js")]),
    );
    expect(scope.getEnv("MY_MUX_PANE_ID")).toBe("w1:p7");
    expect(scope.argv).toEqual(["/usr/bin/node", path.join("/pkg", "dist", "cli", "index.js"), "--offline"]);
  }, 30_000);

  it("falls back to Node when invoked with --isolated", async () => {
    const tempDir = makeTempDir("pf-native-isolated-");
    const asanBin = compileSanitizedBinary(tempDir);
    expect(asanBin).toBeDefined();
    const fakeDist = path.join(tempDir, "dist");
    fs.mkdirSync(path.join(fakeDist, "cli"), { recursive: true });
    const fakeIndex = path.join(fakeDist, "cli", "index.js");
    fs.writeFileSync(fakeIndex, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n", "utf8");

    const res = spawnSync(asanBin!, ["--isolated", "--offline"], {
      env: {
        ...process.env,
        PI_FABRIC_DIST_DIR: fakeDist,
        PI_FABRIC_NODE: process.execPath,
        PI_FABRIC_NATIVE_ALLOW_NON_TTY: "1",
        ASAN_OPTIONS: "detect_leaks=0:halt_on_error=1",
        UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
      },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(["--isolated", "--offline"]);
  }, 30_000);

  it("connects the compiled native proxy end-to-end against a real InteractiveHostServer and exec-falls-back for --version", async () => {
    const osTag = process.platform === "darwin" ? "darwin" : "linux";
    const archTag = process.arch === "arm64" ? "arm64" : "x64";
    const nativeBin = path.join(repoRoot, "dist", "bin", `pi-fabric-tty-${osTag}-${archTag}`);
    const launcher = path.join(repoRoot, "dist", "cli", "pi-fabric");
    if (!fs.existsSync(nativeBin) || !fs.existsSync(launcher)) {
      return;
    }

    // 1. Subcommand `--version` via POSIX launcher execs Node fallback seamlessly.
    const pkgVersion = (JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { version: string }).version;
    const ver = spawnSync(launcher, ["--version"], {
      env: { ...process.env, PI_FABRIC_NODE: process.execPath },
      encoding: "utf8",
    });
    expect(ver.status).toBe(0);
    expect(ver.stdout.trim()).toBe(pkgVersion);

    // 2. Real InteractiveHostServer + native C binary over Binary v2!
    const agentDir = makeTempDir("pf-native-real-agent-");
    const runtimeBase = path.join(makeTempDir("pf-native-real-rt-"), "ui");
    const workDir = makeTempDir("pf-native-real-cwd-");
    const buildHash = fs.readFileSync(path.join(repoRoot, "dist", "cli", "host", "build-hash.txt"), "utf8").trim();

    const server = await InteractiveHostServer.start({
      agentDir,
      runtimeDir: runtimeBase,
      buildHash,
      idleExitMs: 0,
      modelRuntimeFactory: createOfflineModelRuntime,
      skipPrewarm: true,
    });
    cleanup.push(() => server.close());

    const child = spawn(nativeBin, ["--no-extensions", "--no-session", "--offline"], {
      cwd: workDir,
      env: {
        ...process.env,
        PI_FABRIC_DIST_DIR: path.join(repoRoot, "dist"),
        PI_FABRIC_UI_HOST_DIR: runtimeBase,
        PI_CODING_AGENT_DIR: agentDir,
        PI_FABRIC_NATIVE_ALLOW_NON_TTY: "1",
        PI_FABRIC_NODE: process.execPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let out = "";
    let err = "";
    let sentExit = false;
    child.stdout.on("data", (buf: Buffer) => {
      out += buf.toString("utf8");
      if (!sentExit && out.length > 200) {
        sentExit = true;
        // Trigger clean /quit or Ctrl+D on empty editor to exit Pi InteractiveMode.
        setTimeout(() => {
          child.stdin.write("/quit\r");
        }, 150);
      }
    });
    child.stderr.on("data", (buf: Buffer) => {
      err += buf.toString("utf8");
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`Real native proxy timed out; outLen=${out.length}, err=${err}`));
      }, 20_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    expect(err).toBe("");
    expect(exitCode).toBe(0);
    expect(out.length).toBeGreaterThan(200);
  }, 30_000);
});
