import type {
  ExtensionContext,
  MessageUpdateEvent,
} from "@earendil-works/pi-coding-agent";
import { PartialCodeFieldExtractor } from "./partial-json.js";
import type { FabricSpeculationCandidate } from "./types.js";

interface CallScanner { push(code: string): FabricSpeculationCandidate[]; }

interface StreamState {
  toolCallId: string;
  toolName?: string;
  isFabricExec: boolean;
  extractor: PartialCodeFieldExtractor;
  scanner?: CallScanner;
  scannedLength: number;
  startNotified: boolean;
}

export interface FabricSpeculationTapOptions {
  enabled(): boolean;
  maxBufferBytes(): number;
  /** Static cheap gate (Tier-A set / safeBash / MCP allowlist) before the registry re-validates. */
  isEligible(ref: string, args?: Record<string, unknown>): boolean;
  launch(
    toolCallId: string,
    candidate: FabricSpeculationCandidate,
    context: ExtensionContext,
  ): void;
  /** Fires once when a `fabric_exec` tool call begins streaming, for runtime/compiler pre-warming. */
  onFabricExecStart?(toolCallId: string, context: ExtensionContext): void;
  /** Fires when a `fabric_exec` tool call finishes streaming, for pre-compilation before `message_end`. */
  onFabricExecEnd?(toolCallId: string, code: string, context: ExtensionContext): void;
  /** Fires when a non-`fabric_exec` direct tool call finishes streaming before `message_end`. */
  onDirectToolCallEnd?(
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    context: ExtensionContext,
  ): void;
}

