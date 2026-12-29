import { fork, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Models } from "@earendil-works/pi-ai";
import type { Extension, ModelRef, Storage } from "@earendil-works/pi-durable";
import {
  ownerHeartbeatFields,
  recordOwnerLiveness,
  startOwnerHeartbeat,
  writeJsonAtomic,
} from "../core/atomic-write.js";
import type {
  AgentChildQuestionRequest,
  AgentChildQuestionResponse,
  AgentRunRequest,
  AgentRunResult,
  AgentUsage,
} from "../agents/types.js";
import { routeChildQuestion } from "../decisions/host.js";
import { DecisionStore } from "../decisions/store.js";
import { MeshStore } from "../mesh/store.js";
import type { AgentManager } from "../agents/manager.js";
import { stableNodePath } from "../agents/transports/process-utils.js";
import type { FabricAgentRunner, FabricConfig } from "../config.js";
import type { FabricThinking } from "../thinking.js";
import type { FabricDurableProvider } from "../durable-extension.js";
import {
  decideDaemonAuth,
  decideDaemonShardRoute,
  stepDaemonIdle,
  stepDaemonUiPrompt,
  type VerifiedIdleState,
  type VerifiedUiPromptPhase,
} from "../verified/daemon.js";
import { loadFabricConfigForScope } from "../config.js";
import { loadRunnerModules } from "../agents/runner-modules.js";
import { DaemonIndexDb } from "./index-db.js";
import {
  DAEMON_OWNER_FORMAT,
  DAEMON_PROTOCOL_VERSION,
  DEFAULT_DAEMON_CONTEXT_RETENTION_MS,
  DEFAULT_DAEMON_DOCUMENT_RETENTION_MS,
  DEFAULT_DAEMON_IDLE_EXIT_MS,
  DEFAULT_DAEMON_MAX_SHARDS,
  DEFAULT_DAEMON_SHARD_SOFT_LIMIT,
  encodeWireMessage,
  NdjsonDecoder,
  resolveDaemonEntry,
  resolveDaemonPaths,
  type DaemonAnswerApprovalParams,
  type DaemonAnswerUiPromptParams,
  type DaemonBashExecParams,
  type DaemonBeforeSwitchParams,
  type DaemonCommandInfo,
  type DaemonConfigureParams,
  type DaemonConversationSummary,
  type DaemonCreateConversationParams,
  type DaemonDiscoveredResources,
  type DaemonEntriesParams,
  type DaemonListConversationsParams,
  type DaemonModelSummary,
  type DaemonOwnerRecord,
  type DaemonPaths,
  type DaemonPendingApproval,
  type DaemonRpcEvent,
  type DaemonRpcRequest,
  type DaemonRunCommandParams,
  type DaemonRunShortcutParams,
  type DaemonShardStatus,
  type DaemonShortcutInfo,
  type DaemonStatusSnapshot,
  type DaemonSubmitParams,
  type DaemonSyncUiClientStateParams,
  type DaemonTransformMarkdownParams,
  type DaemonUiEffect,
  type DaemonUiPromptRequest,
  type DaemonUiPromptResult,
  type DaemonUiStateSnapshot,
  type DaemonWatchParams,
  type DaemonWireMessage,
} from "./protocol.js";
import { DaemonShard, type DaemonShardCoordinatorBridge, type DaemonWatchCallbacks } from "./shard.js";
import type { DaemonConversationMeta } from "./policy-extension.js";
import type { PiExtensionFactoryEntry } from "./pi-extension-bridge.js";

export interface DaemonServerOptions {
  agentDir?: string;
  runtimeDir?: string;
  stateDir?: string;
  buildHash?: string;
  maxShards?: number;
  shardSoftLimit?: number;
  idleExitMs?: number;
  contextRetentionMs?: number;
  documentRetentionMs?: number;
  /** Run all shards in-process instead of forking child processes (auto-enabled when custom JS models/extensions/providers/storageFactory/factories are supplied). */
  inProcessShards?: boolean;
  /** Optional injected Models factory for offline tests/benchmarks/embedders. */
  models?: Models;
  listModels?: () => DaemonModelSummary[];
  defaultModel?: () => ModelRef | undefined;
  /** Additional pi-durable extensions (e.g. anchor-aware read, custom tools, hooks, sections) installed on every shard. */
  extensions?: readonly Extension[];
  /** When true, omit built-in coding tools so embedded `extensions` can replace them cleanly. */
  replaceCodingTools?: boolean;
  /** Extra or overridden `fabric_exec` guest providers merged on top of built-in `pi`, `mesh`, `state`, `agents`. */
  providers?: Readonly<Record<string, FabricDurableProvider>>;
  /** Optional custom pi-durable `Storage` factory for embedded hosts (defaults to `openNodeSqliteStorage`). */
  storageFactory?: (shardId: number, dbPath: string) => Promise<Storage>;
  /** Automatically bridge compatible Pi ExtensionAPI extensions (providers, tools, hooks) inside shards (default true). */
  bridgePiExtensions?: boolean;
  /** Auto-discover Pi extensions from settings.json / .pi/extensions (defaults to true when using default ModelRuntime). */
  loadPiExtensions?: boolean;
  /** Explicit Pi extension file paths to bridge into shards. */
  piExtensionPaths?: readonly string[];
  /** Explicit inline Pi ExtensionFactory instances to bridge into shards (auto-enables inProcessShards). */
  piExtensionFactories?: readonly PiExtensionFactoryEntry[];
  /** Explicit native `pi-durable` extension module paths to load directly. */
  durableExtensionPaths?: readonly string[];
}

interface ShardHandle {
  readonly shardId: number;
  readonly inProcess: boolean;
  status(): Promise<DaemonShardStatus>;
  listModels(refresh?: boolean): Promise<DaemonModelSummary[]>;
  defaultModelRef(): Promise<string | undefined>;
  listCommands(): Promise<DaemonCommandInfo[]>;
  runCommand(conversationId: string, name: string, args?: string): Promise<{ handled: boolean; output?: string }>;
  listShortcuts(): Promise<DaemonShortcutInfo[]>;
  runShortcut(conversationId: string, shortcut: string): Promise<{ handled: boolean; output?: string }>;
  listResources(): Promise<DaemonDiscoveredResources>;
  hasMarkdownTransformers(): Promise<boolean>;
  transformMarkdown(params: DaemonTransformMarkdownParams): Promise<string>;
  beforeSwitch(params: DaemonBeforeSwitchParams): Promise<{ cancel: boolean }>;
  setInteractiveUi(conversationId: string, active: boolean): Promise<void>;
  /** Route a child agent's question through the conversation's bridged UI; undefined when it has no Pi extension bridge. */
  routeChildQuestion(
    conversationId: string,
    request: AgentChildQuestionRequest,
    options: { questionRenderers?: boolean },
  ): Promise<AgentChildQuestionResponse | undefined>;
  syncUiClientState(params: DaemonSyncUiClientStateParams): Promise<void>;
  createConversation(params: DaemonCreateConversationParams): Promise<DaemonConversationSummary>;
  getConversation(id: string): Promise<DaemonConversationSummary>;
  submit(params: DaemonSubmitParams): Promise<{ submissionId: number; conversationId: string }>;
  continueConversation(id: string): Promise<{ submissionId: number; conversationId: string }>;
  abort(id: string): Promise<void>;
  configure(params: DaemonConfigureParams): Promise<DaemonConversationSummary>;
  compact(id: string, instructions?: string): Promise<{ taskId: number }>;
  fork(id: string, entryId: number, newId?: string, name?: string): Promise<DaemonConversationSummary>;
  entries(params: DaemonEntriesParams): Promise<{ items: unknown[]; next?: unknown }>;
  watch(subscriptionId: string, params: DaemonWatchParams, callbacks: DaemonWatchCallbacks): Promise<void>;
  unwatch(subscriptionId: string): Promise<void>;
  answerApproval(params: DaemonAnswerApprovalParams): Promise<string>;
  execBash(params: DaemonBashExecParams): Promise<{ exitCode: number; output: string }>;
  close(): Promise<void>;
}

interface ClientConnection {
  readonly id: string;
  readonly socket: net.Socket;
  readonly disconnected: AbortController;
  authenticated: boolean;
  readonly subscriptions: Map<string, { shardId: number; conversationId: string; interactiveUi: boolean }>;
}

interface PendingUiPromptEntry {
  phase: VerifiedUiPromptPhase;
  ownerClientId: string;
  ownerSubscriptionId: string;
  conversationId: string;
  prompt: DaemonUiPromptRequest;
  resolve: (result: DaemonUiPromptResult) => void;
  timer?: NodeJS.Timeout;
}

interface SettlementResult {
  conversationId: string;
  submissionId: number;
  status: "done" | "unanswered";
  reason?: string;
  answerEntryId?: number;
  text?: string;
  structured?: unknown;
  error?: string;
  usage?: AgentUsage;
}

const processAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const readJson = <T>(filePath: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
};

interface ExternalAgentEntry {
  manager: AgentManager;
  parentId: string;
  summary: DaemonConversationSummary;
  settled: boolean;
}

