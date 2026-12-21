import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_FABRIC_CONFIG, type FabricConfig } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import {
  createNativeExecBashOperations,
  NativeExecForwarderPool,
  resolveNativeExecBinary,
} from "../src/core/native-exec-forwarder.js";
import { FabricShellJobStore } from "../src/core/shell-jobs.js";
import { DaemonWorkspaceCache } from "../src/daemon/repo-index.js";
import { createDaemonCodingExtensions } from "../src/daemon/tools.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { RuntimeStateSpeculation } from "../src/runtime-state-speculation.js";
import { CPythonRuntime } from "../src/runtime/cpython-runtime.js";
import { MontyRuntime } from "../src/runtime/monty-runtime.js";
import { NodeProcessRuntime } from "../src/runtime/node-process-runtime.js";
import { QuickJsRuntime } from "../src/runtime/quickjs-runtime.js";
import { fastTypeCheckFabricCode } from "../src/runtime/type-checker.js";
import { guestTypeDeclarations } from "../src/runtime/guest-types.js";
import { detectZeroVmPlan } from "../src/runtime/zero-vm-bypass.js";
import { isSafeReadOnlyBashArgs, isSpeculationEligible } from "../src/speculation/eligibility.js";
import { createFreshnessChecker } from "../src/speculation/freshness.js";
import {
  parseDirectExecCommand,
  parseSafeReadOnlyBashCommand,
} from "../src/speculation/safe-bash.js";
import type { FabricProvider } from "../src/protocol.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const stubContext = (cwd: string): ExtensionContext =>
  ({
    cwd,
    hasUI: false,
    mode: "headless",
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      confirm: async () => true,
      select: async () => undefined,
      input: async () => undefined,
      custom: async () => undefined,
    },
    sessionManager: {
      getSessionId: () => "test-session",
      getLeafId: () => null,
      getEntries: () => [],
      getBranch: () => [],
      getHeader: () => null,
      getEntry: () => undefined,
    },
    modelRegistry: { getAll: () => [], getAvailable: () => [], getApiKeyAndHeaders: async () => ({}) },
    model: undefined,
    isIdle: () => true,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
  }) as unknown as ExtensionContext;

