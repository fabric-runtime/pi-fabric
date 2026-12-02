import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  defineDoc,
  defineExtension,
  defineSignal,
  GenerationTask,
  hook,
  section,
  ToolTask,
  type Extension,
  type JsonObject,
  type SignalToken,
} from "@earendil-works/pi-durable";
import { writePolicyDenial, type FabricWritePolicy } from "../agents/write-guard.js";
import type { FabricAgentLineage } from "../agents/child-env.js";
import type { FabricScope } from "../protocol.js";
import { stepDaemonApproval } from "../verified/daemon.js";
import type { DaemonConversationKind, DaemonPendingApproval } from "./protocol.js";
import type { DaemonWorkspaceCache } from "./repo-index.js";

const APPROVAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MUTATING_TOOLS = new Set(["write", "edit", "bash", "powershell", "fabric_exec"]);
const CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"];

export interface DaemonConversationMeta {
  externalId: string;
  kind: DaemonConversationKind;
  name: string;
  cwd: string;
  projectRoot?: string;
  meshRoot?: string;
  parentId?: string;
  rootId?: string;
  fullCodeMode: boolean;
  recursive: boolean;
  modelMatch?: "exact" | "fallback";
  pinnedModel?: string;
  writePolicy?: FabricWritePolicy;
  approvalMode: "allow" | "ask";
  /** Whether bridged third-party Pi ExtensionAPI extensions are enabled for this conversation (default true). */
  piExtensionsEnabled?: boolean;
  scope?: Readonly<FabricScope>;
  lineage?: FabricAgentLineage;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  schema?: Record<string, unknown>;
  createdAt: number;
}

/** Per-conversation policy, identity, and prompt metadata stored durably in the Harness. */
export const FabricMetaDoc = defineDoc<JsonObject>({
  kind: "fabric.daemon.meta",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({
    externalId: "",
    kind: "session",
    name: "session",
    cwd: "",
    fullCodeMode: true,
    recursive: false,
    approvalMode: "allow",
    createdAt: 0,
  }),
  checkpointWhen: () => true,
});

/** Narrow a raw FabricMetaDoc JsonObject snapshot to DaemonConversationMeta. */
export function readFabricMeta(raw: Readonly<JsonObject> | undefined): DaemonConversationMeta | undefined {
  if (!raw || typeof raw.externalId !== "string") return undefined;
  return raw as unknown as DaemonConversationMeta;
}

/** Serialize DaemonConversationMeta into a clean JsonObject without undefined properties. */
export function toFabricMetaJson(meta: DaemonConversationMeta): JsonObject {
  return JSON.parse(JSON.stringify(meta)) as JsonObject;
}

export interface DaemonApprovalValue {
  allow: boolean;
  reason?: string;
}

/** Signal delivered when an attached client or parent answers a parked tool approval gate. */
export const DaemonApprovalSignal: SignalToken<DaemonApprovalValue> = defineSignal({
  name: "fabric.daemon.approval",
  version: 1,
  schema: {
    type: "object",
    properties: {
      allow: { type: "boolean" },
      reason: { type: "string" },
    },
    required: ["allow"],
  },
}) as unknown as SignalToken<DaemonApprovalValue>;

/** Load AGENTS.md / CLAUDE.md files walking up from cwd to projectRoot/filesystem root. */
function loadProjectContextFiles(cwd: string, stopAt?: string): Array<{ path: string; content: string }> {
  if (!cwd) return [];
  const results: Array<{ path: string; content: string }> = [];
  const seen = new Set<string>();
  const resolvedStop = stopAt ? path.resolve(stopAt) : undefined;
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 12; depth++) {
    for (const name of CONTEXT_FILE_NAMES) {
      const candidate = path.join(dir, name);
      if (seen.has(candidate)) continue;
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size > 256 * 1024) continue;
        seen.add(candidate);
        results.unshift({ path: candidate, content: fs.readFileSync(candidate, "utf8").trim() });
        break;
      } catch {
        // Missing or unreadable context file.
      }
    }
    if (resolvedStop && dir === resolvedStop) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return results;
}

export interface PolicyExtensionCallbacks {
  onApprovalRequested?: (approval: DaemonPendingApproval) => void;
  workspaceCache?: DaemonWorkspaceCache;
}

/**
 * Shared daemon policy extension:
 * - Enforces per-conversation `writePolicy` confinement in `ToolTask.beforeTool`
 * - Supports durable `defineSignal`-backed interactive approval gates when `approvalMode === "ask"`
 * - Enforces `modelMatch: "exact"` in `GenerationTask.beforeProviderRequest`
 * - Injects `AGENTS.md` / `CLAUDE.md` project context + custom system prompts via sections
 */
