import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatShortLockOwner,
  reapStaleShortLock,
  recordOwnerLiveness,
  releaseShortLock,
  tryAcquireShortLock,
} from "../core/atomic-write.js";
import { resolveScriptRuntime } from "../agents/transports/process-utils.js";
import {
  DAEMON_PROTOCOL_VERSION,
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
  type DaemonConversationKind,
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
  type DaemonRpcResponse,
  type DaemonRunCommandParams,
  type DaemonRunShortcutParams,
  type DaemonShortcutInfo,
  type DaemonStatusSnapshot,
  type DaemonSubmitParams,
  type DaemonSyncUiClientStateParams,
  type DaemonTransformMarkdownParams,
  type DaemonUiEffect,
  type DaemonUiPromptRequest,
  type DaemonUiStateSnapshot,
  type DaemonWatchParams,
  type DaemonWireMessage,
} from "./protocol.js";
import type { AgentUsage } from "../agents/types.js";

export interface DaemonClientOptions {
  agentDir?: string;
  runtimeDir?: string;
  stateDir?: string;
  buildHash?: string;
  maxShards?: number;
  idleExitMs?: number;
  contextRetentionMs?: number;
  documentRetentionMs?: number;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface DaemonSettlementEvent {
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

export interface DaemonClientWatchHandlers {
  onSnapshot?: (view: unknown) => void;
  onDelta?: (ops: unknown[], retired?: boolean) => void;
  onEnd?: (reason: string, error?: string) => void;
  onApprovalRequest?: (approval: DaemonPendingApproval) => void;
  onSubmissionSettled?: (event: DaemonSettlementEvent) => void;
  onUiEffect?: (effect: DaemonUiEffect) => void;
  onUiState?: (state: DaemonUiStateSnapshot) => void;
  onUiPromptRequest?: (prompt: DaemonUiPromptRequest) => void;
  onUiPromptCancelled?: (requestId: string) => void;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const processAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const readLiveDaemonOwner = (paths: DaemonPaths): DaemonOwnerRecord | undefined => {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.ownerPath, "utf8")) as Partial<DaemonOwnerRecord>;
    if (
      raw.format !== 1 ||
      typeof raw.pid !== "number" ||
      typeof raw.token !== "string" ||
      typeof raw.socketPath !== "string"
    ) {
      return undefined;
    }
    if (recordOwnerLiveness(raw, { legacyAlive: processAlive }) === "dead") return undefined;
    if (process.platform !== "win32" && !fs.existsSync(raw.socketPath)) return undefined;
    return raw as DaemonOwnerRecord;
  } catch {
    return undefined;
  }
};

/**
 * Pure-Node IPC client for the shared `pi-fabric` durable daemon.
 * Never imports `@earendil-works/pi-coding-agent` or `@earendil-works/pi-durable`.
 */
export class FabricDaemonClient {
  readonly paths: DaemonPaths;
  readonly owner: DaemonOwnerRecord;
  readonly #socket: net.Socket;
  readonly #requestTimeoutMs: number;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  readonly #subscriptions = new Map<string, DaemonClientWatchHandlers>();
  #nextId = 1;
  #closed = false;

  private constructor(paths: DaemonPaths, owner: DaemonOwnerRecord, socket: net.Socket, requestTimeoutMs: number) {
    this.paths = paths;
    this.owner = owner;
    this.#socket = socket;
    this.#requestTimeoutMs = requestTimeoutMs;

    const decoder = new NdjsonDecoder();
    socket.on("data", (chunk: Buffer) => {
      let messages: DaemonWireMessage[];
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        this.#failAll(error instanceof Error ? error : new Error(String(error)));
        socket.destroy();
        return;
      }
      for (const msg of messages) {
        if (msg.type === "res") this.#handleResponse(msg);
        else if (msg.type === "event") this.#handleEvent(msg);
      }
    });
    socket.on("close", () => this.#failAll(new Error("Daemon connection closed")));
    socket.on("error", (error) => this.#failAll(error));
  }

  /** Connect to an already-running shared daemon, or return undefined if none is live. */
  static async connectExisting(options: DaemonClientOptions = {}): Promise<FabricDaemonClient | undefined> {
    const paths = resolveDaemonPaths(options);
    const owner = readLiveDaemonOwner(paths);
    if (!owner) return undefined;
    try {
      return await FabricDaemonClient.#connectWithOwner(paths, owner, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    } catch {
      return undefined;
    }
  }

  /** Connect to the shared daemon, starting it lazily under an exclusive start lock if needed. */
  static async ensureConnected(options: DaemonClientOptions = {}): Promise<FabricDaemonClient> {
    const existing = await FabricDaemonClient.connectExisting(options);
    if (existing) return existing;

    const paths = resolveDaemonPaths(options);
    fs.mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });

    const deadline = Date.now() + (options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    const lockToken = `start-${process.pid}-${Date.now()}-${randomUUID()}`;
    let launched = false;
    let spawnedExit: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | undefined;

    while (Date.now() < deadline) {
      const live = await FabricDaemonClient.connectExisting(options);
      if (live) return live;
      if (spawnedExit) break;

      if (!launched) {
        reapStaleShortLock(paths.lockPath, { staleMs: 15_000 });
        if (tryAcquireShortLock(paths.lockPath, formatShortLockOwner(lockToken))) {
          try {
            const recheck = await FabricDaemonClient.connectExisting(options);
            if (recheck) return recheck;
            const child = await FabricDaemonClient.#spawnDaemon(paths, options);
            child.once("exit", (code, signal) => {
              spawnedExit = { code, signal };
            });
            child.once("error", (error) => {
              spawnedExit = { code: null, signal: null, error };
            });
            child.unref();
            launched = true;

            // Hold start.lock until the spawned daemon is reachable (or exits)
            // so concurrent cold starts never race to spawn duplicate daemons.
            while (Date.now() < deadline) {
              const spawnedReady = await FabricDaemonClient.connectExisting(options);
              if (spawnedReady) return spawnedReady;
              if (spawnedExit) break;
              await delay(50);
            }
          } finally {
            releaseShortLock(paths.lockPath, lockToken);
          }
        }
      }
      await delay(50);
    }

    const lateReady = await FabricDaemonClient.connectExisting(options);
    if (lateReady) return lateReady;

    const logTail = (() => {
      try {
        return fs.readFileSync(paths.logPath, "utf8").slice(-1_000).trim();
      } catch {
        return "";
      }
    })();
    throw new Error(
      `Timed out waiting for pi-fabric daemon at ${paths.socketPath}${logTail ? `:\n${logTail}` : ""}`,
    );
  }