const toolCallBlock = (
  partial: unknown,
  contentIndex: number,
): { name?: string; id?: string; arguments?: Record<string, unknown> } => {
  if (partial && typeof partial === "object") {
    const direct = partial as { type?: unknown; name?: unknown; id?: unknown; arguments?: unknown };
    if (direct.type === "toolCall" || (typeof direct.name === "string" && typeof direct.id === "string")) {
      return {
        ...(typeof direct.name === "string" && direct.name ? { name: direct.name } : {}),
        ...(typeof direct.id === "string" && direct.id ? { id: direct.id } : {}),
        ...(typeof direct.arguments === "object" && direct.arguments !== null && !Array.isArray(direct.arguments)
          ? { arguments: direct.arguments as Record<string, unknown> }
          : {}),
      };
    }
  }
  const content = (partial as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return {};
  const block = content[contentIndex];
  if (!block || typeof block !== "object") return {};
  const record = block as { type?: unknown; name?: unknown; id?: unknown; arguments?: unknown };
  if (record.type !== "toolCall") return {};
  return {
    ...(typeof record.name === "string" && record.name ? { name: record.name } : {}),
    ...(typeof record.id === "string" && record.id ? { id: record.id } : {}),
    ...(typeof record.arguments === "object" && record.arguments !== null && !Array.isArray(record.arguments)
      ? { arguments: record.arguments as Record<string, unknown> }
      : {}),
  };
};

// Floor between full-AST reparses of one stream. The scanner's own ")" gate
// means most deltas never schedule a parse at all.
const PARSE_INTERVAL_MS = 50;
// Above this prefix size, geometric growth bounds total reparsed bytes. The
// final scan always runs, so only speculative lead time changes.
const EAGER_PARSE_CHARS = 1_024;

/**
 * Watches assistant message streaming for `fabric_exec` and direct tool calls,
 * incrementally decodes `code`, launches speculative executions for statically
 * resolvable read calls as soon as they complete in the stream, and notifies
 * pre-warm / pre-compile hooks. Never throws into the event pipeline.
 */
export class FabricSpeculationStreamTap {
  readonly #options: FabricSpeculationTapOptions;
  readonly #streams = new Map<number, StreamState>();
  // Language parsers are lazy; the selected scanner factory arrives through
  // a lazy dynamic import so session startup never pays for it. Streams opened
  // before the factory lands are caught up in full (extractors buffer the
  // whole decoded prefix, so no candidate is lost, only delayed).
  #createScanner: (() => CallScanner) | undefined;
  #lastParseAt = 0;

  constructor(options: FabricSpeculationTapOptions) {
    this.#options = options;
  }

  setScannerFactory(factory: () => CallScanner): void {
    this.#createScanner = factory;
    if (!this.#options.enabled()) {
      this.reset();
      return;
    }
    for (const stream of this.#streams.values()) {
      if (stream.scanner) continue;
      stream.scanner = factory();
      const code = stream.extractor.code;
      if (!stream.isFabricExec || code === undefined) continue;
      try {
        stream.scannedLength = code.length;
        for (const candidate of stream.scanner.push(code)) {
          if (this.#options.isEligible(candidate.ref, candidate.args)) {
            this.#pendingCatchUp.push({ stream, candidate });
          }
        }
      } catch {
        // Catch-up scanning degrades to skipped candidates only.
      }
    }
  }

  readonly #pendingCatchUp: { stream: StreamState; candidate: FabricSpeculationCandidate }[] = [];

  /** Drain candidates recovered while the scanner module loaded. */
  flushCatchUp(context: Parameters<FabricSpeculationTapOptions["launch"]>[2]): void {
    const pending = this.#pendingCatchUp.splice(0);
    if (!this.#options.enabled()) {
      this.reset();
      return;
    }
    for (const { stream, candidate } of pending) {
      this.#options.launch(stream.toolCallId, candidate, context);
    }
  }

  /** New assistant message: content indices restart. */
  reset(): void {
    this.#streams.clear();
    this.#pendingCatchUp.length = 0;
    this.#lastParseAt = 0;
  }

  handleMessageUpdate(event: MessageUpdateEvent, context: ExtensionContext): void {
    try {
      if (!this.#options.enabled()) {
        this.reset();
        return;
      }
      if (this.#pendingCatchUp.length > 0) this.flushCatchUp(context);
      const assistantEvent = event.assistantMessageEvent;
      if (assistantEvent.type === "toolcall_start") {
        const block = toolCallBlock(assistantEvent.partial, assistantEvent.contentIndex);
        const isFabricExec = block.name !== undefined ? block.name === "fabric_exec" : true;
        const toolCallId = block.id ?? `index-${assistantEvent.contentIndex}`;
        const startNotified = block.name === "fabric_exec";
        this.#streams.set(assistantEvent.contentIndex, {
          toolCallId,
          ...(block.name ? { toolName: block.name } : {}),
          isFabricExec,
          extractor: new PartialCodeFieldExtractor(this.#options.maxBufferBytes()),
          scannedLength: 0,
          startNotified,
          ...(this.#createScanner ? { scanner: this.#createScanner() } : {}),
        });
        if (startNotified) {
          this.#options.onFabricExecStart?.(toolCallId, context);
        }
        return;
      }
      if (assistantEvent.type === "toolcall_delta") {
        const stream = this.#streams.get(assistantEvent.contentIndex);
        if (!stream) return;
        const block = toolCallBlock(assistantEvent.partial, assistantEvent.contentIndex);
        if (block.id) stream.toolCallId = block.id;
        if (block.name !== undefined) {
          stream.toolName = block.name;
          stream.isFabricExec = block.name === "fabric_exec";
          if (stream.isFabricExec && !stream.startNotified) {
            stream.startNotified = true;
            this.#options.onFabricExecStart?.(stream.toolCallId, context);
          }
        }
        if (!stream.isFabricExec) return;
        stream.extractor.push(assistantEvent.delta);
        const code = stream.extractor.code;
        if (!stream.isFabricExec || code === undefined) return;
        this.#scan(stream, code, context, false);
        return;
      }
      if (assistantEvent.type === "toolcall_end") {
        const stream = this.#streams.get(assistantEvent.contentIndex);
        if (stream) this.#streams.delete(assistantEvent.contentIndex);
        const direct = toolCallBlock(assistantEvent.toolCall, assistantEvent.contentIndex);
        const fromPartial = toolCallBlock(assistantEvent.partial, assistantEvent.contentIndex);
        const id = direct.id ?? fromPartial.id ?? stream?.toolCallId;
        const name = direct.name ?? fromPartial.name ?? stream?.toolName;
        const args = direct.arguments ?? fromPartial.arguments;
        if (name === "fabric_exec" || (name === undefined && stream?.isFabricExec)) {
          const code = stream?.extractor.code ?? (typeof args?.code === "string" ? args.code : undefined);
          if (stream && code !== undefined) {
            if (id) stream.toolCallId = id;
            this.#scan(stream, code, context, true);
          }
          if (id && code !== undefined) {
            this.#options.onFabricExecEnd?.(id, code, context);
          }
          return;
        }
        if (id && name && args) {
          this.#options.onDirectToolCallEnd?.(id, name, args, context);
        }
      }
    } catch {
      // Speculation is opportunistic; a tap failure must never surface.
    }
  }

  #scan(stream: StreamState, code: string, context: ExtensionContext, force: boolean): void {
    const now = Date.now();
    if (!force && now - this.#lastParseAt < PARSE_INTERVAL_MS) return;
    if (!stream.scanner) return;
    if (!force && stream.scannedLength >= EAGER_PARSE_CHARS &&
        code.length >= stream.scannedLength && code.length < Math.ceil(stream.scannedLength * 1.25)) return;
    this.#lastParseAt = now;
    stream.scannedLength = code.length;
    const candidates = stream.scanner.push(code);
    for (const candidate of candidates) {
      if (this.#options.isEligible(candidate.ref, candidate.args)) {
        this.#options.launch(stream.toolCallId, candidate, context);
      }
    }
  }
}
