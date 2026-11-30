import { randomUUID } from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import type { Op } from "@earendil-works/chord/delta";
import type { ConversationView, LiveState } from "@earendil-works/pi-durable";
import type { FabricWritePolicy } from "../agents/write-guard.js";
import { FabricDaemonClient, type DaemonSettlementEvent } from "../daemon/client.js";
import type {
  DaemonConversationSummary,
  DaemonCreateConversationParams,
  DaemonPendingApproval,
} from "../daemon/protocol.js";
import type { FabricThinking } from "../thinking.js";
import { buildPromptContent, type ParsedFabricCliArgs } from "./args.js";

/** Build a DaemonClientOptions bag from parsed CLI args. */
export function clientOptionsFromArgs(parsed: ParsedFabricCliArgs) {
  return {
    ...(parsed.agentDir ? { agentDir: parsed.agentDir } : {}),
    ...(parsed.stateDir ? { stateDir: parsed.stateDir } : {}),
    ...(parsed.runtimeDir ? { runtimeDir: parsed.runtimeDir } : {}),
  };
}

/** Build a writePolicy if the user passed --read-only or --writable-root. */
function writePolicyFromArgs(parsed: ParsedFabricCliArgs): FabricWritePolicy | undefined {
  if (!parsed.readOnly && parsed.writableRoots.length === 0) return undefined;
  return {
    readOnly: parsed.readOnly,
    writableRoots: parsed.readOnly ? [] : parsed.writableRoots,
    shell: parsed.readOnly ? "deny" : "unconfined",
  };
}

/**
 * Open, resume, continue, or create a conversation on the shared daemon
 * according to parsed CLI flags (`--session`, `--continue`, `--resume`, etc.).
 */
export async function openCliConversation(
  client: FabricDaemonClient,
  parsed: ParsedFabricCliArgs,
): Promise<DaemonConversationSummary> {
  const cwd = parsed.cwd ?? process.cwd();

  if (parsed.resumeTarget) {
    return client.getConversation(parsed.resumeTarget);
  }
  if (parsed.sessionId) {
    try {
      return await client.getConversation(parsed.sessionId);
    } catch {
      // Create with the requested explicit ID below.
    }
  }
  if (parsed.continueLast && !parsed.noSession) {
    const latest = await client.latestConversation(cwd, "session");
    if (latest) return latest;
  }

  const writePolicy = writePolicyFromArgs(parsed);
  const createParams: DaemonCreateConversationParams = {
    ...(parsed.sessionId
      ? { id: parsed.sessionId }
      : parsed.noSession
        ? { id: `ephemeral-${randomUUID().replaceAll("-", "")}` }
        : {}),
    kind: "session",
    cwd,
    ...(parsed.name ? { name: parsed.name } : { name: path.basename(cwd) || "session" }),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.provider ? { provider: parsed.provider } : {}),
    ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
    ...(parsed.tools ? { tools: parsed.tools } : {}),
    ...(parsed.noTools ? { noTools: true } : {}),
    fullCodeMode: parsed.fullCodeMode,
    recursive: true,
    ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
    ...(parsed.appendSystemPrompt ? { appendSystemPrompt: parsed.appendSystemPrompt } : {}),
    ...(parsed.maxTurns ? { maxTurns: parsed.maxTurns } : {}),
    ...(parsed.approvalMode ? { approvalMode: parsed.approvalMode } : {}),
    ...(writePolicy ? { writePolicy } : {}),
  };
  return client.createConversation(createParams);
}

function getLiveDoc(view: ConversationView | undefined): LiveState | undefined {
  return (view?.docs?.["pi.live"] ?? view?.docs?.live) as LiveState | undefined;
}

function extractPartialText(view: ConversationView | undefined): string {
  const live = getLiveDoc(view);
  const content = (live?.generation?.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") out += text;
    }
  }
  return out;
}

function extractLatestAssistantText(view: ConversationView | undefined): string {
  if (!view?.entries?.length) return "";
  for (let i = view.entries.length - 1; i >= 0; i--) {
    const entry = view.entries[i]!;
    const messages = (entry.model ?? []) as unknown as Array<{ role?: string; content?: unknown }>;
    for (let j = messages.length - 1; j >= 0; j--) {
      const msg = messages[j]!;
      if (msg.role !== "assistant") continue;
      if (typeof msg.content === "string") return msg.content;
      if (Array.isArray(msg.content)) {
        const parts: string[] = [];
        for (const block of msg.content) {
          if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
            const text = (block as { text?: unknown }).text;
            if (typeof text === "string") parts.push(text);
          }
        }
        return parts.join("");
      }
    }
  }
  return "";
}