  static async #spawnDaemon(paths: DaemonPaths, options: DaemonClientOptions): Promise<ChildProcess> {
    const entry = resolveDaemonEntry("bootstrap", import.meta.url);
    const runtime = await resolveScriptRuntime({ requireNode: true });
    const args: string[] = [
      ...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []),
      entry,
      "--agent-dir", paths.agentDir,
      "--runtime-dir", paths.runtimeDir,
      "--state-dir", paths.stateDir,
      "--build-hash", paths.buildHash,
    ];
    if (options.maxShards !== undefined) args.push("--max-shards", String(options.maxShards));
    if (options.idleExitMs !== undefined) args.push("--idle-exit-ms", String(options.idleExitMs));
    if (options.contextRetentionMs !== undefined) args.push("--context-retention-ms", String(options.contextRetentionMs));
    if (options.documentRetentionMs !== undefined) args.push("--document-retention-ms", String(options.documentRetentionMs));

    const logFd = fs.openSync(paths.logPath, "a", 0o600);
    try {
      return spawn(runtime, args, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        windowsHide: true,
      });
    } finally {
      fs.closeSync(logFd);
    }
  }

  static async #connectWithOwner(
    paths: DaemonPaths,
    owner: DaemonOwnerRecord,
    requestTimeoutMs: number,
  ): Promise<FabricDaemonClient> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const conn = net.createConnection(owner.socketPath);
      const timer = setTimeout(() => {
        conn.destroy();
        reject(new Error(`Daemon socket connect timed out: ${owner.socketPath}`));
      }, 5_000);
      conn.once("connect", () => {
        clearTimeout(timer);
        conn.off("error", onError);
        resolve(conn);
      });
      const onError = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      conn.once("error", onError);
    });
    const client = new FabricDaemonClient(paths, owner, socket, requestTimeoutMs);
    try {
      await client.call("hello", { token: owner.token, protocolVersion: DAEMON_PROTOCOL_VERSION });
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  #handleResponse(res: DaemonRpcResponse): void {
    const pending = this.#pending.get(res.id);
    if (!pending) return;
    this.#pending.delete(res.id);
    clearTimeout(pending.timer);
    if (res.ok) pending.resolve(res.result);
    else pending.reject(new Error(res.error?.message ?? "Daemon RPC failed"));
  }

  #handleEvent(msg: DaemonRpcEvent): void {
    const handlers = this.#subscriptions.get(msg.subscriptionId);
    if (!handlers) return;
    const ev = msg.event;
    switch (ev.kind) {
      case "watch_snapshot":
        handlers.onSnapshot?.(ev.view);
        break;
      case "watch_delta":
        handlers.onDelta?.(ev.ops, ev.retired);
        break;
      case "watch_end":
        this.#subscriptions.delete(msg.subscriptionId);
        handlers.onEnd?.(ev.reason, ev.error);
        break;
      case "approval_request":
        handlers.onApprovalRequest?.(ev.approval);
        break;
      case "submission_settled":
        handlers.onSubmissionSettled?.({
          conversationId: ev.conversationId,
          submissionId: ev.submissionId,
          status: ev.status,
          ...(ev.reason ? { reason: ev.reason } : {}),
          ...(ev.answerEntryId !== undefined ? { answerEntryId: ev.answerEntryId } : {}),
          ...(ev.text !== undefined ? { text: ev.text } : {}),
          ...(ev.structured !== undefined ? { structured: ev.structured } : {}),
          ...(ev.error ? { error: ev.error } : {}),
          ...(ev.usage ? { usage: ev.usage } : {}),
        });
        break;
      case "ui_effect":
        handlers.onUiEffect?.(ev.effect);
        break;
      case "ui_state":
        handlers.onUiState?.(ev.state);
        break;
      case "ui_prompt_request":
        handlers.onUiPromptRequest?.(ev.prompt);
        break;
      case "ui_prompt_cancelled":
        handlers.onUiPromptCancelled?.(ev.requestId);
        break;
    }
  }

  #failAll(error: Error): void {
    this.#closed = true;
    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const [subId, handlers] of this.#subscriptions) {
      this.#subscriptions.delete(subId);
      handlers.onEnd?.("failed", error.message);
    }
  }

  get closed(): boolean {
    return this.#closed || this.#socket.destroyed;
  }

  call<T = unknown>(method: string, params?: unknown, timeoutMs = this.#requestTimeoutMs): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Daemon client is closed"));
    return new Promise<T>((resolve, reject) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Daemon RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.#socket.write(encodeWireMessage({ type: "req", id, method, ...(params !== undefined ? { params } : {}) }));
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  ping(): Promise<{ ok: boolean; pid: number; now: number }> {
    return this.call("ping");
  }

  status(): Promise<DaemonStatusSnapshot> {
    return this.call("status");
  }

  shutdown(): Promise<{ ok: boolean }> {
    return this.call("shutdown");
  }

  listModels(refresh = false): Promise<{ models: DaemonModelSummary[]; defaultModel?: string }> {
    return this.call("models.list", { refresh });
  }

  listCommands(): Promise<{ commands: DaemonCommandInfo[] }> {
    return this.call("commands.list");
  }

  runCommand(params: DaemonRunCommandParams): Promise<{ handled: boolean; output?: string }> {
    return this.call("conversation.command", params);
  }

  listShortcuts(): Promise<{ shortcuts: DaemonShortcutInfo[] }> {
    return this.call("shortcuts.list");
  }

  runShortcut(params: DaemonRunShortcutParams): Promise<{ handled: boolean; output?: string }> {
    return this.call("conversation.shortcut", params);
  }

  listResources(): Promise<DaemonDiscoveredResources> {
    return this.call("resources.list");
  }

  markdownCapabilities(): Promise<{ hasTransformers: boolean }> {
    return this.call("markdown.capabilities");
  }

  transformMarkdown(params: DaemonTransformMarkdownParams): Promise<{ markdown: string }> {
    return this.call("conversation.transformMarkdown", params);
  }

  beforeSwitch(params: DaemonBeforeSwitchParams): Promise<{ cancel: boolean }> {
    return this.call("conversation.beforeSwitch", params);
  }

  answerUiPrompt(params: DaemonAnswerUiPromptParams): Promise<{ accepted: boolean }> {
    return this.call("conversation.answerUiPrompt", params);
  }

  syncUiClientState(params: DaemonSyncUiClientStateParams): Promise<{ ok: boolean }> {
    return this.call("conversation.syncUiState", params);
  }

  createConversation(params: DaemonCreateConversationParams): Promise<DaemonConversationSummary> {
    return this.call("conversation.create", params);
  }

  getConversation(conversationId: string): Promise<DaemonConversationSummary> {
    return this.call("conversation.get", { conversationId });
  }

  latestConversation(cwd: string, kind: DaemonConversationKind = "session"): Promise<DaemonConversationSummary | null> {
    return this.call("conversation.latest", { cwd: path.resolve(cwd), kind });
  }

  listConversations(params: DaemonListConversationsParams = {}): Promise<{ conversations: DaemonConversationSummary[] }> {
    return this.call("conversation.list", params);
  }

  submit(params: DaemonSubmitParams): Promise<{ submissionId: number; conversationId: string }> {
    return this.call("conversation.submit", params);
  }

  continueConversation(conversationId: string): Promise<{ submissionId: number; conversationId: string }> {
    return this.call("conversation.continue", { conversationId });
  }

  wait(conversationId: string, timeoutMs = 15 * 60_000): Promise<DaemonSettlementEvent> {
    return this.call("conversation.wait", { conversationId, timeoutMs }, timeoutMs + 5_000);
  }

  abort(conversationId: string): Promise<{ ok: boolean }> {
    return this.call("conversation.abort", { conversationId });
  }

  configure(params: DaemonConfigureParams): Promise<DaemonConversationSummary> {
    return this.call("conversation.configure", params);
  }

  compact(conversationId: string, instructions?: string): Promise<{ taskId: number }> {
    return this.call("conversation.compact", { conversationId, ...(instructions ? { instructions } : {}) });
  }

  fork(conversationId: string, entryId: number, newId?: string, name?: string): Promise<DaemonConversationSummary> {
    return this.call("conversation.fork", {
      conversationId,
      entryId,
      ...(newId ? { newId } : {}),
      ...(name ? { name } : {}),
    });
  }

  entries(params: DaemonEntriesParams): Promise<{ items: unknown[]; next?: unknown }> {
    return this.call("conversation.entries", params);
  }

  async watch(params: DaemonWatchParams, handlers: DaemonClientWatchHandlers): Promise<{ subscriptionId: string; conversationId: string; stop(): Promise<void> }> {
    const subscriptionId = params.subscriptionId ?? randomUUID().slice(0, 16);
    this.#subscriptions.set(subscriptionId, handlers);
    let res: { subscriptionId: string; conversationId: string };
    try {
      res = await this.call<{ subscriptionId: string; conversationId: string }>("conversation.watch", {
        ...params,
        subscriptionId,
      });
    } catch (error) {
      this.#subscriptions.delete(subscriptionId);
      throw error;
    }
    if (res.subscriptionId !== subscriptionId) {
      this.#subscriptions.delete(subscriptionId);
      this.#subscriptions.set(res.subscriptionId, handlers);
    }
    return {
      ...res,
      stop: async () => {
        this.#subscriptions.delete(res.subscriptionId);
        if (!this.closed) {
          await this.call("conversation.unwatch", { subscriptionId: res.subscriptionId }).catch(() => undefined);
        }
      },
    };
  }

  answerApproval(params: DaemonAnswerApprovalParams): Promise<{ result: string }> {
    return this.call("conversation.answerApproval", params);
  }

  execBash(params: DaemonBashExecParams): Promise<{ exitCode: number; output: string }> {
    return this.call("bash.exec", params, (params.timeoutMs ?? 60_000) + 5_000);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.end();
    this.#socket.destroy();
  }
}