const VALID_EXTERNAL_THINKING = new Set<FabricThinking>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function resolveDaemonWorkerPaths(fromUrl: string): { workerPath?: string; fabricExtensionPath?: string } {
  const fromPath = fileURLToPath(fromUrl);
  let dir = path.dirname(fromPath);
  for (let i = 0; i < 4; i++) {
    const workerJs = path.join(dir, "worker.js");
    const indexJs = path.join(dir, "index.js");
    if (fs.existsSync(workerJs)) {
      return {
        workerPath: workerJs,
        ...(fs.existsSync(indexJs) ? { fabricExtensionPath: indexJs } : {}),
      };
    }
    const distWorkerJs = path.join(dir, "dist", "worker.js");
    const distIndexJs = path.join(dir, "dist", "index.js");
    if (fs.existsSync(distWorkerJs)) {
      return {
        workerPath: distWorkerJs,
        ...(fs.existsSync(distIndexJs) ? { fabricExtensionPath: distIndexJs } : {}),
      };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {};
}

function buildExternalAgentRequest(
  parentMeta: DaemonConversationMeta,
  targetCwd: string,
  request: Record<string, unknown>,
  task: string,
  requestedRunner?: string,
): AgentRunRequest {
  const tools = Array.isArray(request.tools)
    ? request.tools.filter((t): t is string => typeof t === "string")
    : undefined;
  const thinking =
    typeof request.thinking === "string" && VALID_EXTERNAL_THINKING.has(request.thinking as FabricThinking)
      ? (request.thinking as FabricThinking)
      : undefined;
  const schema =
    request.schema !== undefined && typeof request.schema === "object" && request.schema !== null && !Array.isArray(request.schema)
      ? (request.schema as Record<string, unknown>)
      : undefined;
  return {
    task,
    cwd: targetCwd,
    ...(typeof request.name === "string" && request.name.trim() ? { name: request.name } : {}),
    ...(requestedRunner ? { runner: requestedRunner as FabricAgentRunner } : {}),
    ...(typeof request.model === "string" && request.model.trim() ? { model: request.model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(tools ? { tools } : {}),
    ...(typeof request.systemPrompt === "string" ? { systemPrompt: request.systemPrompt } : {}),
    ...(typeof request.appendSystemPrompt === "string" ? { appendSystemPrompt: request.appendSystemPrompt } : {}),
    ...(typeof request.maxTurns === "number" && Number.isFinite(request.maxTurns) ? { maxTurns: request.maxTurns } : {}),
    ...(typeof request.timeoutMs === "number" && Number.isFinite(request.timeoutMs) ? { timeoutMs: request.timeoutMs } : {}),
    ...(typeof request.recursive === "boolean" ? { recursive: request.recursive } : {}),
    ...(typeof request.worktree === "boolean" ? { worktree: request.worktree } : {}),
    ...(typeof request.branch === "string" && request.branch.trim() ? { branch: request.branch } : {}),
    ...(schema ? { schema } : {}),
    ...(typeof request.persona === "string" && request.persona.trim() ? { persona: request.persona } : {}),
    ...(typeof request.persistSession === "boolean" ? { persistSession: request.persistSession } : {}),
    ...(typeof request.runnerSessionId === "string" && request.runnerSessionId.trim()
      ? { runnerSessionId: request.runnerSessionId }
      : {}),
    ...(parentMeta.writePolicy ? { writePolicy: parentMeta.writePolicy } : {}),
  };
}

function externalStatusToDaemonStatus(status: AgentRunResult["status"]): DaemonConversationSummary["status"] {
  if (status === "completed") return "idle";
  if (status === "stopped") return "stopped";
  return "failed";
}

function wrapLocalShard(shard: DaemonShard): ShardHandle {
  return {
    shardId: shard.shardId,
    inProcess: true,
    status: async () => ({ ...shard.status(), inProcess: true }),
    listModels: async (refresh) => shard.listModels(refresh),
    defaultModelRef: async () => shard.defaultModelRef(),
    listCommands: async () => shard.listCommands(),
    runCommand: (id, name, args) => shard.runCommand(id, name, args),
    listShortcuts: async () => shard.listShortcuts(),
    runShortcut: (id, shortcut) => shard.runShortcut(id, shortcut),
    listResources: async () => shard.listResources(),
    hasMarkdownTransformers: async () => shard.hasMarkdownTransformers(),
    transformMarkdown: (params) => shard.transformMarkdown(params),
    beforeSwitch: (params) => shard.beforeSwitch(params),
    setInteractiveUi: async (conversationId, active) => {
      shard.setInteractiveUi(conversationId, active);
    },
    routeChildQuestion: (conversationId, request, options) => shard.routeChildQuestion(conversationId, request, options),
    syncUiClientState: (params) => shard.syncUiClientState(params),
    createConversation: (params) => shard.createConversation(params),
    getConversation: (id) => shard.getConversationSummary(id),
    submit: (params) => shard.submit(params),
    continueConversation: (id) => shard.continueConversation(id),
    abort: (id) => shard.abort(id),
    configure: (params) => shard.configure(params),
    compact: (id, instructions) => shard.compact(id, instructions),
    fork: (id, entryId, newId, name) => shard.fork(id, entryId, newId, name),
    entries: (params) => shard.entries(params),
    watch: (subId, params, cbs) => shard.watch(subId, params, cbs),
    unwatch: (subId) => shard.unwatch(subId),
    answerApproval: (params) => shard.answerApproval(params),
    execBash: (params) => shard.execBash(params),
    close: () => shard.close(),
  };
}

/**
 * Spawn one forked Node 24 shard child process communicating over Node IPC.
 */
async function spawnRemoteShard(options: {
  shardId: number;
  dbPath: string;
  agentDir: string;
  contextRetentionMs: number;
  documentRetentionMs: number;
  bridge: DaemonShardCoordinatorBridge;
}): Promise<ShardHandle> {
  const entry = resolveDaemonEntry("shard-bootstrap", import.meta.url);
  const args = [
    "--shard-id", String(options.shardId),
    "--db-path", options.dbPath,
    "--agent-dir", options.agentDir,
    "--context-retention-ms", String(options.contextRetentionMs),
    "--document-retention-ms", String(options.documentRetentionMs),
  ];
  const child: ChildProcess = fork(entry, args, {
    execPath: stableNodePath(process.execPath),
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    execArgv: import.meta.url.endsWith(".ts") ? process.execArgv : [],
  });

  let nextRpcId = 1;
  const pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const watchCallbacks = new Map<string, DaemonWatchCallbacks>();
  const shardPrompts = new Set<string>();
  const childQuestionDecisions = new Map<string, (decisionId: string) => void>();
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
  });

  const callRpc = <T>(method: string, params?: unknown): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (!child.connected) {
        reject(new Error(`Shard ${options.shardId} IPC channel is closed`));
        return;
      }
      const id = nextRpcId++;
      pendingRpc.set(id, { resolve: resolve as (v: unknown) => void, reject });
      child.send({ type: "rpc", id, method, params });
    });

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("close", onExit);
      child.off("error", onError);
      child.off("message", onMessage);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Shard ${options.shardId} startup timed out: ${stderrTail}`));
    }, 30_000);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Shard ${options.shardId} exited before ready (${signal ?? code}): ${stderrTail}`));
    };
    const onMessage = (raw: unknown) => {
      const msg = raw as { type?: string; shardId?: number };
      if (msg?.type === "ready") {
        cleanup();
        resolve();
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    child.once("error", onError);
    // Wait for stderr to drain before reporting a loader failure.
    child.once("close", onExit);
    child.on("message", onMessage);
  });

  child.on("message", (raw: unknown) => {
    const msg = raw as Record<string, unknown>;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "rpc_res") {
      const pending = pendingRpc.get(Number(msg.id));
      if (!pending) return;
      pendingRpc.delete(Number(msg.id));
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(String(msg.error ?? "Shard RPC failed")));
      return;
    }
    if (msg.type === "bridge_req") {
      const id = Number(msg.id);
      const method = String(msg.method);
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const handleBridge = async (): Promise<unknown> => {
        switch (method) {
          case "spawnAgent":
            return options.bridge.spawnAgent(p.parentMeta as DaemonConversationMeta, p.request as Record<string, unknown>);
          case "waitAgent":
            return options.bridge.waitAgent(String(p.id), typeof p.timeoutMs === "number" ? p.timeoutMs : undefined);
          case "listAgents":
            return options.bridge.listAgents(typeof p.parentId === "string" ? p.parentId : undefined);
          case "steerAgent":
            await options.bridge.steerAgent(String(p.id), String(p.message));
            return { ok: true };
          case "followUpAgent":
            await options.bridge.followUpAgent(String(p.id), String(p.message));
            return { ok: true };
          case "stopAgent":
            await options.bridge.stopAgent(String(p.id));
            return { ok: true };
          case "requestUiPrompt": {
            const requestId = String(p.requestId);
            shardPrompts.add(requestId);
            return options.bridge.requestUiPrompt(
              String(p.conversationId),
              p.prompt as Omit<DaemonUiPromptRequest, "requestId" | "conversationId" | "requestedAt">,
              requestId,
            ).finally(() => shardPrompts.delete(requestId));
          }
          default:
            throw new Error(`Unknown bridge method: ${method}`);
        }
      };
      void handleBridge().then(
        (result) => child.connected && child.send({ type: "bridge_res", id, ok: true, result }),
        (error) => child.connected && child.send({ type: "bridge_res", id, ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    if (msg.type === "event") {
      const ev = msg.event as Record<string, unknown>;
      switch (ev.kind) {
        case "conversation_updated":
          options.bridge.onConversationUpdated(ev.summary as DaemonConversationSummary);
          break;
        case "approval_requested":
          options.bridge.onApprovalRequested(ev.approval as DaemonPendingApproval);
          break;
        case "ui_effect":
          options.bridge.onUiEffect(String(ev.conversationId), ev.effect as DaemonUiEffect);
          break;
        case "submission_settled":
          options.bridge.onSubmissionSettled(ev as unknown as SettlementResult);
          break;
        case "cancel_ui_prompt":
          if (shardPrompts.has(String(ev.requestId))) options.bridge.cancelUiPrompt?.(String(ev.requestId));
          break;
        case "child_question_decision":
          childQuestionDecisions.get(String(ev.questionId))?.(String(ev.decisionId));
          break;
        case "watch_snapshot":
          watchCallbacks.get(String(ev.subscriptionId))?.onSnapshot(ev.view as any);
          break;
        case "watch_delta":
          watchCallbacks.get(String(ev.subscriptionId))?.onDelta(ev.ops as unknown[], ev.retired === true);
          break;
        case "watch_end": {
          const subId = String(ev.subscriptionId);
          const cb = watchCallbacks.get(subId);
          watchCallbacks.delete(subId);
          cb?.onEnd(String(ev.reason), typeof ev.error === "string" ? ev.error : undefined);
          break;
        }
      }
    }
  });

  child.on("exit", () => {
    for (const id of shardPrompts) options.bridge.cancelUiPrompt?.(id);
    for (const [, pending] of pendingRpc) {
      pending.reject(new Error(`Shard ${options.shardId} process exited`));
    }
    pendingRpc.clear();
    for (const [subId, cb] of watchCallbacks) {
      watchCallbacks.delete(subId);
      cb.onEnd("failed", `Shard ${options.shardId} exited`);
    }
  });

  return {
    shardId: options.shardId,
    inProcess: false,
    status: () => callRpc<DaemonShardStatus>("status"),
    listModels: (refresh) => callRpc<DaemonModelSummary[]>("models.list", { refresh }),
    defaultModelRef: () => callRpc<string | undefined>("models.default"),
    listCommands: () => callRpc<DaemonCommandInfo[]>("commands.list"),
    runCommand: (conversationId, name, args) =>
      callRpc<{ handled: boolean; output?: string }>("conversation.command", { conversationId, name, args }),
    listShortcuts: () => callRpc<DaemonShortcutInfo[]>("shortcuts.list"),
    runShortcut: (conversationId, shortcut) =>
      callRpc<{ handled: boolean; output?: string }>("conversation.shortcut", { conversationId, shortcut }),
    listResources: () => callRpc<DaemonDiscoveredResources>("resources.list"),
    hasMarkdownTransformers: async () => (await callRpc<{ hasTransformers: boolean }>("markdown.capabilities")).hasTransformers,
    transformMarkdown: async (params) => (await callRpc<{ markdown: string }>("conversation.transformMarkdown", params)).markdown,
    beforeSwitch: (params) => callRpc<{ cancel: boolean }>("conversation.beforeSwitch", params),
    setInteractiveUi: async (conversationId, active) => {
      await callRpc("conversation.setInteractiveUi", { conversationId, active });
    },
    routeChildQuestion: async (conversationId, request, options) => {
      if (request.signal.aborted) return { cancelled: true };
      const questionId = randomUUID();
      const cancel = () => {
        const withdrawn = request.signal.reason instanceof Error && request.signal.reason.name === "ChildQuestionWithdrawnError";
        void callRpc("conversation.childQuestionCancel", { questionId, withdrawn }).catch(() => undefined);
      };
      childQuestionDecisions.set(questionId, request.onDecision);
      request.signal.addEventListener("abort", cancel, { once: true });
      try {
        return await callRpc<AgentChildQuestionResponse | undefined>("conversation.childQuestion", {
          questionId,
          conversationId,
          request: {
            runId: request.runId,
            name: request.name,
            ...(request.actorId !== undefined ? { actorId: request.actorId } : {}),
            ...(request.childSessionId !== undefined ? { childSessionId: request.childSessionId } : {}),
            question: request.question,
            ...(request.hold ? { hold: true } : {}),
          },
          questionRenderers: options.questionRenderers === true,
        }) ?? undefined;
      } finally {
        request.signal.removeEventListener("abort", cancel);
        childQuestionDecisions.delete(questionId);
      }
    },
    syncUiClientState: async (params) => {
      await callRpc("conversation.syncUiState", params);
    },
    createConversation: (params) => callRpc<DaemonConversationSummary>("conversation.create", params),
    getConversation: (id) => callRpc<DaemonConversationSummary>("conversation.get", { conversationId: id }),
    submit: (params) => callRpc("conversation.submit", params),
    continueConversation: (id) => callRpc("conversation.continue", { conversationId: id }),
    abort: async (id) => { await callRpc("conversation.abort", { conversationId: id }); },
    configure: (params) => callRpc("conversation.configure", params),
    compact: (id, instructions) => callRpc("conversation.compact", { conversationId: id, instructions }),
    fork: (id, entryId, newId, name) => callRpc("conversation.fork", { conversationId: id, entryId, newId, name }),
    entries: (params) => callRpc("conversation.entries", params),
    watch: async (subscriptionId, params, callbacks) => {
      watchCallbacks.set(subscriptionId, callbacks);
      try {
        await callRpc("conversation.watch", { subscriptionId, ...params });
      } catch (error) {
        watchCallbacks.delete(subscriptionId);
        throw error;
      }
    },
    unwatch: async (subscriptionId) => {
      watchCallbacks.delete(subscriptionId);
      await callRpc("conversation.unwatch", { subscriptionId }).catch(() => undefined);
    },
    answerApproval: async (params) => (await callRpc<{ result: string }>("conversation.answerApproval", params)).result,
    execBash: (params) => callRpc("bash.exec", params),
    close: async () => {
      if (child.connected) {
        await callRpc("close").catch(() => undefined);
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
    },
  };
}

const isLiveUnixSocket = (socketPath: string): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = net.createConnection(socketPath);
    let settled = false;
    const finish = (live: boolean): void => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(live);
    };
    probe.setTimeout(500, () => finish(true));
    probe.once("connect", () => finish(true));
    probe.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
    });
  });

