import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { CapturedToolCatalog } from "../src/capture/catalog.js";
import { normalizeFabricConfig } from "../src/config.js";
import { isSessionBusy } from "../src/core/session-busy.js";
import { FabricRuntimeState } from "../src/fabric-runtime-state.js";

it("reports its session busy while a child agent runs, and stops reporting on shutdown", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-session-busy-"));
  const agentDir = path.join(cwd, "agent");
  fs.mkdirSync(agentDir);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_FABRIC_PROJECT_ROOT", cwd);
  let sessionId = "busy-test";
  const target = { provider: "dest", id: "worker", name: "Worker", contextWindow: 48_000 };
  const pi = { events: { emit: vi.fn(), on: vi.fn(() => () => undefined) }, getThinkingLevel: () => "off", sendMessage: vi.fn() } as unknown as ExtensionAPI;
  const context = {
    cwd, hasUI: false, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
    model: target,
    modelRegistry: { getAvailable: () => [target], find: () => target, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) },
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined, getBranch: () => [], getLeafId: () => null },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext;
  const runtime = new FabricRuntimeState(pi, new CapturedToolCatalog(), { paths: {
    extension: path.resolve("dist/index.js"), worker: path.resolve("tests/fixtures/fake-worker.mjs"), residentHost: path.join(cwd, "unused.mjs"), skills: cwd,
  } });
  try {
    await runtime.initialize(context, normalizeFabricConfig({ fullCodeMode: false, agents: { enabled: true, budgetUsd: 0 }, mcp: { enabled: false }, memory: { enabled: false }, residency: { enabled: false }, mesh: { enabled: false }, prewalk: { enabled: false, alwaysRearm: false } }));
    expect(isSessionBusy("busy-test")).toBe(false);
    const handle = await runtime.agents.spawn({ task: "HANG", model: "dest/worker" });
    expect(isSessionBusy("busy-test")).toBe(true);
    await runtime.agents.stop(handle.id);
    await vi.waitFor(() => expect(isSessionBusy("busy-test")).toBe(false));
    await runtime.agents.spawn({ task: "HANG", model: "dest/worker" });
    expect(isSessionBusy("busy-test")).toBe(true);
    // /new in the same cwd switches the session id without re-initializing the runtime.
    sessionId = "busy-test-next";
    await runtime.ensure(context);
    expect(isSessionBusy("busy-test")).toBe(false);
    expect(isSessionBusy("busy-test-next")).toBe(true);
  } finally {
    await runtime.shutdown();
    vi.unstubAllEnvs();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  // The probe is gone with the runtime, even though the child never settled on its own.
  expect(isSessionBusy("busy-test-next")).toBe(false);
});
