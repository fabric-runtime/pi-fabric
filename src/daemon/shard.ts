import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  LiveDoc,
  UsageDoc,
  type Conversation,
  type ConversationId,
  type ConversationView,
  type ConversationWatch,
  type EntryId,
  type Extension,
  type JsonObject,
  type ModelRef,
  type Storage,
  type Submission,
  type ToolRegistration,
  type UsageState,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AgentChildQuestionRequest, AgentChildQuestionResponse, AgentUsage } from "../agents/types.js";
import { validateAgentResult } from "../agents/result.js";
import { DecisionStore } from "../decisions/store.js";
import { createFabricExtension, FabricDurableRefusal, prewarmFabricDurableKernel, type FabricDurableProvider } from "../durable-extension.js";
import { MeshStore } from "../mesh/store.js";
import { StateStore } from "../state/store.js";
import {
  DEFAULT_DAEMON_CONTEXT_RETENTION_MS,
  DEFAULT_DAEMON_DOCUMENT_RETENTION_MS,
  type DaemonAnswerApprovalParams,
  type DaemonBashExecParams,
  type DaemonBeforeSwitchParams,
  type DaemonCommandInfo,
  type DaemonConfigureParams,
  type DaemonConversationStatus,
  type DaemonConversationSummary,
  type DaemonCreateConversationParams,
  type DaemonDiscoveredResources,
  type DaemonEntriesParams,
  type DaemonModelSummary,
  type DaemonPendingApproval,
  type DaemonShardStatus,
  type DaemonShortcutInfo,
  type DaemonSubmitParams,
  type DaemonSyncUiClientStateParams,
  type DaemonTransformMarkdownParams,
  type DaemonUiEffect,
  type DaemonUiPromptRequest,
  type DaemonUiPromptResult,
  type DaemonWatchParams,
} from "./protocol.js";
import {
  type PiExtensionBridge,
  type PiExtensionFactoryEntry,
} from "./pi-extension-bridge.js";
import {
  asJsonObject,
  createDaemonPolicyExtension,
  DaemonApprovalSignal,
  FabricMetaDoc,
  readFabricMeta,
  toFabricMetaJson,
  type DaemonConversationMeta,
} from "./policy-extension.js";
import { createDaemonCodingExtensions, DAEMON_CODING_TOOL_NAMES } from "./tools.js";
import { DaemonWorkspaceCache } from "./repo-index.js";

export interface DaemonShardCoordinatorBridge {
  spawnAgent(parentMeta: DaemonConversationMeta, request: Record<string, unknown>): Promise<DaemonConversationSummary>;
  waitAgent(id: string, timeoutMs?: number): Promise<{ status: string; text: string; structured?: unknown; error?: string; usage?: AgentUsage }>;
  listAgents(parentId?: string): Promise<DaemonConversationSummary[]>;
  steerAgent(id: string, message: string): Promise<void>;
  followUpAgent(id: string, message: string): Promise<void>;
  stopAgent(id: string): Promise<void>;
  onConversationUpdated(summary: DaemonConversationSummary): void;
  onApprovalRequested(approval: DaemonPendingApproval): void;
  onUiEffect(conversationId: string, effect: DaemonUiEffect): void;
  requestUiPrompt(
    conversationId: string,
    prompt: Omit<DaemonUiPromptRequest, "requestId" | "conversationId" | "requestedAt">,
    requestId?: string,
  ): Promise<DaemonUiPromptResult>;
  cancelUiPrompt?(requestId: string): void;
  onSubmissionSettled(event: {
    conversationId: string;
    submissionId: number;
    status: "done" | "unanswered";
    reason?: string;
    answerEntryId?: number;
    text?: string;
    structured?: unknown;
    error?: string;
    usage?: AgentUsage;
  }): void;
}

export interface DaemonShardOptions {
  shardId: number;
  dbPath: string;
  agentDir: string;
  defaultCwd?: string;
  contextRetentionMs?: number;
  documentRetentionMs?: number;
  /** Optional injected Models instance (tests/benchmarks/embedders); defaults to Pi ModelRuntime. */
  models?: Models;
  /** Optional model listing override when using injected Models. */
  listModels?: () => DaemonModelSummary[];
  /** Optional default model resolver override. */
  defaultModel?: () => ModelRef | undefined;
  /** Additional pi-durable extensions (e.g. custom tools, anchor-aware read, hooks, sections) installed on this shard. */
  extensions?: readonly Extension[];
  /** When true, omit default coding tools so `extensions` can supply replacements. */
  replaceCodingTools?: boolean;
  /** Extra or overridden `fabric_exec` guest providers merged on top of built-in `pi`, `mesh`, `state`, `agents`. */
  providers?: Readonly<Record<string, FabricDurableProvider>>;
  /** Optional custom pi-durable `Storage` factory (defaults to `openNodeSqliteStorage(dbPath)`). */
  storageFactory?: (shardId: number, dbPath: string) => Promise<Storage>;
  /** Automatically bridge compatible Pi ExtensionAPI extensions (providers, tools, hooks) inside this shard (default true). */
  bridgePiExtensions?: boolean;
  /** Auto-discover Pi extensions from settings.json / .pi/extensions (defaults to true when using default ModelRuntime, false when `models` is injected). */
  loadPiExtensions?: boolean;
  /** Explicit Pi extension file paths to bridge into this shard. */
  piExtensionPaths?: readonly string[];
  /** Explicit inline Pi ExtensionFactory instances to bridge into this shard. */
  piExtensionFactories?: readonly PiExtensionFactoryEntry[];
  /** Explicit native `pi-durable` extension module paths to load directly. */
  durableExtensionPaths?: readonly string[];
  bridge: DaemonShardCoordinatorBridge;
}

export interface DaemonWatchCallbacks {
  onSnapshot(view: ConversationView): void;
  onDelta(ops: unknown[], retired?: boolean): void;
  onEnd(reason: string, error?: string): void;
}

const EMPTY_USAGE: AgentUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

function summarizeUsage(usage: UsageState | undefined): AgentUsage {
  if (!usage) return { ...EMPTY_USAGE };
  const total: AgentUsage = { ...EMPTY_USAGE };
  for (const bucket of [usage.models, usage.tools]) {
    if (!bucket) continue;
    for (const item of Object.values(bucket)) {
      total.input += item.input ?? 0;
      total.output += item.output ?? 0;
      total.cacheRead += item.cacheRead ?? 0;
      total.cacheWrite += item.cacheWrite ?? 0;
      total.cost += item.cost?.total ?? 0;
    }
  }
  return total;
}

function parseModelRef(value: string | undefined, providerHint?: string): ModelRef | undefined {
  if (!value?.trim()) return undefined;
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
  }
  if (providerHint?.trim()) {
    return { provider: providerHint.trim(), modelId: trimmed };
  }
  return undefined;
}

function formatModelRef(ref: ModelRef | undefined): string | undefined {
  return ref ? `${ref.provider}/${ref.modelId}` : undefined;
}

function extractAnswerText(entry: { model?: readonly unknown[] } | undefined): string {
  if (!entry?.model) return "";
  const parts: string[] = [];
  for (const msg of entry.model) {
    if (!msg || typeof msg !== "object") continue;
    const record = msg as { role?: unknown; content?: unknown };
    if (record.role !== "assistant") continue;
    if (typeof record.content === "string") {
      parts.push(record.content);
    } else if (Array.isArray(record.content)) {
      for (const block of record.content) {
        if (block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string") {
          parts.push((block as { text: string }).text);
        }
      }
    }
  }
  return parts.join("");
}

/**
 * Load Pi's ModelRuntime via the pinned worker SDK hook (in standalone daemon
 * processes) or host peer. Configures HTTP proxy/dispatcher settings once.
 */
