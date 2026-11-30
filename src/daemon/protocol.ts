import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentDir } from "../core/agent-dir.js";
import type { OwnerHeartbeatFields } from "../core/atomic-write.js";
import type { FabricWritePolicy, FabricAgentLineage } from "../agents/child-env.js";
import type { AgentUsage } from "../agents/types.js";
import type { FabricScope } from "../protocol.js";
import type { FabricThinking } from "../thinking.js";

export const DAEMON_PROTOCOL_VERSION = 1 as const;
export const DAEMON_OWNER_FORMAT = 1 as const;
export const DAEMON_ENV_RUNTIME_DIR = "PI_FABRIC_DAEMON_DIR";
export const DAEMON_ENV_STATE_DIR = "PI_FABRIC_DAEMON_STATE_DIR";
export const DAEMON_ENV_SHARDS = "PI_FABRIC_DAEMON_SHARDS";
export const DAEMON_ENV_IDLE_MS = "PI_FABRIC_DAEMON_IDLE_MS";
export const DAEMON_ENV_SHARED = "PI_FABRIC_SHARED_DAEMON";

export const DEFAULT_DAEMON_MAX_SHARDS = 8;
export const DEFAULT_DAEMON_SHARD_SOFT_LIMIT = 64;
export const DEFAULT_DAEMON_IDLE_EXIT_MS = 120_000;
export const DEFAULT_DAEMON_CONTEXT_RETENTION_MS = 60_000;
export const DEFAULT_DAEMON_DOCUMENT_RETENTION_MS = 60_000;

export type DaemonConversationKind = "session" | "agent" | "actor";

export type DaemonConversationStatus =
  | "idle"
  | "running"
  | "waiting"
  | "sleeping"
  | "completed"
  | "failed"
  | "stopped";

export interface DaemonPaths {
  /** Short private dir (mode 0700) holding d.sock, owner.json, start.lock. */
  runtimeDir: string;
  /** Persistent dir (mode 0700) holding index.sqlite and shard-N.sqlite. */
  stateDir: string;
  /** Unix socket path (POSIX) or named pipe (Windows). */
  socketPath: string;
  ownerPath: string;
  lockPath: string;
  logPath: string;
  indexDbPath: string;
  buildHash: string;
  agentDir: string;
}

export interface DaemonOwnerRecord extends OwnerHeartbeatFields {
  format: typeof DAEMON_OWNER_FORMAT;
  protocolVersion: typeof DAEMON_PROTOCOL_VERSION;
  pid: number;
  token: string;
  socketPath: string;
  stateDir: string;
  buildHash: string;
  agentDir: string;
  maxShards: number;
  startedAt: number;
  readyAt: number;
}

