import fs from "node:fs";
import type { ConversationView } from "@earendil-works/pi-durable";
import type {
  FabricHostedLiveness,
  FabricHostedReporter,
  FabricHostedRunContext,
  FabricHostedRunner,
  FabricRunStopReason,
} from "../agents/runner-registry.js";
import type { AgentUsage } from "../agents/types.js";
import { FabricDaemonClient, type DaemonClientOptions, type DaemonSettlementEvent } from "./client.js";
import { runtimeLoaderDiagnostic } from "../agents/transports/process-utils.js";
import type { DaemonConversationSummary, DaemonPendingApproval } from "./protocol.js";

export interface SharedDaemonLocator {
  version: 1;
  backend: "pi-fabric-daemon";
  conversationId: string;
  requestId: string;
  actorId?: string;
}

interface ActiveWatch {
  stop(): Promise<void>;
  submissionId?: number;
  settled: boolean;
}

const isLocator = (value: unknown): value is SharedDaemonLocator =>
  typeof value === "object" &&
  value !== null &&
  (value as Partial<SharedDaemonLocator>).version === 1 &&
  (value as Partial<SharedDaemonLocator>).backend === "pi-fabric-daemon" &&
  typeof (value as Partial<SharedDaemonLocator>).conversationId === "string" &&
  typeof (value as Partial<SharedDaemonLocator>).requestId === "string";

const usageFromView = (view: ConversationView | undefined): AgentUsage | undefined => {
  const usage = view?.docs?.["pi.usage"] as { models?: Record<string, any>; tools?: Record<string, any> } | undefined;
  if (!usage) return undefined;
  const total: AgentUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const bucket of [usage.models, usage.tools]) {
    if (!bucket) continue;
    for (const item of Object.values(bucket)) {
      total.input += item?.input ?? 0;
      total.output += item?.output ?? 0;
      total.cacheRead += item?.cacheRead ?? 0;
      total.cacheWrite += item?.cacheWrite ?? 0;
      total.cost += item?.cost?.total ?? 0;
    }
  }
  return total;
};

const readPiSeedMessages = (
  sessionFile: string | undefined,
): Array<{ role: "user" | "assistant"; content: unknown; timestamp?: number }> | undefined => {
  if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;
  try {
    const lines = fs.readFileSync(sessionFile, "utf8").split(/\r?\n/);
    const messages: Array<{ role: "user" | "assistant"; content: unknown; timestamp?: number }> = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown; timestamp?: number } };
      if (entry.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant")) {
        messages.push({
          role: entry.message.role,
          content: entry.message.content,
          ...(typeof entry.message.timestamp === "number" ? { timestamp: entry.message.timestamp } : {}),
        });
      }
    }
    return messages.length > 0 ? messages : undefined;
  } catch {
    return undefined;
  }
};

export interface SharedDaemonRunnerOptions extends DaemonClientOptions {
  fullCodeMode?: boolean;
  /** Whether bridged third-party Pi extensions are enabled on child conversations (default true). */
  piExtensionsEnabled?: boolean;
  maxTurnsPerChild?: number;
  projectRoot?: string;
  meshRoot?: string;
  /** Optional already-connected client (used in tests/benchmarks). */
  client?: FabricDaemonClient;
}

export interface SharedDaemonHostedRunner extends FabricHostedRunner {
  close(): void;
}

/**
 * Built-in `FabricHostedRunner` routing eligible `pi-durable` agent and actor
 * runs to the shared sharded `pi-durable` daemon with zero per-agent processes.
 */
