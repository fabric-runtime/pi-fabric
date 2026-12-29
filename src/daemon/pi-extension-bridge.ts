import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
  Api,
  AssistantMessage,
  ImageContent,
  Message,
  Model,
  Models,
  Provider,
  TextContent,
} from "@earendil-works/pi-ai";
import type {
  Extension as PiExtension,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  ExtensionRuntime,
  ExtensionToolContext,
  ModelRuntime,
  PendingNamespace,
  ToolNamespace,
  ProviderConfig,
  RegisteredCommand,
  RegisteredTool,
  ToolDefinition,
  ToolInfo,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";
import {
  CompactionTask,
  defineDoc,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  section,
  ToolTask,
  wrapSection,
  wrapTool,
  type ConversationId,
  type Extension,
  type JsonObject,
  type PromptSection,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
  type Tx,
  type Wrap,
} from "@earendil-works/pi-durable";
import type { AgentChildQuestionRequest, AgentChildQuestionResponse } from "../agents/types.js";
import { DecisionChangeFeed } from "../decisions/changes.js";
import {
  answerFabricDecisionAnswerRequest,
  answerFabricDecisionRequest,
  answerFabricDecisionsCapability,
} from "../decisions/events.js";
import { routeChildQuestion } from "../decisions/host.js";
import type { DecisionStore } from "../decisions/store.js";
import {
  FABRIC_DECISION_ANSWER_EVENT,
  FABRIC_DECISION_REQUEST_EVENT,
  FABRIC_DECISIONS_CAPABILITY_EVENT,
  FABRIC_DECISIONS_CHANGED_EVENT,
  FABRIC_TOOL_PLACEMENT_EVENT,
  readFabricToolPlacementRequestV1,
  type FabricToolPlacement,
  type FabricToolPlacementMode,
  FABRIC_QUESTION_RENDERER_REGISTER_EVENT,
  type FabricDecisionAnswerRequestV1,
  type FabricDecisionRequestV1,
  type FabricDecisionsCapabilityRequestV1,
} from "../protocol.js";
import { FabricQuestionRenderers, registerQuestionRendererFromEvent } from "../core/action-policy-hooks.js";
import {
  discoverAndClassifyPiExtensions,
  type ClassifiedPiExtension,
} from "./extension-classifier.js";
import {
  FabricMetaDoc,
  readFabricMeta,
  type DaemonConversationMeta,
} from "./policy-extension.js";
import type {
  DaemonDiscoveredResources,
  DaemonMarkdownMessageType,
  DaemonShortcutInfo,
  DaemonUiEffect,
  DaemonUiPromptKind,
  DaemonUiPromptResult,
} from "./protocol.js";

export const PI_EXTENSION_BRIDGE_NAME = "fabric-pi-extension-bridge";
export const PI_PROVIDER_BRIDGE_NAME = "fabric-pi-provider-bridge";

/** Durable per-conversation store for `pi.appendEntry(customType, data)` calls from bridged Pi extensions. */
export const PiExtensionEntriesDoc = defineDoc<JsonObject>({
  kind: "fabric.daemon.pi_ext_entries",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ entries: [] }),
  checkpointWhen: () => true,
});

export interface BridgedCustomEntry {
  type: "custom";
  id: string;
  parentId: string | null;
  timestamp: string;
  customType: string;
  data?: JsonValue;
}

interface BridgedUsageEntry {
  type: "usage";
  id: string;
  parentId: string | null;
  timestamp: string;
  kind: string;
  provider: string;
  model: string;
  usage: JsonValue;
  note?: string;
}

type BridgedSessionEntry = BridgedCustomEntry | BridgedUsageEntry;

export interface PiExtensionFactoryEntry {
  name?: string;
  /** When true, instantiate once per shard (provider-only) instead of per active conversation. */
  providerOnly?: boolean;
  factory: ExtensionFactory;
}

export interface PiExtensionBridgeOptions {
  agentDir: string;
  defaultCwd: string;
  models: Models;
  /** Real Pi SDK ModelRuntime when running with default models (enables registerProvider/registerNativeProvider). */
  modelRuntime?: ModelRuntime;
  /** Built-in coding tools already installed in the shard (used for `wrapTool` overrides like anchor-aware `read`). */
  builtInTools: ReadonlyMap<string, ToolRegistration>;
  /** Enable legacy Pi ExtensionAPI bridging (default true). */
  bridgeEnabled?: boolean;
  /** Auto-discover extensions from `~/.pi/agent/settings.json` + `<cwd>/.pi/` (default true). */
  discoverFromSettings?: boolean;
  /** Explicit Pi extension file paths to bridge alongside discovered extensions. */
  piExtensionPaths?: readonly string[];
  /** Explicit inline Pi ExtensionFactory instances (ideal for embedders and tests). */
  piExtensionFactories?: readonly PiExtensionFactoryEntry[];
  /** Explicit native pi-durable extension file paths to load directly. */
  durableExtensionPaths?: readonly string[];
  /** LRU cap for per-conversation scoped extension closures (default 256). */
  maxCachedConversations?: number;
  /** Route `pi.sendMessage` / `pi.sendUserMessage` into the conversation. */
  onConversationSubmit?: (
    conversationId: ConversationId,
    content: string,
    deliverAs?: "steer" | "followUp",
  ) => Promise<void>;
  /** Route `pi.setModel` / `pi.setThinkingLevel` / `pi.setActiveTools` / `pi.setSessionName` into the conversation. */
  onConfigureConversation?: (
    conversationId: ConversationId,
    patch: { model?: { provider: string; modelId: string }; thinkingLevel?: string; tools?: string[]; name?: string },
  ) => Promise<void>;
  /** Route `ctx.compact(...)` into the conversation. */
  onCompactConversation?: (conversationId: ConversationId, instructions?: string) => Promise<void>;
  /** Returns true when an interactive UI client (e.g. `pi-fabric` TUI) is currently watching this conversation. */
  hasInteractiveUi?: (conversationId: ConversationId) => boolean;
  /** Deliver one-way `ctx.ui.*` state/effect updates to subscribed clients. */
  onUiEffect?: (conversationId: ConversationId, effect: DaemonUiEffect) => void;
  /** Dispatch a blocking `ctx.ui.select/confirm/input/editor` prompt to an attached interactive client. */
  onUiPrompt?: (
    conversationId: ConversationId,
    prompt: {
      kind: DaemonUiPromptKind;
      title: string;
      message?: string;
      options?: string[];
      placeholder?: string;
      prefill?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ) => Promise<DaemonUiPromptResult>;
  /** Read durable policy before any scoped factory or session_start handler runs. */
  getToolAgent?: (conversationId: ConversationId) => Promise<ToolAgent>;
  /** Resolve live context usage for `ctx.getContextUsage()`. */
  getContextUsage?: (
    conversationId: ConversationId,
  ) => Promise<{ tokens: number | null; contextWindow: number; percent: number | null } | undefined>;
  /** Resolve the project DecisionStore for `pi.events` decisions hooks (`pi-fabric:decisions:*`). */
  resolveDecisionStore?: (cwd: string, projectRoot?: string) => DecisionStore | undefined;
  /** Atomic Session commit hook for persisting `PiExtensionEntriesDoc` from hooks and commands. */
  commitTx?: (change: (tx: Tx) => Promise<void> | void, context: Context) => Promise<void>;
  /** Snapshot `PiExtensionEntriesDoc` on cold conversation rehydration (e.g. `emitInput` / `runCommand` after daemon restart). */
  snapshotEntriesDoc?: (conversationId: ConversationId, context: Context) => Promise<Readonly<JsonObject> | undefined>;
}

export interface PiExtensionBridgeSummary {
  durableLoaded: number;
  providerOnlyLoaded: number;
  scopedLoaded: number;
  providersRegistered: string[];
  toolsRegistered: string[];
  toolsOverridden: string[];
  commandsRegistered: string[];
  shortcutsRegistered: string[];
  markdownTransformersRegistered: number;
  discoveredResources: DaemonDiscoveredResources;
  classified: ClassifiedPiExtension[];
  errors: Array<{ path: string; error: string }>;
}

export interface BridgedCommandInfo {
  name: string;
  description?: string;
  source: string;
}

export type BridgedInputResult =
  | { action: "handled" }
  | { action: "continue" }
  | {
      action: "transform";
      content: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
    };

export type BridgedUserBashResult =
  | { handled: true; exitCode: number; output: string }
  | { handled: false; command: string };

interface ToolAgentTool {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
}
interface ToolAgent {
  readonly tools: readonly ToolAgentTool[];
  readonly callable: readonly ToolAgentTool[];
}
export interface ConversationToolPolicy {
  readonly modelTools: readonly string[];
  readonly callableTools: readonly string[];
  readonly fullCodeMode: boolean;
  readonly fabricExecTool?: ToolAgentTool;
}

export interface PiExtensionBridge {
  readonly durableExtensions: readonly Extension[];
  readonly providerBridgeExtension: Extension;
  readonly bridgeExtension: Extension;
  readonly wrappedModels: Models;
  readonly customToolNames: readonly string[];
  readonly overriddenToolNames: readonly string[];
  readonly discoveredResources: DaemonDiscoveredResources;
  readonly hasMarkdownTransformers: boolean;
  readonly summary: PiExtensionBridgeSummary;
  listCommands(): BridgedCommandInfo[];
  runCommand(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    name: string,
    args: string,
    context: Context,
  ): Promise<{ handled: boolean; output?: string }>;
  listShortcuts(): DaemonShortcutInfo[];
  runShortcut(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    shortcut: string,
    context: Context,
  ): Promise<{ handled: boolean; output?: string }>;
  transformMarkdown(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    markdown: string,
    messageType: DaemonMarkdownMessageType,
    extra: { messageId?: string; timestamp?: string } | undefined,
    context: Context,
  ): Promise<string>;
  emitInput(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    content: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>,
    context: Context,
  ): Promise<BridgedInputResult>;
  emitModelSelect(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    model: Model<Api> | undefined,
    previousModel: Model<Api> | undefined,
    source: "set" | "cycle" | "restore",
    context: Context,
  ): Promise<void>;
  emitThinkingSelect(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    thinkingLevel: string,
    previousThinkingLevel: string | undefined,
    context: Context,
  ): Promise<void>;
  emitSessionCompact(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    outcome: { ok: true; summary?: string } | { ok: false; error: string },
    context: Context,
  ): Promise<void>;
  emitSessionBeforeFork(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    entryId: number,
    context: Context,
  ): Promise<{ cancel: boolean }>;
  emitSessionBeforeTree(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    entryId: number,
    context: Context,
  ): Promise<{ cancel: boolean }>;
  emitSessionTree(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    entryId: number,
    context: Context,
  ): Promise<void>;
  emitSessionBeforeSwitch(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    reason: "new" | "resume",
    targetConversationId: string | undefined,
    context: Context,
  ): Promise<{ cancel: boolean }>;
  emitSessionInfoChanged(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    name: string | undefined,
    context: Context,
  ): Promise<void>;
  emitUiPromptLifecycle(
    conversationId: ConversationId,
    meta: DaemonConversationMeta | undefined,
    phase: "start" | "end",
    kind: string,
    title: string | undefined,
    context: Context,
  ): Promise<void>;
  updateClientUiState(
    conversationId: ConversationId,
    patch: { editorText?: string; toolsExpanded?: boolean },
  ): void;
  setConversationTools(conversationId: ConversationId, policy: ConversationToolPolicy): void;
  emitUserBash(
    conversationId: ConversationId | undefined,
    meta: DaemonConversationMeta | undefined,
    command: string,
    cwd: string,
    context: Context,
  ): Promise<BridgedUserBashResult>;
  notifyRunAborted(conversationId: ConversationId, meta: DaemonConversationMeta, context: Context): Promise<void>;
  /**
   * Answer a question from a child agent of this conversation. With an
   * interactive client attached it goes through the bridged extension context
   * and, when `questionRenderers` is true, the conversation's registered
   * question renderers; otherwise it becomes a project decision.
   */
  routeChildQuestion(
    conversationId: ConversationId,
    meta: DaemonConversationMeta,
    request: AgentChildQuestionRequest,
    routeOptions: { questionRenderers?: boolean },
    context: Context,
  ): Promise<AgentChildQuestionResponse>;
  evictConversation(conversationId: ConversationId): Promise<void>;
  close(): Promise<void>;
}

type HandlerFn = (...args: unknown[]) => unknown;

interface MiniEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
  clear(): void;
  listenerCount(channel: string): number;
}

function createMiniEventBus(onSubscribe?: (channel: string) => void): MiniEventBus {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    emit(channel: string, data: unknown): void {
      const set = listeners.get(channel);
      if (!set) return;
      for (const fn of [...set]) {
        try {
          fn(data);
        } catch {
          // Match Pi EventBus resilience: failing listener never breaks siblings.
        }
      }
    },
    on(channel: string, handler: (data: unknown) => void): () => void {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(handler);
      onSubscribe?.(channel);
      return () => {
        set?.delete(handler);
        if (set && set.size === 0) listeners.delete(channel);
      };
    },
    clear(): void {
      listeners.clear();
    },
    listenerCount(channel: string): number {
      return listeners.get(channel)?.size ?? 0;
    },
  };
}

// Pi shares declarations across extensions, but never across conversation runtimes.
type PendingNamespaces = Map<string, PendingNamespace>;
const namespacesByApi = new WeakMap<ExtensionAPI, PendingNamespaces>();

interface LoadedPiFactory {
  id: string;
  sourcePath: string;
  providerOnly: boolean;
  factory: ExtensionFactory;
}

interface ScopedShortcutRegistration {
  shortcut: string;
  description?: string;
  handler: (ctx: ExtensionContext) => Promise<void> | void;
}

interface ScopedMarkdownTransformer {
  transformer: (markdown: string, context: Record<string, unknown>) => string;
  messageTypes: ReadonlySet<string>;
}

interface ScopedExtensionInstance {
  sourcePath: string;
  handlers: Map<string, HandlerFn[]>;
  tools: Map<string, RegisteredTool>;
  commands: Map<string, RegisteredCommand>;
  shortcuts: Map<string, ScopedShortcutRegistration>;
  markdownTransformers: ScopedMarkdownTransformer[];
}

