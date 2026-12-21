import { DaemonShard } from "./shard.js";
import type { AgentChildQuestionRequest } from "../agents/types.js";
import type {
  DaemonAnswerApprovalParams,
  DaemonBashExecParams,
  DaemonBeforeSwitchParams,
  DaemonConfigureParams,
  DaemonCreateConversationParams,
  DaemonEntriesParams,
  DaemonSubmitParams,
  DaemonSyncUiClientStateParams,
  DaemonTransformMarkdownParams,
  DaemonUiPromptResult,
  DaemonWatchParams,
} from "./protocol.js";

export interface ShardWorkerConfig {
  shardId: number;
  dbPath: string;
  agentDir: string;
  defaultCwd?: string;
  contextRetentionMs?: number;
  documentRetentionMs?: number;
}

type ParentToShardMessage =
  | { type: "rpc"; id: number; method: string; params?: unknown }
  | { type: "bridge_res"; id: number; ok: boolean; result?: unknown; error?: string };

type ShardToParentMessage =
  | { type: "ready"; shardId: number; pid: number }
  | { type: "rpc_res"; id: number; ok: boolean; result?: unknown; error?: string }
  | { type: "bridge_req"; id: number; method: string; params?: unknown }
  | { type: "event"; event: Record<string, unknown> };

/**
 * Runs one `DaemonShard` inside a forked child Node 24 process communicating
 * with the coordinator over Node IPC (`process.send` / `process.on("message")`).
 */