describe("Safe read-only bash & direct-exec parsers", () => {
  it("accepts safe read-only git and fs inspection commands", () => {
    expect(parseSafeReadOnlyBashCommand("git status --porcelain")).toEqual({
      bin: "git",
      args: ["status", "--porcelain"],
      kind: "git-read",
    });
    expect(parseSafeReadOnlyBashCommand("git diff --stat")).toEqual({
      bin: "git",
      args: ["diff", "--stat"],
      kind: "git-read",
    });
    expect(parseSafeReadOnlyBashCommand("git log -n 5 --oneline")).toEqual({
      bin: "git",
      args: ["log", "-n", "5", "--oneline"],
      kind: "git-read",
    });
    expect(parseSafeReadOnlyBashCommand("git branch --list")).toEqual({
      bin: "git",
      args: ["branch", "--list"],
      kind: "git-read",
    });
    expect(parseSafeReadOnlyBashCommand("wc -l src/index.ts")).toEqual({
      bin: "wc",
      args: ["-l", "src/index.ts"],
      kind: "fs-read",
    });
    expect(isSafeReadOnlyBashArgs({ command: "git rev-parse HEAD" })).toBe(true);
  });

  it("rejects mutating, config-injecting, or shell-meta bash commands", () => {
    for (const cmd of [
      "git status && rm -rf /",
      "git status > out.txt",
      "git -c core.fsmonitor=evil status",
      "git diff --output=leak.txt",
      "git branch new-branch",
      "git checkout main",
      "git commit -m test",
      "rm -f foo",
      "wc -l *.ts",
      "ls file[0-9].txt",
      "git status $(whoami)",
    ]) {
      expect(parseSafeReadOnlyBashCommand(cmd), cmd).toBeUndefined();
    }
    expect(
      isSpeculationEligible(
        { ref: "pi.bash", provider: "pi", risk: "execute", effectKind: undefined },
        [],
        { safeBash: true, args: { command: "git status --porcelain" } },
      ),
    ).toBe(true);
    expect(
      isSpeculationEligible(
        { ref: "pi.bash", provider: "pi", risk: "execute", effectKind: undefined },
        [],
        { safeBash: false, args: { command: "git status --porcelain" } },
      ),
    ).toBe(false);
    expect(
      isSpeculationEligible(
        { ref: "pi.bash", provider: "pi", risk: "execute", effectKind: undefined },
        [],
        { safeBash: true, args: { command: "rm -rf tmp" } },
      ),
    ).toBe(false);
  });

  it("parses simple direct-exec argv commands and excludes shell builtins/syntax", () => {
    expect(parseDirectExecCommand("git log --format=%H -n 3")).toEqual({
      bin: "git",
      args: ["log", "--format=%H", "-n", "3"],
    });
    expect(parseDirectExecCommand("rg --line-number ActionRegistry src")).toEqual({
      bin: "rg",
      args: ["--line-number", "ActionRegistry", "src"],
    });
    for (const cmd of [
      "echo hello",
      "cd /tmp",
      "FOO=1 git status",
      "git status | head",
      "ls *.ts",
      "ls a[0-9].ts",
      "git log # comment",
      "git log 'a b'",
    ]) {
      expect(parseDirectExecCommand(cmd), cmd).toBeUndefined();
    }
  });

  it("validates .git HEAD/index freshness for safe git bash speculation", async () => {
    const dir = makeTempDir("fabric-git-fresh-");
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    const checker = createFreshnessChecker("pi.bash", { command: "git status --porcelain" }, dir);
    expect(checker).toBeDefined();
    expect(checker!()).toBe(true);

    // Staging a new file updates .git/index -> must invalidate speculation!
    fs.writeFileSync(path.join(dir, "b.txt"), "v2\n");
    execFileSync("git", ["add", "b.txt"], { cwd: dir });
    expect(checker!()).toBe(false);
  });
});

