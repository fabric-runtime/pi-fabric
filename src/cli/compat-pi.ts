import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { installWorkerSdkHooks } from "../durable/sdk-hooks.js";
import type { ParsedFabricCliArgs } from "./args.js";

/**
 * `--compat-pi` escape hatch: launches Pi's full legacy `InteractiveMode`
 * backed by `createDurableWorkerRuntime` (including third-party Pi ExtensionAPI
 * extensions). Loaded lazily only when `--compat-pi` is explicitly passed.
 */
export async function runCompatPiCli(parsed: ParsedFabricCliArgs): Promise<number> {
  installWorkerSdkHooks(import.meta.url);
  if (parsed.cwd) process.chdir(parsed.cwd);

  const [{ InteractiveMode }, { createDurableWorkerRuntime }] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import("../durable/worker-host.js"),
  ]);

  const runId = parsed.sessionId ?? `compat-${randomUUID().replaceAll("-", "")}`;
  const directory = path.join(parsed.stateDir ?? path.join(os.homedir(), ".pi", "agent", "fabric-compat"), runId);

  const runtime = await createDurableWorkerRuntime({
    runId,
    directory,
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.provider ? { provider: parsed.provider } : {}),
    ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
    ...(parsed.tools ? { tools: parsed.tools } : {}),
    ...(parsed.noTools ? { noTools: "all" as const } : {}),
    appendSystemPrompt: parsed.appendSystemPrompt ?? "",
    extensions: [],
    noExtensions: false,
    noSkills: false,
    skills: [],
  });

  try {
    const interactive = new InteractiveMode(runtime, {
      ...(parsed.promptParts.length > 0 ? { initialMessage: parsed.promptParts.join(" ") } : {}),
    });
    await interactive.run();
    return 0;
  } finally {
    await runtime.dispose().catch(() => undefined);
  }
}