export async function runShardWorker(config: ShardWorkerConfig): Promise<void> {
  if (typeof process.send !== "function") {
    throw new Error("Shard worker requires a Node IPC channel");
  }
  const send = (msg: ShardToParentMessage): void => {
    try {
      process.send?.(msg);
    } catch {
      // Parent channel closed during shutdown.
    }
  };

  let nextBridgeId = 1;
  const pendingBridge = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const callBridge = <T>(method: string, params?: unknown): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextBridgeId++;
      pendingBridge.set(id, { resolve: resolve as (v: unknown) => void, reject });
      send({ type: "bridge_req", id, method, params });
    });

  const shard = await DaemonShard.open({
    shardId: config.shardId,
    dbPath: config.dbPath,
    agentDir: config.agentDir,
    ...(config.defaultCwd ? { defaultCwd: config.defaultCwd } : {}),
    ...(config.contextRetentionMs !== undefined ? { contextRetentionMs: config.contextRetentionMs } : {}),
    ...(config.documentRetentionMs !== undefined ? { documentRetentionMs: config.documentRetentionMs } : {}),
    bridge: {
      spawnAgent: (parentMeta, request) => callBridge("spawnAgent", { parentMeta, request }),
      waitAgent: (id, timeoutMs) => callBridge("waitAgent", { id, timeoutMs }),
      listAgents: (parentId) => callBridge("listAgents", { parentId }),
      steerAgent: (id, message) => callBridge("steerAgent", { id, message }),
      followUpAgent: (id, message) => callBridge("followUpAgent", { id, message }),
      stopAgent: (id) => callBridge("stopAgent", { id }),
      onConversationUpdated: (summary) => send({ type: "event", event: { kind: "conversation_updated", summary } }),
      onApprovalRequested: (approval) => send({ type: "event", event: { kind: "approval_requested", approval } }),
      onUiEffect: (conversationId, effect) => send({ type: "event", event: { kind: "ui_effect", conversationId, effect } }),
      requestUiPrompt: (conversationId, prompt, requestId) =>
        callBridge<DaemonUiPromptResult>("requestUiPrompt", { conversationId, prompt, requestId }),
      cancelUiPrompt: (requestId) => send({ type: "event", event: { kind: "cancel_ui_prompt", requestId } }),
      onSubmissionSettled: (settled) => send({ type: "event", event: { kind: "submission_settled", ...settled } }),
    },
  });

  const childQuestions = new Map<string, AbortController>();
  const dispatch = async (method: string, params: unknown): Promise<unknown> => {
    switch (method) {
      case "status":
        return shard.status();
      case "models.list": {
        const p = (params ?? {}) as { refresh?: boolean };
        return shard.listModels(p.refresh === true);
      }
      case "models.default":
        return shard.defaultModelRef();
      case "conversation.create":
        return shard.createConversation(params as DaemonCreateConversationParams);
      case "conversation.get":
        return shard.getConversationSummary((params as { conversationId: string }).conversationId);
      case "conversation.submit":
        return shard.submit(params as DaemonSubmitParams);
      case "conversation.continue":
        return shard.continueConversation((params as { conversationId: string }).conversationId);
      case "conversation.abort":
        await shard.abort((params as { conversationId: string }).conversationId);
        return { ok: true };
      case "conversation.configure":
        return shard.configure(params as DaemonConfigureParams);
      case "conversation.compact": {
        const p = params as { conversationId: string; instructions?: string };
        return shard.compact(p.conversationId, p.instructions);
      }
      case "conversation.fork": {
        const p = params as { conversationId: string; entryId: number; newId?: string; name?: string };
        return shard.fork(p.conversationId, p.entryId, p.newId, p.name);
      }
      case "conversation.entries":
        return shard.entries(params as DaemonEntriesParams);
      case "conversation.watch": {
        const p = params as { subscriptionId: string } & DaemonWatchParams;
        await shard.watch(p.subscriptionId, p, {
          onSnapshot: (view) =>
            send({ type: "event", event: { kind: "watch_snapshot", subscriptionId: p.subscriptionId, conversationId: p.conversationId, view } }),
          onDelta: (ops, retired) =>
            send({ type: "event", event: { kind: "watch_delta", subscriptionId: p.subscriptionId, conversationId: p.conversationId, ops, ...(retired ? { retired } : {}) } }),
          onEnd: (reason, error) =>
            send({ type: "event", event: { kind: "watch_end", subscriptionId: p.subscriptionId, conversationId: p.conversationId, reason, ...(error ? { error } : {}) } }),
        });
        return { ok: true };
      }
      case "conversation.unwatch":
        await shard.unwatch((params as { subscriptionId: string }).subscriptionId);
        return { ok: true };
      case "conversation.answerApproval":
        return { result: await shard.answerApproval(params as DaemonAnswerApprovalParams) };
      case "bash.exec":
        return shard.execBash(params as DaemonBashExecParams);
      case "commands.list":
        return shard.listCommands();
      case "conversation.command": {
        const p = params as { conversationId: string; name: string; args?: string };
        return shard.runCommand(p.conversationId, p.name, p.args ?? "");
      }
      case "shortcuts.list":
        return shard.listShortcuts();
      case "conversation.shortcut": {
        const p = params as { conversationId: string; shortcut: string };
        return shard.runShortcut(p.conversationId, p.shortcut);
      }
      case "resources.list":
        return shard.listResources();
      case "markdown.capabilities":
        return { hasTransformers: shard.hasMarkdownTransformers() };
      case "conversation.transformMarkdown":
        return { markdown: await shard.transformMarkdown(params as DaemonTransformMarkdownParams) };
      case "conversation.beforeSwitch":
        return shard.beforeSwitch(params as DaemonBeforeSwitchParams);
      case "conversation.setInteractiveUi": {
        const p = params as { conversationId: string; active: boolean };
        shard.setInteractiveUi(p.conversationId, p.active === true);
        return { ok: true };
      }
      case "conversation.syncUiState":
        await shard.syncUiClientState(params as DaemonSyncUiClientStateParams);
        return { ok: true };
      case "conversation.childQuestion": {
        const p = params as {
          questionId: string;
          conversationId: string;
          request: Omit<AgentChildQuestionRequest, "signal" | "onDecision">;
          questionRenderers?: boolean;
        };
        const controller = new AbortController();
        childQuestions.set(p.questionId, controller);
        try {
          const response = await shard.routeChildQuestion(
            p.conversationId,
            {
              ...p.request,
              signal: controller.signal,
              onDecision: (decisionId) =>
                send({ type: "event", event: { kind: "child_question_decision", questionId: p.questionId, decisionId } }),
            },
            { questionRenderers: p.questionRenderers === true },
          );
          return response ?? null;
        } finally {
          childQuestions.delete(p.questionId);
        }
      }
      case "conversation.childQuestionCancel": {
        const { questionId, withdrawn } = params as { questionId: string; withdrawn?: boolean };
        const reason = withdrawn ? Object.assign(new Error("Child withdrew question"), { name: "ChildQuestionWithdrawnError" }) : undefined;
        childQuestions.get(questionId)?.abort(reason);
        return { ok: true };
      }
      case "close":
        for (const controller of childQuestions.values()) controller.abort();
        await shard.close();
        setImmediate(() => process.exit(0));
        return { ok: true };
      default:
        throw new Error(`Unknown shard RPC method: ${method}`);
    }
  };

  process.on("message", (raw: unknown) => {
    const message = raw as ParentToShardMessage;
    if (!message || typeof message !== "object") return;
    if (message.type === "bridge_res") {
      const pending = pendingBridge.get(message.id);
      if (!pending) return;
      pendingBridge.delete(message.id);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new Error(message.error ?? "Coordinator bridge failed"));
      return;
    }
    if (message.type === "rpc") {
      void dispatch(message.method, message.params).then(
        (result) => send({ type: "rpc_res", id: message.id, ok: true, result }),
        (error) => send({ type: "rpc_res", id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
    }
  });

  process.on("disconnect", () => {
    for (const controller of childQuestions.values()) controller.abort();
    void shard.close().finally(() => process.exit(0));
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      for (const controller of childQuestions.values()) controller.abort();
      void shard.close().finally(() => process.exit(0));
    });
  }

  send({ type: "ready", shardId: config.shardId, pid: process.pid });
}