describe("Zero-VM forward bypass", () => {
  it("detects single, Promise.all, and destructured forwarding programs", () => {
    expect(detectZeroVmPlan('return await pi.read("src/index.ts");')).toMatchObject({
      kind: "single",
      call: { ref: "pi.read", args: { path: "src/index.ts" } },
    });
    expect(
      detectZeroVmPlan('const dir = "src"; return await Promise.all([pi.read(`${dir}/a.ts`), pi.grep("foo", dir)]);'),
    ).toMatchObject({
      kind: "all",
      calls: [
        { ref: "pi.read", args: { path: "src/a.ts" } },
        { ref: "pi.grep", args: { pattern: "foo", path: "src" } },
      ],
    });
    expect(
      detectZeroVmPlan(`
        const [a, b] = await Promise.all([
          pi.read("a.ts"),
          pi.read({ path: "b.ts", limit: 10 }),
        ]);
        return { a, b };
      `),
    ).toMatchObject({
      kind: "all_object",
      calls: [
        { ref: "pi.read", args: { path: "a.ts" } },
        { ref: "pi.read", args: { path: "b.ts", limit: 10 } },
      ],
      keys: ["a", "b"],
    });
    expect(
      detectZeroVmPlan('return await pi.write("out.txt", π.body);', { strings: { body: "hello" } }),
    ).toMatchObject({
      kind: "single",
      call: { ref: "pi.write", args: { path: "out.txt", content: "hello" } },
    });
  });

  it("refuses bypass for non-forwarding logic, settle:true, or side effects", () => {
    for (const code of [
      'const a = await pi.read("a.ts"); return a.length;',
      'print("hi"); return await pi.read("a.ts");',
      'return await pi.bash("false", { settle: true });',
      'try { return await pi.read("a.ts"); } catch { return null; }',
      'return await pi.read(dynamicVar);',
    ]) {
      expect(detectZeroVmPlan(code), code).toBeUndefined();
    }
  });

  it("executes forwarding programs via ActionRegistry and falls back to tsc on schema error", async () => {
    const cwd = makeTempDir("fabric-zvm-");
    const registry = new ActionRegistry();
    const calls: Array<{ action: string; args: Record<string, unknown> }> = [];
    const provider: FabricProvider = {
      name: "pi",
      description: "Test pi tools",
      async list() {
        return [
          {
            name: "read",
            description: "Read file",
            risk: "read",
            effect: { kind: "none" },
            inputSchema: {
              type: "object",
              properties: { path: { type: "string" }, limit: { type: "number" } },
              required: ["path"],
              additionalProperties: false,
            },
          },
        ];
      },
      async describe(name) {
        if (name !== "read") return undefined;
        return {
          name: "read",
          description: "Read file",
          risk: "read",
          effect: { kind: "none" },
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" }, limit: { type: "number" } },
            required: ["path"],
            additionalProperties: false,
          },
        };
      },
      async invoke(action, args) {
        calls.push({ action, args });
        return `content:${String(args.path)}`;
      },
    };
    registry.register(provider);

    const config: FabricConfig = {
      ...DEFAULT_FABRIC_CONFIG,
      fullCodeMode: true,
      executor: {
        ...DEFAULT_FABRIC_CONFIG.executor,
        zeroVmBypass: true,
      },
    };
    const service = new FabricExecutionService(registry, config);
    const context = stubContext(cwd);

    try {
      const res = await service.execute({
        code: 'const [a, b] = await Promise.all([pi.read("one.ts"), pi.read("two.ts")]); return { a, b };',
        signal: undefined,
        parentToolCallId: "tc_zvm_1",
        context,
        onPartial() {},
      });
      expect(res.success).toBe(true);
      expect(res.value).toEqual({ a: "content:one.ts", b: "content:two.ts" });
      expect(calls).toHaveLength(2);

      // Missing required schema field fails validation (bails out of zero-VM bypass cleanly).
      const missingReq = await service.execute({
        code: "return await pi.read({ limit: 5 });",
        signal: undefined,
        parentToolCallId: "tc_zvm_2",
        context,
        onPartial() {},
      });
      expect(missingReq.success).toBe(false);

      // Unknown property falls back to full tsc type-checker and reports typeErrors.
      const invalidType = await service.execute({
        code: "return await pi.read({ unknownProp: 1 });",
        signal: undefined,
        parentToolCallId: "tc_zvm_3",
        context,
        onPartial() {},
      });
      expect(invalidType.success).toBe(false);
      expect(invalidType.typeErrors?.length).toBeGreaterThan(0);
    } finally {
      service.dispose();
    }
  });
});

