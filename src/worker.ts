#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { assertWorkerRuntime, writeWorkerStartupFailure } from "./worker/startup.js";
import { MODEL_PIN_ENV, MODEL_PIN_EXIT_CODE, modelPinFailure, parseModelPinViolation } from "./agents/model-pin.js";
import { createDurableSessionFile } from "./durable/worker-role-seed.js";
import { hasWorkerRecovery } from "./agents/worker-recovery.js";
import { durableTypeScriptNodeArgs } from "./durable/node-runtime-options.js";
import { explainMissingInstall } from "./worker/missing-install.js";
import { normalizeRunDisplay } from "./run-display.js";
import { nativeFabricExecExclusions } from "./core/child-tool-allowlist.js";

import { StringDecoder } from "node:string_decoder";
import type { ImageContent } from "@earendil-works/pi-ai";
import type {
  AgentRunRecord,
  AgentRunStatus,
} from "./agents/types.js";

/** A milestone is one row of the parent's agent list. */
const MAX_MILESTONE_CHARS = 160;

let crossSpawn: typeof import("cross-spawn");

const NODE_SCRIPT_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".ts", ".cts", ".mts"]);

const spawnCli = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
  interpreterArgs: readonly string[] = [],
): ChildProcess => NODE_SCRIPT_EXTENSIONS.has(path.extname(command).toLowerCase())
  ? crossSpawn(process.execPath, [...interpreterArgs, command, ...args], options)
  : crossSpawn(command, [...args], options);

type ClaudeCliModule = typeof import("./agents/claude-cli.js");
type VedaCliModule = typeof import("./agents/veda-cli.js");
type CompactControlModule = typeof import("./agents/compact-control.js");
type WorkerOptionsModule = typeof import("./worker/options.js");
type WorkerRunRecordModule = typeof import("./worker/run-record.js");
type WorkerSessionExportModule = typeof import("./worker/session-export.js");
type WorkerEventProjectionModule = typeof import("./worker/event-projection.js");
const loadWorkerEventProjection = async (): Promise<WorkerEventProjectionModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./worker/event-projection.js");
  const sourceModulePath = "./worker/event-projection.ts";
  return import(sourceModulePath) as Promise<WorkerEventProjectionModule>;
};

type WorkerModelControlModule = typeof import("./worker/model-control.js");

const loadWorkerModelControl = async (): Promise<WorkerModelControlModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./worker/model-control.js");
  const sourceModulePath = "./worker/model-control.ts";
  return import(sourceModulePath) as Promise<WorkerModelControlModule>;
};

type WorkerPromptModule = typeof import("./worker/prompt-lifecycle.js");

const loadWorkerPromptLifecycle = async (): Promise<WorkerPromptModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./worker/prompt-lifecycle.js");
  const sourceModulePath = "./worker/prompt-lifecycle.ts";
  return import(sourceModulePath) as Promise<WorkerPromptModule>;
};

type WorkerRecoveryModule = typeof import("./worker/recovery-watchdog.js");

const loadWorkerRecovery = async (): Promise<WorkerRecoveryModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./worker/recovery-watchdog.js");
  const sourceModulePath = "./worker/recovery-watchdog.ts";
  return import(sourceModulePath) as Promise<WorkerRecoveryModule>;
};

type AgentResultModule = typeof import("./worker/result.js");

const loadAgentResult = async (): Promise<AgentResultModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./worker/result.js");
  const sourceModulePath = "./worker/result.ts";
  return import(sourceModulePath) as Promise<AgentResultModule>;
};

type WorkerQuestionsModule = typeof import("./worker/questions.js");

const loadWorkerQuestions = async (): Promise<WorkerQuestionsModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./worker/questions.js");
  const sourceModulePath = "./worker/questions.ts";
  return import(sourceModulePath) as Promise<WorkerQuestionsModule>;
};

const loadWorkerOptions = async (): Promise<WorkerOptionsModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./worker/options.js");
  const sourceModulePath = "./worker/options.ts";
  return import(sourceModulePath) as Promise<WorkerOptionsModule>;
};

const loadWorkerRunRecord = async (): Promise<WorkerRunRecordModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./worker/run-record.js");
  const sourceModulePath = "./worker/run-record.ts";
  return import(sourceModulePath) as Promise<WorkerRunRecordModule>;
};

const loadWorkerSessionExport = async (): Promise<WorkerSessionExportModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./worker/session-export.js");
  const sourceModulePath = "./worker/session-export.ts";
  return import(sourceModulePath) as Promise<WorkerSessionExportModule>;
};

const loadCompactControl = async (): Promise<CompactControlModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./agents/compact-control.js");
  const sourceModulePath = "./agents/compact-control.ts";
  return import(sourceModulePath) as Promise<CompactControlModule>;
};

const loadClaudeCli = async (): Promise<ClaudeCliModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./agents/claude-cli.js");
  const sourceModulePath = "./agents/claude-cli.ts";
  return import(sourceModulePath) as Promise<ClaudeCliModule>;
};

const loadVedaCli = async (): Promise<VedaCliModule> => {
  if (!import.meta.url.endsWith(".ts")) return import("./agents/veda-cli.js");
  const sourceModulePath = "./agents/veda-cli.ts";
  return import(sourceModulePath) as Promise<VedaCliModule>;
};

const MAX_STDERR_CHARS = 20_000;
const MAX_EVENT_LINE_CHARS = 4 * 1024 * 1024;
const STEER_READ_CHUNK_BYTES = 256 * 1024;
const MAX_STEER_LINE_BYTES = 64 * 1024;
const MAX_STEER_COMMANDS_PER_POLL = 256;
const MAX_CLAUDE_PENDING_INPUTS = 256;
const MAX_CLAUDE_PENDING_TOOLS = 1_000;
const KILL_GRACE_MS = 5_000;

const extractText = (message: Record<string, unknown>): string => {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        typeof part === "object" &&
        part !== null &&
        (part as Record<string, unknown>).type === "text" &&
        typeof (part as Record<string, unknown>).text === "string",
    )
    .map((part) => part.text)
    .join("");
};

// Names the tool calls of an assistant message that stopped to run tools.
// Undefined when the message is a final answer (or an error/abort).
const toolUseStop = (message: Record<string, unknown>): string | undefined => {
  if (message.stopReason !== "toolUse") return undefined;
  const names = Array.isArray(message.content)
    ? message.content.flatMap((part) => {
        if (typeof part !== "object" || part === null || Array.isArray(part)) return [];
        const block = part as Record<string, unknown>;
        return block.type === "toolCall" && typeof block.name === "string" && block.name.trim()
          ? [block.name.trim().slice(0, 100)]
          : [];
      })
    : [];
  return names.length > 0 ? [...new Set(names)].slice(0, 8).join(", ") : "unknown";
};

// A truncated assistant turn (stopReason: "length") can still synthesize error
// tool results and continue the loop; treat non-empty turn_end.toolResults as
// continuing tool work for maxTurnsPerChild as well.
const toolResultNames = (toolResults: unknown): string | undefined => {
  if (!Array.isArray(toolResults) || toolResults.length === 0) return undefined;
  const names = toolResults.flatMap((part) => {
    if (typeof part !== "object" || part === null || Array.isArray(part)) return [];
    const entry = part as Record<string, unknown>;
    return typeof entry.toolName === "string" && entry.toolName.trim()
      ? [entry.toolName.trim().slice(0, 100)]
      : [];
  });
  return names.length > 0 ? [...new Set(names)].slice(0, 8).join(", ") : "tool_result";
};

const readImages = (filePath: string | undefined): ImageContent[] => {
  if (!filePath) return [];
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!Array.isArray(parsed)) throw new Error("Agent images file must contain an array");
  const images: ImageContent[] = [];
  for (const value of parsed) {
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      (value as { type?: unknown }).type !== "image" ||
      typeof (value as { data?: unknown }).data !== "string" ||
      typeof (value as { mimeType?: unknown }).mimeType !== "string"
    ) {
      throw new Error("Agent images file contains an invalid image block");
    }
    images.push({
      type: "image",
      data: (value as { data: string }).data,
      mimeType: (value as { mimeType: string }).mimeType,
    });
  }
  return images;
};

const numberField = (value: unknown): number => (typeof value === "number" ? value : 0);

const stringField = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const assistantError = (message: Record<string, unknown>): string => {
  const details: string[] = [];
  const direct = stringField(message.errorMessage) ?? stringField(message.error);
  if (direct) details.push(direct);
  if (Array.isArray(message.diagnostics)) {
    for (const diagnostic of message.diagnostics) {
      if (typeof diagnostic !== "object" || diagnostic === null || Array.isArray(diagnostic)) continue;
      const record = diagnostic as Record<string, unknown>;
      const nested =
        typeof record.error === "object" && record.error !== null && !Array.isArray(record.error)
          ? (record.error as Record<string, unknown>)
          : undefined;
      const detail = stringField(nested?.message) ?? stringField(record.message);
      if (detail) details.push(detail);
    }
  }
  const unique = [...new Set(details)];
  const provider = stringField(message.provider);
  const model = stringField(message.model);
  const source = [provider, model].filter((value): value is string => Boolean(value)).join("/");
  const summary = unique.join(" · ") || "Pi agent reported an error";
  return `${source ? `${source}: ` : ""}${summary}`.slice(0, MAX_STDERR_CHARS);
};

