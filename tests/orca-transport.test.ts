import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agents/manager.js";
import { normalizeAgentRunRequest } from "../src/agents/request.js";
import { HerdrCoreTransport } from "../src/agents/transports/herdr-core-transport.js";
import { HerdrTransport } from "../src/agents/transports/herdr-transport.js";
import { OrcaCliError, OrcaTransport } from "../src/agents/transports/orca-transport.js";
import { DEFAULT_FABRIC_CONFIG, normalizeFabricConfig } from "../src/config.js";
import { AGENTS_ACTION_DESCRIPTORS } from "../src/providers/agents-actions.js";
import { GUEST_TYPE_DECLARATIONS } from "../src/runtime/guest-types.js";
import { TRANSPORTS } from "../src/ui/settings-values.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const temporary = (): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-test-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};

/** A stand-in CLI that logs argv and cwd and prints Orca 1.4.317's envelopes. */
const fakeOrca = () => {
  const root = temporary();
  const command = path.join(root, "orca cli");
  const log = path.join(root, "calls.jsonl");
  const reply = path.join(root, "reply.json");
  fs.writeFileSync(command, `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
const text = fs.readFileSync(${JSON.stringify(reply)}, "utf8");
process.stdout.write(text);
process.exitCode = text.includes('"ok":true') ? 0 : 1;
`, { mode: 0o755 });
  const set = (value: unknown) => fs.writeFileSync(reply, typeof value === "string" ? value : JSON.stringify(value));
  const calls = (): Array<{ argv: string[]; cwd: string }> => fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  return { command, set, calls, environment: { ORCA_TERMINAL_HANDLE: "term_parent", ORCA_CLI_COMMAND: command } };
};
const terminal = (fields: Record<string, unknown>) => ({ ok: true, result: { terminal: fields } });
const refusal = (code: string) => ({ ok: false, error: { code, message: code } });

describe("Orca transport registration", () => {
  it("is accepted by config, per-call parser, settings, schema and guest types", () => {
    expect(normalizeFabricConfig({ agents: { transport: "orca" } }).agents.transport).toBe("orca");
    expect(normalizeAgentRunRequest({ task: "test", transport: "orca" }, { runner: "pi", timeoutMs: 1 }).transport).toBe("orca");
    expect(TRANSPORTS).toContain("orca");
    expect(JSON.stringify(AGENTS_ACTION_DESCRIPTORS)).toContain('"orca"');
    expect(GUEST_TYPE_DECLARATIONS).toContain('"orca"');
  });
});