export function createDaemonPolicyExtension(callbacks: PolicyExtensionCallbacks = {}): Extension {
  return defineExtension({
    name: "fabric-daemon-policy",
    sections: [
      section("environment", async (input, context) => {
        const meta = readFabricMeta(await input.read.snapshot(FabricMetaDoc, input.conversationId, context));
        const cwd = input.agent.cwd ?? meta?.cwd;
        const lines: string[] = [];
        if (cwd) lines.push(`Current working directory: ${cwd}`);
        if (meta?.name && meta.kind !== "session") {
          lines.push(`Participant identity: ${meta.name} (${meta.kind}, id: ${meta.externalId})`);
        }
        if (meta?.systemPrompt?.trim()) lines.push("", meta.systemPrompt.trim());
        if (meta?.appendSystemPrompt?.trim()) lines.push("", meta.appendSystemPrompt.trim());
        if (meta?.schema) {
          lines.push(
            "",
            `Your final response must contain only JSON matching this schema, without Markdown fences:\n${JSON.stringify(meta.schema, null, 2)}`,
          );
        }
        return lines.length > 0 ? lines.join("\n") : undefined;
      }),
      section("project_context", async (input, context) => {
        const meta = readFabricMeta(await input.read.snapshot(FabricMetaDoc, input.conversationId, context));
        // Only inject repo AGENTS.md/CLAUDE.md for interactive sessions unless explicitly requested.
        if (!meta || meta.kind !== "session") return undefined;
        const cwd = input.agent.cwd ?? meta.cwd;
        const files = loadProjectContextFiles(cwd, meta.projectRoot);
        if (files.length === 0) return undefined;
        return files.map((file) => `## ${file.path}\n\n${file.content}`).join("\n\n");
      }),
    ],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          if (!meta) return undefined;

          // 1. Evaluate write confinement + approval gate via compiled gdp-wired `daemonApprovalStep`.
          const denial = meta.writePolicy
            ? writePolicyDenial(meta.writePolicy, call.name, call.arguments, meta.cwd || process.cwd())
            : undefined;
          const initial = stepDaemonApproval("None", {
            type: "Request",
            writeDenied: denial !== undefined,
            requiresApproval: meta.approvalMode === "ask" && MUTATING_TOOLS.has(call.name),
            isNested: Boolean(call.parent),
          });
          if (initial.action === "Block") {
            return { block: denial ?? `Blocked ${call.name} by conversation policy` };
          }
          if (initial.action === "Park") {
            const key = createHash("sha256")
              .update(`${api.taskId}:${call.id}:${call.name}:${JSON.stringify(call.arguments)}`)
              .digest("hex")
              .slice(0, 24);
            const state = await api.readSignal(DaemonApprovalSignal, key, context);
            const until = await api.memo<number>(`approval.until.${key}`, api.now() + APPROVAL_TIMEOUT_MS, context);
            if (state === undefined) {
              callbacks.onApprovalRequested?.({
                conversationId: meta.externalId || String(api.conversationId),
                taskId: Number(api.taskId),
                key,
                toolName: call.name,
                arguments: (call.arguments ?? {}) as Record<string, unknown>,
                reason: `Approve ${call.name} call`,
                requestedAt: api.now(),
              });
              return { sleep: { signals: [DaemonApprovalSignal.key(key)], until } };
            }
            const resolved = stepDaemonApproval(
              "Pending",
              state.kind === "expired"
                ? { type: "Expire" }
                : state.value.allow
                  ? { type: "Approve" }
                  : { type: "Deny" },
            );
            if (resolved.action === "Block") {
              return {
                block:
                  state.kind === "expired"
                    ? `Approval for ${call.name} timed out`
                    : (state.value.reason ?? `User denied ${call.name}`),
              };
            }
          }
          return undefined;
        },
        afterTool: async (call, result, api, context) => {
          if (callbacks.workspaceCache && MUTATING_TOOLS.has(call.name)) {
            const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
            callbacks.workspaceCache.invalidateOnToolMutation(
              meta?.cwd || process.cwd(),
              call.name,
              call.arguments as Record<string, unknown> | undefined,
            );
          }
          return result;
        },
      }),
      hook(GenerationTask, {
        beforeProviderRequest: async (request, api, context) => {
          const meta = readFabricMeta(await api.snapshot(FabricMetaDoc, api.conversationId, context));
          if (meta?.modelMatch === "exact" && meta.pinnedModel) {
            const actual = `${request.model.provider}/${request.model.id}`;
            if (actual !== meta.pinnedModel) {
              throw new Error(`Exact model pin violated: expected ${meta.pinnedModel}, got ${actual}`);
            }
          }
          return undefined;
        },
      }),
    ],
  });
}

/** Helper to safely narrow JsonObject payloads passed across providers. */
export const asJsonObject = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