describe("QuickJS standby context, opaque read handles, and fast TS checker", () => {
  it("preserves strict single-use isolation across standby QuickJS turns", async () => {
    const runtime = new QuickJsRuntime();
    runtime.prewarm();
    try {
      const r1 = await runtime.execute(
        "globalThis.__leaked = 42; return globalThis.__leaked;",
        async () => undefined,
        { timeoutMs: 5_000, memoryLimitBytes: 64 * 1024 * 1024 },
      );
      expect(r1).toMatchObject({ terminationReason: "completed", value: 42 });

      const r2 = await runtime.execute(
        "return typeof globalThis.__leaked;",
        async () => undefined,
        { timeoutMs: 5_000, memoryLimitBytes: 64 * 1024 * 1024 },
      );
      expect(r2).toMatchObject({ terminationReason: "completed", value: "undefined" });
    } finally {
      runtime.dispose();
    }
  });

  it("round-trips large opaque pi.read payloads verbatim and materializes when inspected", async () => {
    const runtime = new QuickJsRuntime();
    const bigText = "line-of-code-0123456789\n".repeat(1_200); // ~28 KiB (> 16 KiB threshold)
    try {
      // Pure pass-through: uses opaque WASM handle without copying into QuickJS heap.
      const passthrough = await runtime.execute(
        'const text = await pi.read("big.ts"); return { text };',
        async () => bigText,
        { timeoutMs: 5_000, memoryLimitBytes: 64 * 1024 * 1024 },
      );
      expect(passthrough.terminationReason).toBe("completed");
      expect(passthrough.value).toEqual({ text: bigText });

      // Inspected by guest (.length / .slice): must materialize full string inside QuickJS.
      const inspected = await runtime.execute(
        'const text = await pi.read("big.ts"); return { len: text.length, head: text.slice(0, 12) };',
        async () => bigText,
        { timeoutMs: 5_000, memoryLimitBytes: 64 * 1024 * 1024 },
      );
      expect(inspected.terminationReason).toBe("completed");
      expect(inspected.value).toEqual({ len: bigText.length, head: "line-of-code" });

      // Passed to JSON.stringify: must also materialize (never leak internal handle marker).
      const stringified = await runtime.execute(
        'const text = await pi.read("big.ts"); return JSON.stringify(text).slice(0, 20);',
        async () => bigText,
        { timeoutMs: 5_000, memoryLimitBytes: 64 * 1024 * 1024 },
      );
      expect(stringified.terminationReason).toBe("completed");
      expect(stringified.value).toBe('"line-of-code-012345');
    } finally {
      runtime.dispose();
    }
  });

  it("strips TS via fast mode and falls back to tsc on disallowed/unknown globals", () => {
    const declarations = guestTypeDeclarations(true);
    const ok = fastTypeCheckFabricCode(
      'const p: string = "a.ts"; const x = await pi.read({ path: p }); return x;',
      declarations,
      {},
    );
    expect(ok.errors).toEqual([]);
    expect(ok.javascript).toContain("pi.read");

    const forbidden = fastTypeCheckFabricCode(
      "return process.env;",
      declarations,
      {},
    );
    expect(forbidden.errors.length).toBeGreaterThan(0);

    const unknown = fastTypeCheckFabricCode(
      "return definitelyNotDefinedGlobal();",
      declarations,
      {},
    );
    expect(unknown.errors.length).toBeGreaterThan(0);
  });
});

describe("Subprocess kernel standby zygotes", () => {
  it("prewarms and isolates NodeProcessRuntime standby workers cleanly", async () => {
    const runtime = new NodeProcessRuntime("node", { standby: true });
    runtime.prewarm({ memoryLimitBytes: 128 * 1024 * 1024 });
    try {
      const a = await runtime.execute(
        "globalThis.__nodeLeak = 99; return globalThis.__nodeLeak;",
        async () => undefined,
        { timeoutMs: 5_000, memoryLimitBytes: 128 * 1024 * 1024 },
      );
      expect(a).toMatchObject({ terminationReason: "completed", value: 99 });
      const b = await runtime.execute(
        "return typeof globalThis.__nodeLeak;",
        async () => undefined,
        { timeoutMs: 5_000, memoryLimitBytes: 128 * 1024 * 1024 },
      );
      expect(b).toMatchObject({ terminationReason: "completed", value: "undefined" });
    } finally {
      runtime.dispose();
    }
  });

  const pyProbe = spawnSync("python3", ["-I", "-B", "-c", "import sys; print(sys.executable)"]);
  const hasPython = pyProbe.status === 0;
  const pyBin = hasPython ? pyProbe.stdout.toString().trim() : "python3";

  it.skipIf(!hasPython || process.platform === "win32")(
    "prewarms and isolates CPythonRuntime standby zygotes cleanly",
    async () => {
      const cwd = makeTempDir("fabric-py-standby-");
      const runtime = new CPythonRuntime(pyBin, false, { standby: true });
      runtime.prewarm({ cwd });
      try {
        const a = await runtime.execute(
          "leaked_var = 77\nreturn leaked_var",
          async () => undefined,
          { timeoutMs: 5_000, memoryLimitBytes: 256 * 1024 * 1024, cwd },
        );
        expect(a).toMatchObject({ terminationReason: "completed", value: 77 });
        const b = await runtime.execute(
          'return "leaked_var" in globals()',
          async () => undefined,
          { timeoutMs: 5_000, memoryLimitBytes: 256 * 1024 * 1024, cwd },
        );
        expect(b).toMatchObject({ terminationReason: "completed", value: false });
      } finally {
        runtime.dispose();
      }
    },
  );

  it("disposes MontyRuntime warm pool cleanly when optional binary is available", async () => {
    const runtime = new MontyRuntime({ warmPool: true });
    try {
      const res = await runtime.execute("return 2 + 3", async () => undefined, {
        timeoutMs: 5_000,
        memoryLimitBytes: 64 * 1024 * 1024,
      });
      if (res.terminationReason === "completed") {
        expect(res.value).toBe(5);
        const res2 = await runtime.execute("return 4 * 5", async () => undefined, {
          timeoutMs: 5_000,
          memoryLimitBytes: 64 * 1024 * 1024,
        });
        expect(res2).toMatchObject({ terminationReason: "completed", value: 20 });
      }
    } finally {
      runtime.dispose();
    }
  });
});