describe.skipIf(process.platform === "win32")("Orca transport lifecycle", () => {
  it("is available only inside a live Orca terminal", async () => {
    const orca = fakeOrca();
    orca.set(terminal({ handle: "term_parent", connected: true }));
    expect(await new OrcaTransport({ ORCA_CLI_COMMAND: orca.command }).available()).toBe(false);
    expect(orca.calls()).toEqual([]);
    expect(await new OrcaTransport(orca.environment).available()).toBe(true);
    expect(orca.calls()[0]!.argv).toEqual(["terminal", "show", "--terminal", "term_parent", "--json"]);
    orca.set(refusal("terminal_handle_stale"));
    expect(await new OrcaTransport(orca.environment).available()).toBe(false);
    orca.set("not json");
    expect(await new OrcaTransport(orca.environment).available()).toBe(false);
    expect(await new OrcaTransport({ ...orca.environment, ORCA_CLI_COMMAND: `${orca.command}-absent` }).available()).toBe(false);
  });

  it("runs the exact worker argv and cwd through a script that removes itself", async () => {
    const orca = fakeOrca();
    const cwd = path.join(temporary(), "repo with 'quotes' $(x)");
    fs.mkdirSync(cwd);
    const output = path.join(temporary(), "out.json");
    const workerPath = path.join(temporary(), "worker.mjs");
    fs.writeFileSync(workerPath, `import fs from "node:fs"; fs.writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), cwd: process.cwd(), budget: process.env.PI_FABRIC_BUDGET_FILE, other: process.env.UNRELATED ?? null }));`);
    const workerArguments = [output, "--task", "quotes ' \" $(); &\nnew line", "x".repeat(8_192)];
    orca.set(terminal({ handle: "term_child" }));
    const handle = await new OrcaTransport({ ...orca.environment, PI_FABRIC_BUDGET_FILE: "/ledger '$(x)'.json", UNRELATED: "no" }).launch({ id: "id", name: "Review $(touch bad)", cwd, workerPath, workerArguments });
    expect(handle).toMatchObject({ kind: "orca", sessionId: "term_child", attachCommand: `'${orca.command}' terminal switch --terminal term_child` });
    const [create] = orca.calls();
    expect(create!.cwd).toBe(fs.realpathSync(cwd));
    expect(create!.argv.slice(0, 5)).toEqual(["terminal", "create", "--title", "Review $(touch bad)", "--command"]);
    const typed = create!.argv[5]!;
    expect(typed.length).toBeLessThan(512);
    const directory = path.dirname(/^exec sh '(.+)'$/.exec(typed)![1]!);
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    execFileSync("sh", ["-c", typed], { cwd: os.tmpdir() });
    expect(JSON.parse(fs.readFileSync(output, "utf8"))).toEqual({
      argv: workerArguments.slice(1), cwd: fs.realpathSync(cwd), budget: "/ledger '$(x)'.json", other: null,
    });
    expect(fs.existsSync(directory)).toBe(false);
  });

  it("maps terminal state, and keeps failures other than a missing terminal visible", async () => {
    const orca = fakeOrca();
    orca.set(terminal({ handle: "term_child" }));
    const handle = await new OrcaTransport(orca.environment).launch({ id: "id", name: "n", cwd: os.tmpdir(), workerPath: "/w.js", workerArguments: [] });
    const directory = path.dirname(/'(.+)'$/.exec(orca.calls()[0]!.argv[5]!)![1]!);
    orca.set(terminal({ connected: true }));
    expect(await handle.isAlive()).toBe(true);
    orca.set(terminal({ connected: false, exitCause: { kind: "exited", exitCode: 3 } }));
    expect(await handle.isAlive()).toBe(false);
    orca.set(refusal("terminal_handle_stale"));
    expect(await handle.isAlive()).toBe(false);
    await expect(handle.stop()).resolves.toBeUndefined();
    expect(orca.calls().at(-1)!.argv).toEqual(["terminal", "close", "--terminal", "term_child", "--json"]);
    expect(fs.existsSync(directory)).toBe(false);
    orca.set(refusal("runtime_unavailable"));
    await expect(handle.isAlive()).rejects.toMatchObject({ code: "runtime_unavailable" });
    orca.set(refusal("terminal_stop_live"));
    await expect(handle.stop()).rejects.toBeInstanceOf(OrcaCliError);
  });

  it("reports a refused create and leaves no script behind", async () => {
    const orca = fakeOrca();
    for (const [reply, message] of [[refusal("selector_not_found"), "selector_not_found"], [terminal({}), "terminal handle"]] as const) {
      orca.set(reply);
      await expect(new OrcaTransport(orca.environment).launch({ id: "id", name: "n", cwd: os.tmpdir(), workerPath: "/w.js", workerArguments: [] })).rejects.toThrow(message);
      expect(fs.existsSync(path.dirname(/'(.+)'$/.exec(orca.calls().at(-1)!.argv[5]!)![1]!))).toBe(false);
    }
  });

  it.each([true, false])("auto selection prefers Orca only when available (%s)", async (inside) => {
    vi.spyOn(HerdrCoreTransport.prototype, "available").mockResolvedValue(false);
    vi.spyOn(HerdrTransport.prototype, "available").mockResolvedValue(false);
    vi.spyOn(OrcaTransport.prototype, "available").mockResolvedValue(inside);
    vi.spyOn(OrcaTransport.prototype, "launch").mockRejectedValue(new Error("selected orca"));
    const root = temporary();
    const manager = new AgentManager(process.cwd(), { ...DEFAULT_FABRIC_CONFIG.agents, runner: "pi", transport: "auto" }, { runRoot: root, workerPath: path.resolve("tests/fixtures/fake-worker.mjs") });
    cleanups.push(() => manager.close());
    if (inside) {
      await expect(manager.spawn({ task: "routing only" })).rejects.toThrow("selected orca");
    } else {
      await expect(manager.spawn({ task: "routing only", transport: "orca" })).rejects.toThrow("unavailable: orca");
    }
  });
});

// Run inside an Orca terminal, or with its ORCA_* variables, to check a real server.
describe.skipIf(process.env.ORCA_LIVE_TEST !== "1")("Orca transport against a real Orca", () => {
  const launch = (cwd: string, source: string, ...workerArguments: string[]) => {
    const workerPath = path.join(temporary(), "worker.mjs");
    fs.writeFileSync(workerPath, source);
    return new OrcaTransport().launch({ id: "live", name: "fabric live", cwd, workerPath, workerArguments });
  };
  it("runs a worker outside every workspace, sees it exit, and stops one", async () => {
    expect(await new OrcaTransport().available()).toBe(true);
    const cwd = fs.realpathSync(temporary());
    const output = path.join(cwd, "out.json");
    const long = "y".repeat(6_000);
    const done = await launch(cwd, `import fs from "node:fs"; fs.writeFileSync(process.argv[2], JSON.stringify([process.cwd(), process.argv[3]]));`, output, long);
    await vi.waitFor(async () => expect(await done.isAlive()).toBe(false), { timeout: 20_000, interval: 250 });
    expect(JSON.parse(fs.readFileSync(output, "utf8"))).toEqual([cwd, long]);
    await done.stop();

    const pidFile = path.join(cwd, "pid");
    const running = await launch(cwd, `import fs from "node:fs"; fs.writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);`, pidFile);
    await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), { timeout: 20_000, interval: 100 });
    expect(await running.isAlive()).toBe(true);
    await running.stop();
    await vi.waitFor(() => expect(() => process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0)).toThrow(), { timeout: 10_000, interval: 100 });
    expect(await running.isAlive()).toBe(false);
  }, 60_000);
});
