import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { JevObservationHost } from "../src/jev/observation.js";
import type { JevAdvice, JevLaunch, JevRunInfo } from "../src/jev/types.js";
import { QuickJsRuntime } from "../src/runtime/quickjs-runtime.js";
import { MontyRuntime } from "../src/runtime/monty-runtime.js";
import { callProgram, jevContext, launch, setupJev } from "./jev-test-helpers.js";

import { NativeCodemodeProvider } from "../src/native-codemode.js";

type Kernel = "typescript" | "python";
const montyAvailable = await import("@pydantic/monty/node").then(() => true, () => false);

async function starter(kernel: Kernel, backend: string) {
  const markdown = readFileSync(`skillsets/${kernel}/fabric-advisor/references/decision.md`, "utf8");
  const code = markdown.match(/```(?:ts|python)\n([\s\S]*?)\n```/)![1]!;
  let launch: JevLaunch | undefined;
  const runtime = kernel === "typescript" ? new QuickJsRuntime() : new MontyRuntime();
  const result = await runtime.execute(code, async (ref, args) => {
    expect(ref === "fabric.$call" ? args.ref : ref).toBe("jev.spawn");
    launch = (ref === "fabric.$call" ? args.args : args) as unknown as JevLaunch;
    return { id: "test", state: "running" };
  }, { timeoutMs: 10000, memoryLimitBytes: 64 * 1024 * 1024,
    strings: { backend, provider: "test", model: "test/model", profile: "demo", focus: "migration" } });
  expect(result.terminationReason, result.error).toBe("completed");
  if (!launch) throw new Error("Missing launch");
  return launch;
}

for (const backend of ["pi", "jev"]) {
  it.skipIf(!montyAvailable)(`matches both kernels for ${backend}`, async () => {
    expect(await starter("python", backend)).toEqual(await starter("typescript", backend));
  });
  it(`reviews settled turns and tool errors with ${backend}`, async () => {
    const request = await starter("typescript", backend);
    expect(request.program.requires).toEqual([backend === "pi" ? "native.classify" : "jev.decide", "jev.advise"]);
    const delivered: JevAdvice[] = [];
    const host = new JevObservationHost("jev-test-session", advice => delivered.push(advice));
    const { provider, registry } = setupJev({ approvals: { agent: "allow", network: "allow", read: "allow", execute: "allow" } }, undefined, undefined, host);
    registry.register(new NativeCodemodeProvider());
    const context = jevContext();
    let probability = 0.1;
    const answer = () => ({ type: backend === "pi" ? "bool" : "boolean", probability });
    const classify = vi.fn(async () => ({ stopReason: "stop", usage: { input: 3, output: 2 }, answers: { risk: answer(), verification: { ...answer(), probability: 0 } } }));
    Object.assign(context.extensionContext, { modelRegistry: { getModelOfType: () => ({}), classify } });
    const original = provider.invoke.bind(provider);
    vi.spyOn(provider, "invoke").mockImplementation(async (name, args, ctx) => {
      if (name !== "decide") return original(name, args, ctx);
      expect(args.profile).toBe("demo");
      return { ...await classify(), status: "ok", usage: { input_tokens: 3, output_tokens: 2 }, budget: { exhausted: false } };
    });
    try {
      const run = await provider.invoke("spawn", request as unknown as Record<string, unknown>, context) as JevRunInfo;
      const status = () => provider.manager.status(run.id);
      const observe = (event: string, payload = {}) => host.observe(event, payload, { sessionId: "jev-test-session" });
      observe("turn_end", { message: { role: "assistant", content: "Done" } });
      observe("agent_settled");
      await expect.poll(() => status().error ?? status().events.length).toBe(1);
      expect(delivered).toHaveLength(0);
      probability = 0.98;
      observe("tool_error", { toolName: "test", content: "failed" });
      await expect.poll(() => status().error ?? status().events.length).toBe(2);
      expect(delivered).toMatchObject([{ triggerTurn: false, message: expect.stringContaining("tool failure") }]);
      expect(status()).toMatchObject({ evaluations: 2, usage: { input_tokens: 6, output_tokens: 4 } });
      probability = 2;
      observe("tool_error", { content: "bad" });
      await expect.poll(() => status().error).toContain("Invalid or refused");
      expect(delivered).toHaveLength(1);
    } finally {
      host.close();
      await provider.close();
    }
  });
}

it("blocks native classification with zero evaluations and after unknown usage", async () => {
  const { registry, provider } = setupJev();
  registry.register(new NativeCodemodeProvider());
  const context = jevContext();
  const classify = vi.fn(async () => ({ stopReason: "stop", answers: {} }));
  Object.assign(context.extensionContext, { modelRegistry: { getModelOfType: () => ({}), classify } });
  try {
    for (const maxEvaluations of [0, 2]) {
      const run = await callProgram(provider, "run", launch(`
        for (let i = 0; i < 2; i++) await tools.call({ ref: "native.classify", args: {
          model: { provider: "test", id: "model" },
          context: { state: {}, questions: { risk: { type: "bool", instructions: "Risk?", criteria: { true: "yes", false: "no" } } } },
        } });
        return null;
      `, { requires: ["native.classify"], limits: { maxEvaluations } }), context);
      expect(run.error).toMatch(/budget exhausted/);
      expect(classify).toHaveBeenCalledTimes(maxEvaluations ? 1 : 0);
    }
  } finally {
    await provider.close();
  }
});
