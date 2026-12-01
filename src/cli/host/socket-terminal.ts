import {
  formatProgramStatus,
  replaceControlCharacters,
  setKittyProtocolActive,
  StdinBuffer,
  type ProgramStatus,
  type Terminal,
} from "@earendil-works/pi-tui";
import type { HostToClientMessage, InteractiveHostTerminalEnv } from "./protocol.js";

type KeyboardProtocolNegotiationSequence =
  | { type: "kitty-flags"; flags: number }
  | { type: "device-attributes" };

function parseKeyboardProtocolNegotiationSequence(
  sequence: string,
): KeyboardProtocolNegotiationSequence | undefined {
  const kittyFlags = sequence.match(/^\x1b\[\?(\d+)u$/);
  if (kittyFlags) {
    return { type: "kitty-flags", flags: Number.parseInt(kittyFlags[1]!, 10) };
  }
  if (/^\x1b\[\?[\d;]*c$/.test(sequence)) {
    return { type: "device-attributes" };
  }
  return undefined;
}

const TERMINAL_PROGRESS_KEEPALIVE_MS = 1000;
const TERMINAL_PROGRESS_ACTIVE_SEQUENCE = "\x1b]9;4;3\x07";
const TERMINAL_PROGRESS_CLEAR_SEQUENCE = "\x1b]9;4;0\x07";
const DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS = 7;
const KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS = 150;
const KITTY_KEYBOARD_PROTOCOL_QUERY = `\x1b[>${DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS}u\x1b[?u`;
const DEVICE_ATTRIBUTES_QUERY = "\x1b[c";
// OSC 7501 program status support query (matches @earendil-works/pi-tui's ProcessTerminal).
const PROGRAM_STATUS_QUERY = "\x1b]7501;?\x07";
const PROGRAM_STATUS_REPLY_RE = /^\x1b\]7501;(?:ok|1|supported)\x07$|^\x1b\]7501;(?:ok|1|supported)\x1b\\$/;

