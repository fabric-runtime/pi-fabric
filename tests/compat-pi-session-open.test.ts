import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import * as sdk from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import { openInteractiveSessionManager } from "../src/cli/compat-pi.js";
import { KittyTerminal } from "./fixtures/kitty-terminal.js";

// The shared daemon initializes the theme once for the process before any window prompts;
// prompts drawn on a supplied terminal must not re-initialize it.
beforeAll(() => {
  sdk.initTheme("dark", false);
});

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

class RecordingTerminal extends KittyTerminal {
  stops = 0;
  override stop(): void {
    this.stops++;
    super.stop();
  }
}

function fixture() {
  const root = fs.mkdtempSync(path.join(tmpdir(), "pi-fabric-session-open-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const sessionDir = path.join(agentDir, "sessions");
  const projectA = path.join(root, "project-a");
  const projectB = path.join(root, "project-b");
  for (const dir of [sessionDir, projectA, projectB]) fs.mkdirSync(dir, { recursive: true });
  const source = sdk.SessionManager.create(projectA, sessionDir);
  source.appendMessage({ role: "user", content: "hello from A", timestamp: Date.now() });
  source.appendMessage(fauxAssistantMessage("hi"));
  const sourceFile = source.getSessionFile()!;
  expect(fs.existsSync(sourceFile)).toBe(true);
  return { agentDir, sessionDir, projectA, projectB, sourceId: source.getSessionId(), sourceFile };
}

function sessionFileCount(f: ReturnType<typeof fixture>): number {
  return fs.readdirSync(f.sessionDir, { recursive: true }).length;
}

async function open(
  f: ReturnType<typeof fixture>,
  cwd: string,
  sessionArg: string,
  terminal: KittyTerminal,
  signal?: AbortSignal,
) {
  return openInteractiveSessionManager({
    parsed: sdk.parseArgs(["--session", sessionArg]),
    cwd,
    agentDir: f.agentDir,
    sessionDir: f.sessionDir,
    settingsManager: sdk.SettingsManager.inMemory(),
    sdk,
    terminal,
    exitProcessOnCancel: false,
    ...(signal ? { signal } : {}),
  });
}

async function waitForOutput(terminal: KittyTerminal, text: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!terminal.output.includes(text)) {
    if (Date.now() > deadline) throw new Error(`terminal never showed ${JSON.stringify(text)}; got ${JSON.stringify(terminal.output.slice(-500))}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const PROMPT = "Fork this session into current directory?";

describe("openInteractiveSessionManager --session", () => {
  it("opens a session from the current project in place without asking", async () => {
    const f = fixture();
    const terminal = new RecordingTerminal();
    const opened = await open(f, f.projectA, f.sourceId, terminal);
    expect(opened.kind).toBe("ready");
    if (opened.kind !== "ready") return;
    expect(opened.sessionManager.getSessionId()).toBe(f.sourceId);
    expect(terminal.output).not.toContain("different project");
  });

  it("offers to fork a session from another project and forks into the current directory on yes", async () => {
    const f = fixture();
    const terminal = new RecordingTerminal();
    terminal.columns = 400; // keep the temp project path on one line
    const pending = open(f, f.projectB, f.sourceId, terminal);
    await waitForOutput(terminal, PROMPT);
    expect(terminal.output).toContain(`Session found in different project: ${f.projectA}`);
    terminal.input("\r");
    const opened = await pending;
    expect(opened.kind).toBe("ready");
    if (opened.kind !== "ready") return;
    expect(terminal.stops).toBe(1);
    const forked = opened.sessionManager;
    expect(forked.getSessionId()).not.toBe(f.sourceId);
    expect(forked.getCwd()).toBe(f.projectB);
    expect(forked.getSessionFile()).not.toBe(f.sourceFile);
    expect(forked.getHeader()?.parentSession).toBe(f.sourceFile);
    const userTexts = forked
      .getEntries()
      .flatMap((entry) => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));
    expect(userTexts).toEqual(["hello from A"]);
  });

  it("cancels without opening or forking when the fork is declined", async () => {
    const f = fixture();
    const terminal = new RecordingTerminal();
    const before = sessionFileCount(f);
    const pending = open(f, f.projectB, f.sourceId, terminal);
    await waitForOutput(terminal, PROMPT);
    terminal.input("\x1b[B");
    terminal.input("\r");
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(terminal.stops).toBe(1);
    expect(sessionFileCount(f)).toBe(before);
  });

  it.each([
    ["escape", "\x1b"],
    ["ctrl+c", "\x03"],
  ])("cancels when the fork question is dismissed with %s", async (_name, key) => {
    const f = fixture();
    const terminal = new RecordingTerminal();
    const pending = open(f, f.projectB, f.sourceId, terminal);
    await waitForOutput(terminal, PROMPT);
    terminal.input(key);
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(terminal.stops).toBe(1);
  });

  it("closes the fork question and cancels when the client disconnects", async () => {
    const f = fixture();
    const terminal = new RecordingTerminal();
    const before = sessionFileCount(f);
    const abort = new AbortController();
    const pending = open(f, f.projectB, f.sourceId, terminal, abort.signal);
    await waitForOutput(terminal, PROMPT);
    abort.abort();
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(terminal.stops).toBe(1);
    // Input after the disconnect must not fork.
    terminal.input("\r");
    expect(sessionFileCount(f)).toBe(before);
  });

  it("leaves process-wide keybindings as it found them", async () => {
    const f = fixture();
    const sentinel = new KeybindingsManager(TUI_KEYBINDINGS);
    const previous = getKeybindings();
    setKeybindings(sentinel);
    cleanup.push(() => setKeybindings(previous));
    const terminal = new RecordingTerminal();
    const pending = open(f, f.projectB, f.sourceId, terminal);
    await waitForOutput(terminal, PROMPT);
    expect(getKeybindings()).toBe(sentinel);
    terminal.input("\x1b");
    await pending;
    expect(getKeybindings()).toBe(sentinel);
  });
});