describe("Direct-tool speculation integration", () => {
  it("speculatively launches and consumes direct read calls on toolcall_end when allowed", async () => {
    const cwd = makeTempDir("fabric-direct-spec-");
    const registry = new ActionRegistry();
    let invokeCount = 0;
    registry.register({
      name: "pi",
      description: "Test pi",
      async list() {
        return [{
          name: "read",
          description: "Read",
          risk: "read",
          effect: { kind: "none" },
          inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        }];
      },
      async describe(name) {
        if (name !== "read") return undefined;
        return {
          name: "read",
          description: "Read",
          risk: "read",
          effect: { kind: "none" },
          inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        };
      },
      async invoke(_action, args) {
        invokeCount += 1;
        return `direct:${String(args.path)}`;
      },
    });

    const spec = new RuntimeStateSpeculation(
      registry,
      () => ({ ...DEFAULT_FABRIC_CONFIG.speculation, enabled: true }),
      () => undefined,
      () => true,
      "typescript",
      () => [],
      () => false,
      { allowDirectTool: (ref) => ref === "pi.read" },
    );

    const ctx = stubContext(cwd);
    spec.tap?.handleMessageUpdate(
      {
        type: "message_update",
        message: {} as never,
        assistantMessageEvent: {
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: { type: "toolCall", id: "direct_1", name: "read", arguments: { path: "README.md" } },
          partial: { content: [] },
        } as never,
      },
      ctx,
    );

    await new Promise((r) => setTimeout(r, 30));
    const hit = await spec.consumeDirect("direct_1", "pi.read", { path: "README.md" }, ctx);
    expect(hit.hit).toBe(true);
    if (hit.hit) expect(hit.value).toBe("direct:README.md");
    expect(invokeCount).toBe(1);
    spec.reset();
  });
});