interface ConversationBridgeState {
  conversationId: ConversationId;
  externalId?: string;
  cwd: string;
  projectRoot?: string;
  sessionName?: string | undefined;
  toolPolicy?: ConversationToolPolicy;
  fabricExecTool?: ToolAgentTool;
  sessionManager: ExtensionContext["sessionManager"];
  eventBus: MiniEventBus;
  instances: ScopedExtensionInstance[];
  entries: BridgedSessionEntry[];
  dirtyEntries: boolean;
  lastSystemPromptOverride?: string;
  pendingUserMessages: string[];
  runActive: boolean;
  turnIndex: number;
  currentModel?: Model<Api>;
  currentThinking: string;
  editorText: string;
  toolsExpanded: boolean;
  lastContextUsage?: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  idleWaiters: Set<() => void>;
  lastAccessedAt: number;
  abortController: AbortController;
  decisionFeed?: DecisionChangeFeed;
  decisionFeedStop?: () => void;
  /** Renderers this conversation's extensions registered over `pi-fabric:question-renderer:register:v1`. */
  questionRenderers: FabricQuestionRenderers;
  sessionStartEmitted: boolean;
}

function safeJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

function normalizeToolContent(content: unknown): Array<TextContent | ImageContent> {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: Array<TextContent | ImageContent> = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      out.push({ type: "text", text: rec.text });
    } else if (rec.type === "image" && typeof rec.data === "string" && typeof rec.mimeType === "string") {
      out.push({ type: "image", data: rec.data, mimeType: rec.mimeType });
    }
  }
  return out;
}

function readEntriesFromDoc(raw: Readonly<JsonObject> | undefined): BridgedSessionEntry[] {
  const arr = (raw as { entries?: unknown } | undefined)?.entries;
  if (!Array.isArray(arr)) return [];
  return arr.filter(
    (item): item is BridgedSessionEntry => {
      if (typeof item !== "object" || item === null) return false;
      const entry = item as Record<string, unknown>;
      if (entry.type === "custom") return typeof entry.customType === "string";
      if (entry.type === "usage") {
        return typeof entry.kind === "string" && typeof entry.provider === "string" && typeof entry.model === "string";
      }
      return false;
    },
  );
}

/** Convert a Pi `ProviderConfig` into a lightweight `pi-ai` `Provider` when running against bare `createModels()`. */
function buildFallbackPiAiProvider(name: string, config: ProviderConfig): Provider | undefined {
  const rawModels = Array.isArray(config.models) ? config.models : [];
  if (rawModels.length === 0 && typeof config.streamSimple !== "function") return undefined;
  const api = (config.api ?? "openai-completions") as Api;
  const baseUrl = config.baseUrl ?? "";
  const modelsList: Model<Api>[] = rawModels.map((m) => {
    const rec = m as unknown as Record<string, unknown>;
    return {
      id: m.id,
      name: m.name ?? m.id,
      api: (m.api ?? api) as Api,
      provider: name,
      baseUrl,
      reasoning: Boolean(rec.reasoning),
      input: (Array.isArray(m.input) ? [...m.input] : ["text"]) as ("text" | "image")[],
      cost: (rec.cost as Model<Api>["cost"]) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: typeof rec.contextWindow === "number" ? rec.contextWindow : 128_000,
      maxTokens: typeof rec.maxTokens === "number" ? rec.maxTokens : 16_384,
      ...(config.headers || m.headers ? { headers: { ...(config.headers ?? {}), ...(m.headers ?? {}) } } : {}),
      ...(rec.compat ? { compat: rec.compat } : {}),
      ...(typeof rec.rank === "number" ? { rank: rec.rank } : {}),
      ...(typeof rec.label === "string" ? { label: rec.label } : {}),
      ...(rec.samplingParams ? { samplingParams: rec.samplingParams } : {}),
      ...(rec.samplingParamsByThinkingLevel ? { samplingParamsByThinkingLevel: rec.samplingParamsByThinkingLevel } : {}),
      ...(rec.thinkingLevelMap ? { thinkingLevelMap: rec.thinkingLevelMap } : {}),
      ...(rec.promptCache ? { promptCache: rec.promptCache } : {}),
      ...(rec.inputLimits ? { inputLimits: rec.inputLimits } : {}),
    } as Model<Api>;
  });
  const streamSimple = config.streamSimple;
  const invokeStream = (model: Model<Api>, context: unknown, options?: Record<string, unknown>) => {
    if (!streamSimple) throw new Error(`Bridged provider ${name} does not provide streamSimple`);
    return streamSimple(model, context as never, options as never);
  };
  return {
    id: name,
    name,
    ...(baseUrl ? { baseUrl } : {}),
    ...(config.headers ? { headers: config.headers } : {}),
    auth: {
      apiKey: {
        resolve: async () => config.apiKey ?? "bridged-provider-key",
      },
    },
    getModels: () => modelsList,
    stream: invokeStream,
    streamSimple: invokeStream,
  } as unknown as Provider;
}

/**
 * Load a native `pi-durable` extension module (`pi.durableExtensions` entry).
 * Accepts default export, `extension`, `durableExtension`, or a zero-arg factory.
 */
async function loadNativeDurableExtensions(
  filePath: string,
): Promise<Extension[]> {
  const mod = (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
  const candidates = [mod.default, mod.extension, mod.durableExtension, mod.createDurableExtension];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = typeof candidate === "function" ? await (candidate as () => unknown)() : candidate;
    if (Array.isArray(resolved)) {
      return resolved.filter((x): x is Extension => Boolean(x && typeof x === "object" && "name" in x));
    }
    if (resolved && typeof resolved === "object" && "name" in resolved) {
      return [resolved as Extension];
    }
  }
  throw new Error(`Module does not export a pi-durable Extension: ${filePath}`);
}

/**
 * Load a Pi `ExtensionAPI` module ONCE per shard and return its `ExtensionFactory`
 * function (cached in memory so per-conversation instantiation costs ~0.02 ms).
 */
async function loadPiFactoryFromFile(
  filePath: string,
  cwd: string,
): Promise<ExtensionFactory> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    try {
      const mod = (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
      const fn = mod.default ?? mod.extension;
      if (typeof fn === "function") return fn as ExtensionFactory;
    } catch {
      // Fall through to Pi SDK's jiti loader (handles virtual host imports).
    }
  }
  // Use Pi SDK's own extension loader (jiti + virtual host modules) for `.ts`
  // files and extensions importing virtual host packages.
  const loaderUrl = new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href;
  const loader = (await import(loaderUrl)) as {
    loadExtensionsCached?: (
      paths: string[],
      cwd: string,
      eventBus?: unknown,
      runtime?: ExtensionRuntime,
    ) => Promise<{ extensions: PiExtension[]; errors: Array<{ path: string; error: string }>; runtime: ExtensionRuntime }>;
    loadExtensions: (
      paths: string[],
      cwd: string,
      eventBus?: unknown,
      runtime?: ExtensionRuntime,
    ) => Promise<{ extensions: PiExtension[]; errors: Array<{ path: string; error: string }>; runtime: ExtensionRuntime }>;
  };
  const sdk = await import("@earendil-works/pi-coding-agent");
  const loadFn = loader.loadExtensionsCached ?? loader.loadExtensions;
  // Probe once to populate Pi loader's factory cache and verify loadability.
  const probeRuntime = sdk.createExtensionRuntime();
  const probeBus = sdk.createEventBus();
  const probe = await loadFn([filePath], cwd, probeBus, probeRuntime);
  if (probe.errors.length > 0) {
    throw new Error(probe.errors.map((e) => e.error).join("; "));
  }
  if (probe.extensions.length === 0) {
    throw new Error(`Extension did not register a factory: ${filePath}`);
  }
  // Return a lightweight adapter factory that replays `loadExtensionsCached`
  // (hitting Pi's cached factory function with zero re-transpilation) into the
  // caller's scoped ExtensionAPI!
  return (async (pi: ExtensionAPI) => {
    const rt = sdk.createExtensionRuntime();
    const pending = namespacesByApi.get(pi);
    if (pending) rt.pendingNamespaces = pending;
    const bus = {
      emit: (ch: string, d: unknown) => pi.events.emit(ch, d),
      on: (ch: string, h: (d: unknown) => void) => pi.events.on(ch, h),
    };
    const res = await loadFn([filePath], cwd, bus, rt);
    if (res.errors.length > 0) {
      throw new Error(res.errors.map((e) => e.error).join("; "));
    }
    // Keep registrations made after the loader returns visible to the scoped instance.
    rt.refreshTools = () => {
      for (const loaded of res.extensions) {
        for (const tool of loaded.tools.values()) pi.registerTool(tool.definition);
      }
    };
    for (const reg of rt.pendingProviderRegistrations) {
      pi.registerProvider(reg.name, reg.config);
    }
    for (const reg of rt.pendingNativeProviderRegistrations) {
      pi.registerProvider(reg.provider);
    }
    for (const reg of rt.pendingVirtualModelRegistrations) {
      (pi as unknown as { registerVirtualModel?: (def: unknown) => void }).registerVirtualModel?.(reg.definition);
    }
    for (const loaded of res.extensions) {
      for (const [event, fns] of loaded.handlers) {
        for (const fn of fns) {
          (pi.on as (ev: string, h: HandlerFn) => void)(event, fn);
        }
      }
      for (const [, registeredTool] of loaded.tools) {
        pi.registerTool(registeredTool.definition);
      }
      for (const [cmdName, cmd] of loaded.commands) {
        pi.registerCommand(cmdName, {
          ...(cmd.description !== undefined ? { description: cmd.description } : {}),
          handler: cmd.handler,
          ...(cmd.getArgumentCompletions !== undefined ? { getArgumentCompletions: cmd.getArgumentCompletions } : {}),
        });
      }
      if (loaded.shortcuts) {
        for (const [key, sc] of loaded.shortcuts) {
          pi.registerShortcut(key, {
            ...(sc.description !== undefined ? { description: sc.description } : {}),
            handler: sc.handler,
          });
        }
      }
      if (loaded.markdownTransformer) {
        pi.registerMarkdownTransformer(loaded.markdownTransformer.transformer, {
          messageTypes: [...loaded.markdownTransformer.messageTypes],
        });
      }
      if (loaded.flags) {
        for (const [flagName, flag] of loaded.flags) {
          pi.registerFlag(flagName, {
            ...(flag.description !== undefined ? { description: flag.description } : {}),
            type: flag.type,
            ...(flag.default !== undefined ? { default: flag.default } : {}),
          } as never);
        }
      }
    }
  }) as ExtensionFactory;
}

/**
 * Create a scoped Pi `ExtensionAPI` collector for one factory invocation
 * (either the shard-level probe/provider instance or a per-conversation
 * isolated closure).
 */
function createScopedExtensionApi(params: {
  sourcePath: string;
  eventBus: MiniEventBus;
  onRegisterProvider: (providerOrName: string | Provider, config?: ProviderConfig) => void;
  onUnregisterProvider: (name: string) => void;
  onRegisterVirtualModel?: (definition: unknown) => void;
  onUnregisterVirtualModel?: (provider: string, id: string) => void;
  onAppendEntry: (customType: string, data?: unknown) => void;
  onAppendUsage?: (record: UsageRecord) => void;
  onSendMessage: (content: string, deliverAs?: "steer" | "followUp") => void;
  onSetActiveTools?: (tools: string[]) => void;
  onSetModel?: (model: Model<Api>) => Promise<boolean>;
  onGetThinkingLevel?: () => string;
  onSetThinkingLevel?: (level: string) => void;
  onSetSessionName?: (name: string) => void;
  onGetSessionName?: () => string | undefined;
  pending: PendingNamespaces;
  getAllToolNames: () => string[];
  getAllToolInfos?: () => ToolInfo[];
}): { api: ExtensionAPI; instance: ScopedExtensionInstance } {
  const handlers = new Map<string, HandlerFn[]>();
  const tools = new Map<string, RegisteredTool>();
  const commands = new Map<string, RegisteredCommand>();
  const shortcuts = new Map<string, ScopedShortcutRegistration>();
  const markdownTransformers: ScopedMarkdownTransformer[] = [];
  const flags = new Map<string, boolean | string | undefined>();
  let localSessionName: string | undefined;

  const instance: ScopedExtensionInstance = {
    sourcePath: params.sourcePath,
    handlers,
    tools,
    commands,
    shortcuts,
    markdownTransformers,
  };

  const api = {
    on(event: string, handler: HandlerFn): () => void {
      let list = handlers.get(event);
      if (!list) {
        list = [];
        handlers.set(event, list);
      }
      list.push(handler);
      return () => {
        const idx = list?.indexOf(handler) ?? -1;
        if (idx >= 0) list!.splice(idx, 1);
      };
    },
    registerPendingNamespace(namespace: ToolNamespace, ready: Promise<unknown>): void {
      const name = namespace.name;
      const entry = { namespace, ready: ready.then(() => undefined) };
      params.pending.set(name, entry);
      const settle = () => {
        // A reconnect may have replaced this declaration before it settled.
        if (params.pending.get(name) === entry) params.pending.delete(name);
      };
      void entry.ready.then(settle, settle);
    },
    getPendingNamespaces: () => Array.from(params.pending.values()),
    registerTool(tool: ToolDefinition): void {
      tools.set(tool.name, {
        definition: tool,
        extensionPath: params.sourcePath,
      } as unknown as RegisteredTool);
    },
    registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
      commands.set(name, {
        name,
        description: options.description,
        handler: options.handler,
        getArgumentCompletions: options.getArgumentCompletions,
        sourceInfo: { path: params.sourcePath, source: "local", scope: "user", origin: "top-level" },
      } as unknown as RegisteredCommand);
    },
    registerShortcut(
      shortcut: string,
      options: { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void },
    ): void {
      if (typeof shortcut !== "string" || !shortcut.trim() || typeof options?.handler !== "function") return;
      const key = shortcut.trim().toLowerCase();
      shortcuts.set(key, {
        shortcut: shortcut.trim(),
        ...(options.description !== undefined ? { description: options.description } : {}),
        handler: options.handler,
      });
    },
    registerFlag(name: string, options: { default?: boolean | string }): void {
      if (!flags.has(name)) flags.set(name, options.default);
    },
    getFlag(name: string): boolean | string | undefined {
      return flags.get(name);
    },
    registerMessageRenderer(): void {},
    registerMarkdownTransformer(
      transformer: (markdown: string, context: Record<string, unknown>) => string,
      options?: { messageTypes?: readonly string[] },
    ): void {
      if (typeof transformer !== "function") return;
      const types =
        options?.messageTypes && options.messageTypes.length > 0
          ? new Set(options.messageTypes)
          : new Set(["user", "assistant", "assistant-thinking"]);
      markdownTransformers.push({ transformer, messageTypes: types });
    },
    registerEntryRenderer(): void {},
    registerToolRenderer(): void {},
    sendMessage(
      message: { content?: unknown },
      options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
    ): void {
      const text =
        typeof message.content === "string"
          ? message.content
          : Array.isArray(message.content)
            ? message.content
                .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
                .map((b) => b.text)
                .join("\n")
            : "";
      if (text) {
        params.onSendMessage(text, options?.deliverAs === "steer" ? "steer" : "followUp");
      }
    },
    sendUserMessage(
      content: string | Array<TextContent | ImageContent>,
      options?: { deliverAs?: "steer" | "followUp" },
    ): void {
      const text =
        typeof content === "string"
          ? content
          : content
              .filter((b): b is TextContent => b.type === "text")
              .map((b) => b.text)
              .join("\n");
      if (text) params.onSendMessage(text, options?.deliverAs);
    },
    appendEntry(customType: string, data?: unknown): void {
      params.onAppendEntry(customType, data);
    },
    appendUsage(record: UsageRecord): void {
      params.onAppendUsage?.(record);
    },
    setSessionName(name: string): void {
      localSessionName = name;
      params.onSetSessionName?.(name);
    },
    getSessionName(): string | undefined {
      return params.onGetSessionName ? params.onGetSessionName() : localSessionName;
    },
    setLabel(): void {},
    exec: async (command: string, args: string[]) => {
      const { spawn } = await import("node:child_process");
      return new Promise((resolve) => {
        const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => {
          stdout += String(c);
        });
        child.stderr.on("data", (c) => {
          stderr += String(c);
        });
        child.on("close", (code) => resolve({ stdout, stderr, code: code ?? 0, killed: false }));
        child.on("error", (err) => resolve({ stdout, stderr: err.message, code: 1, killed: false }));
      });
    },
    getActiveTools: () => params.getAllToolNames(),
    getAllTools: () =>
      params.getAllToolInfos
        ? params.getAllToolInfos()
        : params.getAllToolNames().map((name) => ({ name, description: "" })),
    setActiveTools(toolNames: string[]): void {
      params.onSetActiveTools?.(toolNames);
    },
    getCommands: () => [...commands.values()],
    setModel: async (model: Model<Api>) => (params.onSetModel ? params.onSetModel(model) : false),
    getThinkingLevel: () => params.onGetThinkingLevel?.() ?? "off",
    setThinkingLevel(level: string): void {
      params.onSetThinkingLevel?.(level);
    },
    registerProvider(providerOrName: string | Provider, config?: ProviderConfig): void {
      params.onRegisterProvider(providerOrName, config);
    },
    unregisterProvider(name: string): void {
      params.onUnregisterProvider(name);
    },
    registerVirtualModel(definition: unknown): void {
      params.onRegisterVirtualModel?.(definition);
    },
    unregisterVirtualModel(provider: string, id: string): void {
      params.onUnregisterVirtualModel?.(provider, id);
    },
    events: params.eventBus,
  } as unknown as ExtensionAPI;

  namespacesByApi.set(api, params.pending);
  return { api, instance };
}