const runnerLabel = (runner: string): string =>
  runner === "claude" ? "Claude" : runner === "veda" ? "Veda" : "Pi";

const terminateChild = (child: ChildProcess, signal: NodeJS.Signals): void => {
  if (!child.pid) return;
  try {
    process.kill(process.platform === "win32" ? child.pid : -child.pid, signal);
  } catch { /* child process group already exited */ }
};



/**
 * A pi-durable child's journal restores messages only. Without a session file,
 * a resumed child loses every entry extensions saved (custom entries, context
 * edits, compaction). Keep a private file with the run so retention removes it
 * with the run. The file is created complete (Pi header plus worker-role entry)
 * and a relaunched attempt reopens it: never truncate.
 */
const durableSessionFile = (statusFile: string, cwd: string): string =>
  createDurableSessionFile(path.dirname(statusFile), cwd);

let crashContext: { statusFile: string; record: AgentRunRecord } | undefined;
let runRecordHelpers: WorkerRunRecordModule | undefined;
let terminalWritten = false;
const writeCrashStatus = (error: unknown): void => {
  if (terminalWritten) return;
  try {
    if (crashContext && runRecordHelpers) {
      runRecordHelpers.writeCrashRunRecord(crashContext.statusFile, crashContext.record, error);
    } else {
      writeWorkerStartupFailure(process.argv, error);
    }
  } catch {
    // Best effort: if the crash-status write itself fails, #monitor falls back
    // to "Agent transport exited without a result".
  }
};
process.on("uncaughtException", (error) => {
  writeCrashStatus(error);
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : error}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (error) => {
  writeCrashStatus(error);
  process.stderr.write(`Unhandled rejection: ${error instanceof Error ? error.stack ?? error.message : error}\n`);
  process.exit(1);
});