export interface DaemonModelSummary {
  provider: string;
  id: string;
  name: string;
  key: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  input: string[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface DaemonConversationSummary {
  id: string;
  shardId: number;
  durableId: string;
  kind: DaemonConversationKind;
  name: string;
  cwd: string;
  projectRoot?: string;
  meshRoot?: string;
  parentId?: string;
  rootId?: string;
  status: DaemonConversationStatus;
  model?: string;
  thinking?: string;
  fullCodeMode: boolean;
  turns: number;
  toolCalls: number;
  usage: AgentUsage;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DaemonShardStatus {
  shardId: number;
  pid: number;
  inProcess: boolean;
  rssBytes: number;
  heapUsedBytes: number;
  activeConversations: number;
  totalConversations: number;
  watchedConversations: number;
}

export interface DaemonStatusSnapshot {
  pid: number;
  protocolVersion: typeof DAEMON_PROTOCOL_VERSION;
  buildHash: string;
  socketPath: string;
  stateDir: string;
  startedAt: number;
  uptimeMs: number;
  connectedClients: number;
  maxShards: number;
  totalConversations: number;
  activeConversations: number;
  totalRssBytes: number;
  shards: DaemonShardStatus[];
}

export interface DaemonCreateConversationParams {
  id?: string;
  kind?: DaemonConversationKind;
  name?: string;
  cwd: string;
  projectRoot?: string;
  meshRoot?: string;
  parentId?: string;
  rootId?: string;
  model?: string;
  provider?: string;
  modelMatch?: "exact" | "fallback";
  thinking?: FabricThinking;
  tools?: readonly string[];
  excludeTools?: readonly string[];
  noTools?: boolean;
  fullCodeMode?: boolean;
  recursive?: boolean;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  maxTurns?: number;
  compaction?: {
    enabled?: boolean;
    reserveTokens?: number;
    keepRecentTokens?: number;
    backgroundTokens?: number;
  };
  writePolicy?: FabricWritePolicy;
  scope?: Readonly<FabricScope>;
  lineage?: FabricAgentLineage;
  approvalMode?: "allow" | "ask";
  /** Whether bridged third-party Pi ExtensionAPI extensions (tools/hooks/sections) are enabled for this conversation (default true). */
  piExtensionsEnabled?: boolean;
  schema?: Record<string, unknown>;
  /** Optional seed messages (e.g. from fork/handoff) to write into the initial transcript. */
  seedMessages?: Array<{ role: "user" | "assistant"; content: unknown; timestamp?: number }>;
  /** Optional explicit shard index override (used by benchmarks/tests). */
  shardId?: number;
}

export interface DaemonSubmitParams {
  conversationId: string;
  content: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  requestId?: string;
  whenBusy?: "followUp" | "steer" | "reject";
  whenIdle?: "reject";
  schema?: Record<string, unknown>;
}

export interface DaemonConfigureParams {
  conversationId: string;
  model?: string | null;
  thinking?: FabricThinking | null;
  tools?: readonly string[] | null;
  fullCodeMode?: boolean;
  cwd?: string;
  name?: string;
  maxTurns?: number | null;
  compaction?: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number; backgroundTokens?: number } | null;
}

export interface DaemonWatchParams {
  conversationId: string;
  subscriptionId?: string;
  window?: { from?: number; min?: number; max?: number };
  /** True when the watcher is an interactive TUI client capable of rendering UI effects and answering blocking UI prompts. */
  interactiveUi?: boolean;
}

export interface DaemonEntriesParams {
  conversationId: string;
  before?: number;
  after?: number;
  limit?: number;
  order?: "ascending" | "descending";
}

export interface DaemonListConversationsParams {
  cwd?: string;
  kind?: DaemonConversationKind;
  parentId?: string;
  rootId?: string;
  status?: DaemonConversationStatus;
  limit?: number;
  offset?: number;
}

export interface DaemonAnswerApprovalParams {
  conversationId: string;
  taskId: number;
  key: string;
  allow: boolean;
  reason?: string;
}

export interface DaemonBashExecParams {
  cwd: string;
  command: string;
  timeoutMs?: number;
  conversationId?: string;
}

export interface DaemonCommandInfo {
  name: string;
  description?: string;
  source: string;
}

export interface DaemonRunCommandParams {
  conversationId: string;
  name: string;
  args?: string;
}

export interface DaemonShortcutInfo {
  shortcut: string;
  description?: string;
  source: string;
}

export interface DaemonRunShortcutParams {
  conversationId: string;
  shortcut: string;
}

export interface DaemonDiscoveredResources {
  skillPaths: string[];
  promptPaths: string[];
  themePaths: string[];
}

export interface DaemonBeforeSwitchParams {
  conversationId: string;
  reason: "new" | "resume";
  targetConversationId?: string;
}

export type DaemonMarkdownMessageType = "user" | "assistant" | "assistant-thinking";

export interface DaemonTransformMarkdownParams {
  conversationId: string;
  markdown: string;
  messageType: DaemonMarkdownMessageType;
  messageId?: string;
  timestamp?: string;
}

export type DaemonUiEffect =
  | { op: "notify"; message: string; level?: "info" | "warning" | "error" }
  | { op: "set_status"; key: string; text?: string }
  | { op: "set_widget"; key: string; lines?: string[]; placement?: "aboveEditor" | "belowEditor" }
  | { op: "set_working_message"; message?: string }
  | { op: "set_working_visible"; visible: boolean }
  | { op: "set_hidden_thinking_label"; label?: string }
  | { op: "set_title"; title: string }
  | { op: "set_editor_text"; text: string }
  | { op: "paste_to_editor"; text: string }
  | { op: "set_tools_expanded"; expanded: boolean };

export interface DaemonUiStateSnapshot {
  statuses: Record<string, string>;
  widgets: Record<string, { lines: string[]; placement: "aboveEditor" | "belowEditor" }>;
  workingMessage?: string;
  workingVisible: boolean;
  hiddenThinkingLabel?: string;
  title?: string;
  editorText?: string;
  toolsExpanded: boolean;
}

export type DaemonUiPromptKind = "select" | "confirm" | "input" | "editor";

export interface DaemonUiPromptRequest {
  requestId: string;
  conversationId: string;
  kind: DaemonUiPromptKind;
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeoutMs?: number;
  requestedAt: number;
}

export interface DaemonAnswerUiPromptParams {
  requestId: string;
  cancelled?: boolean;
  value?: string;
  confirmed?: boolean;
}

export interface DaemonUiPromptResult {
  cancelled: boolean;
  value?: string;
  confirmed?: boolean;
}

export interface DaemonSyncUiClientStateParams {
  conversationId: string;
  editorText?: string;
  toolsExpanded?: boolean;
}

export interface DaemonPendingApproval {
  conversationId: string;
  taskId: number;
  key: string;
  toolName: string;
  arguments: Record<string, unknown>;
  reason: string;
  requestedAt: number;
}

export interface DaemonRpcRequest {
  type: "req";
  id: number;
  method: string;
  params?: unknown;
}

export interface DaemonRpcResponse {
  type: "res";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { message: string; code?: string };
}

export interface DaemonRpcEvent {
  type: "event";
  subscriptionId: string;
  event:
    | { kind: "watch_snapshot"; conversationId: string; view: unknown }
    | { kind: "watch_delta"; conversationId: string; ops: unknown[]; retired?: boolean }
    | { kind: "watch_end"; conversationId: string; reason: string; error?: string }
    | { kind: "approval_request"; approval: DaemonPendingApproval }
    | { kind: "submission_settled"; conversationId: string; submissionId: number; status: "done" | "unanswered"; reason?: string; answerEntryId?: number; text?: string; structured?: unknown; error?: string; usage?: AgentUsage }
    | { kind: "bash_output"; stream: "stdout" | "stderr"; chunk: string }
    | { kind: "ui_effect"; conversationId: string; effect: DaemonUiEffect }
    | { kind: "ui_state"; conversationId: string; state: DaemonUiStateSnapshot }
    | { kind: "ui_prompt_request"; prompt: DaemonUiPromptRequest }
    | { kind: "ui_prompt_cancelled"; conversationId: string; requestId: string };
}

export type DaemonWireMessage = DaemonRpcRequest | DaemonRpcResponse | DaemonRpcEvent;

/**
 * Compute a stable short build tag identifying this pi-fabric installation so
 * multiple Pi and pi-fabric processes using the same package share one daemon,
 * while an upgraded build starts a fresh compatible daemon beside it.
 */
export function computeDaemonBuildHash(moduleUrl = import.meta.url): string {
  try {
    const file = fileURLToPath(moduleUrl);
    const dir = path.dirname(file);
    // Walk up to package.json so source runs and built dist/ builds each get a stable tag.
    let current = dir;
    for (let i = 0; i < 6; i++) {
      const pkg = path.join(current, "package.json");
      if (fs.existsSync(pkg)) {
        const raw = fs.readFileSync(pkg, "utf8");
        const parsed = JSON.parse(raw) as { name?: string; version?: string };
        if (parsed.name === "pi-fabric") {
          const distEntry = path.join(current, "dist", "daemon", "server.js");
          const contentHash = fs.existsSync(distEntry)
            ? createHash("sha256").update(fs.readFileSync(distEntry)).digest("hex").slice(0, 12)
            : createHash("sha256").update(current).digest("hex").slice(0, 12);
          return createHash("sha256")
            .update(`pi-fabric@${parsed.version ?? "0.0.0"}:${contentHash}`)
            .digest("hex")
            .slice(0, 12);
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    // Fallback below.
  }
  return createHash("sha256").update(moduleUrl).digest("hex").slice(0, 12);
}

/**
 * Resolve user-scoped daemon runtime & state paths. Keeps POSIX Unix socket
 * paths well under macOS's 104-byte sun_path limit.
 */
export function resolveDaemonPaths(options: {
  agentDir?: string;
  runtimeDir?: string;
  stateDir?: string;
  buildHash?: string;
} = {}): DaemonPaths {
  const agentDir = path.resolve(options.agentDir ?? resolveAgentDir());
  const buildHash = options.buildHash ?? computeDaemonBuildHash();
  const agentHash = createHash("sha256").update(agentDir).digest("hex").slice(0, 8);
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : createHash("sha256").update(os.userInfo().username).digest("hex").slice(0, 8);

  const envRuntime = process.env[DAEMON_ENV_RUNTIME_DIR]?.trim();
  const envState = process.env[DAEMON_ENV_STATE_DIR]?.trim();

  const runtimeDir = path.resolve(
    options.runtimeDir ??
      (envRuntime || path.join(os.tmpdir(), `pf-${uid}-${agentHash}-${buildHash.slice(0, 8)}`)),
  );
  const stateDir = path.resolve(
    options.stateDir ??
      (envState || path.join(agentDir, "fabric-daemon", buildHash)),
  );

  const pipeKey = createHash("sha256").update(`${runtimeDir}:${uid}:${buildHash}`).digest("hex").slice(0, 16);
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\pi-fabric-${pipeKey}`
    : path.join(runtimeDir, "d.sock");

  return {
    runtimeDir,
    stateDir,
    socketPath,
    ownerPath: path.join(runtimeDir, "owner.json"),
    lockPath: path.join(runtimeDir, "start.lock"),
    logPath: path.join(runtimeDir, "daemon.log"),
    indexDbPath: path.join(stateDir, "index.sqlite"),
    buildHash,
    agentDir,
  };
}

/**
 * Resolve the absolute path to `daemon/bootstrap.{ts,js}` or
 * `daemon/shard-bootstrap.{ts,js}` even when the caller was code-split into
 * `dist/chunks/`.
 */
export function resolveDaemonEntry(name: "bootstrap" | "shard-bootstrap", fromUrl: string): string {
  const fromPath = fileURLToPath(fromUrl);
  const ext = fromPath.endsWith(".ts") ? ".ts" : ".js";
  let dir = path.dirname(fromPath);
  for (let i = 0; i < 4; i++) {
    const direct = path.join(dir, `${name}${ext}`);
    if (fs.existsSync(direct)) return direct;
    const nested = path.join(dir, "daemon", `${name}${ext}`);
    if (fs.existsSync(nested)) return nested;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(path.dirname(fromPath), `${name}${ext}`);
}

/** Serialize one wire message as a single newline-delimited JSON line. */
export function encodeWireMessage(message: DaemonWireMessage): string {
  return `${JSON.stringify(message)}\n`;
}

/** Stateful NDJSON line splitter for socket streams. */
export class NdjsonDecoder {
  #buffer = "";
  readonly #maxLineBytes: number;

  constructor(maxLineBytes = 16 * 1024 * 1024) {
    this.#maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer | string): DaemonWireMessage[] {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.#buffer += text;
    if (Buffer.byteLength(this.#buffer) > this.#maxLineBytes && !this.#buffer.includes("\n")) {
      this.#buffer = "";
      throw new Error(`Daemon IPC line exceeded ${this.#maxLineBytes} bytes`);
    }
    const messages: DaemonWireMessage[] = [];
    for (;;) {
      const nl = this.#buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.#buffer.slice(0, nl).trim();
      this.#buffer = this.#buffer.slice(nl + 1);
      if (!line) continue;
      messages.push(JSON.parse(line) as DaemonWireMessage);
    }
    return messages;
  }
}