async function readStdinAll(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Run print (`-p`), JSON (`--mode json`), or Pi-compatible RPC (`--mode rpc`)
 * directly against the shared sharded `pi-durable` daemon.
 * Never imports `@earendil-works/pi-coding-agent`.
 */
export async function runHeadlessCli(parsed: ParsedFabricCliArgs): Promise<number> {
  const mode = parsed.mode ?? "text";
  const client = await FabricDaemonClient.ensureConnected(clientOptionsFromArgs(parsed));
  try {
    if (mode === "rpc") {
      return await runRpcLoop(client, parsed);
    }
    return await runSinglePrompt(client, parsed, mode);
  } finally {
    client.close();
  }
}

async function runSinglePrompt(
  client: FabricDaemonClient,
  parsed: ParsedFabricCliArgs,
  mode: "text" | "json",
): Promise<number> {
  const cwd = parsed.cwd ?? process.cwd();
  const stdinText = (await readStdinAll()).trim();
  const promptText = [parsed.promptParts.join(" ").trim(), stdinText].filter(Boolean).join("\n\n");
  if (!promptText && parsed.fileAttachments.length === 0) {
    process.stderr.write("pi-fabric: no prompt provided for headless execution\n");
    return 2;
  }

  const content = buildPromptContent(promptText, parsed.fileAttachments, cwd);
  const summary = await openCliConversation(client, parsed);
  const { applyImmutable } = await import("@earendil-works/chord/delta");

  if (mode === "json") {
    process.stdout.write(`${JSON.stringify({ type: "session", conversation: summary })}\n`);
  }

  let currentView: ConversationView | undefined;
  let printedLen = 0;
  let targetSubmissionId: number | undefined;

  let resolveSettled!: (ev: DaemonSettlementEvent) => void;
  const settledPromise = new Promise<DaemonSettlementEvent>((resolve) => {
    resolveSettled = resolve;
  });

  const watch = await client.watch(
    { conversationId: summary.id, window: { min: 20, max: 50 } },
    {
      onSnapshot: (value) => {
        currentView = value as ConversationView;
        if (mode === "json") {
          process.stdout.write(`${JSON.stringify({ kind: "view_init", value })}\n`);
        }
      },
      onDelta: (ops) => {
        if (mode === "json") {
          process.stdout.write(`${JSON.stringify({ kind: "view_delta", ops })}\n`);
        }
        if (!currentView) return;
        currentView = applyImmutable(currentView, ops as Op[]);
        if (mode === "text") {
          const partial = extractPartialText(currentView);
          if (partial.length > printedLen) {
            process.stdout.write(partial.slice(printedLen));
            printedLen = partial.length;
          } else if (partial.length === 0 && printedLen > 0) {
            printedLen = 0;
          }
        }
      },
      onApprovalRequest: (approval) => {
        if (mode === "json") {
          process.stdout.write(`${JSON.stringify({ kind: "approval_request", approval })}\n`);
        }
        // Non-interactive print mode cannot prompt a human; fail closed.
        void client.answerApproval({
          conversationId: approval.conversationId,
          taskId: approval.taskId,
          key: approval.key,
          allow: false,
          reason: "Non-interactive print mode cannot answer interactive tool approvals",
        });
      },
      onUiEffect: (effect) => {
        if (mode === "json") {
          process.stdout.write(`${JSON.stringify({ kind: "ui_effect", conversationId: summary.id, effect })}\n`);
        }
      },
      onSubmissionSettled: (event) => {
        if (mode === "json") {
          process.stdout.write(`${JSON.stringify({ kind: "submission_settled", ...event })}\n`);
        }
        if (targetSubmissionId === undefined || event.submissionId === targetSubmissionId) {
          resolveSettled(event);
        }
      },
    },
  );

  try {
    const submitted = await client.submit({
      conversationId: summary.id,
      content,
      whenBusy: "followUp",
    });
    targetSubmissionId = submitted.submissionId;

    const settled = await settledPromise;
    if (mode === "text") {
      const finalText = settled.text ?? extractLatestAssistantText(currentView);
      if (finalText && printedLen === 0) {
        process.stdout.write(finalText);
      } else if (finalText && finalText.length > printedLen) {
        process.stdout.write(finalText.slice(printedLen));
      }
      if (!finalText.endsWith("\n")) process.stdout.write("\n");
      if (settled.status !== "done") {
        process.stderr.write(`pi-fabric: ${settled.error ?? settled.reason ?? "run did not complete"}\n`);
        return 1;
      }
      return 0;
    }
    return settled.status === "done" ? 0 : 1;
  } finally {
    await watch.stop().catch(() => undefined);
  }
}

interface RpcCommand {
  id?: string;
  type: string;
  message?: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  streamingBehavior?: "steer" | "followUp";
  provider?: string;
  modelId?: string;
  level?: string;
  customInstructions?: string;
  command?: string;
  conversationId?: string;
  taskId?: number;
  key?: string;
  allow?: boolean;
  reason?: string;
  requestId?: string;
  cancelled?: boolean;
  value?: string;
  confirmed?: boolean;
  name?: string;
  args?: string;
  shortcut?: string;
}

/**
 * Pi-compatible JSON-RPC protocol over stdin/stdout backed directly by the
 * shared daemon's durable conversation + watch stream.
 */
async function runRpcLoop(client: FabricDaemonClient, parsed: ParsedFabricCliArgs): Promise<number> {
  let summary = await openCliConversation(client, parsed);
  const { applyImmutable } = await import("@earendil-works/chord/delta");

  const emit = (payload: unknown): void => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  let currentView: ConversationView | undefined;
  let lastPartialText = "";
  const seenTools = new Set<string>();
  const doneTools = new Set<string>();
  let activeWatch: { stop(): Promise<void> } | undefined;

  const attachConversation = async (next: DaemonConversationSummary): Promise<void> => {
    if (activeWatch) {
      await activeWatch.stop().catch(() => undefined);
      activeWatch = undefined;
    }
    summary = next;
    currentView = undefined;
    lastPartialText = "";
    seenTools.clear();
    doneTools.clear();

    activeWatch = await client.watch(
      { conversationId: summary.id, window: { min: 50, max: 100 } },
      {
        onSnapshot: (value) => {
          currentView = value as ConversationView;
        },
        onDelta: (ops) => {
          if (!currentView) return;
          const prevLive = getLiveDoc(currentView);
          currentView = applyImmutable(currentView, ops as Op[]);
          const nextLive = getLiveDoc(currentView);

          if (!prevLive?.run && nextLive?.run) {
            emit({ type: "agent_start", conversationId: summary.id });
          }

          const partial = extractPartialText(currentView);
          if (partial.length > lastPartialText.length) {
            const delta = partial.slice(lastPartialText.length);
            lastPartialText = partial;
            emit({
              type: "message_update",
              conversationId: summary.id,
              assistantMessageEvent: { type: "text_delta", delta },
            });
          } else if (partial.length === 0 && lastPartialText.length > 0) {
            lastPartialText = "";
          }

          for (const slot of nextLive?.tools ?? []) {
            if (!seenTools.has(slot.callId)) {
              seenTools.add(slot.callId);
              emit({
                type: "tool_execution_start",
                conversationId: summary.id,
                toolCallId: slot.callId,
                toolName: slot.name,
              });
            }
            if (slot.status === "done" && !doneTools.has(slot.callId)) {
              doneTools.add(slot.callId);
              emit({
                type: "tool_execution_end",
                conversationId: summary.id,
                toolCallId: slot.callId,
                toolName: slot.name,
                output: slot.output ?? "",
              });
            }
          }
        },
        onApprovalRequest: (approval: DaemonPendingApproval) => {
          emit({ type: "approval_request", approval });
        },
        onUiState: (state) => {
          emit({ type: "ui_state", conversationId: summary.id, state });
        },
        onUiEffect: (effect) => {
          emit({ type: "ui_effect", conversationId: summary.id, effect });
        },
        onUiPromptRequest: (prompt) => {
          emit({ type: "ui_prompt_request", prompt });
        },
        onUiPromptCancelled: (requestId) => {
          emit({ type: "ui_prompt_cancelled", conversationId: summary.id, requestId });
        },
        onSubmissionSettled: (event) => {
          lastPartialText = "";
          emit({
            type: "agent_end",
            conversationId: summary.id,
            submissionId: event.submissionId,
            status: event.status,
            text: event.text ?? "",
            ...(event.error ? { error: event.error } : {}),
            ...(event.usage ? { usage: event.usage } : {}),
          });
        },
      },
    );
  };

  await attachConversation(summary);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      let cmd: RpcCommand;
      try {
        cmd = JSON.parse(line) as RpcCommand;
      } catch (error) {
        emit({
          type: "response",
          command: "parse",
          success: false,
          error: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      const ok = (data?: unknown) =>
        emit({
          type: "response",
          ...(cmd.id !== undefined ? { id: cmd.id } : {}),
          command: cmd.type,
          success: true,
          ...(data !== undefined ? { data } : {}),
        });
      const fail = (error: unknown) =>
        emit({
          type: "response",
          ...(cmd.id !== undefined ? { id: cmd.id } : {}),
          command: cmd.type,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });

      try {
        switch (cmd.type) {
          case "prompt": {
            const msg = typeof cmd.message === "string" ? cmd.message : "";
            const content =
              Array.isArray(cmd.images) && cmd.images.length > 0
                ? [{ type: "text" as const, text: msg }, ...cmd.images]
                : msg;
            const submitted = await client.submit({
              conversationId: summary.id,
              content,
              whenBusy: cmd.streamingBehavior ?? "followUp",
            });
            ok(submitted);
            break;
          }
          case "steer": {
            const submitted = await client.submit({
              conversationId: summary.id,
              content: String(cmd.message ?? ""),
              whenBusy: "steer",
            });
            ok(submitted);
            break;
          }
          case "follow_up": {
            const submitted = await client.submit({
              conversationId: summary.id,
              content: String(cmd.message ?? ""),
              whenBusy: "followUp",
            });
            ok(submitted);
            break;
          }
          case "abort": {
            await client.abort(summary.id);
            ok();
            break;
          }
          case "get_state": {
            const fresh = await client.getConversation(summary.id);
            summary = fresh;
            ok({
              sessionId: fresh.id,
              conversationId: fresh.id,
              shardId: fresh.shardId,
              model: fresh.model,
              thinkingLevel: fresh.thinking ?? "off",
              isStreaming: fresh.status === "running" || fresh.status === "sleeping",
              status: fresh.status,
              cwd: fresh.cwd,
              usage: fresh.usage,
            });
            break;
          }
          case "get_messages": {
            const page = await client.entries({ conversationId: summary.id, limit: 200, order: "ascending" });
            const messages: unknown[] = [];
            for (const item of page.items as Array<{ model?: unknown[] }>) {
              if (Array.isArray(item.model)) messages.push(...item.model);
            }
            ok({ messages });
            break;
          }
          case "set_model": {
            const target = cmd.provider && cmd.modelId ? `${cmd.provider}/${cmd.modelId}` : cmd.modelId ?? "";
            const updated = await client.configure({ conversationId: summary.id, model: target });
            summary = updated;
            ok({ model: updated.model });
            break;
          }
          case "set_thinking_level": {
            const updated = await client.configure({
              conversationId: summary.id,
              thinking: (cmd.level ?? "off") as FabricThinking,
            });
            summary = updated;
            ok({ thinkingLevel: updated.thinking ?? "off" });
            break;
          }
          case "compact": {
            const result = await client.compact(summary.id, cmd.customInstructions);
            ok(result);
            break;
          }
          case "new_session": {
            const sw = await client
              .beforeSwitch({ conversationId: summary.id, reason: "new" })
              .catch(() => ({ cancel: false }));
            if (sw.cancel) {
              ok({ sessionId: summary.id, cancelled: true });
              break;
            }
            const created = await client.createConversation({
              kind: "session",
              cwd: summary.cwd,
              ...(summary.model ? { model: summary.model } : {}),
              ...(summary.thinking ? { thinking: summary.thinking as FabricThinking } : {}),
              fullCodeMode: summary.fullCodeMode,
              recursive: true,
            });
            await attachConversation(created);
            ok({ sessionId: created.id, cancelled: false });
            break;
          }
          case "get_available_models": {
            const { models } = await client.listModels();
            ok({ models });
            break;
          }
          case "bash": {
            const result = await client.execBash({
              cwd: summary.cwd,
              command: String(cmd.command ?? ""),
              conversationId: summary.id,
            });
            ok(result);
            break;
          }
          case "answer_approval": {
            const status = await client.answerApproval({
              conversationId: cmd.conversationId ?? summary.id,
              taskId: Number(cmd.taskId),
              key: String(cmd.key ?? ""),
              allow: Boolean(cmd.allow),
              ...(cmd.reason ? { reason: cmd.reason } : {}),
            });
            ok({ status: status.result });
            break;
          }
          case "answer_ui_prompt": {
            const res = await client.answerUiPrompt({
              requestId: String(cmd.requestId ?? ""),
              ...(cmd.cancelled !== undefined ? { cancelled: Boolean(cmd.cancelled) } : {}),
              ...(cmd.value !== undefined ? { value: String(cmd.value) } : {}),
              ...(cmd.confirmed !== undefined ? { confirmed: Boolean(cmd.confirmed) } : {}),
            });
            ok(res);
            break;
          }
          case "list_commands": {
            ok(await client.listCommands());
            break;
          }
          case "run_command": {
            ok(
              await client.runCommand({
                conversationId: cmd.conversationId ?? summary.id,
                name: String(cmd.name ?? ""),
                ...(cmd.args !== undefined ? { args: String(cmd.args) } : {}),
              }),
            );
            break;
          }
          case "list_shortcuts": {
            ok(await client.listShortcuts());
            break;
          }
          case "run_shortcut": {
            ok(
              await client.runShortcut({
                conversationId: cmd.conversationId ?? summary.id,
                shortcut: String(cmd.shortcut ?? ""),
              }),
            );
            break;
          }
          default:
            fail(new Error(`Unsupported RPC command: ${cmd.type}`));
            break;
        }
      } catch (error) {
        fail(error);
      }
    }
    return 0;
  } finally {
    if (activeWatch) await activeWatch.stop().catch(() => undefined);
  }
}