const main = async (): Promise<void> => {
  assertWorkerRuntime();
  crossSpawn = (await import("cross-spawn")).default;
  const [optionHelpers, loadedRunRecordHelpers, sessionExportHelpers, {parseStructuredValue, validateAgentResult}, { PiModelControl }, { PiEventProjection }, { PiRecoveryWatchdog, PiStallWatchdog }, { PiTaskPromptLifecycle, PI_TASK_PROMPT_ID }] = await Promise.all([
    loadWorkerOptions(),
    loadWorkerRunRecord(),
    loadWorkerSessionExport(),
    loadAgentResult(),
    loadWorkerModelControl(),
    loadWorkerEventProjection(),
    loadWorkerRecovery(),
    loadWorkerPromptLifecycle(),
  ]);
  runRecordHelpers = loadedRunRecordHelpers;
  const {
    applyUsage,
    createRunningRecord,
    emptyUsage,
    extractUsageDelta,
    latestRunText,
    updateRunRecord,
    writeRunRecord,
  } = loadedRunRecordHelpers;
  const options = optionHelpers.parseWorkerOptions();
  const isPi = options.runner === "pi" || options.runner === "pi-durable";
  const sessionExporter = options.sessionExportFile
    ? new sessionExportHelpers.SessionExporter({
        file: options.sessionExportFile,
        sessionId: options.id,
        cwd: options.cwd,
        agentName: options.name,
      })
    : undefined;
  const thinking =
    options.thinking === "off" ||
    options.thinking === "minimal" ||
    options.thinking === "low" ||
    options.thinking === "medium" ||
    options.thinking === "high" ||
    options.thinking === "xhigh" ||
    options.thinking === "max"
      ? options.thinking
      : undefined;
  const task = fs.readFileSync(options.taskFile, "utf8");
  const images = readImages(options.imagesFile);
  const record = createRunningRecord(options, task, thinking, Date.now());
  writeRunRecord(options.statusFile, record);
  const emitLifecycle = (
    event: string,
    data?: Record<string, unknown>,
  ): void => {
    try {
      fs.mkdirSync(path.dirname(options.lifecycleFile), { recursive: true });
      fs.appendFileSync(
        options.lifecycleFile,
        JSON.stringify({ version: 1, event, occurredAt: Date.now(), ...(data ? { data } : {}) }) + "\n",
        { encoding: "utf8", mode: 0o600 },
      );
    } catch {
      // Lifecycle telemetry is best-effort and must not fail the child run.
    }
  };
  crashContext = { statusFile: options.statusFile, record };
  process.stdout.write(`[pi-fabric] ${options.name}\n${task}\n\n`);
  fs.mkdirSync(path.dirname(options.logFile), { recursive: true });
  // Other processes tail this file while the run is live (transcript reader,
  // dashboards, preview trees). The previous buffered createWriteStream visibly
  // stalled mid-run — append synchronously so events are durable immediately.
  const appendLog = (text: string): void => {
    try {
      fs.appendFileSync(options.logFile, text, { encoding: "utf8", mode: 0o600 });
    } catch {
      // Event logging is best-effort and must not fail the child run.
    }
  };
  const sessionStream =
    options.runner === "claude" && options.sessionFile
      ? fs.createWriteStream(options.sessionFile, { flags: "a", mode: 0o600 })
      : undefined;
  sessionStream?.on("error", () => {});

  const schema = options.schemaFile
    ? fs.readFileSync(options.schemaFile, "utf8")
    : undefined;
  const piArguments = ["--mode", "rpc"];
  // The worker never edits a session file. With agents.durableWorkerSession
  // (the manager passes --durable-session), a pi-durable child without a
  // session file gets a new one that already carries the worker-role entry as
  // its tree root (src/durable/worker-role-seed.ts); a fork or handoff seed
  // already carries it (the manager asked the seed writer for it); a
  // caller-supplied file is used as it is.
  const piSessionFile = options.sessionFile ??
    (options.runner === "pi-durable" && options.durableSession
      ? durableSessionFile(options.statusFile, options.cwd)
      : undefined);
  if (piSessionFile) piArguments.push("--session", piSessionFile);
  else piArguments.push("--no-session");
  if (!options.extensions) piArguments.push("--no-extensions");
  // Extension-registered model providers still resolve without the rest of
  // their extensions: the bridge registers only the requested provider.
  const providerBridge = isPi && !options.extensions && Boolean(options.model?.includes("/"));
  if (providerBridge) {
    const bridge = import.meta.url.endsWith(".ts") ? "./agents/provider-bridge.ts" : "./agents/provider-bridge.js";
    piArguments.push("-e", fileURLToPath(new URL(bridge, import.meta.url)));
  }
  if (options.fabricExtensionPath) piArguments.push("-e", options.fabricExtensionPath);
  if (options.writePolicy) {
    // The guard loads even with --no-extensions; other runners cannot enforce it.
    if (!isPi) throw new Error(`Write confinement requires the Pi runner, not ${options.runner}`);
    const guard = import.meta.url.endsWith(".ts") ? "./agents/write-guard.ts" : "./agents/write-guard.js";
    piArguments.push("-e", fileURLToPath(new URL(guard, import.meta.url)));
  }
  if (options.modelMatch === "exact") {
    // Exact pins the run's own model. The guard ends the child when the session's
    // model changes or a request is about to go out on another model; it loads even
    // with --no-extensions. Model calls that extension code makes itself are not covered.
    if (!isPi) throw new Error(`modelMatch "exact" requires the Pi runner, not ${options.runner}`);
    if (!options.model || options.model.indexOf("/") < 1) throw new Error('modelMatch "exact" requires a provider/id model');
    const guard = import.meta.url.endsWith(".ts") ? "./agents/model-pin-guard.ts" : "./agents/model-pin-guard.js";
    piArguments.push("-e", fileURLToPath(new URL(guard, import.meta.url)));
  }
  if (options.tools.length > 0) piArguments.push("--tools", options.tools.join(","));
  else piArguments.push("--no-tools"); // explicit empty allowlist => no tools, not Pi defaults
  // A skills option replaces the child's own skill discovery with the files the
  // parent resolved; an empty list leaves it with none.
  if (options.skills) {
    piArguments.push("--no-skills");
    for (const skill of options.skills) piArguments.push("--skill", skill);
  }
  // Native wildcard/modifier expansion must not resurrect the recursive tool.
  // Persisted worker argv re-applies this boundary on every replay/relaunch.
  const excludedTools = nativeFabricExecExclusions(options.tools);
  if (excludedTools.length) piArguments.push("--exclude-tools", excludedTools.join(","));
  if (options.model) piArguments.push("--model", options.model);
  if (thinking) piArguments.push("--thinking", thinking);
  if (options.systemPrompt) piArguments.push("--append-system-prompt", options.systemPrompt);
  if (schema) {
    piArguments.push(
      "--append-system-prompt",
      `Your final response must contain only JSON matching this schema, without Markdown fences:\n${schema}`,
    );
  }
  if (options.runner === "pi-durable") {
    piArguments.push(
      "--durable-run-id", options.id,
      "--durable-directory", path.join(path.dirname(options.statusFile), "durable"),
    );
  }
  const claudeCli = options.runner === "claude" ? await loadClaudeCli() : undefined;
  const vedaCli = options.runner === "veda" ? await loadVedaCli() : undefined;
  const childArguments =
    options.runner === "claude"
      ? claudeCli!.buildClaudeArguments({
          tools: options.tools,
          extensions: options.extensions,
          // Actors and handoffs already have a session file; one-shot Claude runs opt in explicitly.
          persistentSession: Boolean(options.sessionFile) || options.persistSession === true,
          ...(options.model ? { model: options.model } : {}),
          ...(thinking ? { thinking } : {}),
          ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
          ...(schema ? { schema } : {}),
          ...(options.runnerSessionId ? { runnerSessionId: options.runnerSessionId } : {}),
          name: options.name,
        })
      : options.runner === "veda"
        ? vedaCli!.buildVedaArguments({
            backend: options.vedaBackend,
            persona: options.vedaPersona,
            ...(options.model ? { model: options.model } : {}),
            ...(thinking ? { thinking } : {}),
            tools: options.tools,
            // Isolate selection and conversation state per child run so
            // parallel Fabric agents never share Veda session state.
            session: `fabric-${options.id}`,
          })
        : piArguments;
  const childBinary =
    options.runner === "claude"
      ? options.claudeBinary
      : options.runner === "veda"
        ? options.vedaBinary
        : options.runner === "pi-durable"
          ? fileURLToPath(new URL(
              import.meta.url.endsWith(".ts") ? "./durable/worker.ts" : "./durable/worker.js",
              import.meta.url,
            ))
          : options.piBinary;

  const interpreterArgs = options.runner === "pi-durable" && options.extensions && options.fabricExtensionPath && !process.versions.bun
    ? durableTypeScriptNodeArgs(options.kernel)
    : [];
  const child = spawnCli(childBinary, childArguments, {
    cwd: options.cwd,
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      ...(options.inheritedSessionPins && options.inheritedSessionPins.length > 0
        ? {
            PI_MULTIPROVIDER_SESSION_PINS: JSON.stringify(options.inheritedSessionPins),
          }
        : {}),
      PI_FABRIC_DEPTH: String(options.depth),
      PI_FABRIC_PARENT_RUN: options.id,
      // A child Fabric intersects its own thinking.bounds with these.
      ...(options.thinkingBounds ? { PI_FABRIC_THINKING_BOUNDS: options.thinkingBounds } : {}),
      PI_FABRIC_AGENT_NAME: options.name,
      ...(options.mainAgentId ? { PI_FABRIC_MAIN_AGENT_ID: options.mainAgentId } : {}),
      ...(options.fabricSessionId ? { PI_FABRIC_SESSION_ID: options.fabricSessionId } : {}),
      PI_FABRIC_GRANTED_RISKS: options.grantedRisks.join(","),
      PI_FABRIC_FULL_CODE_MODE: String(options.fullCodeMode),
      // Never leak an ambient native-kernel selector into a non-Fabric runner.
      PI_FABRIC_KERNEL: options.kernel,
      PI_FABRIC_PYTHON_RUNTIME: options.pythonRuntime,
      // Native tool allowlist for nested-call enforcement: full-code children
      // reach pi.* through fabric_exec, which is not gated by the --tools
      // allowlist, so both Pi and captured-tool providers enforce this
      // child-side allowlist before preparation, discovery, and invocation.
      PI_FABRIC_TOOL_ALLOWLIST: JSON.stringify(options.tools),
      // The parent chose this child's skills: its Fabric adds no skills of its own.
      // Cleared otherwise, so a grandchild without the option discovers normally.
      PI_FABRIC_CHILD_SKILLS: options.skills ? "selected" : undefined,
      ...(options.actorId ? { PI_FABRIC_ACTOR_ID: options.actorId } : {}),
      ...(options.actorName ? { PI_FABRIC_ACTOR_NAME: options.actorName } : {}),
      PI_FABRIC_CAPABILITY_REQUIREMENTS: JSON.stringify(
        options.capabilityRequirements ?? [],
      ),
      PI_FABRIC_CAPABILITY_DIGEST: options.capabilityDigest ?? "",
      ...(options.meshRoot ? { PI_FABRIC_MESH_ROOT: options.meshRoot } : {}),
      ...(options.projectRoot ? { PI_FABRIC_PROJECT_ROOT: options.projectRoot } : {}),
      ...(options.ownerHostId ? { PI_FABRIC_OWNER_HOST_ID: options.ownerHostId } : {}),
      ...(options.ownerIdentityId
        ? { PI_FABRIC_OWNER_IDENTITY_ID: options.ownerIdentityId }
        : {}),
      ...(options.runRoot ? { PI_FABRIC_RUN_ROOT: options.runRoot } : {}),
      // Supported child contract (docs/agents.md "Child environment contract").
      ...(options.lineage ? { PI_FABRIC_LINEAGE: options.lineage } : {}),
      // Child extensions check this to route external-record asks over the structured channel.
      PI_FABRIC_CHILD_QUESTIONS: options.childQuestionTimeoutMs !== undefined && isPi && options.steerFile ? "route" : undefined,
      // An extension's reply replaces both headers; without one the child keeps
      // whatever this worker inherited.
      ...(options.traceContext
        ? { TRACEPARENT: options.traceContext.traceparent, TRACESTATE: options.traceContext.tracestate }
        : {}),
      ...(options.writePolicy ? { PI_FABRIC_WRITE_POLICY: options.writePolicy } : {}),
      // Undefined drops an inherited pin: only an exact run's own child carries one.
      [MODEL_PIN_ENV]: options.modelMatch === "exact" ? options.model : undefined,
      // Exactly the manager's derived scope; undefined drops an inherited value.
      PI_FABRIC_SCOPE: options.scope,
      PI_FABRIC_SCOPE_FILE: undefined,
      // Read by the provider bridge; undefined drops an inherited value.
      PI_FABRIC_EXTENSION_MODEL: providerBridge ? options.model : undefined,
    },
    stdio: ["pipe", "pipe", "pipe"],
  }, interpreterArgs);
  let stderr = "";
  let outputBuffer = "";
  // Veda emits a single JSON document on stdout (progress goes to stderr, and
  // with --json progress is suppressed entirely). Buffer it raw and parse it
  // once the child closes instead of treating stdout as NDJSON lines.
  let vedaOutput = "";
  let vedaParsed: Record<string, unknown> | undefined;
  const eventProjection = isPi ? new PiEventProjection() : undefined;
  const outputDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let terminalStatus: AgentRunStatus | undefined;
  let terminalError: string | undefined;
  let sawAgentError = false;
  let retryPending = false;
  let answerProjected = false;
  // Set while the run's last assistant message stopped for tool calls; a later
  // assistant message (the final answer) clears it.
  let endedOnToolCall: string | undefined;
  let recordedResultPending = false;
  let recordedResultTimer: NodeJS.Timeout | undefined;
  const recordedResultId = `fabric-recorded-result:${options.id}`;
  const sessionProbeId = `fabric-session:${options.id}`;

  const update = (): void => updateRunRecord(options.statusFile, record);
  // Bounds a silent turn and a fabric_exec call that outlives its deadline.
  const stallWatchdog = new PiStallWatchdog((error) => failStalledChild(error, "fabric_stall_error"));
  // agents.childQuestions "route": child dialogs wait for a parent ui_response.
  const questionRelay = options.childQuestionTimeoutMs !== undefined && isPi && options.steerFile
    ? new (await loadWorkerQuestions()).ChildQuestionRelay(options.childQuestionTimeoutMs, {
        emit: (question) => emitLifecycle("question", { ...question, ...(record.runnerSessionId ? { childSessionId: record.runnerSessionId } : {}) }),
        cancel: (requestId) => emitLifecycle("question_cancelled", { requestId }),
        send: (frame) => child.stdin?.write(`${JSON.stringify(frame)}\n`),
        blocked: (since, decisionId) => {
          stallWatchdog.blocked(since !== undefined);
          if (since === undefined) delete record.blockedOn;
          else record.blockedOn = { since, ...(decisionId ? { decisionId } : {}) };
          update();
        },
      }, Date.now, { hold: options.childQuestionHold === true })
    : undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let closeTimer: NodeJS.Timeout | undefined;
  // An intentional Pi stop leaves the group alone until Pi exits; see below.
  let signalGroupAfterExit = false;
  const recoveryWatchdog = new PiRecoveryWatchdog((error) => failStalledChild(error));
  const taskPrompt = new PiTaskPromptLifecycle((error) => failStalledChild(error, "fabric_prompt_error"));
  const killChild = (preserveCheckpoint = false): void => {
    taskPrompt.dispose();
    recoveryWatchdog.dispose();
    stallWatchdog.dispose();
    if (closeTimer) clearTimeout(closeTimer);
    // A recoverable outside interruption must not let native session.dispose()
    // abort the durable task: that would commit a terminal "Operation aborted".
    // Crash the child instead; its OS lease is released and recovery resumes it.
    if (preserveCheckpoint) terminateChild(child, "SIGKILL");
    // Otherwise RPC EOF runs session_shutdown. Do not also signal Pi: older
    // RPC hosts exit on the second shutdown request before async hooks finish.
    else if (!isPi) terminateChild(child, "SIGTERM");
    else signalGroupAfterExit = true;
    killTimer ??= setTimeout(() => terminateChild(child, "SIGKILL"), KILL_GRACE_MS);
    killTimer.unref();
    child.stdin?.end();
  };
  const failStalledChild = (error: string, type = "fabric_recovery_error"): void => {
    if (terminalStatus) return;
    terminalStatus = "failed";
    terminalError = error;
    record.error = error;
    update();
    appendLog(`${JSON.stringify({ type, error })}\n`);
    killChild();
  };
  const closeChild = (): void => {
    child.stdin?.end();
    taskPrompt.dispose();
    recoveryWatchdog.clear();
    stallWatchdog.dispose();
    if (closeTimer || killTimer) return;
    // RPC EOF requests disposal, but a stuck extension can prevent process exit.
    closeTimer = setTimeout(() => {
      const answered = isPi && answerProjected && !sawAgentError && !endedOnToolCall && !terminalError;
      if (!answered || terminalStatus) {
        failStalledChild(
          `${terminalError ?? "Child Pi settled"}; child did not exit after stdin closed for ${KILL_GRACE_MS}ms`,
        );
        return;
      }
      // The answer is already recorded; a slow exit does not undo it.
      terminalStatus = "completed";
      appendLog(`${JSON.stringify({
        type: "fabric_exit_warning",
        warning: `child did not exit after stdin closed for ${KILL_GRACE_MS}ms; terminated it after its final answer`,
      })}\n`);
      killChild();
    }, KILL_GRACE_MS);
    closeTimer.unref();
  };

  // Auth checks and model_select hooks can be slow under concurrent launches.
  // Startup and admission share the overall run timeout below, not a shorter cap.
  const modelControl = new PiModelControl(options.id, options.model, thinking, {
    send(frame) {
      if (terminalStatus) return;
      child.stdin?.write(`${JSON.stringify(frame)}\n`);
    },
    observed(model) {
      if (record.model === model) return;
      record.model = model;
      update();
    },
    sessionId(sessionId) {
      if (!sessionId || record.runnerSessionId === sessionId) return;
      record.runnerSessionId = sessionId;
      update();
    },
    admitted(model, effectiveThinking) {
      if (terminalStatus) return;
      if (model) record.model = model;
      if (["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(effectiveThinking ?? "")) {
        record.thinking = effectiveThinking as NonNullable<AgentRunRecord["thinking"]>;
      }
      update();
      // Non-blocking sessionId probe before prompt so runnerSessionId arrives before any tool call.
      if (isPi && options.childQuestionTimeoutMs !== undefined && !options.model && !record.runnerSessionId) {
        child.stdin?.write(`${JSON.stringify({ type: "get_state", id: sessionProbeId })}\n`);
      }
      taskPrompt.sent(PI_TASK_PROMPT_ID);
      child.stdin?.write(`${JSON.stringify({ type: "prompt", id: PI_TASK_PROMPT_ID, message: task, ...(images.length > 0 ? { images } : {}) })}\n`);
    },
    fail(error) {
      if (terminalStatus) return;
      terminalStatus = "failed";
      terminalError = error;
      record.error = error;
      update();
      appendLog(`${JSON.stringify({ type: "fabric_model_error", requestedModel: options.model, model: record.model, error })}\n`);
      killChild();
    },
  // Exact is always strict, whatever the caller or a stale launch passed.
  }, options.modelMatch === "exact" ? "strict" : options.modelAdmission);

  // Attributed token telemetry. Every usage-bearing child event emits one
  // tokens.usage lifecycle entry identified by this run/actor/runner/depth.
  // The manager drains these alongside the pi.* lifecycle stream and appends
  // them to the budget ledger, replacing the old per-settle flat attribution.
  const lastEmittedUsage = emptyUsage();
  const emitTokenUsage = (
    delta?: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      cost: number;
    },
    attribution?: { model?: string | undefined; provider?: string | undefined },
  ): void => {
    const snapshot = record.usage;
    if (
      snapshot.input === lastEmittedUsage.input &&
      snapshot.output === lastEmittedUsage.output &&
      snapshot.cacheRead === lastEmittedUsage.cacheRead &&
      snapshot.cacheWrite === lastEmittedUsage.cacheWrite &&
      snapshot.cost === lastEmittedUsage.cost
    ) {
      return;
    }
    emitLifecycle("tokens.usage", {
      runId: options.id,
      name: options.name,
      runner: options.runner,
      depth: options.depth,
      ...(options.actorId ? { actorId: options.actorId } : {}),
      ...(options.actorName ? { actorName: options.actorName } : {}),
      cumulativeTokens:
        snapshot.input + snapshot.output + snapshot.cacheRead + snapshot.cacheWrite,
      input: delta?.input ?? 0,
      output: delta?.output ?? 0,
      cacheRead: delta?.cacheRead ?? 0,
      cacheWrite: delta?.cacheWrite ?? 0,
      cost: delta?.cost ?? snapshot.cost,
    });
    // Mirror the emitted payload into the pi-format usage export (when the
    // host enabled agents.sessionExport) so tokscale/ccusage can attribute
    // subagent tokens and cost. Export intentionally never writes content.
    sessionExporter?.push(
      {
        input: delta?.input ?? 0,
        output: delta?.output ?? 0,
        cacheRead: delta?.cacheRead ?? 0,
        cacheWrite: delta?.cacheWrite ?? 0,
        cost: delta?.cost ?? snapshot.cost,
      },
      attribution?.model ?? record.model ?? options.model,
      attribution?.provider,
    );
    lastEmittedUsage.input = snapshot.input;
    lastEmittedUsage.output = snapshot.output;
    lastEmittedUsage.cacheRead = snapshot.cacheRead;
    lastEmittedUsage.cacheWrite = snapshot.cacheWrite;
    lastEmittedUsage.cost = snapshot.cost;
  };

  const { ChildCompactControl } = await loadCompactControl();
  const compactControl = new ChildCompactControl(options.id, {
    send(frame) {
      if (!child.stdin || child.stdin.writableEnded || child.stdin.destroyed) {
        throw new Error("Child Pi stdin closed before compaction could start");
      }
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    },
    close: closeChild,
    update(status) {
      record.compaction = status;
      update();
    },
  });

  // Preemptive per-child token guard. timeoutMs bounds wall time and budgetUsd
  // bounds cost, but a single runaway child can still blow its own context
  // before Pi core compacts. When maxTokens is set and the child's cumulative
  // token usage crosses it, terminate the child like a timeout so the run
  // settles with a terminal status instead of burning to the hour deadline.
  // The error string is model-facing: the parent agent reads it verbatim, so it
  // must name the config key and remedy, and front-load the numbers before TUI
  // truncation.
  const enforceTokenLimit = (): void => {
    if (terminalStatus || !options.maxTokens || options.maxTokens <= 0) return;
    const total =
      record.usage.input +
      record.usage.output +
      record.usage.cacheRead +
      record.usage.cacheWrite;
    if (total <= options.maxTokens) return;
    terminalStatus = "timed_out";
    terminalError =
      `Fabric token limit reached: ${total} tokens (limit ${options.maxTokens} set by agents.maxTokensPerChild); terminating child. ` +
      `The count is cumulative across the run and includes cache reads/writes, so it grows every turn; ` +
      `raise or disable agents.maxTokensPerChild in /fabric settings (0 disables), or split the task into smaller agent runs.`;
    killChild();
  };

  // Per-child turn guard (agents.maxTurnsPerChild). A child that keeps calling
  // tools never ends on its own; one re-read the same images for 991 turns.
  // Checked at turn_end, after the turn's tools ran and before the next model
  // call; a turn that ends with an answer completes even at the limit. The
  // count includes turns carried over from resumed attempts.
  const enforceTurnLimit = (): void => {
    if (terminalStatus || !options.maxTurns || options.maxTurns <= 0) return;
    if (record.turns < options.maxTurns || !endedOnToolCall) return;
    terminalStatus = "timed_out";
    terminalError =
      `Fabric turn limit reached: ${record.turns} turns (limit ${options.maxTurns} set by agents.maxTurnsPerChild); terminating child before another model call. ` +
      `The last turn still called a tool (${endedOnToolCall}), so the run was not finishing; ` +
      `raise or disable agents.maxTurnsPerChild in /fabric settings (0 disables), or split the task into smaller agent runs.`;
    killChild();
  };

  type ClaudeInputKind = "initial" | "steer" | "follow_up";
  const claudeTools = new Map<string, string>();
  const claudeCompletedUsage = emptyUsage();
  const claudeCurrentUsage = emptyUsage();
  const syncClaudeUsage = (): void => {
    record.usage = {
      input: claudeCompletedUsage.input + claudeCurrentUsage.input,
      output: claudeCompletedUsage.output + claudeCurrentUsage.output,
      cacheRead: claudeCompletedUsage.cacheRead + claudeCurrentUsage.cacheRead,
      cacheWrite: claudeCompletedUsage.cacheWrite + claudeCurrentUsage.cacheWrite,
      cost: claudeCompletedUsage.cost,
    };
  };

  const claudeSentInputs: Array<{ kind: ClaudeInputKind; message: string }> = [];
  const claudeSteering: string[] = [];
  const claudeFollowUps: string[] = [];
  let claudeSteeringMode: "all" | "one-at-a-time" = "one-at-a-time";
  let claudeFollowUpMode: "all" | "one-at-a-time" = "one-at-a-time";
  let claudeCanFollowUp = false;
  let claudeResultSeen = false;
  const enqueueClaudeControl = (queue: string[], message: string): void => {
    const pendingInputs = claudeSentInputs.length + claudeSteering.length + claudeFollowUps.length;
    if (pendingInputs >= MAX_CLAUDE_PENDING_INPUTS) return;
    queue.push(message);
  };
  let claudeCloseTimer: NodeJS.Timeout | undefined;

  const updateClaudeQueue = (): void => {
    const sentSteering = claudeSentInputs
      .filter((entry) => entry.kind === "steer")
      .map((entry) => entry.message);
    const sentFollowUps = claudeSentInputs
      .filter((entry) => entry.kind === "follow_up")
      .map((entry) => entry.message);
    record.pendingMessages = {
      steering: [...sentSteering, ...claudeSteering],
      followUp: [...sentFollowUps, ...claudeFollowUps],
    };
    update();
  };

  const writeClaudeInput = (
    kind: ClaudeInputKind,
    message: string,
    inputImages: readonly ImageContent[] = [],
  ): void => {
    if (claudeCloseTimer) clearTimeout(claudeCloseTimer);
    claudeCloseTimer = undefined;
    if (!child.stdin || child.stdin.writableEnded || child.stdin.destroyed) return;
    claudeSentInputs.push({ kind, message });
    if (kind === "follow_up") claudeCanFollowUp = false;
    child.stdin.write(
      `${JSON.stringify(claudeCli!.claudeUserMessage(message, inputImages))}\n`,
    );
    updateClaudeQueue();
  };

  const flushClaudeSteering = (): void => {
    if (claudeSteering.length === 0) return;
    const alreadySent = claudeSentInputs.some((entry) => entry.kind === "steer");
    if (claudeSteeringMode === "one-at-a-time" && alreadySent) return;
    const count = claudeSteeringMode === "all" ? claudeSteering.length : 1;
    for (const message of claudeSteering.splice(0, count)) {
      writeClaudeInput("steer", message);
    }
  };

  const flushClaudeFollowUps = (): void => {
    if (claudeFollowUps.length === 0 || claudeSteering.length > 0) return;
    if (claudeSentInputs.some((entry) => entry.kind === "steer")) return;
    const alreadySent = claudeSentInputs.some((entry) => entry.kind === "follow_up");
    if (claudeFollowUpMode === "one-at-a-time" && alreadySent) return;
    const count = claudeFollowUpMode === "all" ? claudeFollowUps.length : 1;
    for (const message of claudeFollowUps.splice(0, count)) {
      writeClaudeInput("follow_up", message);
    }
  };

  const scheduleClaudeClose = (): void => {
    if (claudeCloseTimer || terminalStatus) return;
    claudeCloseTimer = setTimeout(() => {
      claudeCloseTimer = undefined;
      if (
        claudeSentInputs.length === 0 &&
        claudeSteering.length === 0 &&
        claudeFollowUps.length === 0
      ) {
        child.stdin?.end();
      }
    }, 300);
    claudeCloseTimer.unref();
  };

  const processClaudeEvent = (event: Record<string, unknown>): void => {
    if (event.type === "system" && event.subtype === "init") {
      const sessionId = stringField(event.session_id);
      if (sessionId) record.runnerSessionId = sessionId;
      const model = stringField(event.model);
      if (model && !record.model) record.model = model;
      update();
      return;
    }
    if (event.type === "assistant") {
      const message = event.message;
      if (typeof message !== "object" || message === null || Array.isArray(message)) return;
      const assistant = message as Record<string, unknown>;
      const text = extractText(assistant);
      if (text) {
        record.text = latestRunText(text);
        process.stdout.write(`\n${text}\n`);
      }
      const content = assistant.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
          const part = block as Record<string, unknown>;
          if (part.type !== "tool_use") continue;
          const id = stringField(part.id);
          const name = stringField(part.name);
          if (!id || !name || claudeTools.has(id)) continue;
          claudeTools.set(id, name);
          while (claudeTools.size > MAX_CLAUDE_PENDING_TOOLS) {
            const oldestToolId = claudeTools.keys().next().value;
            if (oldestToolId === undefined) break;
            claudeTools.delete(oldestToolId);
          }
          record.toolCalls++;
          record.currentTool = name;
          process.stdout.write(`→ ${name}\n`);
        }
      }
      const usage = assistant.usage;
      if (typeof usage === "object" && usage !== null && !Array.isArray(usage)) {
        const values = usage as Record<string, unknown>;
        const delta = {
          input: numberField(values.input_tokens),
          output: numberField(values.output_tokens),
          cacheRead: numberField(values.cache_read_input_tokens),
          cacheWrite: numberField(values.cache_creation_input_tokens),
          cost: 0,
        };
        claudeCurrentUsage.input += delta.input;
        claudeCurrentUsage.output += delta.output;
        claudeCurrentUsage.cacheRead += delta.cacheRead;
        claudeCurrentUsage.cacheWrite += delta.cacheWrite;
        syncClaudeUsage();
        emitTokenUsage(delta, { model: record.model ?? stringField(event.model) });
      }
      if (typeof event.error === "string") {
        sawAgentError = true;
        terminalError = event.error;
      }
      enforceTokenLimit();
      update();
      return;
    }
    if (event.type === "user") {
      const message = event.message;
      if (typeof message !== "object" || message === null || Array.isArray(message)) return;
      const content = (message as Record<string, unknown>).content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
        const part = block as Record<string, unknown>;
        if (part.type !== "tool_result") continue;
        const id = stringField(part.tool_use_id);
        if (id) claudeTools.delete(id);
      }
      const current = [...claudeTools.values()].at(-1);
      if (current) record.currentTool = current;
      else delete record.currentTool;
      update();
      return;
    }
    if (event.type === "stream_event") {
      const streamEvent = event.event;
      if (typeof streamEvent !== "object" || streamEvent === null || Array.isArray(streamEvent)) return;
      const stream = streamEvent as Record<string, unknown>;
      if (stream.type !== "content_block_start") return;
      const contentBlock = stream.content_block;
      if (typeof contentBlock !== "object" || contentBlock === null || Array.isArray(contentBlock)) return;
      const block = contentBlock as Record<string, unknown>;
      const name = stringField(block.name);
      if (block.type === "tool_use" && name) {
        record.currentTool = name;
        update();
      }
      return;
    }
    if (event.type !== "result") return;
    claudeResultSeen = true;
    const sessionId = stringField(event.session_id);
    if (sessionId) record.runnerSessionId = sessionId;
    const resultText = typeof event.result === "string" ? event.result : "";
    if (resultText) record.text = latestRunText(resultText);
    if (event.structured_output !== undefined) record.value = event.structured_output;
    record.turns += Math.max(0, Math.floor(numberField(event.num_turns)));
    const resultUsage =
      typeof event.usage === "object" && event.usage !== null && !Array.isArray(event.usage)
        ? (event.usage as Record<string, unknown>)
        : undefined;
    // The result frame supersedes the assistant-frame stream for this turn:
    // fold any unreported assistant tokens into the result delta so cumulative
    // attribution stays exact without double-counting assistant emissions.
    const resultDelta = resultUsage
      ? {
          input: numberField(resultUsage.input_tokens) - claudeCurrentUsage.input,
          output: numberField(resultUsage.output_tokens) - claudeCurrentUsage.output,
          cacheRead:
            numberField(resultUsage.cache_read_input_tokens) - claudeCurrentUsage.cacheRead,
          cacheWrite:
            numberField(resultUsage.cache_creation_input_tokens) - claudeCurrentUsage.cacheWrite,
          cost: Math.max(0, numberField(event.total_cost_usd)),
        }
      : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: Math.max(0, numberField(event.total_cost_usd)) };
    claudeCompletedUsage.input += resultUsage
      ? numberField(resultUsage.input_tokens)
      : claudeCurrentUsage.input;
    claudeCompletedUsage.output += resultUsage
      ? numberField(resultUsage.output_tokens)
      : claudeCurrentUsage.output;
    claudeCompletedUsage.cacheRead += resultUsage
      ? numberField(resultUsage.cache_read_input_tokens)
      : claudeCurrentUsage.cacheRead;
    claudeCompletedUsage.cacheWrite += resultUsage
      ? numberField(resultUsage.cache_creation_input_tokens)
      : claudeCurrentUsage.cacheWrite;
    claudeCompletedUsage.cost += Math.max(0, numberField(event.total_cost_usd));
    claudeCurrentUsage.input = 0;
    claudeCurrentUsage.output = 0;
    claudeCurrentUsage.cacheRead = 0;
    claudeCurrentUsage.cacheWrite = 0;
    syncClaudeUsage();
    emitTokenUsage(resultDelta, { model: record.model ?? stringField(event.model) });
    enforceTokenLimit();
    const failed = event.is_error === true || event.subtype !== "success";
    if (failed) {
      sawAgentError = true;
      const errors = Array.isArray(event.errors)
        ? event.errors.filter((value): value is string => typeof value === "string").join(" · ")
        : "";
      terminalError = errors || resultText || `Claude returned ${String(event.subtype ?? "an error")}`;
      claudeSteering.splice(0);
      claudeFollowUps.splice(0);
    } else {
      sawAgentError = false;
      if (!terminalStatus) terminalError = undefined;
    }
    if (failed || terminalStatus) claudeSentInputs.splice(0);
    else claudeSentInputs.shift();
    claudeCanFollowUp = !failed && !terminalStatus;
    delete record.currentTool;
    updateClaudeQueue();
    if (failed || terminalStatus) {
      child.stdin?.end();
      return;
    }
    flushClaudeSteering();
    if (claudeSentInputs.length === 0 && claudeSteering.length === 0) {
      flushClaudeFollowUps();
    }
    if (
      claudeSentInputs.length === 0 &&
      claudeSteering.length === 0 &&
      claudeFollowUps.length === 0
    ) {
      scheduleClaudeClose();
    }
  };

  const processEvent = (line: string): void => {
    if (process.env.PI_FABRIC_INJECT_CRASH === "stream") throw new Error("simulated stream crash");
    if (!line.trim()) return;
    appendLog(`${line}\n`);
    sessionStream?.write(`${line}\n`);
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      event = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (options.runner === "claude") {
      processClaudeEvent(event);
      return;
    }
    if (isPi && !terminalStatus) stallWatchdog.observe(event);
    if (event.type === "response" && recordedResultPending && event.id === recordedResultId) {
      recordedResultPending = false;
      clearTimeout(recordedResultTimer);
      const fail = (reason: string): void => failStalledChild(`Durable recorded result retrieval failed: ${reason}`);
      if (event.command !== "get_messages" || event.success !== true) {
        fail(typeof event.error === "string" ? event.error : "invalid or rejected RPC response");
        return;
      }
      const data = event.data as { messages?: unknown } | undefined;
      const messages = Array.isArray(data?.messages) ? data.messages : [];
      const isMessage = (value: unknown): value is Record<string, unknown> =>
        typeof value === "object" && value !== null && !Array.isArray(value);
      let start = messages.length - 1;
      while (start >= 0 && !(isMessage(messages[start]) && messages[start].role === "user")) start--;
      // Native history includes earlier actor turns. Never attribute those to
      // this run, or accept a stale assistant as the completed prompt's answer.
      if (start < 0 || extractText(messages[start]) !== task) {
        fail("recorded history does not end with the submitted prompt");
        return;
      }
      const assistants = messages.slice(start + 1).filter(
        (message): message is Record<string, unknown> => isMessage(message) && message.role === "assistant",
      );
      const last = assistants.at(-1);
      if (!last) {
        fail("recorded prompt has no assistant result");
        return;
      }
      // Read-only projection: do not manufacture message_end/SessionManager
      // writes or export already charged usage as newly generated tokens.
      const restored = { ...record, usage: emptyUsage() };
      for (const message of assistants) {
        applyUsage(restored, message);
        modelControl.observeAssistant(message);
      }
      if (terminalStatus) return;
      for (const key of ["input", "output", "cacheRead", "cacheWrite", "cost"] as const) {
        record.usage[key] = Math.max(record.usage[key], restored.usage[key]);
      }
      answerProjected = true;
      record.text = latestRunText(extractText(last));
      record.turns = Math.max(record.turns, assistants.length);
      record.toolCalls = Math.max(record.toolCalls, messages.slice(start + 1).filter(
        message => isMessage(message) && message.role === "toolResult",
      ).length);
      if (last.stopReason === "error" || last.stopReason === "aborted") {
        sawAgentError = true;
        terminalError = assistantError(last);
      }
      endedOnToolCall = toolUseStop(last);
      enforceTokenLimit();
      update();
      if (!terminalStatus) {
        pollSteer();
        compactControl.childSettled();
      }
      return;
    }
    compactControl.observe(event);
    if (modelControl.observe(event)) return;
    if (event.type === "response" && event.id === sessionProbeId) {
      if (event.command === "get_state" && event.success === true) {
        const data = event.data as { sessionId?: unknown } | undefined;
        const trimmed = typeof data?.sessionId === "string" ? data.sessionId.trim() : "";
        const sessionId = trimmed && trimmed.length <= 256 ? trimmed : undefined;
        if (sessionId && record.runnerSessionId !== sessionId) {
          record.runnerSessionId = sessionId;
          update();
        }
      }
      return;
    }
    taskPrompt.observe(event);
    if (event.type === "message_start" && !terminalStatus) {
      const message = event.message;
      if (typeof message === "object" && message !== null && (message as Record<string, unknown>).role === "assistant") {
        recoveryWatchdog.responseStarted();
      }
    }
    if (event.type === "message_start" || event.type === "message_update") {
      const message = event.message;
      if (typeof message === "object" && message !== null && !Array.isArray(message)) {
        modelControl.observeAssistant(message as Record<string, unknown>);
      }
    }
    if (event.type === "message_update" && !terminalStatus) {
      const delta = event.assistantMessageEvent as Record<string, unknown> | undefined;
      if (delta && ["text_delta", "thinking_delta", "toolcall_delta"].includes(String(delta.type)) &&
          typeof delta.delta === "string" && delta.delta.length > 0) recoveryWatchdog.progress();
    }
    if (event.type === "agent_start") {
      emitLifecycle("pi.agent_start");
      retryPending = false;
      if (!terminalStatus) recoveryWatchdog.turnStarted();
      // Starting a retry is not proof of recovery: preserve the error and timer
      // until the model actually produces output.
      return;
    }
    if (event.type === "auto_retry_start" && !terminalStatus) {
      retryPending = true;
      recoveryWatchdog.arm(terminalError ?? stringField(event.errorMessage) ?? "Pi retry stalled");
      recoveryWatchdog.retryAnnounced(
        typeof event.attempt === "number" ? event.attempt : undefined,
        typeof event.maxAttempts === "number" ? event.maxAttempts : undefined,
      );
      return;
    }
    if (event.type === "auto_retry_end" && !terminalStatus) {
      retryPending = false;
      if (event.success === false) {
        sawAgentError = true;
        terminalError = stringField(event.finalError) ?? terminalError ?? "Pi retries exhausted";
        recoveryWatchdog.arm(terminalError);
      }
      return;
    }
    if (event.type === "response" && event.command === "prompt" && event.success === false) {
      sawAgentError = true;
      if (!terminalStatus) terminalError = typeof event.error === "string" ? event.error : "Pi rejected the prompt";
      closeChild();
      return;
    }
    if (event.type === "extension_ui_request") {
      if (questionRelay?.controlStatus(event)) return;
      const method = event.method;
      if (
        typeof event.id === "string" &&
        (method === "select" || method === "confirm" || method === "input" || method === "editor") &&
        !questionRelay?.request(event)
      ) {
        child.stdin?.write(
          `${JSON.stringify({ type: "extension_ui_response", id: event.id, cancelled: true })}\n`,
        );
      }
      return;
    }
    if (event.type === "extension_ui_cancel") {
      questionRelay?.cancel(event);
      return;
    }
    if (event.type === "tool_execution_start") {
      record.toolCalls++;
      if (typeof event.toolName === "string") {
        record.currentTool = event.toolName;
        process.stdout.write(`→ ${event.toolName}\n`);
      }
      // The declared fabric_exec milestone holds until the next declared one, as
      // the parent's terminal title does, so the agent list says what it is doing.
      const args = event.args as { display?: unknown } | undefined;
      const milestone = event.toolName === "fabric_exec"
        ? normalizeRunDisplay(args?.display)?.name?.replace(/\s+/g, " ").trim().slice(0, MAX_MILESTONE_CHARS)
        : undefined;
      if (milestone) record.milestone = milestone;
      update();
      return;
    }
    if (event.type === "tool_execution_end") {
      if (event.isError === true) {
        emitLifecycle("pi.tool_error", {
          ...(typeof event.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
          ...(typeof event.toolName === "string" ? { toolName: event.toolName } : {}),
        });
      }
      delete record.currentTool;
      update();
      return;
    }
    if (event.type === "turn_end") {
      emitLifecycle("pi.turn_end", {
        ...(typeof event.turnIndex === "number" ? { turnIndex: event.turnIndex } : {}),
      });
      if (!endedOnToolCall) {
        endedOnToolCall = toolResultNames(event.toolResults);
      }
      record.turns++;
      enforceTurnLimit();
      update();
      return;
    }
    if (event.type === "queue_update") {
      const steering = Array.isArray(event.steering)
        ? event.steering.filter((value): value is string => typeof value === "string")
        : [];
      const followUp = Array.isArray(event.followUp)
        ? event.followUp.filter((value): value is string => typeof value === "string")
        : [];
      record.pendingMessages = { steering, followUp };
      update();
      return;
    }
    if (event.type === "message_end") {
      const message = event.message;
      if (typeof message !== "object" || message === null || Array.isArray(message)) return;
      const messageRecord = message as Record<string, unknown>;
      if (messageRecord.role !== "assistant") return;
      const text = extractText(messageRecord);
      endedOnToolCall = toolUseStop(messageRecord);
      if (text || messageRecord.stopReason === "error" || messageRecord.stopReason === "aborted") {
        answerProjected = true;
      }
      if (text) {
        record.text = latestRunText(text);
        process.stdout.write(`\n${text}\n`);
      }
      const usageDelta = extractUsageDelta(messageRecord);
      applyUsage(record, messageRecord);
      emitTokenUsage(usageDelta, {
        model: stringField(messageRecord.model),
        provider: stringField(messageRecord.provider),
      });
      modelControl.observeAssistant(messageRecord);
      enforceTokenLimit();
      if ((messageRecord.stopReason === "error" || messageRecord.stopReason === "aborted") && !terminalStatus) {
        sawAgentError = true;
        terminalError = assistantError(messageRecord);
        recoveryWatchdog.arm(terminalError);
      } else {
        recoveryWatchdog.clear();
        sawAgentError = false;
        // Once a terminal cause is set (e.g. the per-child token guard), keep it;
        // a later non-error message_end must not clobber the reason we are
        // terminating for.
        if (!terminalStatus) terminalError = undefined;
      }
      update();
      return;
    }
    if (event.type === "agent_end") {
      emitLifecycle("pi.agent_end", { willRetry: event.willRetry === true });
      retryPending = event.willRetry === true;
      if (retryPending && !terminalStatus) recoveryWatchdog.arm(terminalError ?? "Pi announced a retry but did not resume");
      return;
    }
    if (event.type === "agent_settled") {
      emitLifecycle("pi.agent_settled");
      if (!retryPending) {
        if (options.runner === "pi-durable" && !answerProjected && !terminalStatus) {
          if (!recordedResultPending) {
            recordedResultPending = true;
            recordedResultTimer = setTimeout(() => failStalledChild(
              "Durable recorded result retrieval timed out waiting for get_messages",
            ), KILL_GRACE_MS);
            child.stdin?.write(`${JSON.stringify({ type: "get_messages", id: recordedResultId })}\n`);
          }
          return;
        }
        // Pull controls that landed with the final stream events before deciding
        // whether this one-shot child can close. A queued compact keeps stdin
        // open until its correlated response and compaction_end are observed.
        pollSteer();
        compactControl.childSettled();
      }
      return;
    }
    if (event.type === "compaction_end") {
      emitLifecycle("pi.session_compact", {
        ...(typeof event.reason === "string" ? { reason: event.reason } : {}),
        ...(typeof event.willRetry === "boolean" ? { willRetry: event.willRetry } : {}),
      });
      return;
    }
    if (event.type === "extension_error") {
      const error = typeof event.error === "string" ? event.error : "Extension error";
      stderr = `${stderr}\n${error}`.trim().slice(-MAX_STDERR_CHARS);
      update();
    }
  };

  child.stdin?.on("error", () => {});
  if (options.runner === "claude") {
    writeClaudeInput("initial", task, images);
  } else if (options.runner === "veda") {
    // Veda reads the prompt from stdin when no positional prompt is given.
    // Mirror its <system_instructions> wrapping so systemPrompt and schema
    // instructions reach the backend model.
    const sections: string[] = [];
    if (options.systemPrompt) {
      sections.push(`<system_instructions>\n${options.systemPrompt}\n</system_instructions>`);
    }
    if (schema) {
      sections.push(
        `Your final response must contain only JSON matching this schema, without Markdown fences:\n${schema}`,
      );
    }
    sections.push(task);
    child.stdin?.write(sections.join("\n\n"));
    child.stdin?.end();
  } else {
    modelControl.start();
  }

  // Tail a control file (steer.jsonl) the parent appends to and forward each
  // queued command to the child pi over its RPC stdin. This is the fabric
  // steering channel: the orchestrator (or any peer via the mesh relay) can
  // interject a steer / follow_up / queue-mode command between the child's
  // turns without stopping and respawning it, preserving its context. The
  // poller is best-effort: a closed or ended stdin (settled/stopped child) is
  // swallowed so a late steer never crashes the worker.
  let steerOffset = 0;
  let steerRemainder = Buffer.alloc(0);
  let skippingOversizedSteerLine = false;
  const pollSteer = (): void => {
    if (!options.steerFile || terminalStatus || (isPi && !modelControl.ready)) return;
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(options.steerFile, "r");
    } catch {
      return;
    }
    try {
      const size = fs.fstatSync(descriptor).size;
      if (size < steerOffset) {
        steerOffset = 0;
        steerRemainder = Buffer.alloc(0);
        skippingOversizedSteerLine = false;
      }
      if (size <= steerOffset) return;
      const length = Math.min(size - steerOffset, STEER_READ_CHUNK_BYTES);
      const buffer = Buffer.allocUnsafe(length);
      const bytesRead = fs.readSync(descriptor, buffer, 0, length, steerOffset);
      steerOffset += bytesRead;
      let combined = Buffer.concat([steerRemainder, buffer.subarray(0, bytesRead)]);
      if (skippingOversizedSteerLine) {
        const skippedLineEnd = combined.indexOf(0x0a);
        if (skippedLineEnd < 0) return;
        combined = combined.subarray(skippedLineEnd + 1);
        skippingOversizedSteerLine = false;
      }
      const newline = combined.lastIndexOf(0x0a);
      if (newline < 0) {
        if (combined.length > MAX_STEER_LINE_BYTES) {
          steerRemainder = Buffer.alloc(0);
          skippingOversizedSteerLine = true;
        } else {
          steerRemainder = Buffer.from(combined);
        }
        return;
      }
      const remainder = combined.subarray(newline + 1);
      if (remainder.length > MAX_STEER_LINE_BYTES) {
        steerRemainder = Buffer.alloc(0);
        skippingOversizedSteerLine = true;
      } else {
        steerRemainder = Buffer.from(remainder);
      }
      let processedCommands = 0;
      let lineStart = 0;
      while (lineStart <= newline) {
        if (processedCommands >= MAX_STEER_COMMANDS_PER_POLL) {
          // Leave the unapplied lines for the next poll. `combined` holds
          // contiguous file bytes ending at steerOffset, so rewinding by its
          // unhandled tail makes the next poll start at the first line left.
          steerOffset -= combined.length - lineStart;
          steerRemainder = Buffer.alloc(0);
          skippingOversizedSteerLine = false;
          break;
        }
        const lineEnd = combined.indexOf(0x0a, lineStart);
        const rawBytes = combined.subarray(lineStart, lineEnd);
        lineStart = lineEnd + 1;
        if (rawBytes.length > MAX_STEER_LINE_BYTES) continue;
        const line = rawBytes.toString("utf8").trim();
        if (!line) continue;
        processedCommands += 1;
        let command: { type?: string; message?: string; mode?: string; instructions?: string; requestId?: string };
        try {
          command = JSON.parse(line);
        } catch {
          continue;
        }
        try {
          if (options.runner === "claude") {
            if (claudeCloseTimer) clearTimeout(claudeCloseTimer);
            claudeCloseTimer = undefined;
            if (command.type === "steer" && typeof command.message === "string") {
              enqueueClaudeControl(claudeSteering, command.message);
              flushClaudeSteering();
            } else if (command.type === "follow_up" && typeof command.message === "string") {
              enqueueClaudeControl(claudeFollowUps, command.message);
              if (claudeCanFollowUp && claudeSentInputs.length === 0) flushClaudeFollowUps();
            } else if (
              command.type === "set_steering_mode" &&
              (command.mode === "all" || command.mode === "one-at-a-time")
            ) {
              claudeSteeringMode = command.mode;
              flushClaudeSteering();
            } else if (
              command.type === "set_follow_up_mode" &&
              (command.mode === "all" || command.mode === "one-at-a-time")
            ) {
              claudeFollowUpMode = command.mode;
              if (claudeCanFollowUp && claudeSentInputs.length === 0) flushClaudeFollowUps();
            }
            updateClaudeQueue();
          } else if (options.runner === "veda") {
            // Steering is unsupported for the veda runner: Veda executes one
            // headless prompt per invocation. The command is dropped, never
            // forwarded to pi-style stdin frames.
          } else if (command.type === "steer" && typeof command.message === "string") {
            child.stdin?.write(JSON.stringify({ type: "steer", message: command.message }) + "\n");
          } else if (command.type === "follow_up" && typeof command.message === "string") {
            child.stdin?.write(JSON.stringify({ type: "follow_up", message: command.message }) + "\n");
          } else if (command.type === "set_steering_mode" && typeof command.mode === "string") {
            child.stdin?.write(JSON.stringify({ type: "set_steering_mode", mode: command.mode }) + "\n");
          } else if (command.type === "set_follow_up_mode" && typeof command.mode === "string") {
            child.stdin?.write(JSON.stringify({ type: "set_follow_up_mode", mode: command.mode }) + "\n");
          } else if (command.type === "compact") {
            compactControl.queue(command.instructions);
          } else if (command.type === "ui_response") {
            questionRelay?.respond(command);
          } else if (command.type === "ui_decision") {
            questionRelay?.decide(command);
          }
        } catch {
          /* stdin closed (settled/stopped child); a late steer is dropped */
        }
      }
    } finally {
      fs.closeSync(descriptor);
    }
  };
  const steerTimer = options.steerFile ? setInterval(pollSteer, 200) : undefined;
  steerTimer?.unref?.();

  const failOversizedEvent = (line: string): void => {
    const prefix = line.slice(0, MAX_EVENT_LINE_CHARS);
    let artifactPath: string | undefined;
    try {
      artifactPath = path.join(path.dirname(options.logFile), "oversized-event-prefix.txt");
      fs.writeFileSync(artifactPath, prefix, { encoding: "utf8", mode: 0o600 });
    } catch {
      artifactPath = undefined;
    }
    terminalStatus = "failed";
    terminalError = artifactPath
      ? `Agent emitted an oversized event line; first ${prefix.length} characters saved to: ${artifactPath}`
      : "Agent emitted an oversized event line";
    outputBuffer = "";
    killChild();
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    const decoded = outputDecoder.write(chunk);
    if (options.runner === "veda") {
      vedaOutput += decoded;
      return;
    }
    outputBuffer += eventProjection ? eventProjection.write(decoded) : decoded;
    while (true) {
      const newline = outputBuffer.indexOf("\n");
      if (newline < 0) {
        // Redundant Pi lifecycle history has already been elided while streaming.
        // Keep the cap on authoritative messages and all other event fields;
        // broad base64/text redaction must not bypass this safety boundary.
        if (outputBuffer.length > MAX_EVENT_LINE_CHARS) failOversizedEvent(outputBuffer);
        break;
      }
      if (newline > MAX_EVENT_LINE_CHARS) {
        // The retained record still exceeds the cap. Preserve bounded evidence;
        // do not use broad text redaction to keep an anomalous run alive.
        failOversizedEvent(outputBuffer.slice(0, newline));
        return;
      }
      const line = outputBuffer.slice(0, newline).replace(/\r$/, "");
      outputBuffer = outputBuffer.slice(newline + 1);
      processEvent(line);
    }
  });
  const recordStderr = (text: string): void => {
    if (!text) return;
    appendLog(`${JSON.stringify({ type: "worker_stderr", text })}\n`);
    process.stderr.write(text);
    stderr = `${stderr}${text}`.slice(-MAX_STDERR_CHARS);
  };
  child.stderr?.on("data", (chunk: Buffer) => {
    recordStderr(stderrDecoder.write(chunk));
  });
  child.stderr?.on("error", () => {});

  const timeout = setTimeout(() => {
    if (terminalStatus) return;
    terminalStatus = "timed_out";
    terminalError = `Agent timed out after ${options.timeoutMs}ms`;
    if (isPi && !modelControl.ready) {
      terminalError += "; Pi model admission did not complete; task was not sent";
    }
    killChild();
  }, options.timeoutMs);
  timeout.unref();

  const stop = (): void => {
    if (terminalStatus) return;
    terminalStatus = "stopped";
    terminalError = "Agent stopped";
    // AgentManager.stop removes this marker before signalling us. Its presence
    // distinguishes an outside interruption from an intentional terminal stop.
    killChild(options.runner === "pi-durable" && hasWorkerRecovery(path.dirname(options.statusFile)));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.once("SIGHUP", stop);

  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("error", (error) => {
      terminalStatus = "failed";
      terminalError = error.message;
      resolve(null);
    });
    child.once("close", (code) => resolve(code));
  });
  if (steerTimer) clearInterval(steerTimer);
  clearTimeout(recordedResultTimer);
  if (recordedResultPending && !terminalStatus) {
    terminalStatus = "failed";
    terminalError = "Durable worker exited before recorded result retrieval completed";
  }
  questionRelay?.close();
  delete record.blockedOn;
  if (claudeCloseTimer) clearTimeout(claudeCloseTimer);
  clearTimeout(timeout);
  recoveryWatchdog.dispose();
  if (options.modelMatch === "exact" && exitCode === MODEL_PIN_EXIT_CODE && !terminalStatus) {
    const violation = parseModelPinViolation(stderr);
    if (violation) {
      terminalStatus = "failed";
      terminalError = modelPinFailure(violation);
      appendLog(`${JSON.stringify({ type: "fabric_model_error", requestedModel: options.model, model: record.model, error: terminalError })}\n`);
    }
  }
  stallWatchdog.dispose();
  if (isPi && !modelControl.ready && !terminalStatus) {
    terminalStatus = "failed";
    terminalError = `Child Pi exited before requested model admission completed; task was not sent${stderr.trim() ? `: ${stderr.trim()}` : ""}`;
  }
  if (process.env.PI_FABRIC_INJECT_CRASH === "close") throw new Error("simulated close crash");
  if (options.runner === "veda") {
    vedaOutput += outputDecoder.end();
  } else {
    const tail = outputDecoder.end();
    outputBuffer += eventProjection ? eventProjection.write(tail) + eventProjection.end() : tail;
  }
  recordStderr(stderrDecoder.end());
  if (options.runner === "veda") {
    const trimmed = vedaOutput.trim();
    if (trimmed) {
      try {
        const parsed = parseStructuredValue(trimmed);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          vedaParsed = parsed as Record<string, unknown>;
          const text = stringField(vedaParsed.text) ?? "";
          if (text) {
            record.text = latestRunText(text);
            process.stdout.write(`\n${text}\n`);
          }
          const sessionId = stringField(vedaParsed.sessionId);
          if (sessionId) record.runnerSessionId = sessionId;
          const usage = vedaParsed.usage;
          if (typeof usage === "object" && usage !== null && !Array.isArray(usage)) {
            const values = usage as Record<string, unknown>;
            const input = numberField(values.inputTokens);
            const output = numberField(values.outputTokens);
            const cacheRead = numberField(values.cachedTokens);
            const cost = typeof values.costUsd === "number" ? values.costUsd : 0;
            record.usage = { input, output, cacheRead, cacheWrite: 0, cost };
            emitTokenUsage({ input, output, cacheRead, cacheWrite: 0, cost }, { model: stringField(vedaParsed.model) });
          }
          const envelopeErrors: string[] = [];
          const error = stringField(vedaParsed.error);
          if (error) envelopeErrors.push(error);
          // navigator-plan gates the response on a <program> design block and
          // the worker persona on a <worker_report>; both exit non-zero and
          // report failure only via design/worker fields, not envelope.error.
          for (const key of ["design", "worker"] as const) {
            const gate = vedaParsed[key];
            if (typeof gate !== "object" || gate === null || Array.isArray(gate)) continue;
            const status = gate as Record<string, unknown>;
            if (status.ok !== false) continue;
            const details = Array.isArray(status.errors)
              ? status.errors.filter((entry): entry is string => typeof entry === "string").join("; ")
              : [stringField(status.reason), stringField(status.detail)]
                  .filter((entry): entry is string => entry !== undefined)
                  .join(": ");
            envelopeErrors.push(`Veda ${key} failed${details ? `: ${details}` : ""}`);
          }
          if (envelopeErrors.length > 0) {
            sawAgentError = true;
            terminalError = envelopeErrors.join("\n");
          }
          record.turns += 1;
          update();
        }
      } catch {
        // Unparseable stdout; the generic failed-record path reports stderr.
      }
    }
  } else if (outputBuffer.trim()) {
    processEvent(outputBuffer);
  }
  // A handled task cannot start its turn once the child is gone.
  taskPrompt.childExited();
  // Pi exits on stdin EOF without signalling its process group, and its exit
  // clears the SIGKILL deadline. A helper an extension started in that group
  // would outlive the stop; Pi is gone now, so this is no second shutdown request.
  // Run after the tail frames: a limit they trip also defers this signal.
  if (signalGroupAfterExit && process.platform !== "win32") terminateChild(child, "SIGTERM");
  // Tail frames can request closure after the child has already exited.
  if (killTimer) clearTimeout(killTimer);
  if (closeTimer) clearTimeout(closeTimer);
  record.exitCode = exitCode;
  record.stderr = stderr.slice(-MAX_STDERR_CHARS);
  if (
    record.compaction?.status === "queued" ||
    record.compaction?.status === "in_flight"
  ) {
    const error = terminalError ?? "Child Pi exited before the queued compaction completed";
    record.compaction = {
      ...record.compaction,
      status: "failed",
      updatedAt: Date.now(),
      finishedAt: Date.now(),
      error,
    };
    if (!terminalStatus) {
      terminalStatus = "failed";
      terminalError = error;
    }
  }
  record.finishedAt = Date.now();
  record.updatedAt = record.finishedAt;
  const childCompleted =
    exitCode === 0 &&
    !sawAgentError &&
    (isPi ||
      (options.runner === "claude" &&
        claudeResultSeen &&
        claudeSentInputs.length === 0 &&
        claudeSteering.length === 0 &&
        claudeFollowUps.length === 0) ||
      (options.runner === "veda" && vedaParsed !== undefined));
  // A run that stopped after a tool batch (a tool returned terminate: true) has
  // no final answer, so it must not read as a success.
  if (isPi && childCompleted && !terminalStatus && endedOnToolCall) {
    terminalStatus = "failed";
    terminalError = `Pi ended the run after a tool call without a final answer (tool: ${endedOnToolCall})`;
  }
  record.status = terminalStatus ?? (childCompleted ? "completed" : "failed");
  if (terminalError) record.error = terminalError;
  if (record.status === "failed" && !record.error) {
    record.error =
      stderr.trim() ||
      (exitCode === 0
        ? `${runnerLabel(options.runner)} agent reported an error before exiting`
        : `${runnerLabel(options.runner)} exited with code ${exitCode ?? "unknown"}`);
  }
  if (record.status === "completed" && options.schemaFile) {
    try {
      const schema = JSON.parse(fs.readFileSync(options.schemaFile, "utf8")) as Record<
        string,
        unknown
      >;
      validateAgentResult(record, schema);
    } catch (error) {
      record.status = "failed";
      const reason = error instanceof Error ? error.message : String(error);
      const output = record.text.trim();
      const snippet = output.slice(0, 200);
      record.error = `Structured agent output was invalid: ${reason}${snippet ? ` (output: ${snippet}${output.length > 200 ? "…" : ""})` : ""}`;
    }
  }
  delete record.currentTool;
  writeRunRecord(options.statusFile, record);
  terminalWritten = true;
  process.stdout.write(`\n[pi-fabric] ${record.status}\n`);
  await new Promise<void>((resolve) =>
    sessionStream ? sessionStream.end(resolve) : resolve(),
  );
  process.exitCode = record.status === "completed" ? 0 : 1;
};

main().catch((caught) => {
  const error = explainMissingInstall(caught, import.meta.url);
  console.error(error instanceof Error ? (error === caught ? (error.stack ?? error.message) : error.message) : String(error));
  writeCrashStatus(error);
  process.exit(1);
});
