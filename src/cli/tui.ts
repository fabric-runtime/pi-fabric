import path from "node:path";
import type { Op } from "@earendil-works/chord/delta";
import {
  Box,
  CombinedAutocompleteProvider,
  Container,
  Editor,
  Key,
  Loader,
  Markdown,
  matchesKey,
  ProcessTerminal,
  SelectList,
  Spacer,
  Text,
  TuiMainScreen,
  type Component,
  type OverlayHandle,
  type SelectItem,
  type SlashCommand,
} from "@earendil-works/pi-tui";
import type { ConversationView, LiveState, UsageState } from "@earendil-works/pi-durable";
import { FabricDaemonClient } from "../daemon/client.js";
import type {
  DaemonConversationSummary,
  DaemonPendingApproval,
  DaemonStatusSnapshot,
} from "../daemon/protocol.js";
import type { FabricThinking } from "../thinking.js";
import { buildPromptContent, type ParsedFabricCliArgs } from "./args.js";
import { clientOptionsFromArgs, openCliConversation } from "./headless.js";
import { loadFabricCliTheme, type FabricCliTheme } from "./theme.js";

const THINKING_CYCLE: readonly FabricThinking[] = ["off", "low", "medium", "high", "xhigh"];
const COMPACT_TOOL_LINES = 6;
const EXPANDED_TOOL_LINES = 80;

const SLASH_COMMANDS: SlashCommand[] = [
  { name: "new", description: "Start a new durable conversation in cwd" },
  { name: "resume", description: "Switch to another conversation in the shared daemon" },
  { name: "agents", description: "Inspect and jump to any running/recent daemon agent or actor" },
  { name: "fork", description: "Fork the current conversation from a prior entry", argumentHint: "[entryId]" },
  { name: "tree", description: "Show transcript entries in this conversation" },
  { name: "compact", description: "Compact conversation history durably", argumentHint: "[instructions]" },
  { name: "model", description: "Select or switch model", argumentHint: "[provider/id]" },
  { name: "thinking", description: "Set thinking level", argumentHint: "off|low|medium|high|xhigh" },
  { name: "name", description: "Rename this conversation", argumentHint: "<name>" },
  { name: "more", description: "Load older history entries before the current window" },
  { name: "daemon", description: "Show shared daemon shards, RSS, and conversation stats" },
  { name: "clear", description: "Force a clean terminal redraw" },
  { name: "help", description: "Show keyboard shortcuts and slash commands" },
  { name: "quit", description: "Detach cleanly (active turns keep running in the daemon)" },
];