/**
 * Shared sharded `pi-durable` daemon coordinator server.
 *
 * One user-scoped daemon serves every `pi` and `pi-fabric` CLI process on the
 * machine that shares the same installation build hash. Shard 0 runs in-process
 * for minimal 1-user overhead; shards 1..maxShards-1 spin up lazily as load grows.
 */
export class FabricDaemonServer {
  readonly paths: DaemonPaths;
  readonly token: string;
  readonly startedAt = Date.now();
  readonly maxShards: number;
  readonly shardSoftLimit: number;
  readonly idleExitMs: number;
  readonly #options: DaemonServerOptions;
  readonly #indexDb: DaemonIndexDb;
  readonly #server: net.Server;
  readonly #shards = new Map<number, ShardHandle>();
  readonly #openingShards = new Map<number, Promise<ShardHandle>>();
  readonly #clients = new Set<ClientConnection>();
  readonly #waiters = new Map<string, Set<(result: SettlementResult | Error) => void>>();
  readonly #lastSettlement = new Map<string, SettlementResult>();
  readonly #pendingApprovals = new Map<string, DaemonPendingApproval>();
  readonly #pendingUiPrompts = new Map<string, PendingUiPromptEntry>();
  readonly #questionAborts = new Map<string, Set<AbortController>>();
  readonly #uiStateByConversation = new Map<string, DaemonUiStateSnapshot>();
  readonly #externalManagers = new Map<string, AgentManager>();
  readonly #headlessDecisionStores = new Map<string, DecisionStore>();
  readonly #externalAgents = new Map<string, ExternalAgentEntry>();
  #stopHeartbeat: (() => void) | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #idleState: VerifiedIdleState = { phase: "Running", clients: 0, activeRuns: 0, idleSince: 0 };
  #closing = false;
  #ownsSocket = false;
  #closedPromise: Promise<void> | undefined;

  private constructor(
    paths: DaemonPaths,
    token: string,
    indexDb: DaemonIndexDb,
    server: net.Server,
    options: DaemonServerOptions,
  ) {
    this.paths = paths;
    this.token = token;
    this.#indexDb = indexDb;
    this.#server = server;
    this.#options = options;
    this.maxShards = Math.max(1, Math.min(options.maxShards ?? DEFAULT_DAEMON_MAX_SHARDS, 32));
    this.shardSoftLimit = Math.max(1, options.shardSoftLimit ?? DEFAULT_DAEMON_SHARD_SOFT_LIMIT);
    this.idleExitMs = options.idleExitMs ?? DEFAULT_DAEMON_IDLE_EXIT_MS;
  }