async function loadDefaultModelRuntime(agentDir: string): Promise<{
  models: Models;
  modelRuntime: ModelRuntime;
  listModels: () => DaemonModelSummary[];
  defaultModel: () => ModelRef | undefined;
  refresh: () => Promise<void>;
  refreshSnapshot: () => Promise<void>;
}> {
  const sdk = await import("@earendil-works/pi-coding-agent");
  const settings = sdk.SettingsManager.create(process.cwd(), agentDir, { projectTrusted: false });
  try {
    const { configureDurableHttp } = await import("../durable/worker-host.js");
    await configureDurableHttp(settings);
  } catch {
    // Non-fatal if http-dispatcher helper cannot load in custom test layouts.
  }
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
    signal: AbortSignal.timeout(15_000),
  });
  await modelRuntime.refresh({ allowNetwork: false }).catch(() => undefined);

  type RuntimeModel = Awaited<ReturnType<typeof modelRuntime.getAvailable>>[number];
  let cachedAvailable: readonly RuntimeModel[] = await modelRuntime.getAvailable().catch(() => []);

  const listModels = (): DaemonModelSummary[] =>
    cachedAvailable.map((m) => ({
      provider: m.provider,
      id: m.id,
      name: m.name ?? m.id,
      key: `${m.provider}/${m.id}`,
      reasoning: Boolean(m.reasoning),
      contextWindow: m.contextWindow ?? 0,
      maxTokens: m.maxTokens ?? 0,
      input: Array.isArray(m.input) ? [...m.input] : ["text"],
      ...(m.cost ? { cost: { ...m.cost } } : {}),
    }));

  const defaultModel = (): ModelRef | undefined => {
    const provider = settings.getDefaultProvider();
    const modelId = settings.getDefaultModel();
    if (provider || modelId) {
      const found = cachedAvailable.find(
        (m) => (!provider || m.provider === provider) && (!modelId || m.id === modelId),
      );
      if (found) return { provider: found.provider, modelId: found.id };
    }
    const first = cachedAvailable[0];
    return first ? { provider: first.provider, modelId: first.id } : undefined;
  };

  return {
    models: modelRuntime,
    modelRuntime,
    listModels,
    defaultModel,
    refreshSnapshot: async () => {
      await modelRuntime.refresh({ allowNetwork: false }).catch(() => undefined);
      cachedAvailable = await modelRuntime.getAvailable().catch(() => cachedAvailable);
    },
    refresh: async () => {
      await modelRuntime.refresh({ allowNetwork: true, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
      cachedAvailable = await modelRuntime.getAvailable().catch(() => cachedAvailable);
    },
  };
}

/**
 * One sharded pi-durable Harness runtime holding up to hundreds of conversations
 * in a single SQLite WAL database with shared ModelRuntime, QuickJS WASM, and
 * idle context/document eviction.
 */
export class DaemonShard {
  readonly shardId: number;
  readonly #harness: Harness;
  readonly #storage: Storage;
  readonly #models: Models;
  readonly #listModels: () => DaemonModelSummary[];
  readonly #defaultModel: () => ModelRef | undefined;
  readonly #refreshModels: () => Promise<void>;
  readonly #bridge: DaemonShardCoordinatorBridge;
  readonly #toolsByName = new Map<string, ToolRegistration>();
  readonly #bridgedCustomTools: readonly string[];
  readonly #piBridge: PiExtensionBridge | undefined;
  readonly #externalToDurable: Map<string, ConversationId>;
  readonly #durableToExternal: Map<ConversationId, string>;
  readonly #interactiveUiConversations: Set<string>;
  readonly #watches = new Map<string, { conversationId: string; watch: ConversationWatch }>();
  /** Settlement work still pending for each conversation, one entry per submission. */
  readonly #activeRuns = new Map<string, Set<Promise<void>>>();
  readonly #terminalStatus = new Map<string, DaemonConversationStatus>();
  readonly #lastPublished = new Map<string, DaemonConversationSummary>();
  readonly #meshStores = new Map<string, MeshStore>();
  readonly #workspaceCache: DaemonWorkspaceCache;
  #closed = false;

  private constructor(
    shardId: number,
    harness: Harness,
    storage: Storage,
    models: Models,
    listModels: () => DaemonModelSummary[],
    defaultModel: () => ModelRef | undefined,
    refreshModels: () => Promise<void>,
    bridge: DaemonShardCoordinatorBridge,
    toolsByName: Map<string, ToolRegistration>,
    piBridge: PiExtensionBridge | undefined,
    externalToDurable: Map<string, ConversationId>,
    durableToExternal: Map<ConversationId, string>,
    interactiveUiConversations: Set<string>,
    workspaceCache: DaemonWorkspaceCache,
  ) {
    this.shardId = shardId;
    this.#harness = harness;
    this.#storage = storage;
    this.#models = models;
    this.#listModels = listModels;
    this.#defaultModel = defaultModel;
    this.#refreshModels = refreshModels;
    this.#bridge = bridge;
    this.#piBridge = piBridge;
    this.#externalToDurable = externalToDurable;
    this.#durableToExternal = durableToExternal;
    this.#interactiveUiConversations = interactiveUiConversations;
    this.#bridgedCustomTools = piBridge?.customToolNames ?? [];
    this.#workspaceCache = workspaceCache;
    for (const [name, tool] of toolsByName) this.#toolsByName.set(name, tool);
  }

  static async open(options: DaemonShardOptions): Promise<DaemonShard> {
    let storage: Storage;
    if (options.storageFactory) {
      storage = await options.storageFactory(options.shardId, options.dbPath);
    } else {
      fs.mkdirSync(path.dirname(options.dbPath), { recursive: true, mode: 0o700 });
      storage = await openNodeSqliteStorage(options.dbPath);
    }

    let models: Models;
    let modelRuntime: ModelRuntime | undefined;
    let listModels: () => DaemonModelSummary[];
    let defaultModel: () => ModelRef | undefined;
    let refreshModels: () => Promise<void>;
    let refreshSnapshot: (() => Promise<void>) | undefined;

    if (options.models) {
      models = options.models;
      listModels = options.listModels ?? (() => []);
      defaultModel = options.defaultModel ?? (() => undefined);
      refreshModels = async () => {};
    } else {
      const loaded = await loadDefaultModelRuntime(options.agentDir);
      models = loaded.models;
      modelRuntime = loaded.modelRuntime;
      listModels = loaded.listModels;
      defaultModel = loaded.defaultModel;
      refreshModels = loaded.refresh;
      refreshSnapshot = loaded.refreshSnapshot;
    }

    const meshStores = new Map<string, MeshStore>();
    const decisionStores = new Map<string, DecisionStore>();
    const getMeshForRoot = (root: string): MeshStore => {
      let store = meshStores.get(root);
      if (!store) {
        store = new MeshStore(root, 256 * 1024, 1_000);
        meshStores.set(root, store);
      }
      return store;
    };
    const getMesh = (meta: DaemonConversationMeta): MeshStore => {
      const root = meta.meshRoot ?? path.join(meta.projectRoot ?? meta.cwd, ".pi", "fabric", "mesh");
      return getMeshForRoot(root);
    };
    const resolveDecisionStore = (cwd: string, projectRoot?: string): DecisionStore => {
      const root = path.join(projectRoot ?? cwd, ".pi", "fabric", "mesh");
      let store = decisionStores.get(root);
      if (!store) {
        store = new DecisionStore(getMeshForRoot(root), { id: "daemon", name: "daemon", kind: "main" });
        decisionStores.set(root, store);
      }
      return store;
    };

    const meshIdentity = (meta: DaemonConversationMeta) => ({
      id: meta.externalId,
      name: meta.name,
      kind: (meta.kind === "actor" ? "actor" : meta.kind === "agent" ? "agent" : "main") as "main" | "actor" | "agent",
    });

    // Build shared pi-durable providers granted to `fabric_exec` programs.
    const piProvider: FabricDurableProvider = {
      description: "Core file and shell tools (read, write, edit, bash, grep, find, ls)",
      actions: Object.fromEntries(
        DAEMON_CODING_TOOL_NAMES.map((toolName) => [
          toolName,
          {
            repeatable: toolName === "read" || toolName === "grep" || toolName === "find" || toolName === "ls",
            run: async (args, { api, context }) => {
              const res = await api.executeTool(toolName, asJsonObject(args), context);
              if (res.isError) {
                const msg =
                  typeof res.structuredOutput === "string" && res.structuredOutput
                    ? res.structuredOutput
                    : res.diagnostics.map((d) => d.message).join("\n") || `${toolName} failed`;
                throw new FabricDurableRefusal(msg);
              }
              return res.structuredOutput ?? "";
            },
          },
        ]),
      ),
    };

    const meshProvider: FabricDurableProvider = {
      description: "Durable project mesh events and shared state",
      actions: {
        self: {
          repeatable: true,
          run: async (_args, { api, context }) => {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            return meta ? meshIdentity(meta) : { id: String(api.conversationId), name: "agent", kind: "agent" };
          },
        },
        publish: async (args, { api, context }) => {
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
          const topic = typeof args.topic === "string" ? args.topic : "";
          if (!topic) throw new FabricDurableRefusal("mesh.publish requires topic");
          return getMesh(meta).publish({
            topic,
            kind: typeof args.kind === "string" ? args.kind : "event",
            from: meshIdentity(meta),
            ...(typeof args.to === "string" ? { to: args.to } : {}),
            ...(typeof args.text === "string" ? { text: args.text } : {}),
            ...(args.data !== undefined ? { data: args.data } : {}),
          });
        },
        read: {
          repeatable: true,
          run: async (args, { api, context }) => {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
            const readOptions: { topic?: string; after?: number; to?: string; limit?: number } = {};
            if (typeof args.topic === "string") readOptions.topic = args.topic;
            if (typeof args.after === "number") readOptions.after = args.after;
            else if (typeof args.since === "number") readOptions.after = args.since;
            if (typeof args.to === "string") readOptions.to = args.to;
            if (typeof args.limit === "number") readOptions.limit = args.limit;
            return getMesh(meta).read(readOptions);
          },
        },
        get: {
          repeatable: true,
          run: async (args, { api, context }) => {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
            const key = typeof args.key === "string" ? args.key : "";
            if (!key) throw new FabricDurableRefusal("mesh.get requires key");
            return getMesh(meta).get(key) ?? null;
          },
        },
        list: {
          repeatable: true,
          run: async (args, { api, context }) => {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
            return getMesh(meta).list(
              typeof args.prefix === "string" ? args.prefix : "",
              typeof args.limit === "number" ? args.limit : 100,
            );
          },
        },
        put: async (args, { api, context }) => {
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
          const key = typeof args.key === "string" ? args.key : "";
          if (!key) throw new FabricDurableRefusal("mesh.put requires key");
          const ifVersion =
            typeof args.ifVersion === "number"
              ? args.ifVersion
              : typeof args.expectedVersion === "number"
                ? args.expectedVersion
                : undefined;
          return getMesh(meta).put({
            key,
            value: args.value,
            identity: meshIdentity(meta),
            ...(ifVersion !== undefined ? { ifVersion } : {}),
          });
        },
      },
    };

    const stateProvider: FabricDurableProvider = {
      description: "Typed shared state store over the mesh",
      actions: {
        get: {
          repeatable: true,
          run: async (_args, { api, context }) => {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
            return new StateStore(getMesh(meta)).get();
          },
        },
        transition: async (args, { api, context }) => {
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
          const label = typeof args.label === "string" ? args.label : "";
          const to = typeof args.to === "string" ? args.to : "";
          const summary = typeof args.summary === "string" ? args.summary : "";
          if (!label || !to || !summary) {
            throw new FabricDurableRefusal("state.transition requires label, to, and summary");
          }
          return new StateStore(getMesh(meta)).transition(
            {
              label,
              to,
              summary,
              ...(typeof args.from === "string" ? { from: args.from } : {}),
              ...(Array.isArray(args.tags) ? { tags: args.tags.filter((t): t is string => typeof t === "string") } : {}),
              ...(args.force === true ? { force: true } : {}),
            },
            meshIdentity(meta),
            meta.cwd,
          );
        },
        history: {
          repeatable: true,
          run: async (args, { api, context }) => {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
            return new StateStore(getMesh(meta)).history({
              ...(typeof args.label === "string" ? { label: args.label } : {}),
              ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
              ...(args.includeArchived === true ? { includeArchived: true } : {}),
            });
          },
        },
      },
    };

    const agentsProvider: FabricDurableProvider = {
      description: "Spawn, inspect, steer, and wait on durable participant agents in the shared daemon",
      actions: {
        self: {
          repeatable: true,
          run: async (_args, { api, context }) => {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            return meta
              ? { id: meta.externalId, name: meta.name, kind: meta.kind, parentId: meta.parentId ?? null, rootId: meta.rootId ?? null }
              : null;
          },
        },
        spawn: async (args, { api, context }) => {
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
          if (meta.kind !== "session" && !meta.recursive) {
            throw new FabricDurableRefusal("This participant does not have recursive agent spawning permission");
          }
          return options.bridge.spawnAgent(meta, args as Record<string, unknown>);
        },
        run: async (args, { api, context }) => {
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          if (!meta) throw new FabricDurableRefusal("Missing conversation metadata");
          if (meta.kind !== "session" && !meta.recursive) {
            throw new FabricDurableRefusal("This participant does not have recursive agent spawning permission");
          }
          const created = await options.bridge.spawnAgent(meta, args as Record<string, unknown>);
          const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
          const settled = await options.bridge.waitAgent(created.id, timeoutMs);
          return { id: created.id, name: created.name, ...settled };
        },
        wait: {
          repeatable: true,
          run: async (args) => {
            const id = typeof args.id === "string" ? args.id : "";
            if (!id) throw new FabricDurableRefusal("agents.wait requires id");
            const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
            return options.bridge.waitAgent(id, timeoutMs);
          },
        },
        list: {
          repeatable: true,
          run: async (_args, { api, context }) => {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            return options.bridge.listAgents(meta?.externalId);
          },
        },
        steer: async (args) => {
          const id = typeof args.id === "string" ? args.id : "";
          const message = typeof args.message === "string" ? args.message : "";
          if (!id || !message) throw new FabricDurableRefusal("agents.steer requires id and message");
          await options.bridge.steerAgent(id, message);
          return { ok: true };
        },
        followUp: async (args) => {
          const id = typeof args.id === "string" ? args.id : "";
          const message = typeof args.message === "string" ? args.message : "";
          if (!id || !message) throw new FabricDurableRefusal("agents.followUp requires id and message");
          await options.bridge.followUpAgent(id, message);
          return { ok: true };
        },
        stop: async (args) => {
          const id = typeof args.id === "string" ? args.id : "";
          if (!id) throw new FabricDurableRefusal("agents.stop requires id");
          await options.bridge.stopAgent(id);
          return { ok: true };
        },
      },
    };

    const externalToDurable = new Map<string, ConversationId>();
    const durableToExternal = new Map<ConversationId, string>();
    const interactiveUiConversations = new Set<string>();
    let harnessRef: Harness | undefined;
    let piBridge: PiExtensionBridge | undefined;

    const workspaceCache = new DaemonWorkspaceCache();
    const registry = createRegistry();
    const codingExtensions = options.replaceCodingTools ? [] : createDaemonCodingExtensions({ workspaceCache });
    const policyExtension = createDaemonPolicyExtension({
      workspaceCache,
      onApprovalRequested: (approval) => {
        options.bridge.onApprovalRequested(approval);
        const durableId = externalToDurable.get(approval.conversationId);
        if (piBridge && durableId !== undefined && harnessRef) {
          const h = harnessRef;
          const b = piBridge;
          void h
            .snapshot(FabricMetaDoc, durableId, BACKGROUND_CONTEXT)
            .then((raw) =>
              b.emitUiPromptLifecycle(
                durableId,
                readFabricMeta(raw),
                "start",
                "confirm",
                approval.toolName,
                BACKGROUND_CONTEXT,
              ),
            )
            .catch(() => undefined);
        }
      },
    });
    const fabricExtension = createFabricExtension({
      providers: {
        pi: piProvider,
        mesh: meshProvider,
        state: stateProvider,
        agents: agentsProvider,
        ...(options.providers ?? {}),
      },
      onError: (error, info) => {
        process.stderr.write(`[pi-fabricd shard ${options.shardId}] fabric_exec error (${info.conversationId}/${info.callId}): ${String(error)}\n`);
      },
    });

    const defaultCwd = options.defaultCwd ?? process.cwd();
    const builtInToolsMap = new Map<string, ToolRegistration>();
    for (const ext of codingExtensions) {
      for (const tool of ext.tools ?? []) {
        builtInToolsMap.set(tool.name, tool);
      }
    }

    const shouldInitBridge = Boolean(
      options.loadPiExtensions === true ||
        options.piExtensionPaths?.length ||
        options.piExtensionFactories?.length ||
        options.durableExtensionPaths?.length ||
        (!options.models && options.loadPiExtensions !== false),
    );
    if (shouldInitBridge) {
      const { createPiExtensionBridge, PiExtensionEntriesDoc } = await import("./pi-extension-bridge.js");
      piBridge = await createPiExtensionBridge({
        agentDir: options.agentDir,
        defaultCwd,
        models,
        ...(modelRuntime ? { modelRuntime } : {}),
        builtInTools: builtInToolsMap,
        bridgeEnabled: options.bridgePiExtensions ?? true,
        discoverFromSettings: options.loadPiExtensions ?? !options.models,
        ...(options.piExtensionPaths ? { piExtensionPaths: options.piExtensionPaths } : {}),
        ...(options.piExtensionFactories ? { piExtensionFactories: options.piExtensionFactories } : {}),
        ...(options.durableExtensionPaths ? { durableExtensionPaths: options.durableExtensionPaths } : {}),
        resolveDecisionStore,
        hasInteractiveUi: (conversationId) => {
          const extId = durableToExternal.get(conversationId);
          return extId ? interactiveUiConversations.has(extId) : false;
        },
        onUiEffect: (conversationId, effect) => {
          const extId = durableToExternal.get(conversationId);
          if (extId) options.bridge.onUiEffect(extId, effect);
        },
        onUiPrompt: (conversationId, prompt) => {
          const extId = durableToExternal.get(conversationId);
          if (!extId) return Promise.resolve({ cancelled: true });
          const { signal, ...wirePrompt } = prompt;
          if (signal?.aborted) return Promise.resolve({ cancelled: true });
          const requestId = `uip-${randomUUID()}`;
          const reqPromise = options.bridge.requestUiPrompt(extId, wirePrompt, requestId);
          if (!signal) return reqPromise;
          return new Promise<DaemonUiPromptResult>((resolve) => {
            const onAbort = () => {
              options.bridge.cancelUiPrompt?.(requestId);
              resolve({ cancelled: true });
            };
            signal.addEventListener("abort", onAbort, { once: true });
            void reqPromise.then(
              (res) => {
                signal.removeEventListener("abort", onAbort);
                resolve(res);
              },
              () => {
                signal.removeEventListener("abort", onAbort);
                resolve({ cancelled: true });
              },
            );
          });
        },
        getToolAgent: async (conversationId) => {
          const conversation = await harnessRef?.conversation(conversationId, BACKGROUND_CONTEXT);
          if (!conversation) throw new Error("Cannot resolve conversation tool policy");
          return conversation.agent(BACKGROUND_CONTEXT);
        },
        getContextUsage: async (conversationId) => {
          if (!harnessRef) return undefined;
          const conv = await harnessRef.conversation(conversationId, BACKGROUND_CONTEXT);
          if (!conv) return undefined;
          const [agent, usage] = await Promise.all([
            conv.agent(BACKGROUND_CONTEXT),
            harnessRef.snapshot(UsageDoc, conversationId, BACKGROUND_CONTEXT),
          ]);
          const modelObj = agent.model ? models.getModel?.(agent.model.provider, agent.model.modelId) : undefined;
          const cw = modelObj?.contextWindow ?? 0;
          if (!cw) return undefined;
          const total = summarizeUsage(usage);
          const tokens = total.input + total.output + total.cacheRead;
          return {
            tokens,
            contextWindow: cw,
            percent: Math.min(100, (tokens / cw) * 100),
          };
        },
        commitTx: async (change, context) => {
          if (!harnessRef) return;
          await harnessRef.commit(change, context);
        },
        snapshotEntriesDoc: async (conversationId, context) => {
          if (!harnessRef) return undefined;
          return harnessRef.snapshot(PiExtensionEntriesDoc, conversationId, context);
        },
        onConversationSubmit: async (conversationId, content, deliverAs) => {
          if (!harnessRef) return;
          const conv = await harnessRef.conversation(conversationId, BACKGROUND_CONTEXT);
          if (!conv) return;
          await conv.submit(
            { type: "input", content, whenBusy: deliverAs ?? "followUp" },
            BACKGROUND_CONTEXT,
          );
        },
        onConfigureConversation: async (conversationId, patch) => {
          if (!harnessRef) return;
          const conv = await harnessRef.conversation(conversationId, BACKGROUND_CONTEXT);
          if (!conv) return;
          if (patch.model || patch.thinkingLevel) {
            await conv.configure(
              {
                ...(patch.model ? { model: patch.model } : {}),
                ...(patch.thinkingLevel ? { thinkingLevel: patch.thinkingLevel as never } : {}),
              },
              BACKGROUND_CONTEXT,
            );
          }
          if (patch.name !== undefined) {
            await conv.commit(async (tx) => {
              const doc = await tx.doc(FabricMetaDoc, conversationId);
              doc.name = patch.name!;
            }, BACKGROUND_CONTEXT);
            const meta = readFabricMeta(await harnessRef.snapshot(FabricMetaDoc, conversationId, BACKGROUND_CONTEXT));
            if (meta && piBridge) {
              await piBridge.emitSessionInfoChanged(conversationId, meta, patch.name, BACKGROUND_CONTEXT);
            }
          }
        },
        onCompactConversation: async (conversationId, instructions) => {
          if (!harnessRef) return;
          const conv = await harnessRef.conversation(conversationId, BACKGROUND_CONTEXT);
          if (!conv) return;
          await conv.compact(instructions, BACKGROUND_CONTEXT);
        },
      });
      models = piBridge.wrappedModels;
      if (refreshSnapshot && piBridge.summary.providersRegistered.length > 0) {
        await refreshSnapshot();
      }
    }

    const allExtensions: Extension[] = [
      ...codingExtensions,
      policyExtension,
      fabricExtension,
      ...(piBridge ? [...piBridge.durableExtensions, piBridge.providerBridgeExtension, piBridge.bridgeExtension] : []),
      ...(options.extensions ?? []),
    ];
    const toolsByName = new Map<string, ToolRegistration>();
    for (const ext of allExtensions) {
      registry.install(ext);
      for (const tool of ext.tools ?? []) {
        toolsByName.set(tool.name, tool);
      }
    }

    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? defaultCwd }),
        settings: {
          toolExecution: "parallel",
          contextRetentionMs: options.contextRetentionMs ?? DEFAULT_DAEMON_CONTEXT_RETENTION_MS,
          documentRetentionMs: options.documentRetentionMs ?? DEFAULT_DAEMON_DOCUMENT_RETENTION_MS,
          progress: { partialIntervalMs: 80, outputIntervalMs: 100, persistWithinMs: 1_000 },
          compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000, backgroundTokens: 32_768 },
          retry: { enabled: true, maxRetries: 2, baseDelayMs: 1_000 },
        },
      },
      BACKGROUND_CONTEXT,
    );
    harnessRef = harness;

    const shard = new DaemonShard(
      options.shardId,
      harness,
      storage,
      models,
      listModels,
      defaultModel,
      refreshModels,
      options.bridge,
      toolsByName,
      piBridge,
      externalToDurable,
      durableToExternal,
      interactiveUiConversations,
      workspaceCache,
    );
    for (const [k, v] of meshStores) shard.#meshStores.set(k, v);
    await shard.#rehydrateIndex();
    harness.resume();
    return shard;
  }

  async #rehydrateIndex(): Promise<void> {
    let cursor = undefined;
    for (;;) {
      const page = await this.#storage.scanConversations({}, 256, cursor, BACKGROUND_CONTEXT);
      for (const record of page.items) {
        const meta = readFabricMeta(await this.#harness.snapshot(FabricMetaDoc, record.id, BACKGROUND_CONTEXT));
        if (meta?.externalId) {
          this.#externalToDurable.set(meta.externalId, record.id);
          this.#durableToExternal.set(record.id, meta.externalId);
        }
      }
      if (!page.next) break;
      cursor = page.next;
    }
  }

  #resolveTools(
    requestedTools: readonly string[] | undefined,
    excludeTools: readonly string[] | undefined,
    noTools: boolean | undefined,
    fullCodeMode: boolean,
    piExtensionsEnabled = true,
  ): { tools: ToolRegistration[]; modelTools: ToolRegistration[] | null } {
    if (noTools) return { tools: [], modelTools: [] };
    const excluded = new Set(excludeTools ?? []);
    const baseNames = requestedTools
      ? [...requestedTools]
      : [...DAEMON_CODING_TOOL_NAMES, ...(piExtensionsEnabled ? this.#bridgedCustomTools : [])];
    const enabledNames = new Set(baseNames.filter((name) => !excluded.has(name)));
    if (fullCodeMode && !excluded.has("fabric_exec")) enabledNames.add("fabric_exec");

    const tools: ToolRegistration[] = [];
    for (const name of enabledNames) {
      const tool = this.#toolsByName.get(name);
      if (tool) tools.push(tool);
    }

    if (fullCodeMode) {
      const fabricExec = this.#toolsByName.get("fabric_exec");
      return { tools, modelTools: fabricExec ? [fabricExec] : tools };
    }
    return { tools, modelTools: null };
  }

  #resolveModelRef(model?: string, provider?: string): ModelRef | undefined {
    const parsed = parseModelRef(model, provider);
    if (parsed) return parsed;
    if (model?.trim()) {
      const lower = model.trim().toLowerCase();
      const hit = this.#listModels().find(
        (m) => m.id.toLowerCase() === lower || m.key.toLowerCase() === lower || m.name.toLowerCase() === lower,
      );
      if (hit) return { provider: hit.provider, modelId: hit.id };
    }
    return this.#defaultModel();
  }

  async #resolveConversation(externalId: string): Promise<{ conversation: Conversation; meta: DaemonConversationMeta }> {
    let durableId = this.#externalToDurable.get(externalId);
    if (durableId === undefined) {
      // Allow lookup by numeric durable ID fallback too.
      const numeric = Number(externalId);
      if (Number.isSafeInteger(numeric) && numeric >= 0) {
        const maybe = await this.#harness.conversation(numeric as ConversationId, BACKGROUND_CONTEXT);
        if (maybe) durableId = maybe.id;
      }
    }
    if (durableId === undefined) {
      throw new Error(`Conversation not found on shard ${this.shardId}: ${externalId}`);
    }
    const conversation = await this.#harness.conversation(durableId, BACKGROUND_CONTEXT);
    if (!conversation) {
      throw new Error(`Durable conversation missing on shard ${this.shardId}: ${externalId}`);
    }
    const meta = readFabricMeta(await this.#harness.snapshot(FabricMetaDoc, conversation.id, BACKGROUND_CONTEXT)) ?? {
      externalId,
      kind: "session" as const,
      name: externalId,
      cwd: process.cwd(),
      fullCodeMode: true,
      recursive: false,
      approvalMode: "allow" as const,
      createdAt: Date.now(),
    };
    return { conversation, meta };
  }

  async createConversation(params: DaemonCreateConversationParams): Promise<DaemonConversationSummary> {
    const externalId = params.id?.trim() || randomUUID().replaceAll("-", "");
    const existingDurable = this.#externalToDurable.get(externalId);
    if (existingDurable !== undefined) {
      return this.getConversationSummary(externalId);
    }

    const cwd = path.resolve(params.cwd);
    const kind = params.kind ?? "session";
    const name = params.name?.trim() || (kind === "session" ? path.basename(cwd) || "session" : externalId.slice(0, 12));
    const fullCodeMode = params.fullCodeMode ?? true;
    const piExtensionsEnabled = params.piExtensionsEnabled ?? true;
    const modelRef = this.#resolveModelRef(params.model, params.provider);
    const formattedModel = formatModelRef(modelRef);
    const { tools, modelTools } = this.#resolveTools(
      params.tools,
      params.excludeTools,
      params.noTools,
      fullCodeMode,
      piExtensionsEnabled,
    );
    const now = Date.now();

    const meta: DaemonConversationMeta = {
      externalId,
      kind,
      name,
      cwd,
      ...(params.projectRoot ? { projectRoot: path.resolve(params.projectRoot) } : {}),
      ...(params.meshRoot ? { meshRoot: path.resolve(params.meshRoot) } : {}),
      ...(params.parentId ? { parentId: params.parentId } : {}),
      ...(params.rootId ? { rootId: params.rootId } : {}),
      fullCodeMode,
      recursive: params.recursive === true,
      ...(params.modelMatch ? { modelMatch: params.modelMatch } : {}),
      ...(formattedModel ? { pinnedModel: formattedModel } : {}),
      ...(params.writePolicy ? { writePolicy: params.writePolicy } : {}),
      approvalMode: params.approvalMode ?? "allow",
      piExtensionsEnabled,
      ...(params.scope ? { scope: params.scope } : {}),
      ...(params.lineage ? { lineage: params.lineage } : {}),
      ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
      ...(params.appendSystemPrompt ? { appendSystemPrompt: params.appendSystemPrompt } : {}),
      ...(params.schema ? { schema: params.schema } : {}),
      createdAt: now,
    };

    const thinking = params.thinking && params.thinking !== "off" ? params.thinking : params.thinking;

    const conversation = await this.#harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          ...(modelRef ? { model: modelRef } : {}),
          ...(thinking ? { thinkingLevel: thinking } : {}),
          ...(!piExtensionsEnabled && this.#piBridge
            ? { extensions: { remove: [this.#piBridge.bridgeExtension] } }
            : {}),
          cwd,
          tools,
          modelTools,
          ...(typeof params.maxTurns === "number" && params.maxTurns > 0 ? { maxTurns: params.maxTurns } : {}),
          ...(params.compaction ? { compaction: params.compaction } : {}),
        },
        init: async (tx, id) => {
          const doc = await tx.doc(FabricMetaDoc, id);
          Object.assign(doc, toFabricMetaJson(meta));
          if (params.seedMessages?.length) {
            for (const msg of params.seedMessages) {
              await tx.appendEntry(id, {
                kind: msg.role === "assistant" ? "fabric.seed.assistant" : "fabric.seed.user",
                model: [{ role: msg.role, content: msg.content as any, timestamp: msg.timestamp ?? now } as any],
              });
            }
          }
        },
      },
      BACKGROUND_CONTEXT,
    );

    this.#externalToDurable.set(externalId, conversation.id);
    this.#durableToExternal.set(conversation.id, externalId);

    if (this.#piBridge && piExtensionsEnabled) {
      const resolvedModelObj = modelRef ? this.#models.getModel?.(modelRef.provider, modelRef.modelId) : undefined;
      await this.#piBridge.emitModelSelect(
        conversation.id,
        meta,
        resolvedModelObj,
        undefined,
        "set",
        BACKGROUND_CONTEXT,
      );
      if (thinking) {
        await this.#piBridge.emitThinkingSelect(
          conversation.id,
          meta,
          thinking,
          undefined,
          BACKGROUND_CONTEXT,
        );
      }
    }

    const summary: DaemonConversationSummary = {
      id: externalId,
      shardId: this.shardId,
      durableId: String(conversation.id),
      kind,
      name,
      cwd,
      ...(meta.projectRoot ? { projectRoot: meta.projectRoot } : {}),
      ...(meta.meshRoot ? { meshRoot: meta.meshRoot } : {}),
      ...(meta.parentId ? { parentId: meta.parentId } : {}),
      ...(meta.rootId ? { rootId: meta.rootId } : {}),
      status: "idle",
      ...(formattedModel ? { model: formattedModel } : {}),
      ...(thinking ? { thinking } : {}),
      fullCodeMode,
      turns: 0,
      toolCalls: 0,
      usage: { ...EMPTY_USAGE },
      createdAt: now,
      updatedAt: now,
    };
    this.#publishSummary(summary);
    return summary;
  }

  #publishSummary(summary: DaemonConversationSummary): void {
    this.#lastPublished.set(summary.id, summary);
    this.#bridge.onConversationUpdated(summary);
  }

  async getConversationSummary(externalId: string): Promise<DaemonConversationSummary> {
    const { conversation, meta } = await this.#resolveConversation(externalId);
    const [agent, live, usage] = await Promise.all([
      conversation.agent(BACKGROUND_CONTEXT),
      this.#harness.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT),
      this.#harness.snapshot(UsageDoc, conversation.id, BACKGROUND_CONTEXT),
    ]);
    // An answered run can remain live for afterRun hooks. A queued input,
    // unlike those hooks, still needs an answer.
    let status: DaemonConversationStatus = this.#terminalStatus.get(externalId) ?? "idle";
    if (this.#activeRuns.has(externalId) || (live?.run && !live.run.afterRun)) {
      const sleeping = live?.tools?.some((t) => t.status === "sleeping");
      status = sleeping ? "sleeping" : "running";
    } else if (live?.runFailure) {
      status = live.runFailure.reason === "aborted" ? "stopped" : "failed";
    }
    const formattedAgentModel = formatModelRef(agent.model);
    return {
      id: externalId,
      shardId: this.shardId,
      durableId: String(conversation.id),
      kind: meta.kind,
      name: meta.name,
      cwd: agent.cwd ?? meta.cwd,
      ...(meta.projectRoot ? { projectRoot: meta.projectRoot } : {}),
      ...(meta.meshRoot ? { meshRoot: meta.meshRoot } : {}),
      ...(meta.parentId ? { parentId: meta.parentId } : {}),
      ...(meta.rootId ? { rootId: meta.rootId } : {}),
      status,
      ...(formattedAgentModel ? { model: formattedAgentModel } : {}),
      ...(agent.thinkingLevel ? { thinking: agent.thinkingLevel } : {}),
      fullCodeMode: meta.fullCodeMode,
      turns: live?.run?.turns ?? 0,
      toolCalls: live?.tools?.length ?? 0,
      usage: summarizeUsage(usage),
      ...(live?.runFailure ? { lastError: live.runFailure.detail ?? live.runFailure.reason } : {}),
      createdAt: meta.createdAt,
      updatedAt: Date.now(),
    };
  }

  async submit(params: DaemonSubmitParams): Promise<{ submissionId: number; conversationId: string; handled?: boolean }> {
    const { conversation, meta } = await this.#resolveConversation(params.conversationId);
    let submitContent = params.content;
    if (this.#piBridge && meta.piExtensionsEnabled !== false) {
      const inputDecision = await this.#piBridge.emitInput(
        conversation.id,
        meta,
        params.content,
        BACKGROUND_CONTEXT,
      );
      if (inputDecision.action === "handled") {
        this.#bridge.onSubmissionSettled({
          conversationId: params.conversationId,
          submissionId: 0,
          status: "done",
          text: "",
          usage: { ...EMPTY_USAGE },
        });
        return { submissionId: 0, conversationId: params.conversationId, handled: true };
      }
      if (inputDecision.action === "transform") {
        submitContent = inputDecision.content;
      }
    }
    // Warm QuickJS WASM + 1-deep standby context while the model thinks.
    prewarmFabricDurableKernel();
    const submission = await conversation.submit(
      {
        type: "input",
        content: submitContent as any,
        ...(params.requestId ? { requestId: params.requestId } : {}),
        ...(params.whenBusy ? { whenBusy: params.whenBusy } : {}),
        ...(params.whenIdle ? { whenIdle: params.whenIdle } : {}),
      },
      BACKGROUND_CONTEXT,
    );

    await this.#trackSubmission(params.conversationId, conversation, submission, params.schema ?? meta.schema);
    return { submissionId: Number(submission.id), conversationId: params.conversationId };
  }

  async continueConversation(externalId: string): Promise<{ submissionId: number; conversationId: string }> {
    const { conversation, meta } = await this.#resolveConversation(externalId);
    // Warm QuickJS WASM + 1-deep standby context while the model thinks.
    prewarmFabricDurableKernel();
    const submission = await conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
    await this.#trackSubmission(externalId, conversation, submission, meta.schema);
    return { submissionId: Number(submission.id), conversationId: externalId };
  }

  async #trackSubmission(
    externalId: string,
    conversation: Conversation,
    submission: Submission,
    schema?: Record<string, unknown>,
  ): Promise<void> {
    const runs = this.#activeRuns.get(externalId) ?? new Set<Promise<void>>();
    this.#activeRuns.set(externalId, runs);
    // Release this submission, then publish. A newer one keeps the conversation active.
    const publish = (
      summary: DaemonConversationSummary,
      terminalStatus: DaemonConversationStatus,
      changes: Partial<DaemonConversationSummary>,
    ) => {
      runs.delete(settlement);
      if (!runs.size) {
        this.#activeRuns.delete(externalId);
        this.#terminalStatus.set(externalId, terminalStatus);
      }
      this.#publishSummary({ ...summary, status: runs.size ? summary.status : terminalStatus, ...changes });
    };
    // Publish the active state before acknowledging submit, even for fast answers.
    const started = Promise.resolve()
      .then(() => this.getConversationSummary(externalId))
      .then((summary) => this.#publishSummary(summary))
      .catch(() => {
        const cached = this.#lastPublished.get(externalId);
        if (cached) this.#publishSummary({ ...cached, status: "running", updatedAt: Date.now() });
      });

    const settlement: Promise<void> = started
      .then(() => submission.wait(BACKGROUND_CONTEXT))
      .then(async (settled) => {
        const usageState = await this.#harness.snapshot(UsageDoc, conversation.id, BACKGROUND_CONTEXT);
        const usage = summarizeUsage(usageState);
        let text = "";
        let structured: unknown;
        let error: string | undefined;
        let status: "done" | "unanswered" = settled.status;
        let answerEntryId: number | undefined;

        if (settled.status === "done" && settled.type === "input" && settled.answer !== undefined) {
          answerEntryId = Number(settled.answer);
          const entry = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
          text = extractAnswerText(entry);
          if (schema) {
            const completion: { status: "completed" | "failed" | "stopped"; text: string; value?: unknown; error?: string } = {
              status: "completed",
              text,
            };
            validateAgentResult(completion, schema);
            if (completion.error) {
              error = completion.error;
            } else {
              structured = completion.value;
            }
          }
        } else if (settled.status === "done" && settled.type === "continue" && settled.answer !== undefined) {
          answerEntryId = Number(settled.answer);
          const entry = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
          text = extractAnswerText(entry);
        } else if (settled.status === "unanswered") {
          error = `Run unanswered: ${settled.reason}`;
        }

        const summary = await this.getConversationSummary(externalId);
        const terminalStatus: DaemonConversationStatus =
          error
            ? settled.status === "unanswered" && settled.reason === "aborted"
              ? "stopped"
              : "failed"
            : summary.kind === "session" || summary.kind === "actor"
              ? "idle"
              : "completed";
        publish(summary, terminalStatus, { usage, ...(error ? { lastError: error } : {}) });
        this.#bridge.onSubmissionSettled({
          conversationId: externalId,
          submissionId: Number(submission.id),
          status,
          ...(settled.status === "unanswered" ? { reason: settled.reason } : {}),
          ...(answerEntryId !== undefined ? { answerEntryId } : {}),
          text,
          ...(structured !== undefined ? { structured } : {}),
          ...(error ? { error } : {}),
          usage,
        });
      })
      .catch(async (caught) => {
        const error = caught instanceof Error ? caught.message : String(caught);
        // A closing shard leaves the run resumable, so its stored status stays active.
        const summary = this.#closed
          ? undefined
          : (await this.getConversationSummary(externalId).catch(() => undefined)) ?? this.#lastPublished.get(externalId);
        if (summary && !this.#closed) publish(summary, "failed", { lastError: error });
        else {
          runs.delete(settlement);
          if (!runs.size) this.#activeRuns.delete(externalId);
        }
        this.#bridge.onSubmissionSettled({
          conversationId: externalId,
          submissionId: Number(submission.id),
          status: "unanswered",
          reason: "error",
          error,
        });
      });
    runs.add(settlement);
    await started;
  }

  async abort(externalId: string): Promise<void> {
    const { conversation, meta } = await this.#resolveConversation(externalId);
    const aborted = [...(this.#activeRuns.get(externalId) ?? [])];
    await conversation.abort(BACKGROUND_CONTEXT);
    // Settle the aborted submissions first, so a later wait finds their result.
    await Promise.all(aborted);
    if (this.#piBridge && meta.piExtensionsEnabled !== false) {
      await this.#piBridge.notifyRunAborted(conversation.id, meta, BACKGROUND_CONTEXT).catch(() => undefined);
    }
    const summary = await this.getConversationSummary(externalId);
    this.#publishSummary({
      ...summary,
      status: this.#activeRuns.has(externalId) ? summary.status : "stopped",
    });
  }

  async configure(params: DaemonConfigureParams): Promise<DaemonConversationSummary> {
    const { conversation, meta } = await this.#resolveConversation(params.conversationId);
    const prevAgent = await conversation.agent(BACKGROUND_CONTEXT);
    const prevModelObj = prevAgent.model
      ? this.#models.getModel?.(prevAgent.model.provider, prevAgent.model.modelId)
      : undefined;
    const prevThinking = prevAgent.thinkingLevel;
    const nextFullCode = params.fullCodeMode ?? meta.fullCodeMode;
    const modelRef =
      params.model === null
        ? null
        : params.model !== undefined
          ? this.#resolveModelRef(params.model) ?? null
          : undefined;

    let toolChange: { tools?: ToolRegistration[]; modelTools?: ToolRegistration[] | null } = {};
    if (params.tools !== undefined || params.fullCodeMode !== undefined) {
      const resolved = this.#resolveTools(
        params.tools === null ? undefined : params.tools,
        undefined,
        false,
        nextFullCode,
        meta.piExtensionsEnabled !== false,
      );
      toolChange = { tools: resolved.tools, modelTools: resolved.modelTools };
    }

    await conversation.configure(
      {
        ...(modelRef !== undefined ? { model: modelRef } : {}),
        ...(params.thinking !== undefined ? { thinkingLevel: params.thinking } : {}),
        ...(params.cwd !== undefined ? { cwd: path.resolve(params.cwd) } : {}),
        ...(params.maxTurns !== undefined ? { maxTurns: params.maxTurns } : {}),
        ...(params.compaction !== undefined ? { compaction: params.compaction } : {}),
        ...toolChange,
      },
      BACKGROUND_CONTEXT,
    );

    if (params.name !== undefined || params.cwd !== undefined || params.fullCodeMode !== undefined || modelRef !== undefined) {
      const formattedRef = formatModelRef(modelRef ?? undefined);
      await conversation.commit(async (tx) => {
        const doc = await tx.doc(FabricMetaDoc, conversation.id);
        if (params.name !== undefined) doc.name = params.name;
        if (params.cwd !== undefined) doc.cwd = path.resolve(params.cwd);
        if (params.fullCodeMode !== undefined) doc.fullCodeMode = params.fullCodeMode;
        if (formattedRef) doc.pinnedModel = formattedRef;
      }, BACKGROUND_CONTEXT);
    }

    if (this.#piBridge && meta.piExtensionsEnabled !== false) {
      // Hooks must see the committed metadata, not the pre-configure snapshot.
      const hookMeta: DaemonConversationMeta = {
        ...meta,
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.cwd !== undefined ? { cwd: path.resolve(params.cwd) } : {}),
        ...(params.fullCodeMode !== undefined ? { fullCodeMode: params.fullCodeMode } : {}),
      };
      if (toolChange.tools !== undefined) {
        const nextAgent = await conversation.agent(BACKGROUND_CONTEXT);
        const fabricExecTool = [...nextAgent.tools, ...nextAgent.callable].find((t) => t.name === "fabric_exec");
        this.#piBridge.setConversationTools(conversation.id, {
          callableTools: nextAgent.callable.map((t) => t.name),
          modelTools: nextAgent.tools.map((t) => t.name),
          fullCodeMode: nextFullCode,
          ...(fabricExecTool ? { fabricExecTool } : {}),
        });
      }
      if (modelRef !== undefined) {
        const nextModelObj = modelRef ? this.#models.getModel?.(modelRef.provider, modelRef.modelId) : undefined;
        await this.#piBridge.emitModelSelect(
          conversation.id,
          hookMeta,
          nextModelObj,
          prevModelObj,
          "set",
          BACKGROUND_CONTEXT,
        );
      }
      if (params.thinking !== undefined) {
        await this.#piBridge.emitThinkingSelect(
          conversation.id,
          hookMeta,
          params.thinking ?? "off",
          prevThinking,
          BACKGROUND_CONTEXT,
        );
      }
      if (params.name !== undefined) {
        await this.#piBridge.emitSessionInfoChanged(
          conversation.id,
          hookMeta,
          params.name,
          BACKGROUND_CONTEXT,
        );
      }
    }

    const summary = await this.getConversationSummary(params.conversationId);
    this.#publishSummary(summary);
    return summary;
  }

  async compact(externalId: string, instructions?: string): Promise<{ taskId: number }> {
    const { conversation, meta } = await this.#resolveConversation(externalId);
    const taskId = await conversation.compact(instructions, BACKGROUND_CONTEXT);
    if (this.#piBridge && meta.piExtensionsEnabled !== false) {
      const bridge = this.#piBridge;
      void this.#harness
        .waitForTask(taskId, BACKGROUND_CONTEXT)
        .then((settled) => {
          const outcome = settled.state.outcome;
          const ok = outcome.status === "completed";
          return bridge.emitSessionCompact(
            conversation.id,
            meta,
            ok
              ? { ok: true }
              : {
                  ok: false,
                  error: "error" in outcome && outcome.error ? outcome.error.message : outcome.status,
                },
            BACKGROUND_CONTEXT,
          );
        })
        .catch((err) =>
          bridge
            .emitSessionCompact(
              conversation.id,
              meta,
              { ok: false, error: err instanceof Error ? err.message : String(err) },
              BACKGROUND_CONTEXT,
            )
            .catch(() => undefined),
        );
    }
    return { taskId: Number(taskId) };
  }

  async fork(externalId: string, entryId: number, newId?: string, name?: string): Promise<DaemonConversationSummary> {
    const { conversation, meta } = await this.#resolveConversation(externalId);
    if (this.#piBridge && meta.piExtensionsEnabled !== false) {
      const decision = await this.#piBridge.emitSessionBeforeFork(
        conversation.id,
        meta,
        entryId,
        BACKGROUND_CONTEXT,
      );
      if (decision.cancel) {
        throw new Error("Fork cancelled by extension");
      }
      const treeDecision = await this.#piBridge.emitSessionBeforeTree(
        conversation.id,
        meta,
        entryId,
        BACKGROUND_CONTEXT,
      );
      if (treeDecision.cancel) {
        throw new Error("Tree navigation cancelled by extension");
      }
    }
    const forkedExternalId = newId?.trim() || randomUUID().replaceAll("-", "");
    const now = Date.now();
    const forked = await conversation.fork(
      entryId as EntryId,
      {
        ownership: { kind: "ownerless" },
        init: async (tx, id) => {
          const doc = await tx.doc(FabricMetaDoc, id);
          doc.externalId = forkedExternalId;
          doc.name = name?.trim() || `${meta.name} (fork)`;
          doc.createdAt = now;
        },
      },
      BACKGROUND_CONTEXT,
    );
    this.#externalToDurable.set(forkedExternalId, forked.id);
    this.#durableToExternal.set(forked.id, forkedExternalId);
    if (this.#piBridge && meta.piExtensionsEnabled !== false) {
      await this.#piBridge.emitSessionTree(conversation.id, meta, entryId, BACKGROUND_CONTEXT);
    }
    const summary = await this.getConversationSummary(forkedExternalId);
    this.#publishSummary(summary);
    return summary;
  }

  async entries(params: DaemonEntriesParams): Promise<{ items: unknown[]; next?: unknown }> {
    const { conversation } = await this.#resolveConversation(params.conversationId);
    const query: { maxEntryId?: EntryId; minEntryId?: EntryId; order?: "ascending" | "descending" } = {
      order: params.order ?? "descending",
    };
    if (typeof params.before === "number") query.maxEntryId = (params.before - 1) as EntryId;
    if (typeof params.after === "number") query.minEntryId = (params.after + 1) as EntryId;
    const limit = Math.max(1, Math.min(params.limit ?? 100, 1_000));
    const page = await conversation.entries(query, limit, undefined, BACKGROUND_CONTEXT);
    return { items: [...page.items], ...(page.next !== undefined ? { next: page.next } : {}) };
  }

  async watch(
    subscriptionId: string,
    params: DaemonWatchParams,
    callbacks: DaemonWatchCallbacks,
  ): Promise<void> {
    const { conversation } = await this.#resolveConversation(params.conversationId);
    const watch = await conversation.watch(
      BACKGROUND_CONTEXT,
      params.window
        ? {
            ...(params.window.from !== undefined ? { from: params.window.from as EntryId } : {}),
            ...(params.window.min !== undefined ? { min: params.window.min } : {}),
            ...(params.window.max !== undefined ? { max: params.window.max } : {}),
          }
        : undefined,
    );
    this.#watches.set(subscriptionId, { conversationId: params.conversationId, watch });
    callbacks.onSnapshot(watch.value);
    watch.start(async (call) => {
      if (call.kind === "value") {
        callbacks.onDelta(call.ops as unknown[], call.retired);
      }
    });
    void watch.closed.then((end) => {
      this.#watches.delete(subscriptionId);
      callbacks.onEnd(end.kind, "error" in end ? String(end.error) : undefined);
    });
  }

  async unwatch(subscriptionId: string): Promise<void> {
    const entry = this.#watches.get(subscriptionId);
    if (!entry) return;
    this.#watches.delete(subscriptionId);
    await entry.watch.stop().catch(() => undefined);
  }

  async answerApproval(params: DaemonAnswerApprovalParams): Promise<string> {
    const result = await this.#harness.signal(
      params.taskId as any,
      DaemonApprovalSignal,
      params.key,
      { allow: params.allow, ...(params.reason ? { reason: params.reason } : {}) },
      BACKGROUND_CONTEXT,
    );
    if (this.#piBridge) {
      const resolved = await this.#resolveConversation(params.conversationId).catch(() => undefined);
      if (resolved) {
        await this.#piBridge
          .emitUiPromptLifecycle(resolved.conversation.id, resolved.meta, "end", "confirm", undefined, BACKGROUND_CONTEXT)
          .catch(() => undefined);
      }
    }
    return result;
  }

  async execBash(
    params: DaemonBashExecParams,
    onOutput?: (stream: "stdout" | "stderr", chunk: string) => void,
  ): Promise<{ exitCode: number; output: string }> {
    let effectiveCommand = params.command;
    if (this.#piBridge && params.conversationId) {
      try {
        const { conversation, meta } = await this.#resolveConversation(params.conversationId);
        const decision = await this.#piBridge.emitUserBash(
          conversation.id,
          meta,
          effectiveCommand,
          path.resolve(params.cwd),
          BACKGROUND_CONTEXT,
        );
        if (decision.handled) {
          return { exitCode: decision.exitCode, output: decision.output };
        }
        effectiveCommand = decision.command;
      } catch {
        // Conversation lookup failed or on another shard; run bash directly.
      }
    }
    const env = new NodeExecutionEnv({ cwd: path.resolve(params.cwd) });
    const controller = new AbortController();
    const timer = params.timeoutMs
      ? setTimeout(() => controller.abort(new Error(`Command timed out after ${params.timeoutMs}ms`)), params.timeoutMs)
      : undefined;
    let combined = "";
    try {
      const res = await env.exec(
        process.platform === "win32" ? ["cmd", "/c", effectiveCommand] : ["sh", "-c", effectiveCommand],
        {
          cwd: path.resolve(params.cwd),
          onOutput: (chunk, _ctx, info) => {
            combined += chunk;
            onOutput?.(info.stream === "stderr" ? "stderr" : "stdout", chunk);
          },
        },
        withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
      );
      if (!res.ok) throw res.error;
      return { exitCode: res.value.exitCode, output: combined };
    } finally {
      if (timer) clearTimeout(timer);
      await env.cleanup(BACKGROUND_CONTEXT).catch(() => undefined);
    }
  }

  listModels(refresh = false): Promise<DaemonModelSummary[]> | DaemonModelSummary[] {
    if (!refresh) return this.#listModels();
    return this.#refreshModels().then(() => this.#listModels());
  }

  defaultModelRef(): string | undefined {
    return formatModelRef(this.#defaultModel());
  }

  listCommands(): DaemonCommandInfo[] {
    return this.#piBridge?.listCommands() ?? [];
  }

  async runCommand(
    externalId: string,
    name: string,
    args = "",
  ): Promise<{ handled: boolean; output?: string }> {
    if (!this.#piBridge) return { handled: false };
    const { conversation, meta } = await this.#resolveConversation(externalId);
    if (meta.piExtensionsEnabled === false) return { handled: false };
    return this.#piBridge.runCommand(conversation.id, meta, name, args, BACKGROUND_CONTEXT);
  }

  listShortcuts(): DaemonShortcutInfo[] {
    return this.#piBridge?.listShortcuts() ?? [];
  }

  async runShortcut(
    externalId: string,
    shortcut: string,
  ): Promise<{ handled: boolean; output?: string }> {
    if (!this.#piBridge) return { handled: false };
    const { conversation, meta } = await this.#resolveConversation(externalId);
    if (meta.piExtensionsEnabled === false) return { handled: false };
    return this.#piBridge.runShortcut(conversation.id, meta, shortcut, BACKGROUND_CONTEXT);
  }

  listResources(): DaemonDiscoveredResources {
    return this.#piBridge?.discoveredResources ?? { skillPaths: [], promptPaths: [], themePaths: [] };
  }

  hasMarkdownTransformers(): boolean {
    return this.#piBridge?.hasMarkdownTransformers ?? false;
  }

  async transformMarkdown(params: DaemonTransformMarkdownParams): Promise<string> {
    if (!this.#piBridge || !this.#piBridge.hasMarkdownTransformers) return params.markdown;
    const { conversation, meta } = await this.#resolveConversation(params.conversationId);
    if (meta.piExtensionsEnabled === false) return params.markdown;
    return this.#piBridge.transformMarkdown(
      conversation.id,
      meta,
      params.markdown,
      params.messageType,
      {
        ...(params.messageId !== undefined ? { messageId: params.messageId } : {}),
        ...(params.timestamp !== undefined ? { timestamp: params.timestamp } : {}),
      },
      BACKGROUND_CONTEXT,
    );
  }

  async beforeSwitch(params: DaemonBeforeSwitchParams): Promise<{ cancel: boolean }> {
    if (!this.#piBridge) return { cancel: false };
    const { conversation, meta } = await this.#resolveConversation(params.conversationId);
    if (meta.piExtensionsEnabled === false) return { cancel: false };
    return this.#piBridge.emitSessionBeforeSwitch(
      conversation.id,
      meta,
      params.reason,
      params.targetConversationId,
      BACKGROUND_CONTEXT,
    );
  }

  /**
   * Route a question from a child agent of `externalId` through the
   * conversation's bridged extension context. Returns undefined when the
   * conversation has no Pi extension bridge, so the caller decides headlessly.
   */
  async routeChildQuestion(
    externalId: string,
    request: AgentChildQuestionRequest,
    options: { questionRenderers?: boolean },
  ): Promise<AgentChildQuestionResponse | undefined> {
    if (!this.#piBridge) return undefined;
    const { conversation, meta } = await this.#resolveConversation(externalId);
    if (meta.piExtensionsEnabled === false) return undefined;
    return this.#piBridge.routeChildQuestion(conversation.id, meta, request, options, BACKGROUND_CONTEXT);
  }

  setInteractiveUi(externalId: string, active: boolean): void {
    if (active) this.#interactiveUiConversations.add(externalId);
    else this.#interactiveUiConversations.delete(externalId);
  }

  async syncUiClientState(params: DaemonSyncUiClientStateParams): Promise<void> {
    if (!this.#piBridge) return;
    const resolved = await this.#resolveConversation(params.conversationId).catch(() => undefined);
    if (!resolved) return;
    this.#piBridge.updateClientUiState(resolved.conversation.id, {
      ...(params.editorText !== undefined ? { editorText: params.editorText } : {}),
      ...(params.toolsExpanded !== undefined ? { toolsExpanded: params.toolsExpanded } : {}),
    });
  }

  getExtensionBridgeSummary() {
    return this.#piBridge?.summary;
  }

  status(): DaemonShardStatus {
    const mem = process.memoryUsage();
    return {
      shardId: this.shardId,
      pid: process.pid,
      inProcess: false,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      activeConversations: this.#activeRuns.size,
      totalConversations: this.#externalToDurable.size,
      watchedConversations: this.#watches.size,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#workspaceCache.dispose();
    await Promise.all([...this.#watches.values()].map((w) => w.watch.stop().catch(() => undefined)));
    this.#watches.clear();
    await this.#piBridge?.close().catch(() => undefined);
    try {
      await this.#harness.close(BACKGROUND_CONTEXT);
    } finally {
      await this.#storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
    }
  }
}

export type { JsonValue };