interface RenderedEntry {
  id: number;
  kind?: string;
  model?: unknown[];
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GiB` : `${mb.toFixed(1)} MiB`;
}

function clipLines(text: string, maxLines: number): { shown: string; hidden: number } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length <= maxLines) return { shown: text.trimEnd(), hidden: 0 };
  return {
    shown: lines.slice(0, maxLines).join("\n"),
    hidden: lines.length - maxLines,
  };
}

function summarizeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const obj = args as Record<string, unknown>;
  if (typeof obj.path === "string") return obj.path;
  if (typeof obj.command === "string") return obj.command.slice(0, 80);
  if (typeof obj.pattern === "string") return obj.pattern;
  if (typeof obj.code === "string") {
    const firstLine = obj.code.split("\n").find((l) => l.trim()) ?? "";
    return firstLine.trim().slice(0, 72);
  }
  const serialized = JSON.stringify(obj);
  return serialized.length > 80 ? `${serialized.slice(0, 77)}...` : serialized;
}

function extractTextFromContent(content: unknown): {
  text: string;
  thinking: string[];
  toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
} {
  if (typeof content === "string") return { text: content, thinking: [], toolCalls: [] };
  if (!Array.isArray(content)) return { text: "", thinking: [], toolCalls: [] };
  const textParts: string[] = [];
  const thinking: string[] = [];
  const toolCalls: Array<{ id: string; name: string; arguments: unknown }> = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") textParts.push(b.text);
    else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) thinking.push(b.thinking);
    else if (b.type === "toolCall" && typeof b.name === "string") {
      toolCalls.push({
        id: typeof b.id === "string" ? b.id : "",
        name: b.name,
        arguments: b.arguments,
      });
    }
  }
  return { text: textParts.join(""), thinking, toolCalls };
}

function getLiveDoc(view: ConversationView | undefined): LiveState | undefined {
  return (view?.docs?.["pi.live"] ?? view?.docs?.live) as LiveState | undefined;
}

function sumUsageTotals(view: ConversationView | undefined): { input: number; output: number; cost: number } {
  const usage = (view?.docs?.["pi.usage"] ?? view?.docs?.usage) as UsageState | undefined;
  let input = 0;
  let output = 0;
  let cost = 0;
  if (!usage) return { input, output, cost };
  for (const bucket of [usage.models, usage.tools]) {
    if (!bucket) continue;
    for (const u of Object.values(bucket)) {
      input += (u.input ?? 0) + (u.cacheRead ?? 0);
      output += u.output ?? 0;
      cost += u.cost?.total ?? 0;
    }
  }
  return { input, output, cost };
}

class OverlayPanel implements Component {
  readonly #title: string;
  readonly #subtitle: string | undefined;
  readonly #child: Component;
  readonly #theme: FabricCliTheme;

  constructor(theme: FabricCliTheme, title: string, child: Component, subtitle?: string) {
    this.#theme = theme;
    this.#title = title;
    this.#subtitle = subtitle;
    this.#child = child;
  }

  invalidate(): void {
    this.#child.invalidate();
  }

  handleInput(data: string): void {
    this.#child.handleInput?.(data);
  }

  render(width: number): string[] {
    const innerWidth = Math.max(16, width - 4);
    const bar = "─".repeat(Math.max(4, innerWidth));
    const lines: string[] = [];
    lines.push(this.#theme.border(`┌${bar}┐`));
    lines.push(
      `${this.#theme.border("│")} ${this.#theme.accentBold(this.#title.slice(0, innerWidth - 2)).padEnd(innerWidth - 2)} ${this.#theme.border("│")}`,
    );
    if (this.#subtitle) {
      lines.push(
        `${this.#theme.border("│")} ${this.#theme.dim(this.#subtitle.slice(0, innerWidth - 2)).padEnd(innerWidth - 2)} ${this.#theme.border("│")}`,
      );
    }
    lines.push(this.#theme.border(`├${bar}┤`));
    for (const line of this.#child.render(innerWidth - 2)) {
      lines.push(`${this.#theme.border("│")} ${line} ${this.#theme.border("│")}`);
    }
    lines.push(this.#theme.border(`└${bar}┘`));
    return lines;
  }
}

/**
 * Interactive thin durable TUI for `pi-fabric`.
 * Connects directly to the shared sharded `pi-durable` daemon over its local
 * IPC socket and renders using `@earendil-works/pi-tui` without ever loading
 * `@earendil-works/pi-coding-agent`.
 */
export async function runDurableTui(parsed: ParsedFabricCliArgs, attachId?: string): Promise<number> {
  const client = await FabricDaemonClient.ensureConnected(clientOptionsFromArgs(parsed));
  const theme = loadFabricCliTheme(parsed.agentDir);
  const { applyImmutable } = await import("@earendil-works/chord/delta");

  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal, true);

  let currentSummary: DaemonConversationSummary;
  if (attachId) {
    currentSummary = await client.getConversation(attachId);
  } else {
    currentSummary = await openCliConversation(client, parsed);
  }

  let currentView: ConversationView | undefined;
  let olderEntries: RenderedEntry[] = [];
  let cachedStatus: DaemonStatusSnapshot | undefined;
  let showThinking = false;
  let expandTools = false;
  let systemNotice: string | undefined;
  let activeOverlay: OverlayHandle | undefined;
  let activeWatch: { stop(): Promise<void> } | undefined;
  let closed = false;
  let lastCtrlC = 0;

  const headerContainer = new Container();
  const transcriptContainer = new Container();
  const liveContainer = new Container();
  const noticeContainer = new Container();
  const footerContainer = new Container();