  static async start(options: DaemonServerOptions = {}): Promise<FabricDaemonServer> {
    const paths = resolveDaemonPaths(options);
    fs.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try { fs.chmodSync(paths.runtimeDir, 0o700); } catch {}
      try { fs.chmodSync(paths.stateDir, 0o700); } catch {}
    }

    const existingOwner = readJson<DaemonOwnerRecord>(paths.ownerPath);
    if (existingOwner && recordOwnerLiveness(existingOwner, { legacyAlive: processAlive }) !== "dead") {
      throw new Error(`Fabric daemon is already running (pid ${existingOwner.pid}, socket ${existingOwner.socketPath})`);
    }

    if (process.platform !== "win32" && fs.existsSync(paths.socketPath)) {
      if (await isLiveUnixSocket(paths.socketPath)) {
        throw new Error(`Fabric daemon is already running (socket ${paths.socketPath})`);
      }
      fs.rmSync(paths.socketPath, { force: true });
    }

    const indexDb = await DaemonIndexDb.open(paths.indexDbPath);
    const token = randomBytes(24).toString("hex");
    const server = net.createServer();
    const daemon = new FabricDaemonServer(paths, token, indexDb, server, options);

    try {
      // Preload global agents.runnerModules so custom runners are available
      // inside the shared daemon without manual in-process registration.
      try {
        const startupConfig = loadFabricConfigForScope(
          { cwd: process.cwd(), agentDir: paths.agentDir, projectTrusted: false },
          "global",
        );
        if (startupConfig.agents.runnerModules?.length) {
          await loadRunnerModules(startupConfig.agents.runnerModules);
        }
      } catch (error) {
        process.stderr.write(
          `[pi-fabric] daemon failed to preload agents.runnerModules: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }

      // Open Shard 0 eagerly in-process so model resolution and first submit are instant.
      await daemon.#ensureShard(0);

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(paths.socketPath, () => {
          server.off("error", reject);
          daemon.#ownsSocket = true;
          resolve();
        });
      });

      if (process.platform !== "win32") {
        try { fs.chmodSync(paths.socketPath, 0o600); } catch {}
      }

      server.on("connection", (socket) => daemon.#handleConnection(socket));

      const readyAt = Date.now();
      const ownerRecord: DaemonOwnerRecord = {
        format: DAEMON_OWNER_FORMAT,
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        pid: process.pid,
        token,
        socketPath: paths.socketPath,
        stateDir: paths.stateDir,
        buildHash: paths.buildHash,
        agentDir: paths.agentDir,
        maxShards: daemon.maxShards,
        startedAt: daemon.startedAt,
        readyAt,
        ...ownerHeartbeatFields(readyAt),
      };
      writeJsonAtomic(paths.ownerPath, ownerRecord, { space: 2 });

      daemon.#stopHeartbeat = startOwnerHeartbeat((heartbeatAt) => {
        const current = readJson<DaemonOwnerRecord>(paths.ownerPath);
        if (current?.token === token) {
          writeJsonAtomic(paths.ownerPath, { ...current, heartbeatAt }, { space: 2 });
        }
      });

      if (daemon.idleExitMs > 0) {
        daemon.#idleTimer = setInterval(() => void daemon.#checkIdle(), 5_000);
        daemon.#idleTimer.unref();
      }

      return daemon;
    } catch (error) {
      await daemon.close().catch(() => undefined);
      throw error;
    }
  }

  #markExternalAgentSettled(entry: ExternalAgentEntry, result?: AgentRunResult): void {
    if (result) {
      entry.summary = {
        ...entry.summary,
        status: externalStatusToDaemonStatus(result.status),
        turns: result.turns,
        toolCalls: result.toolCalls,
        usage: result.usage,
        ...(result.error ? { lastError: result.error } : {}),
        updatedAt: Date.now(),
      };
    }
    if (!entry.settled) {
      entry.settled = true;
      this.#stepIdle({ type: "RunEnd" });
    }
  }

  async #getExternalAgentManager(
    parentMeta: DaemonConversationMeta,
    targetCwd: string,
    fabricConfig: FabricConfig,
  ): Promise<AgentManager> {
    const key = `${parentMeta.externalId}:${targetCwd}`;
    const { AgentManager: AgentManagerCtor } = await import("../agents/manager.js");
    // Concurrent spawns must share the same admission limits.
    const existing = this.#externalManagers.get(key);
    if (existing) return existing;
    const workerPaths = resolveDaemonWorkerPaths(import.meta.url);
    const manager = new AgentManagerCtor(targetCwd, fabricConfig.agents, {
      ...workerPaths,
      fullCodeMode: parentMeta.fullCodeMode,
      ...(parentMeta.meshRoot ? { meshRoot: parentMeta.meshRoot } : {}),
      ...(parentMeta.projectRoot ? { projectRoot: parentMeta.projectRoot } : {}),
      mainAgentId: parentMeta.rootId ?? parentMeta.externalId,
      retention: fabricConfig.retention,
      onChildQuestion: (request) => this.#routeExternalChildQuestion(parentMeta, fabricConfig, request),
    });
    this.#externalManagers.set(key, manager);
    return manager;
  }

  /**
   * Route a question from an external child agent. With an interactive client
   * attached to the parent conversation, the owning shard asks it through the
   * conversation's bridged extension context and registered question
   * renderers; otherwise the question becomes a project decision.
   */
  async #routeExternalChildQuestion(
    parentMeta: DaemonConversationMeta,
    fabricConfig: FabricConfig,
    request: AgentChildQuestionRequest,
  ): Promise<AgentChildQuestionResponse> {
    const conversationId = parentMeta.externalId;
    const controller = new AbortController();
    const active = this.#questionAborts.get(conversationId) ?? new Set<AbortController>();
    this.#questionAborts.set(conversationId, active);
    active.add(controller);
    let raisedId: string | undefined;
    const routed: AgentChildQuestionRequest = {
      ...request,
      signal: AbortSignal.any([request.signal, controller.signal]),
      onDecision: (decisionId) => {
        raisedId = decisionId;
        request.onDecision(decisionId);
      },
    };
    try {
      if (this.#findInteractiveWatcher(conversationId)) {
        try {
          const { shard } = await this.#shardForConversation(conversationId);
          const response = await shard.routeChildQuestion(conversationId, routed, {
            questionRenderers: fabricConfig.ui.questionRenderers === true,
          });
          if (routed.signal.aborted) return { cancelled: true };
          if (response !== undefined) return response;
        } catch (error) {
          // The shard may have died after publishing the decision. Never ask twice.
          if (raisedId) {
            const store = this.#headlessDecisionStore(parentMeta);
            await store.cancel(raisedId, { answeredBy: store.identity.id, via: "abort" }).catch(() => undefined);
            throw error;
          }
          if (routed.signal.aborted) throw error;
        }
      }
      return await routeChildQuestion(routed, { store: this.#headlessDecisionStore(parentMeta) });
    } finally {
      active.delete(controller);
      if (!active.size) this.#questionAborts.delete(conversationId);
    }
  }

  #headlessDecisionStore(parentMeta: DaemonConversationMeta): DecisionStore {
    const root = path.join(parentMeta.projectRoot ?? parentMeta.cwd, ".pi", "fabric", "mesh");
    let store = this.#headlessDecisionStores.get(root);
    if (!store) {
      store = new DecisionStore(new MeshStore(root, 256 * 1024, 1_000), { id: "daemon", name: "daemon", kind: "main" });
      this.#headlessDecisionStores.set(root, store);
    }
    return store;
  }

  async #spawnExternalAgent(
    parentMeta: DaemonConversationMeta,
    targetCwd: string,
    fabricConfig: FabricConfig,
    request: Record<string, unknown>,
    task: string,
    requestedRunner?: string,
  ): Promise<DaemonConversationSummary> {
    const manager = await this.#getExternalAgentManager(parentMeta, targetCwd, fabricConfig);
    const runRequest = buildExternalAgentRequest(parentMeta, targetCwd, request, task, requestedRunner);
    this.#stepIdle({ type: "RunStart" });
    try {
      const handle = await manager.spawn(runRequest);
      const now = Date.now();
      const summary: DaemonConversationSummary = {
        id: handle.id,
        durableId: handle.id,
        kind: "agent",
        name: handle.name,
        cwd: handle.cwd,
        shardId: -1,
        fullCodeMode: parentMeta.fullCodeMode,
        status: handle.status === "queued" ? "running" : handle.status === "running" ? "running" : "idle",
        ...(handle.model ? { model: handle.model } : {}),
        ...(handle.thinking ? { thinking: handle.thinking } : {}),
        turns: 0,
        toolCalls: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        createdAt: now,
        updatedAt: now,
        parentId: parentMeta.externalId,
        rootId: parentMeta.rootId ?? parentMeta.externalId,
      };
      const entry: ExternalAgentEntry = {
        manager,
        parentId: parentMeta.externalId,
        summary,
        settled: false,
      };
      this.#externalAgents.set(handle.id, entry);
      // agents.spawn may never be waited on. Notification settings and
      // caller timeouts must not control daemon liveness.
      void manager.wait(handle.id).then(
        (result) => this.#markExternalAgentSettled(entry, result),
        (error) => {
          if (entry.settled) return;
          entry.summary = { ...entry.summary, status: "failed", lastError: String(error), updatedAt: Date.now() };
          this.#markExternalAgentSettled(entry);
        },
      );
      return summary;
    } catch (error) {
      this.#stepIdle({ type: "RunEnd" });
      throw error;
    }
  }

  #createBridge(): DaemonShardCoordinatorBridge {
    return {
      spawnAgent: async (parentMeta, request) => {
        const task = typeof request.task === "string" ? request.task : "";
        if (!task.trim()) throw new Error("agents.spawn requires a non-empty task");
        const targetCwd = typeof request.cwd === "string" ? path.resolve(parentMeta.cwd, request.cwd) : parentMeta.cwd;
        const requestedRunner =
          typeof request.runner === "string" && request.runner.trim() ? request.runner.trim() : undefined;
        const { loadFabricConfig } = await import("../config.js");
        const fabricConfig = loadFabricConfig({
          cwd: targetCwd,
          agentDir: this.paths.agentDir,
          projectTrusted: false,
        });
        const hasLaunchWrapper = Boolean(fabricConfig.agents.launchWrapper && fabricConfig.agents.launchWrapper.length > 0);
        const routeThroughAgentManager =
          (requestedRunner !== undefined && requestedRunner !== "pi-durable") ||
          (hasLaunchWrapper && !this.#options.models);
        if (routeThroughAgentManager) {
          return this.#spawnExternalAgent(parentMeta, targetCwd, fabricConfig, request, task, requestedRunner);
        }
        const created = await this.createConversation({
          kind: "agent",
          name: typeof request.name === "string" ? request.name : "agent",
          cwd: targetCwd,
          ...(parentMeta.projectRoot ? { projectRoot: parentMeta.projectRoot } : {}),
          ...(parentMeta.meshRoot ? { meshRoot: parentMeta.meshRoot } : {}),
          parentId: parentMeta.externalId,
          rootId: parentMeta.rootId ?? parentMeta.externalId,
          ...(typeof request.model === "string" ? { model: request.model } : {}),
          ...(typeof request.thinking === "string" ? { thinking: request.thinking as any } : {}),
          ...(Array.isArray(request.tools) ? { tools: request.tools.filter((t): t is string => typeof t === "string") } : {}),
          fullCodeMode: parentMeta.fullCodeMode,
          recursive: request.recursive === true,
          ...(typeof request.systemPrompt === "string" ? { systemPrompt: request.systemPrompt } : {}),
          ...(typeof request.maxTurns === "number" ? { maxTurns: request.maxTurns } : {}),
          ...(parentMeta.writePolicy ? { writePolicy: parentMeta.writePolicy } : {}),
        });
        await this.submit({ conversationId: created.id, content: task, requestId: created.id });
        return created;
      },
      waitAgent: async (id, timeoutMs) => {
        const external = this.#externalAgents.get(id);
        if (external) {
          const waited = await external.manager.wait(id, timeoutMs !== undefined ? { timeoutMs } : undefined);
          if ("timedOut" in waited && waited.timedOut) {
            return {
              status: "running",
              text: "",
              error: "wait timed out",
            };
          }
          const result = waited as AgentRunResult;
          this.#markExternalAgentSettled(external, result);
          return {
            status: result.status,
            text: result.text,
            ...(result.value !== undefined ? { structured: result.value } : {}),
            ...(result.error !== undefined ? { error: result.error } : {}),
            ...(result.usage !== undefined ? { usage: result.usage } : {}),
          };
        }
        const res = await this.waitForSettlement(id, timeoutMs);
        return {
          status: res.status,
          text: res.text ?? "",
          ...(res.structured !== undefined ? { structured: res.structured } : {}),
          ...(res.error !== undefined ? { error: res.error } : {}),
          ...(res.usage !== undefined ? { usage: res.usage } : {}),
        };
      },
      listAgents: async (parentId) => {
        const durable = this.#indexDb.list({ ...(parentId ? { parentId } : {}), kind: "agent", limit: 500 });
        const external: DaemonConversationSummary[] = [];
        for (const entry of this.#externalAgents.values()) {
          if (!parentId || entry.parentId === parentId) external.push(entry.summary);
        }
        return [...external, ...durable];
      },
      steerAgent: async (id, message) => {
        const external = this.#externalAgents.get(id);
        if (external) {
          external.manager.steer(id, message);
          return;
        }
        await this.submit({ conversationId: id, content: message, whenBusy: "steer" });
      },
      followUpAgent: async (id, message) => {
        const external = this.#externalAgents.get(id);
        if (external) {
          external.manager.followUp(id, message);
          return;
        }
        await this.submit({ conversationId: id, content: message, whenBusy: "followUp" });
      },
      stopAgent: async (id) => {
        const external = this.#externalAgents.get(id);
        if (external) {
          const stopped = await external.manager.stop(id);
          this.#markExternalAgentSettled(external, stopped);
          return;
        }
        await this.abort(id);
      },
      onConversationUpdated: (summary) => {
        this.#indexDb.upsert(summary);
      },
      onApprovalRequested: (approval) => {
        this.#pendingApprovals.set(`${approval.conversationId}:${approval.taskId}:${approval.key}`, approval);
        this.#broadcastConversationEvent(approval.conversationId, { kind: "approval_request", approval });
      },
      onUiEffect: (conversationId, effect) => {
        this.#recordUiEffect(conversationId, effect);
        this.#broadcastConversationEvent(conversationId, { kind: "ui_effect", conversationId, effect });
      },
      requestUiPrompt: (conversationId, prompt, id) => this.#requestUiPrompt(conversationId, prompt, id),
      cancelUiPrompt: (id) => this.#cancelUiPrompt(id),
      onSubmissionSettled: (settled) => {
        this.#stepIdle({ type: "RunEnd" });
        this.#lastSettlement.set(settled.conversationId, settled);
        const waiters = this.#waiters.get(settled.conversationId);
        if (waiters) {
          this.#waiters.delete(settled.conversationId);
          for (const resolve of waiters) resolve(settled);
        }
        this.#broadcastConversationEvent(settled.conversationId, {
          kind: "submission_settled",
          ...settled,
        });
      },
    };
  }

  async #ensureShard(shardId: number): Promise<ShardHandle> {
    const existing = this.#shards.get(shardId);
    if (existing) return existing;
    const inflight = this.#openingShards.get(shardId);
    if (inflight) return inflight;

    const dbPath = path.join(this.paths.stateDir, `shard-${shardId}.sqlite`);
    const contextRetentionMs = this.#options.contextRetentionMs ?? DEFAULT_DAEMON_CONTEXT_RETENTION_MS;
    const documentRetentionMs = this.#options.documentRetentionMs ?? DEFAULT_DAEMON_DOCUMENT_RETENTION_MS;
    const bridge = this.#createBridge();

    const opening = (async (): Promise<ShardHandle> => {
      const hasEmbeddedHooks = Boolean(
        this.#options.models ||
          this.#options.extensions?.length ||
          this.#options.replaceCodingTools ||
          this.#options.providers ||
          this.#options.storageFactory ||
          this.#options.piExtensionFactories?.length ||
          this.#options.piExtensionPaths?.length ||
          this.#options.durableExtensionPaths?.length ||
          this.#options.loadPiExtensions !== undefined ||
          this.#options.bridgePiExtensions !== undefined,
      );
      const runInProcess = shardId === 0 || this.#options.inProcessShards === true || hasEmbeddedHooks;
      const handle = runInProcess
        ? wrapLocalShard(
            await DaemonShard.open({
              shardId,
              dbPath,
              agentDir: this.paths.agentDir,
              contextRetentionMs,
              documentRetentionMs,
              ...(this.#options.models ? { models: this.#options.models } : {}),
              ...(this.#options.listModels ? { listModels: this.#options.listModels } : {}),
              ...(this.#options.defaultModel ? { defaultModel: this.#options.defaultModel } : {}),
              ...(this.#options.extensions ? { extensions: this.#options.extensions } : {}),
              ...(this.#options.replaceCodingTools ? { replaceCodingTools: true } : {}),
              ...(this.#options.providers ? { providers: this.#options.providers } : {}),
              ...(this.#options.storageFactory ? { storageFactory: this.#options.storageFactory } : {}),
              ...(this.#options.bridgePiExtensions !== undefined
                ? { bridgePiExtensions: this.#options.bridgePiExtensions }
                : {}),
              ...(this.#options.loadPiExtensions !== undefined
                ? { loadPiExtensions: this.#options.loadPiExtensions }
                : {}),
              ...(this.#options.piExtensionPaths ? { piExtensionPaths: this.#options.piExtensionPaths } : {}),
              ...(this.#options.piExtensionFactories
                ? { piExtensionFactories: this.#options.piExtensionFactories }
                : {}),
              ...(this.#options.durableExtensionPaths
                ? { durableExtensionPaths: this.#options.durableExtensionPaths }
                : {}),
              bridge,
            }),
          )
        : await spawnRemoteShard({
            shardId,
            dbPath,
            agentDir: this.paths.agentDir,
            contextRetentionMs,
            documentRetentionMs,
            bridge,
          });
      this.#shards.set(shardId, handle);
      return handle;
    })().finally(() => {
      this.#openingShards.delete(shardId);
    });

    this.#openingShards.set(shardId, opening);
    return opening;
  }

  #chooseShardForNew(explicitShardId?: number): number {
    const counts = this.#indexDb.countByShard();
    const openShards = Math.max(1, Math.min(this.maxShards, this.#shards.size));
    let leastLoadedShard = 0;
    let leastLoadedCount = counts.get(0) ?? 0;
    for (let id = 1; id < openShards; id++) {
      const count = counts.get(id) ?? 0;
      if (count < leastLoadedCount) {
        leastLoadedCount = count;
        leastLoadedShard = id;
      }
    }
    const normalizedExplicit =
      explicitShardId !== undefined && Number.isSafeInteger(explicitShardId) && explicitShardId >= 0
        ? explicitShardId % this.maxShards
        : undefined;
    const route = decideDaemonShardRoute({
      maxShards: this.maxShards,
      openShards,
      softLimit: this.shardSoftLimit,
      ...(normalizedExplicit !== undefined ? { requestedShard: normalizedExplicit } : {}),
      leastLoadedShard,
      leastLoadedCount,
    });
    if (!route.valid) {
      throw new Error(`Invalid shard route configuration (maxShards=${this.maxShards}, openShards=${openShards})`);
    }
    return route.selectedShard;
  }

  async #shardForConversation(idOrPrefix: string): Promise<{ shard: ShardHandle; summary: DaemonConversationSummary }> {
    const summary = this.#indexDb.resolve(idOrPrefix);
    if (!summary) throw new Error(`Unknown daemon conversation: ${idOrPrefix}`);
    const shard = await this.#ensureShard(summary.shardId);
    return { shard, summary };
  }

  async createConversation(params: DaemonCreateConversationParams): Promise<DaemonConversationSummary> {
    if (params.id) {
      const existing = this.#indexDb.get(params.id);
      if (existing) {
        const shard = await this.#ensureShard(existing.shardId);
        return shard.getConversation(existing.id);
      }
    }
    const shardId = this.#chooseShardForNew(params.shardId);
    const shard = await this.#ensureShard(shardId);
    const summary = await shard.createConversation(params);
    this.#indexDb.upsert(summary);
    return summary;
  }

  async submit(params: DaemonSubmitParams): Promise<{ submissionId: number; conversationId: string }> {
    const { shard, summary } = await this.#shardForConversation(params.conversationId);
    this.#lastSettlement.delete(summary.id);
    this.#stepIdle({ type: "RunStart" });
    try {
      return await shard.submit({ ...params, conversationId: summary.id });
    } catch (error) {
      this.#stepIdle({ type: "RunEnd" });
      throw error;
    }
  }

  async abort(id: string): Promise<void> {
    const { shard, summary } = await this.#shardForConversation(id);
    for (const controller of this.#questionAborts.get(summary.id) ?? []) controller.abort();
    const cancelPrompts = () => {
      for (const [id, entry] of this.#pendingUiPrompts) {
        if (entry.conversationId === summary.id) this.#cancelUiPrompt(id);
      }
    };
    cancelPrompts();
    try {
      await shard.abort(summary.id);
    } finally {
      cancelPrompts();
    }
  }

  #cancelUiPrompt(requestId: string): void {
    const entry = this.#pendingUiPrompts.get(requestId);
    if (!entry || !this.#answerUiPrompt(entry.ownerClientId, { requestId, cancelled: true })) return;
    const owner = [...this.#clients].find((client) => client.id === entry.ownerClientId);
    if (owner) this.#send(owner, {
      type: "event",
      subscriptionId: entry.ownerSubscriptionId,
      event: { kind: "ui_prompt_cancelled", conversationId: entry.conversationId, requestId },
    });
  }

  waitForSettlement(id: string, timeoutMs?: number, signal?: AbortSignal): Promise<SettlementResult> {
    if (this.#closing) return Promise.reject(new Error("Daemon closed"));
    if (signal?.aborted) return Promise.reject(new Error("Client disconnected"));
    const summary = this.#indexDb.resolve(id);
    if (!summary) return Promise.reject(new Error(`Conversation not found: ${id}`));
    const targetId = summary.id;
    if (summary.status !== "running" && summary.status !== "waiting" && summary.status !== "sleeping") {
      const cached = this.#lastSettlement.get(targetId);
      return cached ? Promise.resolve(cached) : Promise.reject(new Error(`No settlement for ${summary.status} conversation ${targetId}`));
    }
    return new Promise<SettlementResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const waiters = this.#waiters.get(targetId) ?? new Set();
      const disconnected = () => done(new Error("Client disconnected"));
      const done = (result: SettlementResult | Error) => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", disconnected);
        waiters.delete(done);
        if (!waiters.size && this.#waiters.get(targetId) === waiters) this.#waiters.delete(targetId);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      waiters.add(done);
      this.#waiters.set(targetId, waiters);
      signal?.addEventListener("abort", disconnected, { once: true });
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => done(new Error(`Timed out waiting for conversation ${targetId} after ${timeoutMs}ms`)), timeoutMs);
        timer.unref();
      }
    });
  }

  async status(): Promise<DaemonStatusSnapshot> {
    const shardStatuses = await Promise.all([...this.#shards.values()].map((s) => s.status()));
    shardStatuses.sort((a, b) => a.shardId - b.shardId);
    const totalRssBytes = shardStatuses.reduce(
      (sum, s) => sum + (s.inProcess ? 0 : s.rssBytes),
      process.memoryUsage().rss,
    );
    let activeConversations = shardStatuses.reduce((sum, s) => sum + s.activeConversations, 0);
    for (const entry of this.#externalAgents.values()) {
      if (!entry.settled) activeConversations++;
    }
    return {
      pid: process.pid,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      buildHash: this.paths.buildHash,
      socketPath: this.paths.socketPath,
      stateDir: this.paths.stateDir,
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      connectedClients: this.#clients.size,
      maxShards: this.maxShards,
      totalConversations: this.#indexDb.totalCount() + this.#externalAgents.size,
      activeConversations,
      totalRssBytes,
      shards: shardStatuses,
    };
  }

  #send(client: ClientConnection, msg: DaemonWireMessage): void {
    if (client.socket.destroyed) return;
    try {
      client.socket.write(encodeWireMessage(msg));
    } catch {
      // Socket closed mid-write.
    }
  }

  #broadcastConversationEvent(conversationId: string, event: DaemonRpcEvent["event"]): void {
    for (const client of this.#clients) {
      if (!client.authenticated) continue;
      for (const [subscriptionId, sub] of client.subscriptions) {
        if (sub.conversationId === conversationId) {
          this.#send(client, { type: "event", subscriptionId, event });
        }
      }
    }
  }

  #getOrCreateUiState(conversationId: string): DaemonUiStateSnapshot {
    let state = this.#uiStateByConversation.get(conversationId);
    if (!state) {
      state = {
        statuses: {},
        widgets: {},
        workingVisible: true,
        toolsExpanded: false,
      };
      this.#uiStateByConversation.set(conversationId, state);
    }
    return state;
  }

  #recordUiEffect(conversationId: string, effect: DaemonUiEffect): void {
    const state = this.#getOrCreateUiState(conversationId);
    switch (effect.op) {
      case "set_status":
        if (effect.text === undefined) delete state.statuses[effect.key];
        else state.statuses[effect.key] = effect.text;
        break;
      case "set_widget":
        if (effect.lines === undefined) delete state.widgets[effect.key];
        else state.widgets[effect.key] = { lines: effect.lines, placement: effect.placement ?? "aboveEditor" };
        break;
      case "set_working_message":
        if (effect.message === undefined) delete state.workingMessage;
        else state.workingMessage = effect.message;
        break;
      case "set_working_visible":
        state.workingVisible = effect.visible;
        break;
      case "set_hidden_thinking_label":
        if (effect.label === undefined) delete state.hiddenThinkingLabel;
        else state.hiddenThinkingLabel = effect.label;
        break;
      case "set_title":
        state.title = effect.title;
        break;
      case "set_editor_text":
        state.editorText = effect.text;
        break;
      case "paste_to_editor":
        state.editorText = `${state.editorText ?? ""}${effect.text}`;
        break;
      case "set_tools_expanded":
        state.toolsExpanded = effect.expanded;
        break;
      case "notify":
        break;
    }
  }

  #findInteractiveWatcher(conversationId: string): { client: ClientConnection; subscriptionId: string } | undefined {
    let matched: { client: ClientConnection; subscriptionId: string } | undefined;
    for (const client of this.#clients) {
      if (!client.authenticated || client.socket.destroyed) continue;
      for (const [subscriptionId, sub] of client.subscriptions) {
        if (sub.conversationId === conversationId && sub.interactiveUi) {
          matched = { client, subscriptionId };
        }
      }
    }
    return matched;
  }

  async #syncInteractiveUiForConversation(conversationId: string, shardIdHint?: number): Promise<void> {
    const hasInteractive = Boolean(this.#findInteractiveWatcher(conversationId));
    const shardId = shardIdHint ?? this.#indexDb.resolve(conversationId)?.shardId;
    if (shardId === undefined) return;
    const shard = this.#shards.get(shardId);
    if (!shard) return;
    await shard.setInteractiveUi(conversationId, hasInteractive).catch(() => undefined);
  }

  #requestUiPrompt(
    conversationId: string,
    prompt: Omit<DaemonUiPromptRequest, "requestId" | "conversationId" | "requestedAt">,
    requestId = `uip-${randomUUID()}`,
  ): Promise<DaemonUiPromptResult> {
    const watcher = this.#findInteractiveWatcher(conversationId);
    const step = stepDaemonUiPrompt("None", {
      type: "Request",
      hasInteractiveClient: Boolean(watcher),
    });
    if (step.action !== "Dispatch" || !watcher) {
      return Promise.resolve({ cancelled: true });
    }
    const fullPrompt: DaemonUiPromptRequest = {
      requestId,
      conversationId,
      ...prompt,
      requestedAt: Date.now(),
    };
    return new Promise<DaemonUiPromptResult>((resolve) => {
      const entry: PendingUiPromptEntry = {
        phase: step.phase,
        ownerClientId: watcher.client.id,
        ownerSubscriptionId: watcher.subscriptionId,
        conversationId,
        prompt: fullPrompt,
        resolve,
      };
      if (typeof prompt.timeoutMs === "number" && prompt.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const timeoutStep = stepDaemonUiPrompt(entry.phase, { type: "Timeout" });
          entry.phase = timeoutStep.phase;
          if (timeoutStep.action === "Abort") {
            this.#pendingUiPrompts.delete(requestId);
            this.#send(watcher.client, {
              type: "event",
              subscriptionId: watcher.subscriptionId,
              event: { kind: "ui_prompt_cancelled", conversationId, requestId },
            });
            entry.resolve({ cancelled: true });
          }
        }, prompt.timeoutMs);
        entry.timer.unref();
      }
      this.#pendingUiPrompts.set(requestId, entry);
      this.#send(watcher.client, {
        type: "event",
        subscriptionId: watcher.subscriptionId,
        event: { kind: "ui_prompt_request", prompt: fullPrompt },
      });
    });
  }

  #answerUiPrompt(clientId: string, params: DaemonAnswerUiPromptParams): boolean {
    const entry = this.#pendingUiPrompts.get(params.requestId);
    if (!entry) return false;
    const isCancel = params.cancelled === true;
    const clientMatches = entry.ownerClientId === clientId;
    if (isCancel && !clientMatches) return false;
    const step = stepDaemonUiPrompt(
      entry.phase,
      isCancel ? { type: "Cancel" } : { type: "Answer", clientMatches },
    );
    entry.phase = step.phase;
    if (step.action === "Noop") return false;
    if (entry.timer) clearTimeout(entry.timer);
    this.#pendingUiPrompts.delete(params.requestId);
    if (step.action === "Complete") {
      entry.resolve({
        cancelled: false,
        ...(params.value !== undefined ? { value: params.value } : {}),
        ...(params.confirmed !== undefined ? { confirmed: params.confirmed } : {}),
      });
    } else {
      entry.resolve({ cancelled: true });
    }
    return true;
  }

  #abortUiPromptsForClient(clientId: string, subscriptionId?: string): void {
    for (const [requestId, entry] of [...this.#pendingUiPrompts]) {
      if (subscriptionId && entry.ownerSubscriptionId !== subscriptionId) continue;
      const step = stepDaemonUiPrompt(entry.phase, {
        type: "ClientDisconnect",
        clientMatches: entry.ownerClientId === clientId,
      });
      entry.phase = step.phase;
      if (step.action === "Abort") {
        if (entry.timer) clearTimeout(entry.timer);
        this.#pendingUiPrompts.delete(requestId);
        entry.resolve({ cancelled: true });
      }
    }
  }

  #stepIdle(event: Parameters<typeof stepDaemonIdle>[2]): boolean {
    const outcome = stepDaemonIdle(this.idleExitMs, this.#idleState, event);
    this.#idleState = outcome.next;
    return outcome.shouldClose;
  }

  #handleConnection(socket: net.Socket): void {
    const client: ClientConnection = {
      id: randomUUID().slice(0, 12),
      socket,
      disconnected: new AbortController(),
      authenticated: false,
      subscriptions: new Map(),
    };
    this.#clients.add(client);
    this.#stepIdle({ type: "ClientConnect" });

    const decoder = new NdjsonDecoder();
    socket.on("data", (chunk: Buffer) => {
      let messages: DaemonWireMessage[];
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        socket.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      for (const msg of messages) {
        if (msg.type === "req") {
          void this.#handleRequest(client, msg);
        }
      }
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      client.disconnected.abort();
      this.#clients.delete(client);
      this.#stepIdle({ type: "ClientDisconnect" });
      this.#abortUiPromptsForClient(client.id);
      const affected = [...client.subscriptions.entries()];
      client.subscriptions.clear();
      for (const [subId, sub] of affected) {
        const shard = this.#shards.get(sub.shardId);
        void shard?.unwatch(subId).catch(() => undefined);
        if (sub.interactiveUi) {
          void this.#syncInteractiveUiForConversation(sub.conversationId, sub.shardId);
        }
      }
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  async #handleRequest(client: ClientConnection, req: DaemonRpcRequest): Promise<void> {
    const replyOk = (result: unknown) =>
      this.#send(client, { type: "res", id: req.id, ok: true, result });
    const replyErr = (error: unknown, code?: string) =>
      this.#send(client, {
        type: "res",
        id: req.id,
        ok: false,
        error: { message: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}) },
      });

    try {
      const isHello = req.method === "hello";
      const helloParams = isHello ? ((req.params ?? {}) as { token?: string; protocolVersion?: number }) : undefined;
      const protocolMatches =
        !isHello ||
        helloParams?.protocolVersion === undefined ||
        helloParams.protocolVersion === DAEMON_PROTOCOL_VERSION;
      const tokenMatches = isHello ? helloParams?.token === this.token : client.authenticated;

      const gate = decideDaemonAuth({
        authenticated: client.authenticated,
        isHello,
        protocolMatches,
        tokenMatches,
        closing: this.#closing,
      });
      client.authenticated = gate.nextAuthenticated;

      if (!gate.allowed) {
        if (this.#closing) {
          replyErr(new Error("Fabric daemon is shutting down"), "SHUTTING_DOWN");
        } else if (isHello && !tokenMatches) {
          replyErr(new Error("Invalid daemon authentication token"), "UNAUTHORIZED");
        } else if (isHello && !protocolMatches) {
          replyErr(
            new Error(`Daemon protocol mismatch: client=${helloParams?.protocolVersion}, daemon=${DAEMON_PROTOCOL_VERSION}`),
            "PROTOCOL_MISMATCH",
          );
        } else {
          replyErr(new Error("Daemon connection must authenticate with hello first"), "UNAUTHORIZED");
        }
        if (gate.closeConnection) client.socket.end();
        return;
      }

      if (isHello) {
        replyOk({
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          buildHash: this.paths.buildHash,
          pid: process.pid,
          clientId: client.id,
        });
        return;
      }

      const params = (req.params ?? {}) as Record<string, unknown>;
      switch (req.method) {
        case "ping":
          replyOk({ ok: true, pid: process.pid, now: Date.now() });
          return;
        case "status":
          replyOk(await this.status());
          return;
        case "shutdown":
          replyOk({ ok: true });
          setImmediate(() => void this.close());
          return;
        case "models.list": {
          const shard0 = await this.#ensureShard(0);
          replyOk({
            models: await shard0.listModels(params.refresh === true),
            defaultModel: await shard0.defaultModelRef(),
          });
          return;
        }
        case "conversation.create":
          replyOk(await this.createConversation(params as unknown as DaemonCreateConversationParams));
          return;
        case "conversation.get": {
          const id = String(params.conversationId ?? "");
          const { shard, summary } = await this.#shardForConversation(id);
          replyOk(await shard.getConversation(summary.id));
          return;
        }
        case "conversation.latest": {
          const cwd = path.resolve(String(params.cwd ?? process.cwd()));
          const kind = (params.kind as DaemonConversationSummary["kind"] | undefined) ?? "session";
          replyOk(this.#indexDb.latestForCwd(cwd, kind) ?? null);
          return;
        }
        case "conversation.list":
          replyOk({ conversations: this.#indexDb.list(params as DaemonListConversationsParams) });
          return;
        case "conversation.submit":
          replyOk(await this.submit(params as unknown as DaemonSubmitParams));
          return;
        case "conversation.continue": {
          const { shard, summary } = await this.#shardForConversation(String(params.conversationId ?? ""));
          replyOk(await shard.continueConversation(summary.id));
          return;
        }
        case "conversation.wait": {
          const id = String(params.conversationId ?? "");
          const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
          replyOk(await this.waitForSettlement(id, timeoutMs, client.disconnected.signal));
          return;
        }
        case "conversation.abort":
          await this.abort(String(params.conversationId ?? ""));
          replyOk({ ok: true });
          return;
        case "conversation.configure": {
          const p = params as unknown as DaemonConfigureParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk(await shard.configure({ ...p, conversationId: summary.id }));
          return;
        }
        case "conversation.compact": {
          const { shard, summary } = await this.#shardForConversation(String(params.conversationId ?? ""));
          replyOk(await shard.compact(summary.id, typeof params.instructions === "string" ? params.instructions : undefined));
          return;
        }
        case "conversation.fork": {
          const { shard, summary } = await this.#shardForConversation(String(params.conversationId ?? ""));
          const forked = await shard.fork(
            summary.id,
            Number(params.entryId),
            typeof params.newId === "string" ? params.newId : undefined,
            typeof params.name === "string" ? params.name : undefined,
          );
          this.#indexDb.upsert(forked);
          replyOk(forked);
          return;
        }
        case "conversation.entries": {
          const p = params as unknown as DaemonEntriesParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk(await shard.entries({ ...p, conversationId: summary.id }));
          return;
        }
        case "conversation.watch": {
          const p = params as unknown as DaemonWatchParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          const subscriptionId =
            typeof p.subscriptionId === "string" && p.subscriptionId.trim()
              ? p.subscriptionId.trim()
              : randomUUID().slice(0, 16);
          const interactiveUi = p.interactiveUi === true;
          client.subscriptions.set(subscriptionId, {
            shardId: shard.shardId,
            conversationId: summary.id,
            interactiveUi,
          });
          if (interactiveUi) {
            await this.#syncInteractiveUiForConversation(summary.id, shard.shardId);
          }
          // Reply with subscriptionId first, then stream snapshot + deltas.
          replyOk({ subscriptionId, conversationId: summary.id });
          await shard.watch(subscriptionId, { ...p, conversationId: summary.id }, {
            onSnapshot: (view) =>
              this.#send(client, {
                type: "event",
                subscriptionId,
                event: { kind: "watch_snapshot", conversationId: summary.id, view },
              }),
            onDelta: (ops, retired) =>
              this.#send(client, {
                type: "event",
                subscriptionId,
                event: { kind: "watch_delta", conversationId: summary.id, ops, ...(retired ? { retired } : {}) },
              }),
            onEnd: (reason, error) => {
              const removed = client.subscriptions.get(subscriptionId);
              client.subscriptions.delete(subscriptionId);
              if (removed?.interactiveUi) {
                this.#abortUiPromptsForClient(client.id, subscriptionId);
                void this.#syncInteractiveUiForConversation(summary.id, shard.shardId);
              }
              this.#send(client, {
                type: "event",
                subscriptionId,
                event: { kind: "watch_end", conversationId: summary.id, reason, ...(error ? { error } : {}) },
              });
            },
          });
          // Deliver cached UI state snapshot (statuses, widgets, title) on attach/reattach.
          const uiState = this.#uiStateByConversation.get(summary.id);
          if (uiState) {
            this.#send(client, {
              type: "event",
              subscriptionId,
              event: { kind: "ui_state", conversationId: summary.id, state: uiState },
            });
          }
          // Re-deliver any pending approval waiting on this conversation.
          for (const approval of this.#pendingApprovals.values()) {
            if (approval.conversationId === summary.id) {
              this.#send(client, {
                type: "event",
                subscriptionId,
                event: { kind: "approval_request", approval },
              });
            }
          }
          return;
        }
        case "conversation.unwatch": {
          const subscriptionId = String(params.subscriptionId ?? "");
          const sub = client.subscriptions.get(subscriptionId);
          if (sub) {
            client.subscriptions.delete(subscriptionId);
            if (sub.interactiveUi) {
              this.#abortUiPromptsForClient(client.id, subscriptionId);
              await this.#syncInteractiveUiForConversation(sub.conversationId, sub.shardId);
            }
            await this.#shards.get(sub.shardId)?.unwatch(subscriptionId);
          }
          replyOk({ ok: true });
          return;
        }
        case "conversation.answerApproval": {
          const p = params as unknown as DaemonAnswerApprovalParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          this.#pendingApprovals.delete(`${summary.id}:${p.taskId}:${p.key}`);
          const result = await shard.answerApproval({ ...p, conversationId: summary.id });
          replyOk({ result });
          return;
        }
        case "bash.exec": {
          const p = params as unknown as DaemonBashExecParams;
          if (p.conversationId) {
            const { shard, summary } = await this.#shardForConversation(p.conversationId);
            replyOk(await shard.execBash({ ...p, conversationId: summary.id }));
            return;
          }
          const shard0 = await this.#ensureShard(0);
          replyOk(await shard0.execBash(p));
          return;
        }
        case "commands.list": {
          const shard0 = await this.#ensureShard(0);
          replyOk({ commands: await shard0.listCommands() });
          return;
        }
        case "conversation.command": {
          const p = params as unknown as DaemonRunCommandParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk(await shard.runCommand(summary.id, p.name, p.args ?? ""));
          return;
        }
        case "shortcuts.list": {
          const shard0 = await this.#ensureShard(0);
          replyOk({ shortcuts: await shard0.listShortcuts() });
          return;
        }
        case "conversation.shortcut": {
          const p = params as unknown as DaemonRunShortcutParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk(await shard.runShortcut(summary.id, p.shortcut));
          return;
        }
        case "resources.list": {
          const shard0 = await this.#ensureShard(0);
          replyOk(await shard0.listResources());
          return;
        }
        case "markdown.capabilities": {
          const shard0 = await this.#ensureShard(0);
          replyOk({ hasTransformers: await shard0.hasMarkdownTransformers() });
          return;
        }
        case "conversation.transformMarkdown": {
          const p = params as unknown as DaemonTransformMarkdownParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk({ markdown: await shard.transformMarkdown({ ...p, conversationId: summary.id }) });
          return;
        }
        case "conversation.beforeSwitch": {
          const p = params as unknown as DaemonBeforeSwitchParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          replyOk(await shard.beforeSwitch({ ...p, conversationId: summary.id }));
          return;
        }
        case "conversation.answerUiPrompt": {
          const p = params as unknown as DaemonAnswerUiPromptParams;
          replyOk({ accepted: this.#answerUiPrompt(client.id, p) });
          return;
        }
        case "conversation.syncUiState": {
          const p = params as unknown as DaemonSyncUiClientStateParams;
          const { shard, summary } = await this.#shardForConversation(p.conversationId);
          await shard.syncUiClientState({ ...p, conversationId: summary.id });
          replyOk({ ok: true });
          return;
        }
        default:
          replyErr(new Error(`Unknown daemon method: ${req.method}`), "METHOD_NOT_FOUND");
      }
    } catch (error) {
      replyErr(error);
    }
  }

  async #checkIdle(): Promise<void> {
    if (this.#closing || this.idleExitMs <= 0) return;
    const snap = await this.status().catch(() => undefined);
    // Reconcile verified idle state against live shard activity counts before ticking.
    this.#idleState = {
      ...this.#idleState,
      clients: this.#clients.size,
      activeRuns: snap ? snap.activeConversations : Math.max(1, this.#idleState.activeRuns),
    };
    const shouldClose = this.#stepIdle({ type: "Tick", now: Date.now() });
    if (shouldClose) {
      await this.close();
    }
  }

  close(): Promise<void> {
    if (this.#closedPromise) return this.#closedPromise;
    this.#closing = true;
    for (const waiters of [...this.#waiters.values()]) {
      for (const done of [...waiters]) done(new Error("Daemon closed"));
    }
    this.#waiters.clear();
    this.#stepIdle({ type: "Shutdown" });
    this.#closedPromise = (async () => {
      if (this.#idleTimer) {
        clearInterval(this.#idleTimer);
        this.#idleTimer = undefined;
      }
      this.#stopHeartbeat?.();
      this.#stopHeartbeat = undefined;

      for (const [requestId, entry] of [...this.#pendingUiPrompts]) {
        if (entry.timer) clearTimeout(entry.timer);
        this.#pendingUiPrompts.delete(requestId);
        entry.resolve({ cancelled: true });
      }
      for (const client of this.#clients) {
        client.socket.destroy();
      }
      this.#clients.clear();

      const ownsSocket = this.#ownsSocket || this.#server.listening;
      await new Promise<void>((resolve) => {
        if (!this.#server.listening) return resolve();
        this.#server.close(() => resolve());
      });

      await Promise.allSettled([...this.#externalManagers.values()].map((manager) => manager.close()));
      this.#externalManagers.clear();
      this.#headlessDecisionStores.clear();
      this.#externalAgents.clear();

      await Promise.allSettled([...this.#shards.values()].map((shard) => shard.close()));
      this.#shards.clear();
      this.#indexDb.close();

      try {
        const current = readJson<DaemonOwnerRecord>(this.paths.ownerPath);
        if (current?.token === this.token) {
          fs.rmSync(this.paths.ownerPath, { force: true });
        }
      } catch {
        // Best-effort owner cleanup.
      }
      if (process.platform !== "win32" && ownsSocket) {
        try { fs.rmSync(this.paths.socketPath, { force: true }); } catch {}
      }
    })();
    return this.#closedPromise;
  }
}