describe("Rust PFX2 cross-platform native exec forwarder", () => {
  const binPath = resolveNativeExecBinary();

  it.skipIf(!binPath)(
    "runs commands cross-platform, multiplexes concurrently, handles shell subset, bounds output, and falls back",
    async () => {
      const cwd = makeTempDir("fabric-exec-fwd-");
      const subDir = path.join(cwd, "sub");
      fs.mkdirSync(subDir, { recursive: true });
      const nodeBin = process.execPath;
      const pool = new NativeExecForwarderPool({ binPath: binPath! });
      try {
        // 1. Normal direct execution + PID + env delta (works identically on POSIX & Windows)
        const chunks: Buffer[] = [];
        let gotPid = 0;
        const ok = await pool.exec({
          cwd,
          argv: [nodeBin, "-e", "process.stdout.write('probe=' + process.env.PI_FABRIC_EXEC_PROBE)"],
          env: { ...process.env, PI_FABRIC_EXEC_PROBE: "hello-pfx2" },
          onPid: (pid) => { gotPid = pid; },
          onData: (c) => chunks.push(c),
        });
        expect(ok).toEqual({ status: "done", exitCode: 0 });
        expect(gotPid).toBeGreaterThan(0);
        expect(Buffer.concat(chunks).toString("utf8")).toBe("probe=hello-pfx2");

        // 2. Streaming >300 KiB without truncation
        const bigFile = path.join(cwd, "big.txt");
        const expectedBig = "0123456789abcdef\n".repeat(20_000); // ~340 KiB
        fs.writeFileSync(bigFile, expectedBig);
        const bigChunks: Buffer[] = [];
        const bigRes = await pool.exec({
          cwd,
          argv: [nodeBin, "-e", "const fs=require('fs'); process.stdout.write(fs.readFileSync('big.txt'));"],
          onData: (c) => bigChunks.push(c),
        });
        expect(bigRes).toEqual({ status: "done", exitCode: 0 });
        expect(Buffer.concat(bigChunks).toString("utf8")).toBe(expectedBig);

        // 3. In-worker output bounding drops excess bytes without flooding V8
        const boundedChunks: Buffer[] = [];
        const boundedRes = await pool.exec({
          cwd,
          argv: [nodeBin, "-e", "process.stdout.write('A'.repeat(20000));"],
          maxOutputBytes: 4096,
          onData: (c) => boundedChunks.push(c),
        });
        expect(boundedRes).toEqual({ status: "done", exitCode: 0, droppedBytes: 20_000 - 4096 });
        expect(Buffer.concat(boundedChunks).length).toBe(4096);

        // 4. Timeout kills child process tree (process group on POSIX, Job Object on Windows)
        const timed = await pool.exec({
          cwd,
          argv: [nodeBin, "-e", "setTimeout(() => {}, 10000);"],
          timeoutMs: 120,
          onData: () => {},
        });
        expect(timed).toEqual({ status: "timed_out" });

        // 5. Multiplexed concurrency on a single worker: aborting one job does not disrupt sibling jobs
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 80);
        const fastChunks: Buffer[] = [];
        const [aborted, fast] = await Promise.all([
          pool.exec({
            cwd,
            argv: [nodeBin, "-e", "setTimeout(() => {}, 10000);"],
            signal: ac.signal,
            onData: () => {},
          }),
          pool.exec({
            cwd,
            argv: [nodeBin, "-e", "setTimeout(() => process.stdout.write('parallel-ok'), 30);"],
            onData: (c) => fastChunks.push(c),
          }),
        ]);
        expect(aborted).toEqual({ status: "aborted" });
        expect(fast).toEqual({ status: "done", exitCode: 0 });
        expect(Buffer.concat(fastChunks).toString("utf8")).toBe("parallel-ok");

        // 6. Expanded shell-subset: quoted args, VAR=val, `cd sub &&`, pipeline `|`, `2>&1`
        const nodeQuoted = `"${nodeBin.replace(/\\/g, "/")}"`;
        const subsetChunks: Buffer[] = [];
        const subsetRes = await pool.exec({
          cwd,
          argv: [
            `cd sub && FOO=bar ${nodeQuoted} -e "process.stdout.write(process.cwd() + '|' + process.env.FOO)" | ${nodeQuoted} -e "const fs=require('fs'); process.stdout.write(fs.readFileSync(0,'utf8').toUpperCase())" 2>&1`,
          ],
          shellSubset: true,
          onData: (c) => subsetChunks.push(c),
        });
        expect(subsetRes).toEqual({ status: "done", exitCode: 0 });
        const subsetText = Buffer.concat(subsetChunks).toString("utf8");
        expect(subsetText).toContain("SUB|BAR");

        // 6b. Side-effecting chain where later command is missing must NOT replay via fallback
        const onceFile = path.join(cwd, "once.txt");
        const onceFileLit = onceFile.replace(/\\/g, "/");
        const chainRes = await pool.exec({
          cwd,
          argv: [
            `${nodeQuoted} -e "require('fs').appendFileSync('${onceFileLit}','x')" && definitely-nonexistent-binary-pi-fabric-99999`,
          ],
          shellSubset: true,
          onData: () => {},
        });
        expect(chainRes).toEqual({ status: "done", exitCode: 127 });
        expect(fs.readFileSync(onceFile, "utf8")).toBe("x");

        // 7. Missing executable returns fallback
        const missing = await pool.exec({
          cwd,
          argv: ["definitely-nonexistent-binary-pi-fabric-99999"],
          onData: () => {},
        });
        expect(missing).toEqual({ status: "fallback" });

        // 8. BashOperations wrapper transparently delegates unsupported shell syntax/builtins to fallback
        const jobs = new FabricShellJobStore();
        const job = jobs.begin("bash", "echo hi | cat", { cwd });
        const fallbackExec = vi.fn(async () => ({ exitCode: 0 }));
        const ops = createNativeExecBashOperations({ exec: fallbackExec }, job, pool);
        await ops.exec("echo hi | cat", cwd, { onData: () => {} });
        expect(fallbackExec).toHaveBeenCalledTimes(1);
        await job.finish(0);
        await jobs.close();
      } finally {
        pool.dispose();
      }
    },
    30_000,
  );
});