  const editor = new Editor(tui, theme.editor, { paddingX: 1, autocompleteMaxVisible: 8 });
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider(SLASH_COMMANDS, currentSummary.cwd));

  const loader = new Loader(tui, theme.accent, theme.muted, "Working...");

  tui.addChild(headerContainer);
  tui.addChild(transcriptContainer);
  tui.addChild(liveContainer);
  tui.addChild(noticeContainer);
  tui.addChild(new Spacer(1));
  tui.addChild(editor);
  tui.addChild(footerContainer);
  tui.setFocus(editor);

  const setNotice = (message: string | undefined): void => {
    systemNotice = message;
    renderNotice();
    tui.requestRender();
  };

  const renderHeader = (): void => {
    headerContainer.clear();
    const shortCwd = currentSummary.cwd.replace(process.env.HOME ?? "", "~");
    const shardsInfo = cachedStatus
      ? `${cachedStatus.shards.length} shard${cachedStatus.shards.length === 1 ? "" : "s"} • ${cachedStatus.activeConversations}/${cachedStatus.totalConversations} agents`
      : `shard-${currentSummary.shardId}`;
    const line1 = `${theme.accentBold("pi-fabric")} ${theme.dim("•")} ${theme.bold(currentSummary.name)} ${theme.dim(`(${currentSummary.id.slice(0, 10)})`)} ${theme.dim("•")} ${theme.muted(shortCwd)}`;
    const line2 = `${theme.dim("durable daemon")} ${theme.dim("•")} ${theme.accent(currentSummary.model ?? "default")} ${theme.dim("•")} ${theme.muted(`thinking: ${currentSummary.thinking ?? "off"}`)} ${theme.dim("•")} ${theme.dim(shardsInfo)}`;
    headerContainer.addChild(new Text(line1, 1, 0));
    headerContainer.addChild(new Text(line2, 1, 0));
    headerContainer.addChild(new Text(theme.border("─".repeat(Math.max(20, (terminal.columns || 80) - 2))), 1, 0));
  };

  const renderNotice = (): void => {
    noticeContainer.clear();
    if (!systemNotice) return;
    noticeContainer.addChild(new Spacer(1));
    noticeContainer.addChild(new Text(theme.warning(systemNotice), 1, 0));
  };

  const renderFooter = (): void => {
    footerContainer.clear();
    const { input: totalIn, output: totalOut, cost } = sumUsageTotals(currentView);
    const usagePart =
      totalIn > 0 || totalOut > 0
        ? `in ${formatTokens(totalIn)} / out ${formatTokens(totalOut)}${cost > 0 ? ` • $${cost.toFixed(4)}` : ""}`
        : "ready";
    const hints = "Enter send/steer • Alt+Enter follow-up • Esc abort • Ctrl+L model • Ctrl+O tools • Ctrl+T thinking • /agents";
    footerContainer.addChild(
      new Text(`${theme.dim(usagePart)}  ${theme.border("│")}  ${theme.dim(hints)}`, 1, 0),
    );
  };

  const isRunning = (): boolean => Boolean(getLiveDoc(currentView)?.run);

  const renderTranscriptAndLive = (): void => {
    transcriptContainer.clear();
    liveContainer.clear();

    const viewEntries = (currentView?.entries ?? []) as unknown as RenderedEntry[];
    const combinedEntries: RenderedEntry[] = [...olderEntries, ...viewEntries];

    if (currentView?.before !== undefined) {
      transcriptContainer.addChild(
        new Text(theme.dim(`… older entries available (run /more to load history before #${String(currentView.before)})`), 1, 0),
      );
    }

    const toolArgsById = new Map<string, { name: string; args: string }>();

    for (const entry of combinedEntries) {
      if (entry.kind === "compaction") {
        transcriptContainer.addChild(new Spacer(1));
        transcriptContainer.addChild(new Text(theme.accent("── context compacted ──"), 1, 0));
        continue;
      }
      const messages = (entry.model ?? []) as Array<{
        role?: string;
        content?: unknown;
        toolCallId?: string;
        toolName?: string;
        isError?: boolean;
      }>;
      for (const msg of messages) {
        if (msg.role === "user") {
          const { text } = extractTextFromContent(msg.content);
          if (!text.trim()) continue;
          transcriptContainer.addChild(new Spacer(1));
          transcriptContainer.addChild(new Text(`${theme.userPrefix("›")} ${theme.bold(text.trim())}`, 1, 0));
        } else if (msg.role === "assistant") {
          const { text, thinking, toolCalls } = extractTextFromContent(msg.content);
          for (const call of toolCalls) {
            toolArgsById.set(call.id, { name: call.name, args: summarizeArgs(call.arguments) });
          }
          if (showThinking && thinking.length > 0) {
            transcriptContainer.addChild(new Spacer(1));
            for (const block of thinking) {
              const clipped = clipLines(block, expandTools ? 60 : 8);
              transcriptContainer.addChild(new Text(theme.thinking(`thinking:\n${clipped.shown}`), 2, 0));
            }
          }
          if (text.trim()) {
            transcriptContainer.addChild(new Spacer(1));
            transcriptContainer.addChild(new Markdown(text.trim(), 1, 0, theme.markdown));
          }
        } else if (msg.role === "toolResult") {
          const callMeta = msg.toolCallId ? toolArgsById.get(msg.toolCallId) : undefined;
          const toolName = msg.toolName ?? callMeta?.name ?? "tool";
          const argHint = callMeta?.args ? ` ${theme.dim(callMeta.args)}` : "";
          const badge = msg.isError ? theme.error("✗") : theme.success("✓");
          const { text } = extractTextFromContent(msg.content);
          const clipped = clipLines(text, expandTools ? EXPANDED_TOOL_LINES : COMPACT_TOOL_LINES);
          const box = new Box(1, 0);
          box.addChild(new Text(`${badge} ${theme.toolHeader(toolName)}${argHint}`, 0, 0));
          if (clipped.shown) {
            box.addChild(new Text(theme.dim(clipped.shown), 2, 0));
          }
          if (clipped.hidden > 0) {
            box.addChild(new Text(theme.dim(`… +${clipped.hidden} lines (Ctrl+O to expand)`), 2, 0));
          }
          transcriptContainer.addChild(box);
        }
      }
    }

    const live = getLiveDoc(currentView);
    if (live?.run) {
      const partialMessage = live.generation?.message as { content?: unknown } | undefined;
      const partial = partialMessage ? extractTextFromContent(partialMessage.content) : undefined;
      if (partial && showThinking && partial.thinking.length > 0) {
        liveContainer.addChild(new Spacer(1));
        liveContainer.addChild(new Text(theme.thinking(partial.thinking.join("\n")), 2, 0));
      }
      if (partial?.text.trim()) {
        liveContainer.addChild(new Spacer(1));
        liveContainer.addChild(new Markdown(partial.text.trim(), 1, 0, theme.markdown));
      }
      for (const slot of live.tools ?? []) {
        const icon =
          slot.status === "done"
            ? theme.success("✓")
            : slot.status === "sleeping"
              ? theme.warning("⏸")
              : theme.accent("●");
        liveContainer.addChild(new Text(`${icon} ${theme.toolHeader(slot.name)} ${theme.dim(`[${slot.status}]`)}`, 1, 0));
        if (slot.output) {
          const clipped = clipLines(slot.output, expandTools ? 30 : 4);
          liveContainer.addChild(new Text(theme.dim(clipped.shown), 3, 0));
        }
        const nested = (live.nestedTools ?? []).filter((n) => n.parentCallId === slot.callId);
        for (const child of nested.slice(-8)) {
          const nIcon = child.status === "done" ? (child.summary?.isError ? theme.error("✗") : theme.success("✓")) : theme.accent("↳");
          liveContainer.addChild(
            new Text(
              `${nIcon} ${theme.muted(child.name)} ${theme.dim(summarizeArgs(child.arguments))}`,
              3,
              0,
            ),
          );
        }
      }
      loader.setMessage(
        live.tools?.some((t) => t.status === "sleeping")
          ? "Waiting for approval..."
          : `Turn ${live.run.turns || 1} running (Esc to abort)...`,
      );
      loader.start();
      liveContainer.addChild(new Spacer(1));
      liveContainer.addChild(loader);
    } else {
      loader.stop();
      if (live?.runFailure) {
        liveContainer.addChild(new Spacer(1));
        liveContainer.addChild(
          new Text(
            theme.error(`Run ended (${live.runFailure.reason}): ${live.runFailure.detail ?? ""}`),
            1,
            0,
          ),
        );
      }
    }

    renderHeader();
    renderFooter();
    tui.requestRender();
  };

  const closeOverlay = (): void => {
    if (activeOverlay) {
      activeOverlay.hide();
      activeOverlay = undefined;
    }
    tui.setFocus(editor);
    tui.requestRender();
  };

  const showPicker = (
    title: string,
    items: SelectItem[],
    onSelect: (item: SelectItem) => void | Promise<void>,
    subtitle = "↑↓ move • Enter select • Esc cancel",
  ): void => {
    closeOverlay();
    const list = new SelectList(items, Math.min(14, Math.max(4, items.length)), theme.selectList);
    list.onSelect = (item) => {
      closeOverlay();
      void Promise.resolve(onSelect(item)).catch((err) => {
        setNotice(`Error: ${err instanceof Error ? err.message : String(err)}`);
      });
    };
    list.onCancel = () => closeOverlay();
    const panel = new OverlayPanel(theme, title, list, subtitle);
    activeOverlay = tui.showOverlay(panel, { anchor: "center", width: "80%", minWidth: 48 });
    tui.setFocus(panel);
    tui.requestRender();
  };

  const showApprovalPrompt = (approval: DaemonPendingApproval): void => {
    const argsPreview = JSON.stringify(approval.arguments).slice(0, 120);
    showPicker(
      `Approval required: ${approval.toolName}`,
      [
        { value: "allow", label: "Allow once", description: argsPreview },
        { value: "deny", label: "Deny", description: "Block this tool call and inform the agent" },
      ],
      async (item) => {
        const allow = item.value === "allow";
        await client.answerApproval({
          conversationId: approval.conversationId,
          taskId: approval.taskId,
          key: approval.key,
          allow,
          ...(allow ? {} : { reason: "Denied by user in TUI" }),
        });
        setNotice(allow ? `Approved ${approval.toolName}` : `Denied ${approval.toolName}`);
      },
      approval.reason,
    );
  };

  const attachConversation = async (next: DaemonConversationSummary): Promise<void> => {
    if (activeWatch) {
      await activeWatch.stop().catch(() => undefined);
      activeWatch = undefined;
    }
    currentSummary = next;
    currentView = undefined;
    olderEntries = [];
    editor.setAutocompleteProvider(new CombinedAutocompleteProvider(SLASH_COMMANDS, currentSummary.cwd));

    activeWatch = await client.watch(
      { conversationId: currentSummary.id, window: { min: 40, max: 100 } },
      {
        onSnapshot: (value) => {
          currentView = value as ConversationView;
          renderTranscriptAndLive();
        },
        onDelta: (ops) => {
          if (!currentView) return;
          currentView = applyImmutable(currentView, ops as Op[]);
          renderTranscriptAndLive();
        },
        onApprovalRequest: (approval) => {
          showApprovalPrompt(approval);
        },
        onSubmissionSettled: () => {
          void client
            .getConversation(currentSummary.id)
            .then((fresh) => {
              currentSummary = fresh;
              renderHeader();
              renderFooter();
              tui.requestRender();
            })
            .catch(() => undefined);
        },
      },
    );
    cachedStatus = await client.status().catch(() => cachedStatus);
    renderTranscriptAndLive();
  };

  let exitResolve!: (code: number) => void;
  const exitPromise = new Promise<number>((resolve) => {
    exitResolve = resolve;
  });

  const detachAndExit = (code = 0): void => {
    if (closed) return;
    closed = true;
    loader.stop();
    const stillRunning = isRunning();
    tui.stop();
    void (activeWatch?.stop().catch(() => undefined) ?? Promise.resolve()).finally(() => {
      client.close();
      if (stillRunning) {
        process.stderr.write(
          `\nDetached while turn is still running in the durable daemon.\nReattach anytime: pi-fabric attach ${currentSummary.id}\n`,
        );
      }
      exitResolve(code);
    });
  };

  const handleSlashCommand = async (raw: string): Promise<void> => {
    const trimmed = raw.slice(1).trim();
    const space = trimmed.indexOf(" ");
    const cmd = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
    const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();
    setNotice(undefined);

    switch (cmd) {
      case "quit":
      case "exit":
        detachAndExit(0);
        return;

      case "clear":
        tui.requestRender(true);
        return;

      case "help":
        setNotice(
          "Shortcuts: Enter send/steer • Alt+Enter follow-up • Esc abort • Ctrl+C clear/detach • Ctrl+L model • Ctrl+O expand tools • Ctrl+T thinking • Shift+Tab cycle thinking • !cmd inline bash\n" +
            "Commands: /new /resume /agents /fork /tree /compact /model /thinking /name /more /daemon /clear /quit",
        );
        return;

      case "new": {
        const created = await client.createConversation({
          kind: "session",
          cwd: currentSummary.cwd,
          ...(currentSummary.model ? { model: currentSummary.model } : {}),
          ...(currentSummary.thinking ? { thinking: currentSummary.thinking as FabricThinking } : {}),
          fullCodeMode: currentSummary.fullCodeMode,
          recursive: true,
        });
        await attachConversation(created);
        setNotice(`Started new conversation ${created.id.slice(0, 10)}`);
        return;
      }

      case "resume": {
        if (arg) {
          const target = await client.getConversation(arg);
          await attachConversation(target);
          setNotice(`Attached to ${target.name} (${target.id.slice(0, 10)})`);
          return;
        }
        const { conversations: items } = await client.listConversations({ limit: 40 });
        if (items.length === 0) {
          setNotice("No conversations in daemon yet.");
          return;
        }
        showPicker(
          "Resume conversation",
          items.map((c) => ({
            value: c.id,
            label: `${c.name} (${c.id.slice(0, 8)}) [${c.status}]`,
            description: `${c.kind} • shard-${c.shardId} • ${c.model ?? "default"} • ${c.cwd}`,
          })),
          async (selected) => {
            const target = await client.getConversation(selected.value);
            await attachConversation(target);
          },
        );
        return;
      }

      case "agents": {
        const { conversations: items } = await client.listConversations({ limit: 60 });
        const sorted = [...items].sort((a, b) => {
          const aActive = a.status === "running" || a.status === "sleeping" ? 0 : 1;
          const bActive = b.status === "running" || b.status === "sleeping" ? 0 : 1;
          return aActive - bActive || b.updatedAt - a.updatedAt;
        });
        if (sorted.length === 0) {
          setNotice("No daemon participants found.");
          return;
        }
        showPicker(
          `Shared daemon participants (${sorted.length})`,
          sorted.map((c) => ({
            value: c.id,
            label: `[${c.status}] ${c.kind}:${c.name} (${c.id.slice(0, 8)})`,
            description: `shard-${c.shardId} • turns=${c.turns} • ${c.model ?? "default"} • ${path.basename(c.cwd)}`,
          })),
          async (selected) => {
            const target = await client.getConversation(selected.value);
            await attachConversation(target);
            setNotice(`Watching ${target.kind} ${target.name} (${target.id.slice(0, 10)})`);
          },
          "Select any participant to attach & watch live • Esc cancel",
        );
        return;
      }

      case "model": {
        if (arg) {
          const updated = await client.configure({ conversationId: currentSummary.id, model: arg });
          currentSummary = updated;
          renderHeader();
          setNotice(`Model switched to ${updated.model ?? arg}`);
          return;
        }
        const { models } = await client.listModels();
        if (models.length === 0) {
          setNotice("No models configured in ~/.pi/agent/auth.json or models.json");
          return;
        }
        showPicker(
          "Select model",
          models.map((m) => ({
            value: m.key,
            label: m.key,
            description: `${m.reasoning ? "reasoning • " : ""}${m.contextWindow ? `${formatTokens(m.contextWindow)} ctx` : ""}`,
          })),
          async (selected) => {
            const updated = await client.configure({ conversationId: currentSummary.id, model: selected.value });
            currentSummary = updated;
            renderHeader();
            setNotice(`Model switched to ${updated.model ?? selected.value}`);
          },
        );
        return;
      }

      case "thinking": {
        const level = (arg || "medium") as FabricThinking;
        const updated = await client.configure({ conversationId: currentSummary.id, thinking: level });
        currentSummary = updated;
        renderHeader();
        setNotice(`Thinking level set to ${updated.thinking ?? level}`);
        return;
      }

      case "name": {
        if (!arg) {
          setNotice("Usage: /name <display name>");
          return;
        }
        const updated = await client.configure({ conversationId: currentSummary.id, name: arg });
        currentSummary = updated;
        renderHeader();
        setNotice(`Renamed conversation to ${updated.name}`);
        return;
      }

      case "compact": {
        const res = await client.compact(currentSummary.id, arg || undefined);
        setNotice(`Compaction scheduled (task #${res.taskId})`);
        return;
      }

      case "fork": {
        const entries = currentView?.entries ?? [];
        if (arg) {
          const entryId = Number.parseInt(arg, 10);
          const forked = await client.fork(currentSummary.id, entryId);
          await attachConversation(forked);
          setNotice(`Forked at #${entryId} -> ${forked.id.slice(0, 10)}`);
          return;
        }
        if (entries.length === 0) {
          setNotice("No entries to fork from yet.");
          return;
        }
        showPicker(
          "Fork conversation from entry",
          entries.map((e) => {
            const msgs = (e.model ?? []) as unknown as Array<{ role?: string; content?: unknown }>;
            const first = msgs[0];
            const preview = first ? extractTextFromContent(first.content).text.replace(/\s+/g, " ").slice(0, 60) : e.kind;
            return {
              value: String(e.id),
              label: `#${String(e.id)} (${first?.role ?? e.kind})`,
              description: preview,
            };
          }),
          async (selected) => {
            const entryId = Number.parseInt(selected.value, 10);
            const forked = await client.fork(currentSummary.id, entryId);
            await attachConversation(forked);
            setNotice(`Forked at #${entryId} -> ${forked.id.slice(0, 10)}`);
          },
        );
        return;
      }

      case "tree": {
        const entries = currentView?.entries ?? [];
        if (entries.length === 0) {
          setNotice("Transcript is empty.");
          return;
        }
        const lines = entries.slice(-20).map((e) => {
          const msgs = (e.model ?? []) as unknown as Array<{ role?: string; content?: unknown }>;
          const first = msgs[0];
          const snippet = first ? extractTextFromContent(first.content).text.replace(/\s+/g, " ").slice(0, 56) : e.kind;
          return `#${String(e.id)} [${first?.role ?? e.kind}] ${snippet}`;
        });
        setNotice(`Recent entries:\n${lines.join("\n")}`);
        return;
      }

      case "more": {
        const oldest = olderEntries[0]?.id ?? Number(currentView?.entries[0]?.id ?? 0);
        if (!oldest) {
          setNotice("Already at the beginning of this conversation.");
          return;
        }
        const page = await client.entries({
          conversationId: currentSummary.id,
          before: oldest,
          limit: 40,
          order: "descending",
        });
        const fetched = (page.items as RenderedEntry[]).reverse();
        if (fetched.length === 0) {
          setNotice("No earlier entries.");
          return;
        }
        olderEntries = [...fetched, ...olderEntries];
        renderTranscriptAndLive();
        setNotice(`Loaded ${fetched.length} earlier entries.`);
        return;
      }

      case "daemon": {
        const status = await client.status();
        cachedStatus = status;
        const shardLines = status.shards.map(
          (s) => `  shard-${s.shardId} pid=${s.pid} rss=${formatBytes(s.rssBytes)} convs=${s.activeConversations}/${s.totalConversations}`,
        );
        setNotice(
          `Daemon pid=${status.pid} • ${status.activeConversations}/${status.totalConversations} conversations • total RSS ${formatBytes(status.totalRssBytes)}\n${shardLines.join("\n")}`,
        );
        renderHeader();
        return;
      }

      default: {
        const res = await client
          .runCommand({ conversationId: currentSummary.id, name: cmd, args: arg })
          .catch(() => ({ handled: false, output: undefined }));
        if (res.handled) {
          if (res.output) setNotice(res.output);
          return;
        }
        setNotice(`Unknown command /${cmd}. Type /help for available commands.`);
        return;
      }
    }
  };

  const submitUserInput = async (rawText: string, whenBusy: "steer" | "followUp"): Promise<void> => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    editor.addToHistory(trimmed);
    editor.setText("");
    setNotice(undefined);

    if (trimmed.startsWith("/")) {
      await handleSlashCommand(trimmed);
      return;
    }

    if (trimmed.startsWith("!")) {
      const command = trimmed.slice(1).trim();
      if (!command) return;
      setNotice(`$ ${command} (running...)`);
      const res = await client.execBash({
        cwd: currentSummary.cwd,
        command,
        conversationId: currentSummary.id,
      });
      const clipped = clipLines(res.output || "(no output)", 25);
      setNotice(`$ ${command} [exit ${res.exitCode}]\n${clipped.shown}`);
      return;
    }

    const tokens = trimmed.split(/\s+/);
    const files: string[] = [];
    const kept: string[] = [];
    for (const token of tokens) {
      if (token.startsWith("@") && token.length > 1) files.push(token.slice(1));
      else kept.push(token);
    }
    const content =
      files.length > 0 ? buildPromptContent(kept.join(" "), files, currentSummary.cwd) : trimmed;

    await client.submit({
      conversationId: currentSummary.id,
      content,
      whenBusy,
    });
  };

  editor.onSubmit = (text) => {
    void submitUserInput(text, "steer").catch((error) => {
      setNotice(`Error: ${error instanceof Error ? error.message : String(error)}`);
    });
  };

  tui.addInputListener((data) => {
    if (activeOverlay) {
      if (matchesKey(data, Key.escape)) {
        closeOverlay();
        return { consume: true };
      }
      return undefined;
    }

    if (matchesKey(data, Key.ctrl("c"))) {
      if (editor.getText().trim()) {
        editor.setText("");
        tui.requestRender();
        return { consume: true };
      }
      const now = Date.now();
      if (isRunning() && now - lastCtrlC > 1_500) {
        lastCtrlC = now;
        setNotice("Press Ctrl+C again to detach (turn keeps running in daemon), or Esc to abort.");
        return { consume: true };
      }
      detachAndExit(0);
      return { consume: true };
    }

    if (matchesKey(data, Key.escape)) {
      if (isRunning()) {
        void client.abort(currentSummary.id).then(() => setNotice("Abort requested."));
        return { consume: true };
      }
      return undefined;
    }

    if (matchesKey(data, Key.alt("enter"))) {
      const text = editor.getText();
      if (text.trim()) {
        void submitUserInput(text, "followUp").catch((error) => {
          setNotice(`Error: ${error instanceof Error ? error.message : String(error)}`);
        });
        return { consume: true };
      }
    }

    if (matchesKey(data, Key.ctrl("o"))) {
      expandTools = !expandTools;
      renderTranscriptAndLive();
      return { consume: true };
    }

    if (matchesKey(data, Key.ctrl("t"))) {
      showThinking = !showThinking;
      renderTranscriptAndLive();
      return { consume: true };
    }

    if (matchesKey(data, Key.ctrl("l"))) {
      void handleSlashCommand("/model").catch((error) => {
        setNotice(`Error: ${error instanceof Error ? error.message : String(error)}`);
      });
      return { consume: true };
    }

    if (matchesKey(data, Key.shift("tab"))) {
      const current = (currentSummary.thinking ?? "off") as FabricThinking;
      const idx = THINKING_CYCLE.indexOf(current);
      const next = THINKING_CYCLE[(idx + 1) % THINKING_CYCLE.length]!;
      void handleSlashCommand(`/thinking ${next}`).catch((error) => {
        setNotice(`Error: ${error instanceof Error ? error.message : String(error)}`);
      });
      return { consume: true };
    }

    return undefined;
  });

  tui.start();
  await attachConversation(currentSummary);

  if (parsed.resume && !parsed.resumeTarget) {
    await handleSlashCommand("/resume");
  }

  const initialPrompt = parsed.promptParts.join(" ").trim();
  if (initialPrompt || parsed.fileAttachments.length > 0) {
    const content = buildPromptContent(initialPrompt, parsed.fileAttachments, currentSummary.cwd);
    await client.submit({
      conversationId: currentSummary.id,
      content,
      whenBusy: "followUp",
    });
  }

  return exitPromise;
}