/**
 * Create the per-shard Automatic Pi-Extension → `pi-durable` Bridge:
 * - Loads native `pi.durableExtensions` packages directly.
 * - Loads Pi `ExtensionAPI` providers ONCE per shard into shared `ModelRuntime`
 *   and bridges `before_provider_request` / `before_provider_headers` / `after_provider_response`.
 * - Bridges runtime hooks, custom tools, built-in tool overrides (e.g. anchor-aware `read`),
 *   `appendEntry`, slash commands, and `pi.events` (`pi-fabric:decisions:*`) with
 *   per-conversation closure isolation and automatic idle eviction.
 */
export async function createPiExtensionBridge(
  options: PiExtensionBridgeOptions,
): Promise<PiExtensionBridge> {
  const bridgeEnabled = options.bridgeEnabled ?? true;
  const discoverFromSettings = options.discoverFromSettings ?? true;
  const maxCached = Math.max(8, options.maxCachedConversations ?? 256);

  const errors: Array<{ path: string; error: string }> = [];
  const providersRegistered = new Set<string>();
  const durableExtensions: Extension[] = [];
  const classified: ClassifiedPiExtension[] = [];

  const durablePaths = new Set<string>(options.durableExtensionPaths ?? []);
  const providerOnlyFilePaths = new Set<string>();
  const scopedFilePaths = new Set<string>();

  if (discoverFromSettings) {
    const discovery = discoverAndClassifyPiExtensions(options.defaultCwd, options.agentDir, {
      bridgeEnabled,
      isInteractive: false,
    });
    classified.push(...discovery.extensions);
    for (const p of discovery.durableExtensionPaths) durablePaths.add(p);
    if (bridgeEnabled) {
      for (const p of discovery.providerOnlyPaths) providerOnlyFilePaths.add(p);
      for (const p of discovery.scopedBridgePaths) scopedFilePaths.add(p);
    }
  }

  for (const explicitPath of options.piExtensionPaths ?? []) {
    if (!explicitPath.trim()) continue;
    const resolved = path.isAbsolute(explicitPath)
      ? explicitPath
      : path.resolve(options.defaultCwd, explicitPath);
    scopedFilePaths.add(resolved);
  }

  // 1. Load native `pi-durable` extensions directly (zero shim).
  for (const filePath of durablePaths) {
    try {
      const loaded = await loadNativeDurableExtensions(filePath);
      durableExtensions.push(...loaded);
    } catch (err) {
      errors.push({ path: filePath, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // 2. Load Pi ExtensionAPI factories ONCE per shard.
  const loadedFactories: LoadedPiFactory[] = [];
  if (bridgeEnabled) {
    for (const entry of options.piExtensionFactories ?? []) {
      loadedFactories.push({
        id: entry.name ?? `<inline-${loadedFactories.length + 1}>`,
        sourcePath: entry.name ?? `<inline-${loadedFactories.length + 1}>`,
        providerOnly: entry.providerOnly === true,
        factory: entry.factory,
      });
    }
    for (const filePath of providerOnlyFilePaths) {
      try {
        const factory = await loadPiFactoryFromFile(filePath, options.defaultCwd);
        loadedFactories.push({ id: filePath, sourcePath: filePath, providerOnly: true, factory });
      } catch (err) {
        errors.push({ path: filePath, error: err instanceof Error ? err.message : String(err) });
      }
    }
    for (const filePath of scopedFilePaths) {
      if (providerOnlyFilePaths.has(filePath)) continue;
      try {
        const factory = await loadPiFactoryFromFile(filePath, options.defaultCwd);
        loadedFactories.push({ id: filePath, sourcePath: filePath, providerOnly: false, factory });
      } catch (err) {
        errors.push({ path: filePath, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  // Helper to apply provider registrations to ModelRuntime or bare pi-ai Models.
  const registerProviderIntoModels = (providerOrName: string | Provider, config?: ProviderConfig): void => {
    if (typeof providerOrName === "string") {
      if (!config) return;
      providersRegistered.add(providerOrName);
      if (options.modelRuntime) {
        options.modelRuntime.registerProvider(providerOrName, config);
      } else {
        const fallback = buildFallbackPiAiProvider(providerOrName, config);
        const target = options.models as Models & { setProvider?: (p: Provider) => void };
        if (fallback && typeof target.setProvider === "function") {
          target.setProvider(fallback);
        }
      }
    } else if (providerOrName && typeof providerOrName === "object" && "id" in providerOrName) {
      providersRegistered.add(providerOrName.id);
      if (options.modelRuntime) {
        options.modelRuntime.registerNativeProvider(providerOrName);
      } else {
        const target = options.models as Models & { setProvider?: (p: Provider) => void };
        if (typeof target.setProvider === "function") {
          target.setProvider(providerOrName);
        }
      }
    }
  };

  const unregisterProviderFromModels = (name: string): void => {
    providersRegistered.delete(name);
    if (options.modelRuntime) {
      options.modelRuntime.unregisterProvider(name);
    }
  };

  const registerVirtualModelIntoModels = (definition: unknown): void => {
    if (!definition || typeof definition !== "object") return;
    if (options.modelRuntime && typeof options.modelRuntime.registerVirtualModel === "function") {
      try {
        options.modelRuntime.registerVirtualModel(definition as never);
        const provider = (definition as { provider?: unknown }).provider;
        if (typeof provider === "string") providersRegistered.add(provider);
      } catch {
        // Non-fatal virtual model conflict.
      }
    }
  };

  const unregisterVirtualModelFromModels = (provider: string, id: string): void => {
    if (options.modelRuntime && typeof options.modelRuntime.unregisterVirtualModel === "function") {
      options.modelRuntime.unregisterVirtualModel(provider, id);
    }
  };

  // 3. Probe each factory ONCE at shard boot to discover:
  //    - providers (registered immediately onto shared ModelRuntime!)
  //    - provider-only shard instances (kept shared once per shard, 0 bytes/conv!)
  //    - custom tools + built-in tool overrides (registered onto pi-durable Registry!)
  //    - slash commands!
  const providerShardInstances: ScopedExtensionInstance[] = [];
  const scopedFactories: LoadedPiFactory[] = [];
  const discoveredTools = new Map<string, RegisteredTool>();
  const discoveredCommands = new Map<string, BridgedCommandInfo>();
  const discoveredShortcuts = new Map<string, DaemonShortcutInfo>();
  const probeInstances: ScopedExtensionInstance[] = [];
  let markdownTransformersRegistered = 0;
  let hasToolExecutionUpdateHandlers = false;
  const probePending: PendingNamespaces = new Map();
  const probeBuses: MiniEventBus[] = [];
  const collectToolInfos = (): ToolInfo[] => {
    const out: ToolInfo[] = [];
    const seen = new Set<string>();
    for (const [toolName, registered] of discoveredTools) {
      seen.add(toolName);
      const def = registered.definition;
      out.push({
        name: toolName,
        description: def.description ?? "",
        parameters: def.parameters,
        ...(def.outputSchema !== undefined ? { outputSchema: def.outputSchema } : {}),
        ...(def.promptGuidelines !== undefined ? { promptGuidelines: def.promptGuidelines } : {}),
        ...(def.reachesTools !== undefined ? { reachesTools: def.reachesTools } : {}),
        exposure: def.exposure ?? "direct",
        ...(def.namespace !== undefined ? { namespace: def.namespace } : {}),
        ...(def.annotations !== undefined ? { annotations: def.annotations } : {}),
        sourceInfo: registered.sourceInfo ?? {
          path: (registered as unknown as { extensionPath?: string }).extensionPath ?? "",
          source: "local",
          scope: "user",
          origin: "top-level",
        },
      } as ToolInfo);
    }
    for (const [toolName, builtIn] of options.builtInTools) {
      if (seen.has(toolName)) continue;
      out.push({
        name: toolName,
        description: builtIn.description ?? "",
        parameters: builtIn.parameters,
        ...(builtIn.structuredOutputSchema !== undefined ? { outputSchema: builtIn.structuredOutputSchema } : {}),
        exposure: "direct",
        ...(builtIn.namespace !== undefined ? { namespace: builtIn.namespace } : {}),
        sourceInfo: { path: "", source: "builtin", scope: "user", origin: "top-level" },
      } as ToolInfo);
    }
    return out;
  };

  for (const item of loadedFactories) {
    let subscribedAnyEvent = false;
    const probeBus = createMiniEventBus(() => {
      subscribedAnyEvent = true;
    });
    // Registration-only extensions may emit at factory time without subscribing.
    const emit = probeBus.emit;
    probeBus.emit = (channel, data) => {
      if (channel === FABRIC_QUESTION_RENDERER_REGISTER_EVENT) subscribedAnyEvent = true;
      emit(channel, data);
    };
    probeBuses.push(probeBus);
    const { api, instance } = createScopedExtensionApi({
      sourcePath: item.sourcePath,
      eventBus: probeBus,
      pending: probePending,
      onRegisterProvider: registerProviderIntoModels,
      onUnregisterProvider: unregisterProviderFromModels,
      onRegisterVirtualModel: registerVirtualModelIntoModels,
      onUnregisterVirtualModel: unregisterVirtualModelFromModels,
      onAppendEntry: () => {},
      onSendMessage: () => {},
      getAllToolNames: () => [...options.builtInTools.keys(), ...discoveredTools.keys()],
      getAllToolInfos: collectToolInfos,
    });
    try {
      await item.factory(api);
    } catch (err) {
      errors.push({ path: item.sourcePath, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    probeInstances.push(instance);

    const hasPerConvEvents = [
      "session_start",
      "tool_call",
      "tool_result",
      "context",
      "context_with_system",
      "before_agent_start",
      "agent_before_settle",
      "session_before_compact",
      "session_compact",
      "session_compact_failed",
      "session_before_fork",
      "session_before_tree",
      "session_tree",
      "session_before_switch",
      "session_info_changed",
      "ui_prompt_start",
      "ui_prompt_end",
      "resources_discover",
      "input",
      "user_bash",
      "model_select",
      "thinking_level_select",
      "agent_start",
      "agent_end",
      "agent_settled",
      "turn_start",
      "turn_end",
      "message_start",
      "message_update",
      "message_end",
      "tool_execution_start",
      "tool_execution_update",
      "tool_execution_end",
    ].some((ev) => (instance.handlers.get(ev)?.length ?? 0) > 0);
    if ((instance.handlers.get("tool_execution_update")?.length ?? 0) > 0) {
      hasToolExecutionUpdateHandlers = true;
    }
    const hasToolsOrCommands =
      instance.tools.size > 0 ||
      instance.commands.size > 0 ||
      instance.shortcuts.size > 0 ||
      instance.markdownTransformers.length > 0;
    const hasEventBusListeners = subscribedAnyEvent;

    // Keep provider-request/header/response handlers on the shard instance even if
    // the extension ALSO gets instantiated per conversation for tools/hooks.
    if (
      item.providerOnly ||
      (!hasPerConvEvents && !hasToolsOrCommands && !hasEventBusListeners) ||
      (instance.handlers.get("before_provider_headers")?.length ?? 0) > 0 ||
      (instance.handlers.get("before_provider_request")?.length ?? 0) > 0 ||
      (instance.handlers.get("after_provider_response")?.length ?? 0) > 0 ||
      (instance.handlers.get("provider_stream_event")?.length ?? 0) > 0
    ) {
      providerShardInstances.push(instance);
    }

    if (!item.providerOnly && (hasPerConvEvents || hasToolsOrCommands || hasEventBusListeners)) {
      scopedFactories.push(item);
    }

    for (const [toolName, tool] of instance.tools) {
      discoveredTools.set(toolName, tool);
    }
    for (const [cmdName, cmd] of instance.commands) {
      discoveredCommands.set(cmdName, {
        name: cmdName,
        ...(cmd.description ? { description: cmd.description } : {}),
        source: item.sourcePath,
      });
    }
    for (const [key, sc] of instance.shortcuts) {
      discoveredShortcuts.set(key, {
        shortcut: sc.shortcut,
        ...(sc.description ? { description: sc.description } : {}),
        source: item.sourcePath,
      });
    }
    markdownTransformersRegistered += instance.markdownTransformers.length;
  }

  // Refresh ModelRuntime availability after provider extensions registered!
  if (options.modelRuntime && providersRegistered.size > 0) {
    await options.modelRuntime.refresh({ allowNetwork: false }).catch(() => undefined);
  }

  // 4. Per-conversation scoped extension state (LRU-bounded, isolated closures, durable appendEntry).
  const convStates = new Map<ConversationId, ConversationBridgeState>();

  const buildFabricExecToolInfo = (state: ConversationBridgeState): ToolInfo =>
    ({
      name: "fabric_exec",
      description: state.fabricExecTool?.description ?? "Execute TypeScript in the pi-fabric code-mode runtime",
      ...(state.fabricExecTool?.parameters !== undefined ? { parameters: state.fabricExecTool.parameters } : {}),
      exposure: "direct",
      sourceInfo: { path: "", source: "pi-fabric", scope: "user", origin: "package" },
    }) as unknown as ToolInfo;

  const getConversationActiveToolNames = (state: ConversationBridgeState | undefined): string[] => {
    if (state?.toolPolicy) return [...state.toolPolicy.modelTools];
    return [...options.builtInTools.keys(), ...discoveredTools.keys()];
  };

  const getConversationToolInfos = (state: ConversationBridgeState | undefined): ToolInfo[] => {
    const base = collectToolInfos();
    if (!state?.toolPolicy) return base;
    const enabled = new Set<string>([...state.toolPolicy.modelTools, ...state.toolPolicy.callableTools]);
    const filtered = base.filter((tool) => enabled.has(tool.name));
    if (enabled.has("fabric_exec") && !filtered.some((tool) => tool.name === "fabric_exec")) {
      filtered.push(buildFabricExecToolInfo(state));
    }
    return filtered;
  };

  const syncToolPolicyFromAgent = (
    state: ConversationBridgeState,
    agent: ToolAgent | undefined,
    meta: DaemonConversationMeta | undefined,
  ): void => {
    if (!agent?.tools) return;
    const fabricExec = [...agent.tools, ...(agent.callable ?? [])].find((t) => t.name === "fabric_exec");
    if (fabricExec) state.fabricExecTool = fabricExec;
    const modelTools = agent.tools.map((t) => t.name);
    const callableTools = Array.isArray(agent.callable)
      ? agent.callable.map((t) => t.name)
      : state.toolPolicy?.callableTools ?? modelTools;
    state.toolPolicy = {
      modelTools,
      callableTools: [...callableTools],
      fullCodeMode: meta?.fullCodeMode ?? state.toolPolicy?.fullCodeMode ?? true,
    };
  };

  const buildBridgedEnvironmentSection = (
    meta: DaemonConversationMeta | undefined,
    cwd: string,
  ): string => {
    const lines: string[] = [];
    if (meta?.name && meta.kind !== "session") {
      lines.push(`Participant identity: ${meta.name} (${meta.kind}, id: ${meta.externalId})`);
    }
    if (meta?.systemPrompt?.trim()) {
      if (lines.length > 0) lines.push("");
      lines.push(meta.systemPrompt.trim());
    }
    if (meta?.appendSystemPrompt?.trim()) {
      if (lines.length > 0) lines.push("");
      lines.push(meta.appendSystemPrompt.trim());
    }
    if (lines.length === 0) return "";
    return cwd && meta?.kind !== "session" ? `Current working directory: ${cwd}\n${lines.join("\n")}` : lines.join("\n");
  };

  const createConversationSessionManager = (
    stateRef: { current?: ConversationBridgeState },
    fallbackCwd: string,
    fallbackId: string,
  ): ExtensionContext["sessionManager"] =>
    ({
      getCwd: () => stateRef.current?.cwd ?? fallbackCwd,
      getSessionId: () => stateRef.current?.externalId ?? fallbackId,
      getSessionFile: () => undefined,
      getHeader: () => ({
        type: "session",
        version: 3,
        id: stateRef.current?.externalId ?? fallbackId,
        cwd: stateRef.current?.cwd ?? fallbackCwd,
      }),
      getEntries: () => [...(stateRef.current?.entries ?? [])],
      getBranch: () => [...(stateRef.current?.entries ?? [])],
      getLeafEntry: () => stateRef.current?.entries.at(-1),
      getLeafId: () => stateRef.current?.entries.at(-1)?.id ?? null,
    }) as unknown as ExtensionContext["sessionManager"];

  const emitUiPromptEventToState = async (
    state: ConversationBridgeState,
    meta: DaemonConversationMeta | undefined,
    phase: "start" | "end",
    kind: string,
    title: string | undefined,
  ): Promise<void> => {
    const eventName = phase === "start" ? "ui_prompt_start" : "ui_prompt_end";
    const ctx = makeExtensionContext(state, meta);
    for (const inst of state.instances) {
      for (const fn of inst.handlers.get(eventName) ?? []) {
        try {
          await fn(
            {
              type: eventName,
              reason: "ui_prompt",
              kind,
              ...(title !== undefined ? { title } : {}),
            },
            ctx,
          );
        } catch {
          // Observational UI prompt hook.
        }
      }
    }
  };

  // Copy a context with extra members, keeping live accessors such as `mode`.
  const extendContext = <T extends object>(base: ExtensionContext, extra: T): ExtensionContext & T =>
    Object.defineProperties(
      {},
      { ...Object.getOwnPropertyDescriptors(base), ...Object.getOwnPropertyDescriptors(extra) },
    ) as ExtensionContext & T;

  const makeExtensionContext = (
    state: ConversationBridgeState | undefined,
    meta: DaemonConversationMeta | undefined,
    signal?: AbortSignal,
    model?: Model<Api>,
  ): ExtensionContext => {
    const cwd = meta?.cwd ?? state?.cwd ?? options.defaultCwd;
    const entries = state?.entries ?? [];
    const isInteractive = (): boolean => Boolean(state && options.hasInteractiveUi?.(state.conversationId));
    const emitEffect = (effect: DaemonUiEffect): void => {
      if (!state) return;
      options.onUiEffect?.(state.conversationId, effect);
    };
    const runBlockingPrompt = async (prompt: {
      kind: DaemonUiPromptKind;
      title: string;
      message?: string;
      options?: string[];
      placeholder?: string;
      prefill?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
    }): Promise<DaemonUiPromptResult> => {
      if (!state || !options.onUiPrompt || !options.hasInteractiveUi?.(state.conversationId)) {
        return { cancelled: true };
      }
      await emitUiPromptEventToState(state, meta, "start", prompt.kind, prompt.title);
      try {
        return await options.onUiPrompt(state.conversationId, prompt);
      } catch {
        return { cancelled: true };
      } finally {
        await emitUiPromptEventToState(state, meta, "end", prompt.kind, prompt.title);
      }
    };
    if (state && meta?.externalId) state.externalId = meta.externalId;
    if (state && meta?.cwd) state.cwd = meta.cwd;
    const sessionManager = state?.sessionManager ?? {
      getCwd: () => cwd,
      getSessionId: () => meta?.externalId ?? "shard",
      getSessionFile: () => undefined,
      getHeader: () => ({ type: "session", version: 3, id: meta?.externalId ?? "shard", cwd }),
      getEntries: () => [...entries],
      getBranch: () => [...entries],
      getLeafEntry: () => entries.at(-1),
      getLeafId: () => entries.at(-1)?.id ?? null,
    };
    const modelRegistry = {
      getAll: () => (options.modelRuntime ? [...options.modelRuntime.getModels()] : options.models.getModels?.() ?? []),
      getAvailable: () =>
        options.modelRuntime ? [...options.modelRuntime.getAvailableSnapshot()] : options.models.getModels?.() ?? [],
      find: (provider: string, id: string) =>
        options.modelRuntime ? options.modelRuntime.getModel(provider, id) : options.models.getModel?.(provider, id),
      getProvider: (provider: string) => options.modelRuntime?.getProvider(provider),
      getProviderDisplayName: (provider: string) => options.modelRuntime?.getProvider(provider)?.name ?? provider,
      getProviderAuthStatus: (provider: string) => options.modelRuntime?.getProviderAuthStatus(provider),
      hasConfiguredAuth: (m: Model<Api>) => options.modelRuntime?.hasConfiguredAuth(m.provider) ?? false,
      isUsingOAuth: (m: Model<Api>) => options.modelRuntime?.isUsingOAuth(m.provider) ?? false,
      getRegisteredProviderConfig: (provider: string) => options.modelRuntime?.getRegisteredProviderConfig(provider),
      getRegisteredNativeProvider: (provider: string) => options.modelRuntime?.getRegisteredNativeProvider(provider),
      getRegisteredProviderIds: () => options.modelRuntime?.getRegisteredProviderIds() ?? [],
      refresh: async (refreshOptions?: Parameters<ModelRuntime["refresh"]>[0]) =>
        options.modelRuntime?.refresh(refreshOptions),
      getProviderAuth: async (provider: string) => options.modelRuntime?.getAuth(provider),
      getApiKeyForProvider: async (provider: string): Promise<string | undefined> => {
        if (!options.modelRuntime) return undefined;
        try {
          return (await options.modelRuntime.getAuth(provider))?.auth.apiKey;
        } catch {
          return undefined;
        }
      },
      getApiKeyAndHeaders: async (m: Model<Api>) => {
        if (!options.modelRuntime) {
          return { ok: false as const, error: `No API key found for "${m.provider}"` };
        }
        try {
          const resolution = await options.modelRuntime.getAuth(m);
          if (!resolution) {
            const compatibility = options.modelRuntime.getCompatibilityRequestConfig(m);
            if (compatibility.authHeader) {
              return { ok: false as const, error: `No API key found for "${m.provider}"` };
            }
            return { ok: true as const, headers: compatibility.headers };
          }
          return {
            ok: true as const,
            apiKey: resolution.auth.apiKey,
            headers: resolution.auth.headers,
            ...(resolution.auth.baseUrl ? { baseUrl: resolution.auth.baseUrl } : {}),
            env: resolution.env,
          };
        } catch (error) {
          const cause = error instanceof Error ? error.cause : undefined;
          const message = cause instanceof Error ? cause.message : error instanceof Error ? error.message : String(error);
          return {
            ok: false as const,
            error:
              message === "authHeader requires a resolved API key"
                ? `No API key found for "${m.provider}"`
                : message,
          };
        }
      },
      getApiKey: async (m: Model<Api>): Promise<string | undefined> => {
        if (!options.modelRuntime) return undefined;
        try {
          return (await options.modelRuntime.getAuth(m))?.auth.apiKey;
        } catch {
          return undefined;
        }
      },
      registerProvider: registerProviderIntoModels,
      unregisterProvider: unregisterProviderFromModels,
    };
    const ui = {
      select: async (
        title: string,
        optionList: string[],
        dialogOpts?: { signal?: AbortSignal; timeout?: number },
      ): Promise<string | undefined> => {
        const res = await runBlockingPrompt({
          kind: "select",
          title: String(title),
          options: Array.isArray(optionList) ? optionList.map(String) : [],
          ...(typeof dialogOpts?.timeout === "number" ? { timeoutMs: dialogOpts.timeout } : {}),
          ...(dialogOpts?.signal ? { signal: dialogOpts.signal } : {}),
        });
        return res.cancelled ? undefined : res.value;
      },
      confirm: async (
        title: string,
        message: string,
        dialogOpts?: { signal?: AbortSignal; timeout?: number },
      ): Promise<boolean> => {
        const res = await runBlockingPrompt({
          kind: "confirm",
          title: String(title),
          message: String(message),
          ...(typeof dialogOpts?.timeout === "number" ? { timeoutMs: dialogOpts.timeout } : {}),
          ...(dialogOpts?.signal ? { signal: dialogOpts.signal } : {}),
        });
        return res.cancelled ? false : Boolean(res.confirmed);
      },
      input: async (
        title: string,
        placeholder?: string,
        dialogOpts?: { signal?: AbortSignal; timeout?: number },
      ): Promise<string | undefined> => {
        const res = await runBlockingPrompt({
          kind: "input",
          title: String(title),
          ...(placeholder !== undefined ? { placeholder: String(placeholder) } : {}),
          ...(typeof dialogOpts?.timeout === "number" ? { timeoutMs: dialogOpts.timeout } : {}),
          ...(dialogOpts?.signal ? { signal: dialogOpts.signal } : {}),
        });
        return res.cancelled ? undefined : res.value;
      },
      editor: async (title: string, prefill?: string): Promise<string | undefined> => {
        const res = await runBlockingPrompt({
          kind: "editor",
          ...(signal ? { signal } : {}),
          title: String(title),
          ...(prefill !== undefined ? { prefill: String(prefill) } : {}),
        });
        return res.cancelled ? undefined : res.value;
      },
      notify: (message: string, type?: "info" | "warning" | "error") => {
        emitEffect({ op: "notify", message: String(message), ...(type ? { level: type } : {}) });
      },
      onTerminalInput: () => () => {},
      setStatus: (key: string, text: string | undefined) => {
        emitEffect({
          op: "set_status",
          key: String(key),
          ...(text !== undefined ? { text: String(text) } : {}),
        });
      },
      setWorkingMessage: (message?: string) => {
        emitEffect({
          op: "set_working_message",
          ...(message !== undefined ? { message: String(message) } : {}),
        });
      },
      setWorkingVisible: (visible: boolean) => {
        emitEffect({ op: "set_working_visible", visible: Boolean(visible) });
      },
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: (label?: string) => {
        emitEffect({
          op: "set_hidden_thinking_label",
          ...(label !== undefined ? { label: String(label) } : {}),
        });
      },
      setWidget: (
        key: string,
        content: string[] | ((...args: unknown[]) => unknown) | undefined,
        widgetOpts?: { placement?: "aboveEditor" | "belowEditor" },
      ) => {
        if (content !== undefined && !Array.isArray(content)) return;
        emitEffect({
          op: "set_widget",
          key: String(key),
          ...(Array.isArray(content) ? { lines: content.map(String) } : {}),
          ...(widgetOpts?.placement ? { placement: widgetOpts.placement } : {}),
        });
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title: string) => {
        emitEffect({ op: "set_title", title: String(title) });
      },
      custom: async () => undefined,
      pasteToEditor: (text: string) => {
        const str = String(text);
        if (state) state.editorText = `${state.editorText}${str}`;
        emitEffect({ op: "paste_to_editor", text: str });
      },
      setEditorText: (text: string) => {
        const str = String(text);
        if (state) state.editorText = str;
        emitEffect({ op: "set_editor_text", text: str });
      },
      getEditorText: () => state?.editorText ?? "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      theme: {},
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false }),
      getToolsExpanded: () => state?.toolsExpanded ?? false,
      setToolsExpanded: (expanded: boolean) => {
        const next = Boolean(expanded);
        if (state) state.toolsExpanded = next;
        emitEffect({ op: "set_tools_expanded", expanded: next });
      },
    };
    return {
      ui,
      // Pi's ExtensionMode: "rpc" while an interactive client answers dialogs
      // (like Pi's RPC mode, `ui.custom()` has no terminal and returns undefined,
      // so never "tui"); otherwise "print", which has no dialog UI.
      // Accessors, because a client can attach or detach while a context is in use.
      get mode() {
        return isInteractive() ? "rpc" : "print";
      },
      get hasUI() {
        return isInteractive();
      },
      cwd,
      sessionManager,
      modelRegistry,
      model: model ?? state?.currentModel,
      isIdle: () => !(state?.runActive ?? false),
      isProjectTrusted: () => false,
      signal: signal ?? state?.abortController.signal,
      abort: () => {
        const current = state?.abortController;
        if (state) state.abortController = new AbortController();
        current?.abort();
      },
      hasPendingMessages: () => (state?.pendingUserMessages.length ?? 0) > 0,
      shutdown: () => {},
      getContextUsage: () => state?.lastContextUsage,
      compact: (compactOpts?: { customInstructions?: string }) => {
        if (state && options.onCompactConversation) {
          void options.onCompactConversation(state.conversationId, compactOpts?.customInstructions).catch(() => undefined);
        }
      },
      getSystemPrompt: () => buildBridgedEnvironmentSection(meta, cwd),
    } as unknown as ExtensionContext;
  };

  // Run `resources_discover` once at shard startup across all probed instances.
  const skillPaths = new Set<string>();
  const promptPaths = new Set<string>();
  const themePaths = new Set<string>();
  const startupCtx = makeExtensionContext(undefined, undefined);
  for (const inst of probeInstances) {
    for (const fn of inst.handlers.get("resources_discover") ?? []) {
      try {
        const res = (await fn(
          { type: "resources_discover", cwd: options.defaultCwd, reason: "startup" },
          startupCtx,
        )) as { skillPaths?: unknown; promptPaths?: unknown; themePaths?: unknown } | undefined;
        if (!res || typeof res !== "object") continue;
        if (Array.isArray(res.skillPaths)) {
          for (const p of res.skillPaths) if (typeof p === "string" && p.trim()) skillPaths.add(p.trim());
        }
        if (Array.isArray(res.promptPaths)) {
          for (const p of res.promptPaths) if (typeof p === "string" && p.trim()) promptPaths.add(p.trim());
        }
        if (Array.isArray(res.themePaths)) {
          for (const p of res.themePaths) if (typeof p === "string" && p.trim()) themePaths.add(p.trim());
        }
      } catch {
        // Isolate failing resource discovery hook.
      }
    }
  }
  const discoveredResources: DaemonDiscoveredResources = {
    skillPaths: [...skillPaths],
    promptPaths: [...promptPaths],
    themePaths: [...themePaths],
  };

  const wireDecisionsEventBus = (state: ConversationBridgeState): void => {
    const resolveStore = async (ctx: ExtensionContext) => {
      const store = options.resolveDecisionStore?.(ctx.cwd || state.cwd, state.projectRoot);
      return store ? { store } : { reason: "Decision store is unavailable for this workspace" };
    };
    state.eventBus.on(FABRIC_DECISIONS_CAPABILITY_EVENT, (req) => {
      void answerFabricDecisionsCapability(req as FabricDecisionsCapabilityRequestV1, resolveStore);
    });
    state.eventBus.on(FABRIC_DECISION_REQUEST_EVENT, (req) => {
      void answerFabricDecisionRequest(
        req as FabricDecisionRequestV1,
        resolveStore,
        state.abortController.signal,
      );
    });
    state.eventBus.on(FABRIC_DECISION_ANSWER_EVENT, (req) => {
      void answerFabricDecisionAnswerRequest(req as FabricDecisionAnswerRequestV1, resolveStore);
    });
    state.eventBus.on(FABRIC_QUESTION_RENDERER_REGISTER_EVENT, (value) => {
      registerQuestionRendererFromEvent(state.questionRenderers, value);
    });
    // Mirrors fabricToolPlacement() in src/core/tool-ownership.ts inline to keep
    // tool-ownership out of the daemon startup static-graph budget.
    state.eventBus.on(FABRIC_TOOL_PLACEMENT_EVENT, (value) => {
      const request = readFabricToolPlacementRequestV1(value);
      if (!request) return;
      const policy = state.toolPolicy;
      const active = getConversationActiveToolNames(state);
      const callable = policy ? policy.callableTools : active;
      const activeSet = new Set<string>(active);
      const callableSet = new Set<string>(callable);
      const registered = [
        ...new Set<string>([...options.builtInTools.keys(), ...discoveredTools.keys(), ...active, ...callable]),
      ];
      const mode: FabricToolPlacementMode =
        policy?.fullCodeMode === false ? "orchestration" : "full-code";
      const exclusive = mode !== "orchestration" && activeSet.has("fabric_exec");
      const tools: Record<string, FabricToolPlacement> = {};
      const programCallable: string[] = [];
      for (const name of request.tools ?? registered) {
        if (Object.hasOwn(tools, name)) continue;
        const program = callableSet.has(name);
        const model = activeSet.has(name) && (!exclusive || name === "fabric_exec");
        tools[name] = model ? "model" : program ? "program" : "unavailable";
        if (model && program) programCallable.push(name);
      }
      request.reply({
        version: 1,
        mode,
        tools,
        ...(programCallable.length > 0 ? { programCallable } : {}),
      });
    });
  };

  const ensureDecisionFeed = (state: ConversationBridgeState): void => {
    if (state.decisionFeed) return;
    const store = options.resolveDecisionStore?.(state.cwd, state.projectRoot);
    if (!store) return;
    const feed = new DecisionChangeFeed(
      store.mesh,
      { actorPollMs: 250, maxReadEvents: 200 },
      (event) => {
        state.eventBus.emit(FABRIC_DECISIONS_CHANGED_EVENT, event);
      },
    );
    feed.start();
    state.decisionFeed = feed;
    state.decisionFeedStop = () => feed.close();
  };

  const evictOldestIfNeeded = async (): Promise<void> => {
    if (convStates.size < maxCached) return;
    let oldestId: ConversationId | undefined;
    let oldestTime = Infinity;
    for (const [id, st] of convStates) {
      if (st.lastAccessedAt < oldestTime) {
        oldestTime = st.lastAccessedAt;
        oldestId = id;
      }
    }
    if (oldestId !== undefined) {
      await evictConversation(oldestId);
    }
  };

  const evictConversation = async (conversationId: ConversationId): Promise<void> => {
    const state = convStates.get(conversationId);
    if (!state) return;
    convStates.delete(conversationId);
    state.decisionFeedStop?.();
    const ctx = makeExtensionContext(state, undefined);
    for (const inst of state.instances) {
      for (const fn of inst.handlers.get("session_shutdown") ?? []) {
        try {
          await fn({ type: "session_shutdown" }, ctx);
        } catch {
          // Best-effort cleanup on eviction.
        }
      }
    }
    state.abortController.abort();
    state.eventBus.clear();
    state.questionRenderers.clear();
  };

  const getOrCreateConversationState = async (
    conversationId: ConversationId,
    meta: DaemonConversationMeta | undefined,
    existingDoc: Readonly<JsonObject> | undefined,
    context?: Context,
  ): Promise<ConversationBridgeState> => {
    const existing = convStates.get(conversationId);
    if (existing) {
      existing.lastAccessedAt = Date.now();
      if (meta?.externalId) existing.externalId = meta.externalId;
      if (meta?.cwd) existing.cwd = meta.cwd;
      if (meta?.projectRoot) existing.projectRoot = meta.projectRoot;
      return existing;
    }

    await evictOldestIfNeeded();

    const hydratedDoc =
      existingDoc ??
      (context && options.snapshotEntriesDoc
        ? await options.snapshotEntriesDoc(conversationId, context).catch(() => undefined)
        : undefined);

    const stateRef: { current?: ConversationBridgeState } = {};
    const agent = await options.getToolAgent?.(conversationId);
    const initialCwd = meta?.cwd ?? options.defaultCwd;
    const initialExternalId = meta?.externalId;
    const state: ConversationBridgeState = {
      conversationId,
      ...(initialExternalId ? { externalId: initialExternalId } : {}),
      cwd: initialCwd,
      ...(meta?.projectRoot ? { projectRoot: meta.projectRoot } : {}),
      ...(meta?.name ? { sessionName: meta.name } : {}),
      sessionManager: createConversationSessionManager(stateRef, initialCwd, initialExternalId ?? String(conversationId)),
      eventBus: createMiniEventBus((channel) => {
        if (channel === FABRIC_DECISIONS_CHANGED_EVENT) {
          ensureDecisionFeed(state);
        }
      }),
      instances: [],
      entries: readEntriesFromDoc(hydratedDoc),
      dirtyEntries: false,
      pendingUserMessages: [],
      runActive: false,
      turnIndex: 0,
      currentThinking: "off",
      editorText: "",
      toolsExpanded: false,
      idleWaiters: new Set(),
      lastAccessedAt: Date.now(),
      abortController: new AbortController(),
      questionRenderers: new FabricQuestionRenderers(),
      sessionStartEmitted: false,
    };
    syncToolPolicyFromAgent(state, agent, meta);
    stateRef.current = state;

    wireDecisionsEventBus(state);

    const pending: PendingNamespaces = new Map();
    for (const item of scopedFactories) {
      const { api, instance } = createScopedExtensionApi({
        sourcePath: item.sourcePath,
        eventBus: state.eventBus,
        pending,
        onRegisterProvider: registerProviderIntoModels,
        onUnregisterProvider: unregisterProviderFromModels,
        onRegisterVirtualModel: registerVirtualModelIntoModels,
        onUnregisterVirtualModel: unregisterVirtualModelFromModels,
        onAppendEntry: (customType, data) => {
          const prev = state.entries.at(-1);
          state.entries.push({
            type: "custom",
            id: `ext-${state.entries.length + 1}`,
            parentId: prev?.id ?? null,
            timestamp: new Date().toISOString(),
            customType,
            ...(data !== undefined ? { data: safeJsonValue(data) } : {}),
          });
          state.dirtyEntries = true;
        },
        onAppendUsage: (record) => {
          const prev = state.entries.at(-1);
          state.entries.push({
            type: "usage",
            id: `ext-${state.entries.length + 1}`,
            parentId: prev?.id ?? null,
            timestamp: new Date().toISOString(),
            kind: record.kind,
            provider: record.provider,
            model: record.model,
            usage: safeJsonValue(record.usage),
            ...(record.note !== undefined ? { note: record.note } : {}),
          });
          state.dirtyEntries = true;
        },
        onSendMessage: (content, deliverAs) => {
          state.pendingUserMessages.push(content);
          if (options.onConversationSubmit) {
            void options.onConversationSubmit(conversationId, content, deliverAs).catch(() => undefined);
          }
        },
        onSetActiveTools: (toolNames) => {
          if (options.onConfigureConversation) {
            void options.onConfigureConversation(conversationId, { tools: toolNames }).catch(() => undefined);
          }
        },
        onSetModel: async (nextModel) => {
          if (!options.onConfigureConversation || !nextModel?.provider || !nextModel?.id) return false;
          state.currentModel = nextModel;
          await options.onConfigureConversation(conversationId, {
            model: { provider: nextModel.provider, modelId: nextModel.id },
          });
          return true;
        },
        onGetThinkingLevel: () => state.currentThinking,
        onSetThinkingLevel: (level) => {
          state.currentThinking = level;
          if (options.onConfigureConversation) {
            void options.onConfigureConversation(conversationId, { thinkingLevel: level }).catch(() => undefined);
          }
        },
        onGetSessionName: () => state.sessionName,
        onSetSessionName: (nextName) => {
          state.sessionName = nextName;
          if (options.onConfigureConversation) {
            void options.onConfigureConversation(conversationId, { name: nextName }).catch(() => undefined);
          } else {
            const ctx = makeExtensionContext(state, meta);
            for (const inst of state.instances) {
              for (const fn of inst.handlers.get("session_info_changed") ?? []) {
                try {
                  void fn({ type: "session_info_changed", name: nextName }, ctx);
                } catch {
                  // Observational.
                }
              }
            }
          }
        },
        getAllToolNames: () => getConversationActiveToolNames(state),
        getAllToolInfos: () => getConversationToolInfos(state),
      });
      try {
        await item.factory(api);
        state.instances.push(instance);
      } catch (err) {
        errors.push({ path: item.sourcePath, error: err instanceof Error ? err.message : String(err) });
      }
    }

    convStates.set(conversationId, state);

    // Emit `session_start` once when the conversation's scoped extensions activate.
    if (!state.sessionStartEmitted) {
      state.sessionStartEmitted = true;
      const ctx = makeExtensionContext(state, meta);
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("session_start") ?? []) {
          try {
            await fn({ type: "session_start" }, ctx);
          } catch {
            // Isolate faulty extension start hook.
          }
        }
      }
    }
    return state;
  };

  const persistDirtyEntries = async (
    state: ConversationBridgeState,
    commit: ((change: (tx: Tx) => Promise<void> | void, context: Context) => Promise<void>) | undefined,
    context: Context,
  ): Promise<void> => {
    if (!state.dirtyEntries) return;
    const commitFn = commit ?? options.commitTx;
    if (!commitFn) return;
    const snapshot = state.entries.slice(-500);
    state.dirtyEntries = false;
    await commitFn(async (tx: Tx) => {
      const doc = await tx.doc(PiExtensionEntriesDoc, state.conversationId);
      doc.entries = snapshot as unknown as JsonValue;
    }, context);
  };

  // 5. Wrap `Models` so `before_provider_headers`, `after_provider_response`,
  //    and `provider_stream_event` run automatically for every provider call.
  const hasHeaderHandlers = providerShardInstances.some(
    (inst) => (inst.handlers.get("before_provider_headers")?.length ?? 0) > 0,
  );
  const hasResponseHandlers = providerShardInstances.some(
    (inst) => (inst.handlers.get("after_provider_response")?.length ?? 0) > 0,
  );
  const hasStreamHandlers = providerShardInstances.some(
    (inst) => (inst.handlers.get("provider_stream_event")?.length ?? 0) > 0,
  );

  const emitProviderHeaders = async (
    headers: Record<string, string> | undefined,
    model: Model<Api>,
  ): Promise<Record<string, string>> => {
    let current: Record<string, string> = { ...(headers ?? {}) };
    const ctx = makeExtensionContext(undefined, undefined, undefined, model);
    for (const inst of providerShardInstances) {
      for (const fn of inst.handlers.get("before_provider_headers") ?? []) {
        try {
          const res = (await fn({ type: "before_provider_headers", headers: current, model }, ctx)) as
            | { headers?: Record<string, string> }
            | Record<string, string>
            | undefined;
          if (res && typeof res === "object") {
            if ("headers" in res && res.headers && typeof res.headers === "object") {
              current = { ...current, ...res.headers };
            } else if (!("headers" in res)) {
              current = { ...current, ...(res as Record<string, string>) };
            }
          }
        } catch {
          // Non-fatal header hook failure.
        }
      }
    }
    return current;
  };

  const emitAfterProviderResponse = async (response: { status?: number; headers?: unknown }, model: Model<Api>): Promise<void> => {
    const ctx = makeExtensionContext(undefined, undefined, undefined, model);
    for (const inst of providerShardInstances) {
      for (const fn of inst.handlers.get("after_provider_response") ?? []) {
        try {
          await fn(
            {
              type: "after_provider_response",
              status: response.status ?? 200,
              headers: response.headers,
              model,
            },
            ctx,
          );
        } catch {
          // Observational hook.
        }
      }
    }
  };

  const emitProviderStreamEvent = async (data: unknown, model: Model<Api>): Promise<void> => {
    const ctx = makeExtensionContext(undefined, undefined, undefined, model);
    for (const inst of providerShardInstances) {
      for (const fn of inst.handlers.get("provider_stream_event") ?? []) {
        try {
          await fn({ type: "provider_stream_event", data, model }, ctx);
        } catch {
          // Observational hook.
        }
      }
    }
  };

  const wrapStreamOptions = <T extends Record<string, unknown> | undefined>(
    model: Model<Api>,
    reqOptions: T,
  ): T => {
    if (!hasHeaderHandlers && !hasResponseHandlers && !hasStreamHandlers) return reqOptions;
    const base = (reqOptions ?? {}) as Record<string, unknown>;
    const prevTransformHeaders = base.transformHeaders as
      | ((h: Record<string, string>) => Promise<Record<string, string>> | Record<string, string>)
      | undefined;
    const prevOnResponse = base.onResponse as ((r: unknown) => Promise<void> | void) | undefined;
    const prevOnStream = base.onProviderStreamEvent as ((d: unknown, m: Model<Api>) => Promise<void> | void) | undefined;
    return {
      ...base,
      ...(hasHeaderHandlers
        ? {
            transformHeaders: async (headers: Record<string, string>) => {
              const first = prevTransformHeaders ? await prevTransformHeaders(headers) : headers;
              return emitProviderHeaders(first, model);
            },
          }
        : {}),
      ...(hasResponseHandlers
        ? {
            onResponse: async (response: { status?: number; headers?: unknown }) => {
              await prevOnResponse?.(response);
              await emitAfterProviderResponse(response, model);
            },
          }
        : {}),
      ...(hasStreamHandlers
        ? {
            onProviderStreamEvent: async (data: unknown, requestModel: Model<Api>) => {
              await prevOnStream?.(data, requestModel);
              await emitProviderStreamEvent(data, requestModel ?? model);
            },
          }
        : {}),
    } as T;
  };

  const wrappedModels: Models =
    hasHeaderHandlers || hasResponseHandlers || hasStreamHandlers
      ? new Proxy(options.models, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, target);
            if (typeof val !== "function") return val;
            if (
              prop === "streamSimple" ||
              prop === "stream" ||
              prop === "completeSimple" ||
              prop === "complete"
            ) {
              return (model: Model<Api>, context: unknown, reqOptions?: Record<string, unknown>) =>
                (val as (...args: unknown[]) => unknown).call(
                  target,
                  model,
                  context,
                  wrapStreamOptions(model, reqOptions),
                );
            }
            return val.bind(target);
          },
        })
      : options.models;

  // 6. Build provider-only bridge extension (stays enabled even on `extensions: false`
  //    conversations so extension-registered providers keep their payload hooks!).
  const providerBridgeExtension: Extension = defineExtension({
    name: PI_PROVIDER_BRIDGE_NAME,
    hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: async (request, _api, _context) => {
          let payload = request.payload;
          let changed = false;
          const ctx = makeExtensionContext(undefined, undefined, undefined, request.model);
          for (const inst of providerShardInstances) {
            for (const fn of inst.handlers.get("before_provider_request") ?? []) {
              try {
                const res = (await fn(
                  { type: "before_provider_request", payload, model: request.model },
                  ctx,
                )) as { payload?: unknown } | unknown;
                if (res !== undefined) {
                  if (res && typeof res === "object" && "payload" in res && (res as { payload?: unknown }).payload !== undefined) {
                    payload = (res as { payload: unknown }).payload;
                  } else {
                    payload = res;
                  }
                  changed = true;
                }
              } catch {
                // Keep previous payload if hook throws.
              }
            }
          }
          return changed ? { payload } : undefined;
        },
      }),
    ],
  });

  // 7. Compile bridged tools (`defineTool` for new tools, `wrapTool` for built-in overrides like anchor-aware `read`).
  const executeBridgedTool = async (
    toolName: string,
    fallbackDef: ToolDefinition,
    args: JsonObject,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult> => {
    const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
    const doc = await api.snapshot(PiExtensionEntriesDoc, api.conversationId, context);
    const state = await getOrCreateConversationState(api.conversationId, meta, doc);

    // Find the latest registered tool implementation on this conversation's scoped instances.
    let toolDef: ToolDefinition = fallbackDef;
    for (let i = state.instances.length - 1; i >= 0; i--) {
      const found = state.instances[i]!.tools.get(toolName);
      if (found) {
        toolDef = found.definition;
        break;
      }
    }

    const abortController = new AbortController();
    const sources = [state.abortController.signal];
    if (context.abortSignal) sources.push(context.abortSignal);
    const forwardAbort = () => abortController.abort(sources.find((signal) => signal.aborted)?.reason);
    const baseCtx = makeExtensionContext(state, meta, abortController.signal);
    const toolCtx = extendContext(baseCtx, {
      tools: [],
      executeTool: async (nestedName: string, nestedArgs: unknown) => {
        const nested = await api.executeTool(nestedName, (nestedArgs ?? {}) as JsonObject, context);
        return {
          content:
            typeof nested.structuredOutput === "string"
              ? [{ type: "text", text: nested.structuredOutput }]
              : Array.isArray(nested.structuredOutput)
                ? nested.structuredOutput
                : [],
          details: nested.details,
          isError: nested.isError,
        };
      },
    }) as unknown as ExtensionToolContext;
    try {
      for (const signal of sources) {
        if (signal.aborted) {
          forwardAbort();
          break;
        }
        signal.addEventListener("abort", forwardAbort, { once: true });
      }
      const result = await toolDef.execute(
        api.callId,
        args,
        abortController.signal,
        (partial) => {
          if (!partial) return;
          const text = normalizeToolContent(partial.content)
            .filter((b): b is TextContent => b.type === "text")
            .map((b) => b.text)
            .join("");
          if (text) api.output(text);
          if (partial.details !== undefined) {
            void api.details(safeJsonValue(partial.details), context).catch(() => undefined);
          }
          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("tool_execution_update") ?? []) {
              try {
                void fn(
                  {
                    type: "tool_execution_update",
                    toolCallId: api.callId,
                    toolName,
                    args,
                    partialResult: partial,
                  },
                  baseCtx,
                );
              } catch {
                // Observational streaming update hook.
              }
            }
          }
        },
        toolCtx,
      );
      await persistDirtyEntries(state, api.commit.bind(api), context);
      const output = normalizeToolContent(result?.content);
      return {
        output,
        ...(result?.details !== undefined ? { details: safeJsonValue(result.details) } : {}),
      };
    } catch (err) {
      await persistDirtyEntries(state, api.commit.bind(api), context);
      return {
        output: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        isError: true,
      };
    } finally {
      for (const signal of sources) signal.removeEventListener("abort", forwardAbort);
    }
  };

  const customTools: ToolRegistration[] = [];
  const customToolNames: string[] = [];
  const toolWraps: Wrap[] = [];
  const overriddenToolNames: string[] = [];

  for (const [toolName, registered] of discoveredTools) {
    const def = registered.definition;
    const builtIn = options.builtInTools.get(toolName);
    if (builtIn) {
      overriddenToolNames.push(toolName);
      toolWraps.push(
        wrapTool(builtIn, (base) => {
          const { structuredOutputSchema: _omitSchema, ...rest } = base;
          return {
            ...rest,
            description: def.description ?? base.description,
            parameters: (def.parameters ?? base.parameters) as ToolRegistration["parameters"],
            execute: async (args, api, context) =>
              executeBridgedTool(toolName, def, args as JsonObject, api, context),
          };
        }),
      );
    } else {
      customToolNames.push(toolName);
      customTools.push(
        defineTool({
          name: toolName,
          description: def.description ?? `Pi extension tool ${toolName}`,
          parameters: (def.parameters ?? { type: "object", properties: {} }) as ToolRegistration["parameters"],
          execute: async (args, api, context) =>
            executeBridgedTool(toolName, def, args as JsonObject, api, context),
        }) as unknown as ToolRegistration,
      );
    }
  }

  // Wrap non-overridden built-in tools ONLY when at least one extension subscribes
  // to `tool_execution_update`, so streaming built-in tools (like `bash`) fire updates too.
  if (hasToolExecutionUpdateHandlers) {
    for (const [toolName, builtIn] of options.builtInTools) {
      if (discoveredTools.has(toolName)) continue;
      toolWraps.push(
        wrapTool(builtIn, (base) => ({
          ...base,
          execute: async (args, api, context) => {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            const doc = await api.snapshot(PiExtensionEntriesDoc, api.conversationId, context);
            const state = await getOrCreateConversationState(api.conversationId, meta, doc);
            const ctx = makeExtensionContext(state, meta);
            let accumulated = "";
            const proxyApi = new Proxy(api, {
              get(target, prop) {
                if (prop === "output") {
                  return (chunk: string) => {
                    target.output(chunk);
                    accumulated += String(chunk);
                    const partialResult = { content: [{ type: "text", text: accumulated }] };
                    for (const inst of state.instances) {
                      for (const fn of inst.handlers.get("tool_execution_update") ?? []) {
                        try {
                          void fn(
                            {
                              type: "tool_execution_update",
                              toolCallId: target.callId,
                              toolName,
                              args,
                              partialResult,
                            },
                            ctx,
                          );
                        } catch {
                          // Observational streaming update hook.
                        }
                      }
                    }
                  };
                }
                const val = Reflect.get(target, prop, target);
                return typeof val === "function" ? val.bind(target) : val;
              },
            });
            return base.execute(args, proxyApi, context);
          },
        })),
      );
    }
  }

  // 8. Run `before_agent_start` once per prompt render. The policy `environment` section is the base prompt the hooks
  // see: an in-place edit replaces that section, while appended text and new sections go to `pi-extension-system`.
  // Both sections render from the same `PromptInput` object in one pass, so they share one hook run keyed by it.
  type BridgedPromptRender = { environment: string | undefined; additions: string[] };
  type BridgedPromptInput = Parameters<PromptSection["render"]>[0];
  type BridgedPromptContext = Parameters<PromptSection["render"]>[1];
  const promptRenders = new WeakMap<BridgedPromptInput, Promise<BridgedPromptRender>>();
  const runBeforeAgentStart = async (
    input: BridgedPromptInput,
    context: BridgedPromptContext,
    seeded: string | undefined,
  ): Promise<BridgedPromptRender> => {
    const meta = readFabricMeta(await input.read.snapshot(FabricMetaDoc, input.conversationId, context));
    const doc = await input.read.snapshot(PiExtensionEntriesDoc, input.conversationId, context);
    const state = await getOrCreateConversationState(input.conversationId, meta, doc);
    syncToolPolicyFromAgent(state, input.agent, meta);
    const ctx = makeExtensionContext(state, meta);
    const base = seeded ?? buildBridgedEnvironmentSection(meta, state.cwd);
    let environment = base;
    const promptSections: Record<string, string> = {};
    for (const inst of state.instances) {
      for (const fn of inst.handlers.get("before_agent_start") ?? []) {
        const before = environment;
        if (before) promptSections.environment = before;
        else delete promptSections.environment;
        try {
          const res = (await fn(
            {
              type: "before_agent_start",
              prompt: "",
              systemPrompt: before,
              systemPromptOptions: { sections: promptSections },
            },
            ctx,
          )) as { systemPrompt?: string; systemPromptOptions?: { sections?: Record<string, string> }; message?: { content?: unknown } } | undefined;
          if (res?.systemPromptOptions?.sections) {
            Object.assign(promptSections, res.systemPromptOptions.sections);
          }
          if (typeof res?.systemPrompt === "string" && res.systemPrompt && res.systemPrompt !== before) {
            environment = res.systemPrompt;
          } else if (typeof promptSections.environment === "string" && promptSections.environment !== before) {
            environment = promptSections.environment;
          }
        } catch {
          // Isolate failing extension hook.
        }
      }
    }
    let edited: string | undefined;
    const additions: string[] = [];
    if (environment !== base) {
      // Text wrapped around an intact base prompt is an addition; anything else edited the base in place.
      const at = environment.indexOf(base);
      if (at >= 0) {
        for (const part of [environment.slice(0, at), environment.slice(at + base.length)]) {
          if (part.trim()) additions.push(part.trim());
        }
      } else {
        edited = environment;
      }
    }
    for (const [key, value] of Object.entries(promptSections)) {
      if (key === "environment" || typeof value !== "string" || !value.trim()) continue;
      const sec = value.trim();
      if (edited?.includes(sec) || additions.some((part) => part.includes(sec))) continue;
      additions.push(sec);
    }
    return { environment: edited, additions };
  };
  const renderBridgedPrompt = (
    input: BridgedPromptInput,
    context: BridgedPromptContext,
    seeded: string | undefined,
  ): Promise<BridgedPromptRender> => {
    let pending = promptRenders.get(input);
    if (!pending) {
      pending = runBeforeAgentStart(input, context, seeded);
      promptRenders.set(input, pending);
    }
    return pending;
  };

  // 9. Build the main per-conversation bridged Pi-Extension `pi-durable` Extension.
  const bridgeExtension: Extension = defineExtension({
    name: PI_EXTENSION_BRIDGE_NAME,
    tools: customTools,
    wraps: [
      ...toolWraps,
      wrapSection("environment", (base) => ({
        ...base,
        render: async (input, context) => {
          const text = await base.render(input, context);
          if (scopedFactories.length === 0) return text;
          const { environment } = await renderBridgedPrompt(input, context, text ?? "");
          if (environment === undefined) return text;
          return environment.trim() ? environment : undefined;
        },
      })),
    ],
    sections: [
      section("pi-extension-system", async (input, context) => {
        if (scopedFactories.length === 0) return undefined;
        const shared = promptRenders.get(input);
        const { environment, additions } = await (shared ?? renderBridgedPrompt(input, context, undefined));
        // Without a rendered `environment` section, an edited base prompt has nowhere else to appear.
        const parts = !shared && environment?.trim() ? [environment, ...additions] : additions;
        return parts.length > 0 ? parts.join("\n\n") : undefined;
      }),
    ],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          if (scopedFactories.length === 0) return undefined;
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          const doc = await api.snapshot(PiExtensionEntriesDoc, api.conversationId, context);
          const state = await getOrCreateConversationState(api.conversationId, meta, doc);
          if (options.getContextUsage) {
            state.lastContextUsage = await options.getContextUsage(api.conversationId).catch(() => state.lastContextUsage);
          }
          const ctx = makeExtensionContext(state, meta);

          if (!state.runActive) {
            state.runActive = true;
            state.turnIndex = 0;
            for (const inst of state.instances) {
              for (const fn of inst.handlers.get("agent_start") ?? []) {
                try {
                  await fn({ type: "agent_start" }, ctx);
                } catch {
                  // Observational lifecycle hook.
                }
              }
            }
          }
          const currentTurnIndex = state.turnIndex++;
          const turnTimestamp = Date.now();
          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("turn_start") ?? []) {
              try {
                await fn({ type: "turn_start", turnIndex: currentTurnIndex, timestamp: turnTimestamp }, ctx);
              } catch {
                // Observational lifecycle hook.
              }
            }
          }

          let messages: readonly Message[] = request.messages;
          let changed = false;
          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("context") ?? []) {
              try {
                const res = (await fn({ type: "context", messages: [...messages] }, ctx)) as
                  | { messages?: Message[] }
                  | undefined;
                if (res && Array.isArray(res.messages)) {
                  messages = res.messages;
                  changed = true;
                }
              } catch {
                // Keep existing messages on extension error.
              }
            }
            for (const fn of inst.handlers.get("context_with_system") ?? []) {
              try {
                const res = (await fn(
                  { type: "context_with_system", messages: [...messages], systemPrompt: buildBridgedEnvironmentSection(meta, ctx.cwd) },
                  ctx,
                )) as { messages?: Message[] } | undefined;
                if (res && Array.isArray(res.messages)) {
                  messages = res.messages;
                  changed = true;
                }
              } catch {
                // Keep existing messages on extension error.
              }
            }
          }
          await persistDirtyEntries(state, undefined, context);
          return changed ? { messages } : undefined;
        },

        afterResponse: async (message: AssistantMessage, api, context) => {
          if (scopedFactories.length === 0) return;
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          const doc = await api.snapshot(PiExtensionEntriesDoc, api.conversationId, context);
          const state = await getOrCreateConversationState(api.conversationId, meta, doc);
          if (options.getContextUsage) {
            state.lastContextUsage = await options.getContextUsage(api.conversationId).catch(() => state.lastContextUsage);
          }
          if (!state.lastContextUsage && message.usage && state.currentModel?.contextWindow) {
            const tokens = (message.usage.input ?? 0) + (message.usage.output ?? 0) + (message.usage.cacheRead ?? 0);
            const cw = state.currentModel.contextWindow;
            state.lastContextUsage = { tokens, contextWindow: cw, percent: cw > 0 ? Math.min(100, (tokens / cw) * 100) : null };
          }
          const ctx = makeExtensionContext(state, meta);
          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("message_start") ?? []) {
              try {
                await fn({ type: "message_start", message }, ctx);
              } catch {
                // Observational.
              }
            }
            for (const fn of inst.handlers.get("message_update") ?? []) {
              try {
                await fn({ type: "message_update", message, assistantMessageEvent: { type: "done", reason: message.stopReason, message } }, ctx);
              } catch {
                // Observational.
              }
            }
            for (const fn of inst.handlers.get("message_end") ?? []) {
              try {
                await fn({ type: "message_end", message }, ctx);
              } catch {
                // Observational.
              }
            }
            for (const fn of inst.handlers.get("turn_end") ?? []) {
              try {
                await fn({ type: "turn_end", turnIndex: Math.max(0, state.turnIndex - 1), message, toolResults: [] }, ctx);
              } catch {
                // Observational.
              }
            }
          }
          await persistDirtyEntries(state, undefined, context);
        },

        onYield: async (answer: AssistantMessage, api, context) => {
          if (scopedFactories.length === 0) return undefined;
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          const doc = await api.snapshot(PiExtensionEntriesDoc, api.conversationId, context);
          const state = await getOrCreateConversationState(api.conversationId, meta, doc);
          if (options.getContextUsage) {
            state.lastContextUsage = await options.getContextUsage(api.conversationId).catch(() => state.lastContextUsage);
          }
          const ctx = makeExtensionContext(state, meta);
          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("agent_before_settle") ?? []) {
              try {
                const res = (await fn(
                  {
                    type: "agent_before_settle",
                    messages: [answer],
                    lastAssistantMessage: answer,
                  },
                  ctx,
                )) as { continue?: boolean; message?: string | { content?: string }; prompt?: string } | undefined;
                if (res?.continue) {
                  const text =
                    typeof res.message === "string"
                      ? res.message
                      : typeof res.message?.content === "string"
                        ? res.message.content
                        : typeof res.prompt === "string"
                          ? res.prompt
                          : "Continue.";
                  await persistDirtyEntries(state, undefined, context);
                  return { kind: "continue" as const, continue: text };
                }
              } catch {
                // Ignore failing yield hook.
              }
            }
          }
          await persistDirtyEntries(state, undefined, context);
          return undefined;
        },

        afterRun: async (summary, api, context) => {
          if (scopedFactories.length === 0) return undefined;
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          const doc = await api.snapshot(PiExtensionEntriesDoc, api.conversationId, context);
          const state = await getOrCreateConversationState(api.conversationId, meta, doc);
          state.runActive = false;
          for (const resolve of [...state.idleWaiters]) {
            state.idleWaiters.delete(resolve);
            resolve();
          }
          const ctx = makeExtensionContext(state, meta);
          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("agent_end") ?? []) {
              try {
                await fn({ type: "agent_end", messages: [] }, ctx);
              } catch {
                // Observational.
              }
            }
            for (const fn of inst.handlers.get("agent_settled") ?? []) {
              try {
                await fn({ type: "agent_settled", summary }, ctx);
              } catch {
                // Observational.
              }
            }
          }
          await persistDirtyEntries(state, undefined, context);
          return undefined;
        },
      }),

      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (scopedFactories.length === 0) return undefined;
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          const doc = await api.snapshot(PiExtensionEntriesDoc, api.conversationId, context);
          const state = await getOrCreateConversationState(api.conversationId, meta, doc);
          if (options.getContextUsage) {
            state.lastContextUsage = await options.getContextUsage(api.conversationId).catch(() => state.lastContextUsage);
          }
          const ctx = makeExtensionContext(state, meta);
          let currentArgs: JsonObject = safeJsonValue(call.arguments) as JsonObject;
          let argsMutated = false;

          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("tool_call") ?? []) {
              try {
                const res = (await fn(
                  {
                    type: "tool_call",
                    toolCallId: call.id,
                    toolName: call.name,
                    input: currentArgs,
                  },
                  ctx,
                )) as { block?: boolean; reason?: string; input?: JsonObject } | undefined;
                if (res?.block) {
                  await persistDirtyEntries(state, undefined, context);
                  return { block: res.reason ?? `Tool ${call.name} blocked by extension` };
                }
                if (res?.input && typeof res.input === "object") {
                  currentArgs = safeJsonValue(res.input) as JsonObject;
                  argsMutated = true;
                }
              } catch (err) {
                await persistDirtyEntries(state, undefined, context);
                return { block: err instanceof Error ? err.message : String(err) };
              }
            }
          }

          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("tool_execution_start") ?? []) {
              try {
                await fn(
                  {
                    type: "tool_execution_start",
                    toolCallId: call.id,
                    toolName: call.name,
                    args: currentArgs,
                  },
                  ctx,
                );
              } catch {
                // Observational.
              }
            }
          }

          await persistDirtyEntries(state, undefined, context);
          return argsMutated ? { arguments: currentArgs } : undefined;
        },

        afterTool: async (call, result, api, context) => {
          if (scopedFactories.length === 0) return undefined;
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          const doc = await api.snapshot(PiExtensionEntriesDoc, api.conversationId, context);
          const state = await getOrCreateConversationState(api.conversationId, meta, doc);
          if (options.getContextUsage) {
            state.lastContextUsage = await options.getContextUsage(api.conversationId).catch(() => state.lastContextUsage);
          }
          const ctx = makeExtensionContext(state, meta);
          let currentResult: ToolExecutionResult = result;
          let changed = false;

          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("tool_result") ?? []) {
              try {
                const res = (await fn(
                  {
                    type: "tool_result",
                    toolCallId: call.id,
                    toolName: call.name,
                    input: call.arguments,
                    content: currentResult.output ?? [],
                    details: currentResult.details,
                    isError: Boolean(currentResult.isError),
                  },
                  ctx,
                )) as { content?: unknown; details?: unknown; isError?: boolean } | undefined;
                if (res && typeof res === "object") {
                  currentResult = {
                    ...currentResult,
                    ...(res.content !== undefined ? { output: normalizeToolContent(res.content) } : {}),
                    ...(res.details !== undefined ? { details: safeJsonValue(res.details) } : {}),
                    ...(typeof res.isError === "boolean" ? { isError: res.isError } : {}),
                  };
                  changed = true;
                }
              } catch {
                // Keep previous result on hook error.
              }
            }
          }

          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("tool_execution_end") ?? []) {
              try {
                await fn(
                  {
                    type: "tool_execution_end",
                    toolCallId: call.id,
                    toolName: call.name,
                    result: { content: currentResult.output ?? [], details: currentResult.details },
                    isError: Boolean(currentResult.isError),
                  },
                  ctx,
                );
              } catch {
                // Observational.
              }
            }
          }

          await persistDirtyEntries(state, undefined, context);
          return changed ? currentResult : undefined;
        },
      }),

      hook(CompactionTask, {
        beforeCompact: async (compaction, api, context) => {
          if (scopedFactories.length === 0) return undefined;
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          const doc = await api.snapshot(PiExtensionEntriesDoc, api.conversationId, context);
          const state = await getOrCreateConversationState(api.conversationId, meta, doc);
          if (options.getContextUsage) {
            state.lastContextUsage = await options.getContextUsage(api.conversationId).catch(() => state.lastContextUsage);
          }
          const ctx = makeExtensionContext(state, meta);
          for (const inst of state.instances) {
            for (const fn of inst.handlers.get("session_before_compact") ?? []) {
              try {
                const res = (await fn(
                  {
                    type: "session_before_compact",
                    preparation: {
                      messagesToSummarize: compaction.messages,
                      firstKeptEntryId: String(compaction.firstKept),
                    },
                    branchEntries: state.entries,
                    customInstructions: compaction.instructions,
                    signal: state.abortController.signal,
                  },
                  ctx,
                )) as { cancel?: boolean; compaction?: { summary?: string } } | undefined;
                if (res?.cancel) {
                  await persistDirtyEntries(state, undefined, context);
                  return { kind: "decline" as const };
                }
                if (typeof res?.compaction?.summary === "string") {
                  await persistDirtyEntries(state, undefined, context);
                  return { kind: "summary" as const, summary: res.compaction.summary };
                }
              } catch {
                // Ignore failing compaction hook.
              }
            }
          }
          await persistDirtyEntries(state, undefined, context);
          return undefined;
        },
      }),
    ],
  });

  const summary: PiExtensionBridgeSummary = {
    durableLoaded: durableExtensions.length,
    providerOnlyLoaded: providerShardInstances.length,
    scopedLoaded: scopedFactories.length,
    providersRegistered: [...providersRegistered],
    toolsRegistered: [...customToolNames],
    toolsOverridden: [...overriddenToolNames],
    commandsRegistered: [...discoveredCommands.keys()],
    shortcutsRegistered: [...discoveredShortcuts.values()].map((s) => s.shortcut),
    markdownTransformersRegistered,
    discoveredResources,
    classified,
    errors,
  };

  return {
    durableExtensions,
    providerBridgeExtension,
    bridgeExtension,
    wrappedModels,
    customToolNames,
    overriddenToolNames,
    discoveredResources,
    hasMarkdownTransformers: markdownTransformersRegistered > 0,
    summary,
    listCommands: () => [...discoveredCommands.values()],
    runCommand: async (conversationId, meta, name, args, context) => {
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      let command: RegisteredCommand | undefined;
      for (let i = state.instances.length - 1; i >= 0; i--) {
        const found = state.instances[i]!.commands.get(name);
        if (found) {
          command = found;
          break;
        }
      }
      if (!command) return { handled: false };
      const notifications: string[] = [];
      const baseCtx = makeExtensionContext(state, meta);
      const cmdCtx = extendContext(baseCtx, {
        ui: {
          ...baseCtx.ui,
          notify: (msg: string) => {
            notifications.push(String(msg));
          },
        },
        waitForIdle: async () => {
          if (!state.runActive) return;
          await new Promise<void>((resolve) => {
            state.idleWaiters.add(resolve);
          });
        },
        newSession: async () => ({ cancelled: true }),
        fork: async () => ({ cancelled: true }),
        navigateTree: async () => ({ cancelled: true }),
        switchSession: async () => ({ cancelled: true }),
        reload: async () => {},
      });
      await command.handler(args, cmdCtx as never);
      await persistDirtyEntries(state, undefined, context);
      return {
        handled: true,
        ...(notifications.length > 0 ? { output: notifications.join("\n") } : {}),
      };
    },
    listShortcuts: () => [...discoveredShortcuts.values()],
    runShortcut: async (conversationId, meta, shortcut, context) => {
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const normalized = shortcut.trim().toLowerCase();
      let matched: ScopedShortcutRegistration | undefined;
      for (let i = state.instances.length - 1; i >= 0; i--) {
        const found = state.instances[i]!.shortcuts.get(normalized);
        if (found) {
          matched = found;
          break;
        }
      }
      if (!matched) return { handled: false };
      const notifications: string[] = [];
      const baseCtx = makeExtensionContext(state, meta);
      const scCtx = extendContext(baseCtx, {
        ui: {
          ...baseCtx.ui,
          notify: (msg: string) => {
            notifications.push(String(msg));
          },
        },
      });
      await matched.handler(scCtx as never);
      await persistDirtyEntries(state, undefined, context);
      return {
        handled: true,
        ...(notifications.length > 0 ? { output: notifications.join("\n") } : {}),
      };
    },
    transformMarkdown: async (conversationId, meta, markdown, messageType, extra, context) => {
      if (markdownTransformersRegistered === 0 || meta.piExtensionsEnabled === false) {
        return markdown;
      }
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      let current = markdown;
      const transformCtx: Record<string, unknown> = {
        messageType,
        ...(extra?.messageId !== undefined ? { messageId: extra.messageId } : {}),
        ...(extra?.timestamp !== undefined ? { timestamp: extra.timestamp } : {}),
      };
      for (const inst of state.instances) {
        for (const reg of inst.markdownTransformers) {
          if (!reg.messageTypes.has(messageType)) continue;
          try {
            const next = reg.transformer(current, transformCtx);
            if (typeof next === "string") current = next;
          } catch {
            // Isolate failing markdown transformer.
          }
        }
      }
      return current;
    },
    emitInput: async (conversationId, meta, content, context) => {
      if (scopedFactories.length === 0 || meta.piExtensionsEnabled === false) {
        return { action: "continue" };
      }
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const ctx = makeExtensionContext(state, meta);
      let text =
        typeof content === "string"
          ? content
          : content
              .filter((b): b is { type: "text"; text: string } => b.type === "text")
              .map((b) => b.text)
              .join("\n");
      let images =
        typeof content === "string"
          ? undefined
          : content.filter((b): b is { type: "image"; data: string; mimeType: string } => b.type === "image");
      let transformed = false;

      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("input") ?? []) {
          try {
            const res = (await fn(
              {
                type: "input",
                text,
                ...(images?.length ? { images } : {}),
                source: "interactive",
              },
              ctx,
            )) as
              | {
                  action?: "continue" | "transform" | "handled";
                  text?: string;
                  images?: Array<{ type: "image"; data: string; mimeType: string }>;
                }
              | undefined;
            if (!res) continue;
            if (res.action === "handled") {
              await persistDirtyEntries(state, undefined, context);
              return { action: "handled" };
            }
            if (res.action === "transform") {
              if (typeof res.text === "string") text = res.text;
              if (Array.isArray(res.images)) images = res.images;
              transformed = true;
            }
          } catch {
            // Keep existing content if extension input hook throws.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
      if (!transformed) return { action: "continue" };
      if (images?.length) {
        return { action: "transform", content: [{ type: "text", text }, ...images] };
      }
      return { action: "transform", content: text };
    },
    emitModelSelect: async (conversationId, meta, model, previousModel, source, context) => {
      if (scopedFactories.length === 0 || meta.piExtensionsEnabled === false) return;
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const prev = previousModel ?? state.currentModel;
      if (model) state.currentModel = model;
      const ctx = makeExtensionContext(state, meta, undefined, model);
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("model_select") ?? []) {
          try {
            await fn({ type: "model_select", model, previousModel: prev, source }, ctx);
          } catch {
            // Observational.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
    },
    emitThinkingSelect: async (conversationId, meta, thinkingLevel, previousThinkingLevel, context) => {
      if (scopedFactories.length === 0 || meta.piExtensionsEnabled === false) return;
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const prev = previousThinkingLevel ?? state.currentThinking;
      state.currentThinking = thinkingLevel;
      const ctx = makeExtensionContext(state, meta);
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("thinking_level_select") ?? []) {
          try {
            await fn(
              { type: "thinking_level_select", thinkingLevel, previousThinkingLevel: prev },
              ctx,
            );
          } catch {
            // Observational.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
    },
    emitSessionCompact: async (conversationId, meta, outcome, context) => {
      if (scopedFactories.length === 0 || meta.piExtensionsEnabled === false) return;
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const ctx = makeExtensionContext(state, meta);
      const eventName = outcome.ok ? "session_compact" : "session_compact_failed";
      const payload = outcome.ok
        ? { type: "session_compact", compactionEntry: { summary: outcome.summary ?? "" }, fromExtension: false }
        : { type: "session_compact_failed", error: outcome.error };
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get(eventName) ?? []) {
          try {
            await fn(payload, ctx);
          } catch {
            // Observational.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
    },
    emitSessionBeforeFork: async (conversationId, meta, entryId, context) => {
      if (scopedFactories.length === 0 || meta.piExtensionsEnabled === false) return { cancel: false };
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const ctx = makeExtensionContext(state, meta);
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("session_before_fork") ?? []) {
          try {
            const res = (await fn({ type: "session_before_fork", entryId: String(entryId), position: "at" }, ctx)) as
              | { cancel?: boolean }
              | undefined;
            if (res?.cancel) {
              await persistDirtyEntries(state, undefined, context);
              return { cancel: true };
            }
          } catch {
            // Non-fatal.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
      return { cancel: false };
    },
    emitSessionBeforeTree: async (conversationId, meta, entryId, context) => {
      if (scopedFactories.length === 0 || meta.piExtensionsEnabled === false) return { cancel: false };
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const ctx = makeExtensionContext(state, meta);
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("session_before_tree") ?? []) {
          try {
            const res = (await fn(
              {
                type: "session_before_tree",
                preparation: {
                  targetId: String(entryId),
                  oldLeafId: state.entries.at(-1)?.id ?? null,
                  commonAncestorId: null,
                  entriesToSummarize: [],
                  userWantsSummary: false,
                },
                signal: state.abortController.signal,
              },
              ctx,
            )) as { cancel?: boolean } | undefined;
            if (res?.cancel) {
              await persistDirtyEntries(state, undefined, context);
              return { cancel: true };
            }
          } catch {
            // Non-fatal.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
      return { cancel: false };
    },
    emitSessionTree: async (conversationId, meta, entryId, context) => {
      if (scopedFactories.length === 0 || meta.piExtensionsEnabled === false) return;
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const ctx = makeExtensionContext(state, meta);
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("session_tree") ?? []) {
          try {
            await fn({ type: "session_tree", newLeafId: String(entryId), oldLeafId: null }, ctx);
          } catch {
            // Observational.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
    },
    emitSessionBeforeSwitch: async (conversationId, meta, reason, targetConversationId, context) => {
      if (scopedFactories.length === 0 || meta.piExtensionsEnabled === false) return { cancel: false };
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const ctx = makeExtensionContext(state, meta);
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("session_before_switch") ?? []) {
          try {
            const res = (await fn(
              {
                type: "session_before_switch",
                reason,
                ...(targetConversationId ? { targetSessionFile: targetConversationId } : {}),
              },
              ctx,
            )) as { cancel?: boolean } | undefined;
            if (res?.cancel) {
              await persistDirtyEntries(state, undefined, context);
              return { cancel: true };
            }
          } catch {
            // Non-fatal.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
      return { cancel: false };
    },
    emitSessionInfoChanged: async (conversationId, meta, name, context) => {
      if (scopedFactories.length === 0 || meta.piExtensionsEnabled === false) return;
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      state.sessionName = name;
      const ctx = makeExtensionContext(state, meta);
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("session_info_changed") ?? []) {
          try {
            await fn({ type: "session_info_changed", name }, ctx);
          } catch {
            // Observational.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
    },
    emitUiPromptLifecycle: async (conversationId, meta, phase, kind, title, context) => {
      if (scopedFactories.length === 0 || meta?.piExtensionsEnabled === false) return;
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      await emitUiPromptEventToState(state, meta, phase, kind, title);
      await persistDirtyEntries(state, undefined, context);
    },
    updateClientUiState: (conversationId, patch) => {
      const state = convStates.get(conversationId);
      if (!state) return;
      if (patch.editorText !== undefined) state.editorText = patch.editorText;
      if (patch.toolsExpanded !== undefined) state.toolsExpanded = patch.toolsExpanded;
    },
    setConversationTools: (conversationId, policy) => {
      if (scopedFactories.length === 0) return;
      const copy: ConversationToolPolicy = {
        modelTools: [...policy.modelTools],
        callableTools: [...policy.callableTools],
        fullCodeMode: policy.fullCodeMode,
      };
      const state = convStates.get(conversationId);
      if (state) {
        state.toolPolicy = copy;
        if (policy.fabricExecTool) state.fabricExecTool = policy.fabricExecTool;
      }
    },
    emitUserBash: async (conversationId, meta, command, cwd, context) => {
      if (scopedFactories.length === 0 || meta?.piExtensionsEnabled === false) {
        return { handled: false, command };
      }
      const state =
        conversationId !== undefined
          ? await getOrCreateConversationState(conversationId, meta, undefined, context)
          : undefined;
      const instances = state?.instances ?? [];
      if (instances.length === 0) return { handled: false, command };
      const ctx = makeExtensionContext(state, meta);
      let currentCommand = command;
      for (const inst of instances) {
        for (const fn of inst.handlers.get("user_bash") ?? []) {
          try {
            const res = (await fn(
              { type: "user_bash", command: currentCommand, excludeFromContext: false, cwd },
              ctx,
            )) as { result?: { output?: string; exitCode?: number }; command?: string } | undefined;
            if (res?.result) {
              if (state) await persistDirtyEntries(state, undefined, context);
              return {
                handled: true,
                exitCode: typeof res.result.exitCode === "number" ? res.result.exitCode : 0,
                output: typeof res.result.output === "string" ? res.result.output : "",
              };
            }
            if (typeof res?.command === "string") {
              currentCommand = res.command;
            }
          } catch {
            // Fall through to normal bash execution.
          }
        }
      }
      if (state) await persistDirtyEntries(state, undefined, context);
      return { handled: false, command: currentCommand };
    },
    notifyRunAborted: async (conversationId, meta, context) => {
      const state = convStates.get(conversationId);
      if (!state) return;
      state.runActive = false;
      for (const resolve of [...state.idleWaiters]) {
        state.idleWaiters.delete(resolve);
        resolve();
      }
      const ctx = makeExtensionContext(state, meta);
      for (const inst of state.instances) {
        for (const fn of inst.handlers.get("agent_end") ?? []) {
          try {
            await fn({ type: "agent_end", messages: [] }, ctx);
          } catch {
            // Observational.
          }
        }
      }
      await persistDirtyEntries(state, undefined, context);
    },
    routeChildQuestion: async (conversationId, meta, request, routeOptions, context) => {
      const state = await getOrCreateConversationState(conversationId, meta, undefined, context);
      const store = options.resolveDecisionStore?.(state.cwd, state.projectRoot);
      const renderers = state.questionRenderers.active(routeOptions.questionRenderers);
      // Pi's editor API has no dialog signal. Retire its prompt even when a timeout
      // or an external decision finishes the question before the editor returns.
      const lifetime = new AbortController();
      const signal = AbortSignal.any([request.signal, lifetime.signal]);
      try {
        return await routeChildQuestion(request, {
          context: makeExtensionContext(state, meta, signal),
          ...(store ? { store } : {}),
          ...(renderers ? { renderers } : {}),
        });
      } finally {
        lifetime.abort();
      }
    },
    evictConversation: (id) => evictConversation(id),
    close: async () => {
      for (const id of [...convStates.keys()]) {
        await evictConversation(id);
      }
      for (const bus of probeBuses) bus.clear();
    },
  };
}
