import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { FileError, type BinaryReader, type ExecutionEnv, type Result } from "@earendil-works/pi-durable/env";
import {
  createExtensionRuntime, createSyntheticSourceInfo, ModelRuntime, SessionManager, SettingsManager, type Extension, type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import { createEnvBaseTools } from "../src/durable/env-tools.js";
import { createDurableAgentSession } from "../src/durable/session.js";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const tempDir = (prefix: string): string => {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

const ok = <T>(value: T): Result<T, FileError> => ({ ok: true, value });
const failure = (path: string): Result<never, FileError> => ({ ok: false, error: new FileError("not_found", `not found: ${path}`, path) });

/** Only the operations the routed tools use; anything else is a test failure by absence. */
function fakeEnv(files: Map<string, string>, options: { exec?: (command: string, runtime: unknown) => Promise<{ exitCode: number }> } = {}) {
  const writes: Array<{ path: string; content: string }> = [];
  const dirs: string[] = [];
  const exec = vi.fn(async (...args: Parameters<NonNullable<typeof options.exec>>) =>
    ok(await (options.exec ?? (async () => ({ exitCode: 0 })))(...args)));
  const env = {
    fileInfo: async (path: string) => files.has(path) ? ok({ name: "file", path, kind: "file" as const, size: files.get(path)!.length, mtimeMs: 0 }) : failure(path),
    readBinaryFile: async (path: string) => files.has(path) ? ok(new Uint8Array(Buffer.from(files.get(path)!))) : failure(path),
    openBinaryReader: async (): Promise<Result<BinaryReader, FileError>> => failure("no reader"),
    writeFile: async (path: string, content: string | Uint8Array) => { writes.push({ path, content: String(content) }); files.set(path, String(content)); return ok(undefined); },
    createDir: async (dir: string) => { dirs.push(dir); return ok(undefined); },
    exec,
  } as unknown as ExecutionEnv;
  return { env, writes, dirs, exec };
}

const execute = async (tool: NonNullable<ReturnType<typeof createEnvBaseTools>[string]>, params: unknown) =>
  tool.execute("call", params as never, undefined, undefined);

describe("durable session environment routing", () => {
  it("runs read, write, edit and bash through the resolved environment", async () => {
    const cwd = tempDir("fabric-env-tools-");
    const target = resolve(cwd, "notes.txt");
    const { env, writes, dirs, exec } = fakeEnv(new Map([[target, "environment text\n"]]), {
      exec: async (command, runtime) => {
        const options = runtime as { cwd: string; timeout?: number; onOutput?: (text: string) => void; env?: Record<string, string> };
        expect(command).toBe("echo shell output");
        expect(options.cwd).toBe(cwd);
        expect(options.timeout).toBe(5);
        // The environment's own shell variables are used, never the host process environment.
        expect(options.env).toBeUndefined();
        options.onOutput?.("shell output\n");
        return { exitCode: 0 };
      },
    });
    const tools = createEnvBaseTools({ cwd, resolve: async () => env });

    const read = await execute(tools.read!, { path: "notes.txt" });
    expect(JSON.stringify(read.content)).toContain("environment text");

    await execute(tools.write!, { path: "written.txt", content: "new file" });
    expect(writes).toContainEqual({ path: resolve(cwd, "written.txt"), content: "new file" });
    expect(dirs).toContain(cwd);

    await execute(tools.edit!, { path: "notes.txt", edits: [{ oldText: "environment", newText: "edited" }] });
    expect(writes.at(-1)).toEqual({ path: target, content: "edited text\n" });

    const bash = await execute(tools.bash!, { command: "echo shell output", timeout: 5 });
    expect(exec).toHaveBeenCalledOnce();
    expect(JSON.stringify(bash.content)).toContain("shell output");
  });

  it("keeps the local tools when the environment is absent", async () => {
    const cwd = tempDir("fabric-env-local-");
    writeFileSync(join(cwd, "local.txt"), "local text");
    const tools = createEnvBaseTools({ cwd, resolve: async () => undefined });
    const read = await execute(tools.read!, { path: "local.txt" });
    expect(JSON.stringify(read.content)).toContain("local text");
    await execute(tools.write!, { path: "written.txt", content: "local write" });
    expect(readFileSync(join(cwd, "written.txt"), "utf8")).toBe("local write");
  });

  it("reads and writes through the session's environment, not the local files", async () => {
    const cwd = tempDir("fabric-env-session-");
    writeFileSync(join(cwd, "fixture.txt"), "local evidence");
    const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
    const faux = fauxProvider({ provider: "offline", models: [{ id: "test", reasoning: true, input: ["text"] }], tokensPerSecond: 100000 });
    modelRuntime.registerNativeProvider({ ...faux.provider, auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: { apiKey: "offline-key" } }) } } });
    await modelRuntime.setRuntimeApiKey("offline", "offline-key");
    await modelRuntime.getAvailable();
    const extension: Extension = {
      path: "<inline:env>", resolvedPath: "<inline:env>",
      sourceInfo: createSyntheticSourceInfo("<inline:env>", { source: "inline" }),
      handlers: new Map(), tools: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(), messageRenderers: new Map(),
    };
    const resourceLoader: ResourceLoader = {
      getExtensions: () => ({ extensions: [extension], errors: [], runtime: createExtensionRuntime() }),
      getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => "Isolated durable test assistant", getSystemPromptSource: () => extension.sourceInfo,
      getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources: () => {}, reload: async () => {},
    };
    const { env, writes } = fakeEnv(new Map([[resolve(cwd, "fixture.txt"), "environment evidence"]]));
    const environment = vi.fn(async () => env);
    const host = await createDurableAgentSession({
      cwd, modelRuntime, model: faux.getModel(), sessionManager: SessionManager.inMemory(cwd),
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoader,
      storage: new MemoryStorage(), runId: "env-session", tools: ["read", "write"],
      env: environment,
    });
    cleanup.push(() => host.close());
    expect(host.session.getAllTools().find(tool => tool.name === "read")?.sourceInfo).toMatchObject({ path: "builtin:read" });
    await host.session.bindExtensions({});
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("read", { path: "fixture.txt" }, { id: "read" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("write", { path: "written.txt", content: "from environment" }, { id: "write" }), { stopReason: "toolUse" }),
      context => {
        const text = JSON.stringify(context.messages);
        expect(text).toContain("environment evidence");
        expect(text).not.toContain("local evidence");
        return fauxAssistantMessage("environment complete");
      },
    ]);
    await host.session.prompt("use the environment");
    expect(environment).toHaveBeenCalled();
    expect(host.session.getLastAssistantText(), JSON.stringify(host.session.messages)).toBe("environment complete");
    expect(writes).toContainEqual({ path: resolve(cwd, "written.txt"), content: "from environment" });
    expect(() => readFileSync(join(cwd, "written.txt"))).toThrow();
    expect(readFileSync(join(cwd, "fixture.txt"), "utf8")).toBe("local evidence");
  });
});