export function createSharedDaemonHostedRunner(options: SharedDaemonRunnerOptions = {}): SharedDaemonHostedRunner {
  let clientPromise: Promise<FabricDaemonClient> | undefined = options.client
    ? Promise.resolve(options.client)
    : undefined;
  let ownsClient = !options.client;
  const watches = new Map<string, ActiveWatch>();
  let closed = false;

  const getClient = async (): Promise<FabricDaemonClient> => {
    if (closed) throw new Error("Shared daemon runner is closed");
    const attempt = clientPromise;
    if (attempt) {
      const existing = await attempt.catch(() => undefined);
      if (closed) throw new Error("Shared daemon runner is closed");
      if (existing && !existing.closed) return existing;
      // A concurrent waiter may already have replaced the failed or closed client.
      if (clientPromise !== attempt && clientPromise) return clientPromise;
    }
    clientPromise = FabricDaemonClient.ensureConnected(options);
    ownsClient = true;
    return clientPromise;
  };

  const emitViewUpdate = (
    view: ConversationView,
    reporter: FabricHostedReporter,
    seenEntries: Set<number>,
    seenTools: Set<string>,
  ): void => {
    const live = view.docs?.["pi.live"] as
      | {
          run?: { turns?: number };
          generation?: { message?: { content?: Array<{ type?: string; text?: string }> } };
          tools?: Array<{ callId: string; name: string; status: string }>;
        }
      | undefined;
    const runningTool = live?.tools?.find((t) => t.status === "running" || t.status === "pending");
    const partialText = live?.generation?.message?.content
      ?.filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("");

    reporter.progress({
      ...(typeof live?.run?.turns === "number" ? { turns: live.run.turns } : {}),
      toolCalls: seenTools.size,
      currentTool: runningTool?.name ?? null,
      ...(partialText ? { text: partialText } : {}),
    });

    const usage = usageFromView(view);
    if (usage) reporter.usage(usage);

    for (const entry of view.entries) {
      const id = Number(entry.id);
      if (seenEntries.has(id)) continue;
      seenEntries.add(id);
      for (const msg of (entry.model ?? []) as unknown as Array<Record<string, unknown>>) {
        if (msg.role === "user" || msg.role === "assistant") {
          const textBlocks =
            typeof msg.content === "string"
              ? msg.content
              : Array.isArray(msg.content)
                ? msg.content
                    .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
                : "";
          reporter.transcript({
            type: "message_end",
            message: { role: msg.role, content: textBlocks },
          });
          if (msg.role === "assistant" && Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall") {
                const call = block as { id?: string; name?: string; arguments?: unknown };
                if (call.id && call.name && !seenTools.has(call.id)) {
                  seenTools.add(call.id);
                  reporter.transcript({
                    type: "tool_execution_start",
                    toolCallId: call.id,
                    toolName: call.name,
                    args: call.arguments,
                  });
                }
              }
            }
          }
        } else if (msg.role === "toolResult") {
          reporter.transcript({
            type: "tool_execution_end",
            ...(typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
            toolName: typeof msg.toolName === "string" ? msg.toolName : "tool",
            result: msg.content,
            isError: msg.isError === true,
          });
        }
      }
    }
  };

  const attachWatch = async (
    client: FabricDaemonClient,
    loc: SharedDaemonLocator,
    reporter: FabricHostedReporter,
    matchSubmissionId?: number,
  ): Promise<ActiveWatch> => {
    const { applyImmutable } = await import("@earendil-works/chord/delta");
    let currentView: ConversationView | undefined;
    const seenEntries = new Set<number>();
    const seenTools = new Set<string>();
    const state: ActiveWatch = {
      stop: async () => {},
      ...(matchSubmissionId !== undefined ? { submissionId: matchSubmissionId } : {}),
      settled: false,
    };

    const handleApproval = async (approval: DaemonPendingApproval): Promise<void> => {
      try {
        const answer = await reporter.question({
          method: "confirm",
          title: approval.reason,
          message: `${approval.toolName}(${JSON.stringify(approval.arguments).slice(0, 500)})`,
        });
        const allow =
          "confirmed" in answer
            ? answer.confirmed === true
            : "value" in answer
              ? answer.value === "yes" || answer.value === "true"
              : false;
        await client.answerApproval({
          conversationId: approval.conversationId,
          taskId: approval.taskId,
          key: approval.key,
          allow,
          ...(allow ? {} : { reason: "Approval declined" }),
        });
      } catch {
        await client
          .answerApproval({
            conversationId: approval.conversationId,
            taskId: approval.taskId,
            key: approval.key,
            allow: false,
            reason: "Approval routing failed",
          })
          .catch(() => undefined);
      }
    };

    const handleSettled = (ev: DaemonSettlementEvent): void => {
      if (state.settled) return;
      if (state.submissionId !== undefined && ev.submissionId !== state.submissionId) return;
      state.settled = true;
      watches.delete(loc.requestId);
      void state.stop().catch(() => undefined);
      if (ev.usage) reporter.usage(ev.usage);
      if (ev.error) {
        reporter.finish({
          status: ev.reason === "aborted" ? "stopped" : "failed",
          output: ev.error,
        });
        return;
      }
      reporter.finish({
        status: ev.status === "done" ? "completed" : ev.reason === "aborted" ? "stopped" : "failed",
        output: ev.text ?? "",
        ...(ev.structured !== undefined ? { structured: ev.structured } : {}),
      });
    };

    const handle = await client.watch(
      { conversationId: loc.conversationId, window: { min: 50, max: 100 } },
      {
        onSnapshot: (raw) => {
          currentView = raw as ConversationView;
          emitViewUpdate(currentView, reporter, seenEntries, seenTools);
        },
        onDelta: (ops) => {
          if (!currentView) return;
          try {
            currentView = applyImmutable(currentView as any, ops as any) as ConversationView;
            emitViewUpdate(currentView, reporter, seenEntries, seenTools);
          } catch {
            // Ignore malformed delta frames; next snapshot or settlement recovers.
          }
        },
        onApprovalRequest: (approval) => void handleApproval(approval),
        onSubmissionSettled: handleSettled,
        onEnd: (reason, error) => {
          if (!state.settled && reason === "failed") {
            state.settled = true;
            watches.delete(loc.requestId);
            reporter.fail({ error: error ?? "Shared daemon watch disconnected" });
          }
        },
      },
    );

    state.stop = handle.stop;
    watches.set(loc.requestId, state);
    return state;
  };

  return {
    kind: "hosted",
    id: "pi-durable",
    label: "Pi Durable (Shared Daemon)",
    capabilities: Object.freeze({
      recursiveFabric: true,
      steer: true,
      followUp: true,
      persistentSessions: true,
      kernels: true,
      handoff: true,
      modelDiscovery: true,
      imageInput: true,
      compaction: true,
      questions: true,
      sleep: false,
      writePolicy: true,
    }),

    prepare(context: FabricHostedRunContext): SharedDaemonLocator {
      return {
        version: 1,
        backend: "pi-fabric-daemon",
        // Persistent actors reuse one durable conversation across activations!
        conversationId: context.actorId ? `actor:${context.actorId}` : context.id,
        requestId: context.id,
        ...(context.actorId ? { actorId: context.actorId } : {}),
      };
    },

    async start(locator: unknown, context: FabricHostedRunContext, reporter: FabricHostedReporter): Promise<void> {
      if (!isLocator(locator)) throw new Error("Invalid shared daemon locator");
      const client = await getClient();
      const seedMessages = !context.actorId ? readPiSeedMessages(context.sessionFile) : undefined;
      const conversation = await client.createConversation({
        id: locator.conversationId,
        kind: context.actorId ? "actor" : "agent",
        name: context.actorName ?? context.name,
        cwd: context.cwd,
        ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}),
        ...(options.meshRoot ? { meshRoot: options.meshRoot } : {}),
        ...(context.lineage.parentRunId ? { parentId: context.lineage.parentRunId } : {}),
        ...(context.lineage.rootSessionId ? { rootId: context.lineage.rootSessionId } : {}),
        ...(context.model ? { model: context.model } : {}),
        ...(context.thinking ? { thinking: context.thinking } : {}),
        tools: context.tools,
        noTools: context.tools.length === 0,
        fullCodeMode: options.fullCodeMode ?? true,
        recursive: context.recursive === true,
        ...(options.piExtensionsEnabled !== undefined ? { piExtensionsEnabled: options.piExtensionsEnabled } : {}),
        ...(context.systemPrompt ? { systemPrompt: context.systemPrompt } : {}),
        ...(options.maxTurnsPerChild && options.maxTurnsPerChild > 0 ? { maxTurns: options.maxTurnsPerChild } : {}),
        ...(context.writePolicy ? { writePolicy: context.writePolicy } : {}),
        ...(context.scope ? { scope: context.scope } : {}),
        lineage: context.lineage,
        ...(context.schema ? { schema: context.schema } : {}),
        ...(seedMessages ? { seedMessages } : {}),
      }).catch((error: unknown) => {
        // Older daemons send only the pre-ready exit message over RPC.
        const message = error instanceof Error ? error.message : String(error);
        const loader = runtimeLoaderDiagnostic(/^Shard \d+ exited before ready \([^)]+\): ([\s\S]*)$/.exec(message)?.[1]);
        if (!loader) {
          throw error;
        }
        reporter.fail({
          retryable: false,
          error: "Shard runtime loader failed. Verify Node works. Restart only the affected worker daemon when idle; stopping all daemons also closes interactive windows. " +
            `Diagnostic: ${loader}`,
        });
        return undefined;
      });
      if (!conversation) return;

      const active = await attachWatch(client, locator, reporter);
      const content = context.images?.length
        ? [{ type: "text" as const, text: context.task }, ...context.images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }))]
        : context.task;
      const submitted = await client.submit({
        conversationId: locator.conversationId,
        content,
        requestId: locator.requestId,
        ...(context.schema ? { schema: context.schema } : {}),
      });
      active.submissionId = submitted.submissionId;
    },

    async attach(locator: unknown, _context: FabricHostedRunContext, reporter: FabricHostedReporter): Promise<void> {
      if (!isLocator(locator)) throw new Error("Invalid shared daemon locator");
      const client = await getClient();
      const summary: DaemonConversationSummary = await client.getConversation(locator.conversationId);
      if (summary.status === "completed" || summary.status === "failed" || summary.status === "stopped") {
        reporter.usage(summary.usage);
        const settled = await client.wait(locator.conversationId, 1_000).catch(() => undefined);
        reporter.finish({
          status: summary.status === "completed" ? "completed" : summary.status === "stopped" ? "stopped" : "failed",
          output: settled?.error ?? settled?.text ?? summary.lastError ?? "",
          ...(settled?.structured !== undefined ? { structured: settled.structured } : {}),
        });
        return;
      }
      await attachWatch(client, locator, reporter);
    },

    async liveness(locator: unknown): Promise<FabricHostedLiveness> {
      if (!isLocator(locator)) return "unknown";
      try {
        const client = await getClient();
        const summary = await client.getConversation(locator.conversationId);
        if (summary.status === "running" || summary.status === "waiting") return "running";
        if (summary.status === "sleeping") return "sleeping";
        if (summary.status === "stopped") return "cancelled";
        if (summary.status === "completed" || summary.status === "failed" || summary.status === "idle") return "settled";
        return "unknown";
      } catch {
        return "unknown";
      }
    },

    async stop(locator: unknown, _reason: FabricRunStopReason): Promise<{ confirmed: boolean }> {
      if (!isLocator(locator)) return { confirmed: false };
      const active = watches.get(locator.requestId);
      if (active) {
        active.settled = true;
        watches.delete(locator.requestId);
        await active.stop().catch(() => undefined);
      }
      try {
        const client = await getClient();
        await client.abort(locator.conversationId);
        return { confirmed: true };
      } catch {
        return { confirmed: false };
      }
    },

    async steer(locator: unknown, message: string): Promise<void> {
      if (!isLocator(locator)) throw new Error("Invalid shared daemon locator");
      const client = await getClient();
      await client.submit({ conversationId: locator.conversationId, content: message, whenBusy: "steer" });
    },

    async followUp(locator: unknown, message: string): Promise<void> {
      if (!isLocator(locator)) throw new Error("Invalid shared daemon locator");
      const client = await getClient();
      await client.submit({ conversationId: locator.conversationId, content: message, whenBusy: "followUp" });
    },

    async models() {
      const client = await getClient();
      const { models } = await client.listModels(false);
      return models.map((m) => ({
        runner: "pi-durable",
        provider: m.provider,
        id: m.id,
        name: m.name,
        key: m.key,
      }));
    },

    close(): void {
      closed = true;
      for (const active of watches.values()) {
        void active.stop().catch(() => undefined);
      }
      watches.clear();
      if (ownsClient && clientPromise) {
        void clientPromise.then((c) => c.close()).catch(() => undefined);
      }
    },
  };
}