describe("Shared daemon warm repo index and stat-validated read cache", () => {
  it("accelerates find, grep, and read and invalidates cleanly on edits", async () => {
    const dir = makeTempDir("fabric-daemon-idx-");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".gitignore"), "dist/\n");
    fs.writeFileSync(path.join(dir, "dist", "bundle.js"), "export const alphaToken = 'ignored';\n");
    fs.writeFileSync(path.join(dir, "src", "alpha.ts"), "export const alphaToken = 1;\nexport const shared = 'yes';\n");
    fs.writeFileSync(path.join(dir, "src", "beta.ts"), "export const betaToken = 2;\nexport const shared = 'yes';\n");

    const cache = new DaemonWorkspaceCache();
    try {
      const extensions = createDaemonCodingExtensions({ workspaceCache: cache });
      const tools = new Map(extensions.flatMap((ext) => ext.tools ?? []).map((t) => [t.name, t]));
      const fakeApi = { env: { cwd: dir } } as never;
      const fakeCtx = {} as never;

      const textOf = (res: unknown): string => {
        const output = (res as { output?: Array<{ type?: string; text?: string }> } | undefined)?.output;
        return output?.find((part) => typeof part.text === "string")?.text ?? "";
      };

      // Warm find
      const findRes = await tools.get("find")!.execute({ pattern: "*.ts" }, fakeApi, fakeCtx);
      const findText = textOf(findRes);
      expect(findText).toContain("src/alpha.ts");
      expect(findText).toContain("src/beta.ts");

      // Warm literal grep
      const grepRes = await tools.get("grep")!.execute({ pattern: "alphaToken" }, fakeApi, fakeCtx);
      expect(textOf(grepRes)).toBe("src/alpha.ts:1:export const alphaToken = 1;");

      // Warm regex grep with literal anchor
      const regexRes = await tools.get("grep")!.execute({ pattern: "export const (alpha|beta)Token" }, fakeApi, fakeCtx);
      expect(textOf(regexRes)).toContain("src/alpha.ts:1:");
      expect(textOf(regexRes)).toContain("src/beta.ts:1:");

      // Cached read
      const read1 = await tools.get("read")!.execute({ path: "src/alpha.ts" }, fakeApi, fakeCtx);
      expect(textOf(read1)).toContain("alphaToken = 1");

      // Modify file + mutation hook invalidation -> immediate fresh read and grep!
      fs.writeFileSync(path.join(dir, "src", "alpha.ts"), "export const gammaToken = 99;\n");
      cache.invalidateOnToolMutation(dir, "write", { path: "src/alpha.ts" });

      const read2 = await tools.get("read")!.execute({ path: "src/alpha.ts" }, fakeApi, fakeCtx);
      expect(textOf(read2)).toContain("gammaToken = 99");

      const grep2 = await tools.get("grep")!.execute({ pattern: "gammaToken" }, fakeApi, fakeCtx);
      expect(textOf(grep2)).toBe("src/alpha.ts:1:export const gammaToken = 99;");

      const grepOld = await tools.get("grep")!.execute({ pattern: "alphaToken" }, fakeApi, fakeCtx);
      expect(textOf(grepOld)).toBe("No matches found");
    } finally {
      cache.dispose();
    }
  });
});