function isKeyboardProtocolNegotiationSequencePrefix(sequence: string): boolean {
  return sequence === "\x1b[" || /^\x1b\[\?[\d;]*$/.test(sequence);
}

export interface SocketTerminalOptions {
  columns: number;
  rows: number;
  terminalEnv?: InteractiveHostTerminalEnv;
  send: (message: HostToClientMessage) => void;
}

/**
 * Virtual `@earendil-works/pi-tui` `Terminal` backed by a client Unix socket.
 *
 * Mirrors `ProcessTerminal`'s exact input framing (`StdinBuffer`), Kitty
 * keyboard protocol + `modifyOtherKeys` negotiation, OSC 7501 program status,
 * bracketed paste, and cursor/title/progress control sequences, while coalescing
 * synchronous frame writes within a microtask so multi-write TUI frames cross
 * the socket in a single packet.
 */
export class SocketTerminal implements Terminal {
  #columns: number;
  #rows: number;
  #send: ((message: HostToClientMessage) => void) | undefined;
  readonly #terminalEnv: InteractiveHostTerminalEnv;

  #inputHandler: ((data: string) => void) | undefined;
  #resizeHandler: (() => void) | undefined;
  #started = false;
  #kittyProtocolActive = false;
  #modifyOtherKeysActive = false;
  #keyboardProtocolPushed = false;
  #pendingKeyboardProtocolDeviceAttributes = 0;
  #keyboardProtocolNegotiationBuffer = "";
  #keyboardProtocolBufferFlushTimer: NodeJS.Timeout | undefined;
  #stdinBuffer: StdinBuffer | undefined;
  #progressInterval: NodeJS.Timeout | undefined;
  #programStatus: ProgramStatus | undefined;
  #programStatusSupported = false;
  #programStatusQueryPending = false;
  #lastInputTime = 0;
  #pendingOutput = "";
  #flushScheduled = false;

  constructor(options: SocketTerminalOptions) {
    this.#columns = Math.max(20, Math.floor(options.columns || 80));
    this.#rows = Math.max(5, Math.floor(options.rows || 24));
    this.#terminalEnv = options.terminalEnv ?? {};
    this.#send = options.send;
  }

  get columns(): number {
    return this.#columns;
  }

  get rows(): number {
    return this.#rows;
  }

  get kittyProtocolActive(): boolean {
    return this.#kittyProtocolActive;
  }

  get attached(): boolean {
    return this.#send !== undefined;
  }

  /** Synchronously flush any coalesced terminal output to the attached client. */
  flush(): void {
    this.#flushScheduled = false;
    if (!this.#pendingOutput) return;
    const data = this.#pendingOutput;
    this.#pendingOutput = "";
    this.#send?.({ type: "output", data });
  }

  #queueOutput(data: string): void {
    if (!data || !this.#send) return;
    this.#pendingOutput += data;
    if (!this.#flushScheduled) {
      this.#flushScheduled = true;
      queueMicrotask(() => this.flush());
    }
  }

  #sendControl(message: HostToClientMessage): void {
    this.flush();
    this.#send?.(message);
  }

  /** Detach the current socket while keeping the hosted TUI alive in memory. */
  detachClient(): void {
    this.flush();
    this.#pendingOutput = "";
    this.#flushScheduled = false;
    this.#send = undefined;
  }

  /** Reattach a fresh client socket and re-establish terminal modes + dimensions. */
  attachClient(send: (message: HostToClientMessage) => void, columns: number, rows: number): void {
    this.#send = send;
    this.#columns = Math.max(20, Math.floor(columns || this.#columns));
    this.#rows = Math.max(5, Math.floor(rows || this.#rows));
    if (this.#started) {
      this.#sendControl({ type: "raw_mode", enabled: true });
      this.#queueOutput("\x1b[?2004h");
      this.#negotiateProtocols();
      this.flush();
      this.#resizeHandler?.();
    }
  }

  /** Deliver raw UTF-8 stdin bytes received from the proxy client. */
  feedInput(data: string): void {
    this.#lastInputTime = Date.now();
    this.#stdinBuffer?.process(data);
  }

  /** Update viewport size on client SIGWINCH and notify Pi's TUI renderer. */
  updateSize(columns: number, rows: number): void {
    const nextCols = Math.max(20, Math.floor(columns || this.#columns));
    const nextRows = Math.max(5, Math.floor(rows || this.#rows));
    if (nextCols === this.#columns && nextRows === this.#rows) return;
    this.#columns = nextCols;
    this.#rows = nextRows;
    this.#resizeHandler?.();
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.#inputHandler = onInput;
    this.#resizeHandler = onResize;
    this.#started = true;
    this.#setupStdinBuffer();
    this.#sendControl({ type: "raw_mode", enabled: true });
    // Enable bracketed paste mode.
    this.#queueOutput("\x1b[?2004h");
    this.#negotiateProtocols();
    this.flush();
  }

  #setupStdinBuffer(): void {
    if (this.#stdinBuffer) {
      this.#stdinBuffer.destroy();
    }
    const timeout =
      this.#terminalEnv.escapeTimeoutMs ?? (this.#terminalEnv.sshConnection ? 100 : 10);
    this.#stdinBuffer = new StdinBuffer({ escapeTimeout: timeout });
    this.#stdinBuffer.on("data", (sequence: string) => {
      if (PROGRAM_STATUS_REPLY_RE.test(sequence)) {
        if (this.#programStatusQueryPending) {
          this.#programStatusQueryPending = false;
          this.#programStatusSupported = true;
          this.#writeProgramStatus();
        }
        return;
      }
      const negotiation = this.#readKeyboardProtocolNegotiationSequence(sequence);
      if (negotiation === "pending") {
        this.#scheduleKeyboardProtocolNegotiationBufferFlush();
        return;
      }
      if (negotiation && this.#handleKeyboardProtocolNegotiationSequence(negotiation.parsed)) {
        return;
      }
      this.#forwardInputSequence(negotiation?.sequence ?? sequence);
    });
    this.#stdinBuffer.on("paste", (content: string) => {
      this.#withKittyContext(() => {
        this.#inputHandler?.(`\x1b[200~${content}\x1b[201~`);
      });
    });
  }

  #negotiateProtocols(): void {
    this.#keyboardProtocolPushed = true;
    this.#pendingKeyboardProtocolDeviceAttributes += 1;
    this.#clearKeyboardProtocolNegotiationBuffer();
    const override = this.#terminalEnv.programStatusOverride;
    this.#programStatusSupported = override === "1";
    this.#programStatusQueryPending = override !== "1" && override !== "0";
    const programStatusQuery = this.#programStatusQueryPending ? PROGRAM_STATUS_QUERY : "";
    this.#queueOutput(`${KITTY_KEYBOARD_PROTOCOL_QUERY}${programStatusQuery}${DEVICE_ATTRIBUTES_QUERY}`);
    this.#writeProgramStatus();
  }

  #handleKeyboardProtocolNegotiationSequence(sequence: KeyboardProtocolNegotiationSequence): boolean {
    this.#clearKeyboardProtocolNegotiationBuffer();
    if (sequence.type === "device-attributes") {
      if (this.#pendingKeyboardProtocolDeviceAttributes === 0) return false;
      this.#pendingKeyboardProtocolDeviceAttributes -= 1;
      if (this.#pendingKeyboardProtocolDeviceAttributes === 0) {
        this.#programStatusQueryPending = false;
      }
    }
    if (sequence.type === "kitty-flags") {
      if (sequence.flags !== 0) {
        this.#disableModifyOtherKeys();
        this.#kittyProtocolActive = true;
        setKittyProtocolActive(true);
      } else {
        this.#enableModifyOtherKeys();
      }
      return true;
    }
    if (!this.#kittyProtocolActive) {
      this.#enableModifyOtherKeys();
    }
    return true;
  }

  #readKeyboardProtocolNegotiationSequence(
    sequence: string,
  ): "pending" | { parsed: KeyboardProtocolNegotiationSequence; sequence: string } | undefined {
    if (this.#keyboardProtocolNegotiationBuffer) {
      const buffered = this.#keyboardProtocolNegotiationBuffer + sequence;
      const parsed = parseKeyboardProtocolNegotiationSequence(buffered);
      if (parsed) {
        this.#clearKeyboardProtocolNegotiationBuffer();
        return { parsed, sequence: buffered };
      }
      if (isKeyboardProtocolNegotiationSequencePrefix(buffered)) {
        this.#setKeyboardProtocolNegotiationBuffer(buffered);
        return "pending";
      }
      this.#flushKeyboardProtocolNegotiationBufferAsInput();
    }
    const parsed = parseKeyboardProtocolNegotiationSequence(sequence);
    if (parsed) return { parsed, sequence };
    if (isKeyboardProtocolNegotiationSequencePrefix(sequence)) {
      this.#setKeyboardProtocolNegotiationBuffer(sequence);
      return "pending";
    }
    return undefined;
  }

  #setKeyboardProtocolNegotiationBuffer(sequence: string): void {
    this.#clearKeyboardProtocolNegotiationBufferFlushTimer();
    this.#keyboardProtocolNegotiationBuffer = sequence;
  }

  #clearKeyboardProtocolNegotiationBuffer(): void {
    this.#clearKeyboardProtocolNegotiationBufferFlushTimer();
    this.#keyboardProtocolNegotiationBuffer = "";
  }

  #flushKeyboardProtocolNegotiationBufferAsInput(): void {
    if (!this.#keyboardProtocolNegotiationBuffer) return;
    const sequence = this.#keyboardProtocolNegotiationBuffer;
    this.#clearKeyboardProtocolNegotiationBuffer();
    this.#forwardInputSequence(sequence);
  }

  #scheduleKeyboardProtocolNegotiationBufferFlush(): void {
    if (!this.#keyboardProtocolNegotiationBuffer || this.#keyboardProtocolBufferFlushTimer) return;
    this.#keyboardProtocolBufferFlushTimer = setTimeout(() => {
      this.#keyboardProtocolBufferFlushTimer = undefined;
      this.#flushKeyboardProtocolNegotiationBufferAsInput();
    }, KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS);
  }

  #clearKeyboardProtocolNegotiationBufferFlushTimer(): void {
    if (!this.#keyboardProtocolBufferFlushTimer) return;
    clearTimeout(this.#keyboardProtocolBufferFlushTimer);
    this.#keyboardProtocolBufferFlushTimer = undefined;
  }

  #withKittyContext(fn: () => void): void {
    // Sync pi-tui's process-wide kitty flag right before dispatching input for this window.
    setKittyProtocolActive(this.#kittyProtocolActive);
    fn();
  }

  #forwardInputSequence(sequence: string): void {
    if (!this.#inputHandler) return;
    this.#withKittyContext(() => {
      this.#inputHandler?.(sequence);
    });
  }

  #enableModifyOtherKeys(): void {
    if (this.#kittyProtocolActive || this.#modifyOtherKeysActive) return;
    this.#queueOutput("\x1b[>4;2m");
    this.#modifyOtherKeysActive = true;
  }

  #disableModifyOtherKeys(): void {
    if (!this.#modifyOtherKeysActive) return;
    this.#queueOutput("\x1b[>4;0m");
    this.#modifyOtherKeysActive = false;
  }

  async drainInput(maxMs = 250, idleMs = 40): Promise<void> {
    const shouldDisableKitty = this.#keyboardProtocolPushed || this.#kittyProtocolActive;
    this.#clearKeyboardProtocolNegotiationBuffer();
    if (shouldDisableKitty) {
      this.#queueOutput("\x1b[<u");
      this.#keyboardProtocolPushed = false;
      this.#kittyProtocolActive = false;
    }
    this.#disableModifyOtherKeys();
    this.flush();

    if (!this.#send) return;
    const previousHandler = this.#inputHandler;
    this.#inputHandler = undefined;
    const endTime = Date.now() + Math.min(maxMs, 300);
    if (this.#lastInputTime === 0) this.#lastInputTime = Date.now() - idleMs;
    try {
      while (this.#send) {
        const now = Date.now();
        const remaining = endTime - now;
        if (remaining <= 0) break;
        if (now - this.#lastInputTime >= idleMs) break;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(idleMs, remaining)));
      }
    } finally {
      this.#inputHandler = previousHandler;
    }
  }

  stop(): void {
    this.#started = false;
    if (this.#clearProgressInterval()) {
      this.#queueOutput(TERMINAL_PROGRESS_CLEAR_SEQUENCE);
    }
    if (this.#programStatusSupported && this.#programStatus) {
      this.#queueOutput(formatProgramStatus({ state: "clear" }));
    }
    this.#programStatusSupported = false;
    this.#programStatusQueryPending = false;
    this.#queueOutput("\x1b[?2004l");
    const shouldDisableKitty = this.#keyboardProtocolPushed || this.#kittyProtocolActive;
    this.#clearKeyboardProtocolNegotiationBuffer();
    if (shouldDisableKitty) {
      this.#queueOutput("\x1b[<u");
      this.#keyboardProtocolPushed = false;
      this.#kittyProtocolActive = false;
    }
    this.#disableModifyOtherKeys();
    if (this.#stdinBuffer) {
      this.#stdinBuffer.destroy();
      this.#stdinBuffer = undefined;
    }
    this.#inputHandler = undefined;
    this.#resizeHandler = undefined;
    this.#sendControl({ type: "raw_mode", enabled: false });
  }

  restoreOnExit(before: string, after: string): void {
    let sequence = before;
    if (this.#progressInterval) sequence += TERMINAL_PROGRESS_CLEAR_SEQUENCE;
    sequence += "\x1b[?2004l";
    if (this.#keyboardProtocolPushed || this.#kittyProtocolActive) sequence += "\x1b[<u";
    if (this.#modifyOtherKeysActive) sequence += "\x1b[>4;0m";
    sequence += after;
    this.#send?.({ type: "output", data: sequence });
  }

  write(data: string): void {
    this.#queueOutput(data);
  }

  moveBy(lines: number): void {
    if (lines > 0) this.#queueOutput(`\x1b[${lines}B`);
    else if (lines < 0) this.#queueOutput(`\x1b[${-lines}A`);
  }

  hideCursor(): void {
    this.#queueOutput("\x1b[?25l");
  }

  showCursor(): void {
    this.#queueOutput("\x1b[?25h");
  }

  clearLine(): void {
    this.#queueOutput("\x1b[K");
  }

  clearFromCursor(): void {
    this.#queueOutput("\x1b[J");
  }

  clearScreen(): void {
    this.#queueOutput("\x1b[2J\x1b[H");
  }

  setTitle(title: string): void {
    this.#queueOutput(`\x1b]0;${replaceControlCharacters(title)}\x07`);
  }

  setProgramStatus(status: ProgramStatus): void {
    this.#programStatus = status.state === "clear" ? undefined : status;
    this.#writeProgramStatus();
  }

  #writeProgramStatus(): void {
    if (this.#programStatusSupported && this.#programStatus) {
      this.#queueOutput(formatProgramStatus(this.#programStatus));
    }
  }

  setProgress(active: boolean): void {
    if (active) {
      this.#queueOutput(TERMINAL_PROGRESS_ACTIVE_SEQUENCE);
      if (!this.#progressInterval) {
        this.#progressInterval = setInterval(() => {
          this.#queueOutput(TERMINAL_PROGRESS_ACTIVE_SEQUENCE);
        }, TERMINAL_PROGRESS_KEEPALIVE_MS);
        this.#progressInterval.unref?.();
      }
    } else {
      this.#clearProgressInterval();
      this.#queueOutput(TERMINAL_PROGRESS_CLEAR_SEQUENCE);
    }
  }

  #clearProgressInterval(): boolean {
    if (!this.#progressInterval) return false;
    clearInterval(this.#progressInterval);
    this.#progressInterval = undefined;
    return true;
  }
}
