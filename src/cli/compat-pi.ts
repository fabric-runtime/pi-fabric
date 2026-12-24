import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent, Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Terminal } from "@earendil-works/pi-tui";
import type {
  AgentSessionRuntime,
  AgentSessionRuntimeDiagnostic,
  Args,
  CreateAgentSessionRuntimeFactory,
  LoadExtensionsResult,
  ModelRuntime,
  ProjectTrustContext,
  ProjectTrustEventResult,
  ProjectTrustStore,
  ProjectTrustUpdate,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { resolvePiBinary } from "../agents/pi-binary.js";
import { openInteractiveDurableStorage } from "../durable/interactive-storage.js";
import { installWorkerSdkHooks } from "../durable/sdk-hooks.js";

const HOST_RUNNERS_SYMBOL = Symbol.for("pi-fabric.host-extension-runners.v1");

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function isLocalPathSpec(value: string): boolean {
  return (
    value.startsWith(".") ||
    value.startsWith("/") ||
    value.startsWith("~") ||
    /^[a-zA-Z]:[\\/]/.test(value) ||
    value.includes("/") ||
    value.includes("\\")
  );
}

function isPiFabricSpec(raw: string, baseDir: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^(?:npm:)?pi-fabric(?:@|$)/i.test(trimmed)) return true;
  if (trimmed.startsWith("npm:") || trimmed.startsWith("git:") || /^https?:\/\//i.test(trimmed)) {
    return /\/pi-fabric(?:\.git)?(?:[#@]|$)/i.test(trimmed);
  }
  const resolved = path.resolve(baseDir, expandHome(trimmed));
  try {
    const stat = fs.statSync(resolved);
    const pkgPath = stat.isDirectory()
      ? path.join(resolved, "package.json")
      : path.join(path.dirname(resolved), "..", "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: string };
      if (pkg.name === "pi-fabric") return true;
    }
  } catch {
    // Ignore unreadable candidate paths; Pi's own resource loader reports diagnostics.
  }
  return false;
}

function settingsDeclaresPiFabric(settingsPath: string): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
      packages?: Array<string | { source?: string }>;
      extensions?: string[];
    };
    const baseDir = path.dirname(settingsPath);
    for (const pkg of raw.packages ?? []) {
      const source = typeof pkg === "string" ? pkg : pkg?.source;
      if (typeof source === "string" && isPiFabricSpec(source, baseDir)) return true;
    }
    for (const ext of raw.extensions ?? []) {
      if (typeof ext === "string" && isPiFabricSpec(ext, baseDir)) return true;
    }
  } catch {
    // Missing or unreadable settings file.
  }
  return false;
}

function resolveSelfExtensionPath(): string {
  const jsPath = fileURLToPath(new URL("../extension-bootstrap.js", import.meta.url));
  if (fs.existsSync(jsPath)) return jsPath;
  return fileURLToPath(new URL("../extension-bootstrap.ts", import.meta.url));
}

export function extractInteractiveArgs(
  rawArgv: string[],
  baseCwd = process.cwd(),
): {
  piArgv: string[];
  cwdOverride?: string;
  agentDirOverride?: string;
  noExtensions: boolean;
  explicitFabricExtension: boolean;
} {
  const piArgv: string[] = [];
  let cwdOverride: string | undefined;
  let agentDirOverride: string | undefined;
  let noExtensions = false;
  let explicitFabricExtension = false;

  for (let i = 0; i < rawArgv.length; i++) {
    const arg = rawArgv[i]!;
    if (arg === "--compat-pi" || arg === "--isolated") continue;
    if (arg === "--attach-ui") {
      i++;
      continue;
    }
    if (arg.startsWith("--attach-ui=")) continue;
    if (arg === "--cwd") {
      const next = rawArgv[++i];
      if (next) cwdOverride = path.resolve(baseCwd, expandHome(next));
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      const value = arg.slice("--cwd=".length);
      if (value) cwdOverride = path.resolve(baseCwd, expandHome(value));
      continue;
    }
    if (arg === "-ne" || arg === "--no-extensions") {
      noExtensions = true;
      piArgv.push(arg);
      continue;
    }
    if (arg === "--agent-dir" && rawArgv[i + 1]) {
      agentDirOverride = path.resolve(baseCwd, expandHome(rawArgv[++i]!));
      continue;
    }
    if (arg.startsWith("--agent-dir=")) {
      agentDirOverride = path.resolve(baseCwd, expandHome(arg.slice("--agent-dir=".length)));
      continue;
    }
    if ((arg === "-e" || arg === "--extension") && rawArgv[i + 1]) {
      const value = rawArgv[i + 1]!;
      if (isPiFabricSpec(value, baseCwd)) explicitFabricExtension = true;
      piArgv.push(arg, rawArgv[++i]!);
      continue;
    }
    if (arg.startsWith("--extension=")) {
      const value = arg.slice("--extension=".length);
      if (isPiFabricSpec(value, baseCwd)) explicitFabricExtension = true;
      piArgv.push(arg);
      continue;
    }
    piArgv.push(arg);
  }

  return {
    piArgv,
    ...(cwdOverride ? { cwdOverride } : {}),
    ...(agentDirOverride ? { agentDirOverride } : {}),
    noExtensions,
    explicitFabricExtension,
  };
}

const stripUtf8Bom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

export async function prepareInitialMessage(
  fileArgs: readonly string[],
  messages: string[],
  cwd: string,
  detectImageMime: (filePath: string) => Promise<string | null>,
): Promise<{ initialMessage?: string; initialImages?: ImageContent[]; remainingMessages: string[] }> {
  const remaining = [...messages];
  if (fileArgs.length === 0) {
    const first = remaining.shift();
    return {
      ...(first !== undefined ? { initialMessage: first } : {}),
      remainingMessages: remaining,
    };
  }

  let fileText = "";
  const images: ImageContent[] = [];
  for (const rawArg of fileArgs) {
    const absolutePath = path.resolve(cwd, expandHome(rawArg));
    if (!fs.existsSync(absolutePath)) {
      throw new Error(`File not found: ${absolutePath}`);
    }
    const stat = fs.statSync(absolutePath);
    if (stat.size === 0) continue;
    const mimeType = await detectImageMime(absolutePath);
    if (mimeType) {
      const data = fs.readFileSync(absolutePath).toString("base64");
      images.push({ type: "image", mimeType, data });
      fileText += `<file name="${absolutePath}"></file>\n`;
    } else {
      const content = stripUtf8Bom(fs.readFileSync(absolutePath, "utf8"));
      fileText += `<file name="${absolutePath}">\n${content}\n</file>\n`;
    }
  }

  const first = remaining.shift() ?? "";
  const combined = `${fileText}${first}`.trim();
  return {
    ...(combined ? { initialMessage: combined } : {}),
    ...(images.length > 0 ? { initialImages: images } : {}),
    remainingMessages: remaining,
  };
}

async function resolveSessionPathArg(
  sessionArg: string,
  cwd: string,
  sessionDir: string | undefined,
  SessionManagerCtor: typeof SessionManager,
): Promise<{ type: "path" | "local" | "global"; path: string; cwd?: string } | { type: "not_found"; arg: string }> {
  if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
    return { type: "path", path: path.resolve(cwd, expandHome(sessionArg)) };
  }
  const exact = SessionManagerCtor.findById(cwd, sessionArg, sessionDir);
  if (exact) return { type: "local", path: exact };
  const localSessions = await SessionManagerCtor.list(cwd, sessionDir);
  const localMatch = localSessions.find((session) => session.id.startsWith(sessionArg));
  if (localMatch) return { type: "local", path: localMatch.path };
  const allSessions = await SessionManagerCtor.listAll(sessionDir);
  const globalMatch =
    allSessions.find((session) => session.id === sessionArg) ??
    allSessions.find((session) => session.id.startsWith(sessionArg));
  if (globalMatch) return { type: "global", path: globalMatch.path, cwd: globalMatch.cwd };
  return { type: "not_found", arg: sessionArg };
}

async function flushStdout(): Promise<void> {
  if (process.stdout.writableLength > 0) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}

type TransientScreenOptions = { terminal?: Terminal; signal?: AbortSignal };

type TransientScreen = Awaited<ReturnType<typeof openTransientScreen>>;

/**
 * A short-lived TUI for a startup prompt. With a supplied terminal (the shared daemon) it leaves
 * process-wide state alone: other windows in the process own the theme, capability overrides and
 * keybindings, so the caller must have initialized the theme. On the local process terminal it
 * owns that state and restores the keybindings it installed when it stops.
 */
async function openTransientScreen(
  agentDir: string,
  settingsManager: SettingsManager,
  sdk: typeof import("@earendil-works/pi-coding-agent"),
  options?: TransientScreenOptions,
) {
  const {
    KeybindingsManager: TuiKeybindingsManager,
    ProcessTerminal,
    TUI_KEYBINDINGS,
    TuiMainScreen,
    getKeybindings,
    setCapabilityOverrides,
    setKeybindings,
  } = await import("@earendil-works/pi-tui");
  const isLocalProcessTerminal = options?.terminal === undefined;
  const previousKeybindings = getKeybindings();
  let installedKeybindings: Parameters<typeof setKeybindings>[0] | undefined;
  /** Installs keybindings process-wide; a no-op on a supplied terminal, where other windows own them. */
  const installKeybindings = (keybindings: Parameters<typeof setKeybindings>[0]): void => {
    if (!isLocalProcessTerminal) return;
    installedKeybindings = keybindings;
    setKeybindings(keybindings);
  };
  if (isLocalProcessTerminal) {
    setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());
    // Transient screen: do not start a persistent fs.watch theme watcher.
    sdk.initTheme(settingsManager.getTheme(), false);
    installKeybindings(new TuiKeybindingsManager(TUI_KEYBINDINGS));
  }
  const terminal = options?.terminal ?? new ProcessTerminal();
  const ui = new TuiMainScreen(terminal, settingsManager.getShowHardwareCursor(), agentDir);
  ui.setClearOnShrink(settingsManager.getClearOnShrink());
  let started = false;
  let stopped = false;
  const start = (): void => {
    if (started || stopped) return;
    started = true;
    ui.start();
  };
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    try {
      if (started) {
        try {
          // Erase the prompt so it does not stay in scrollback above the session.
          ui.clear();
          ui.renderNow();
        } finally {
          ui.stop();
        }
      }
    } finally {
      // Restore only what this screen installed and nobody has replaced since.
      if (installedKeybindings && getKeybindings() === installedKeybindings) setKeybindings(previousKeybindings);
    }
    if (isLocalProcessTerminal) await flushStdout();
  };
  return { ui, start, stop, isLocalProcessTerminal, installKeybindings };
}

/**
 * Mounts a prompt on a transient screen and settles once: with the prompt's value, with
 * `cancelValue` when `signal` aborts, or with the error thrown while mounting. The screen is
 * stopped (and keybindings restored) before the promise settles on every path.
 */
function runTransientPrompt<T>(
  screen: TransientScreen,
  cancelValue: T,
  signal: AbortSignal | undefined,
  mount: (finish: (value: T) => void) => { dispose?: () => void },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let mounted: { dispose?: () => void } | undefined;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      try {
        mounted?.dispose?.();
      } catch {
        // The prompt is going away either way; teardown continues.
      }
      void screen
        .stop()
        .catch(() => undefined)
        .finally(outcome);
    };
    const finish = (value: T) => settle(() => resolve(value));
    const onAbort = () => finish(cancelValue);
    if (signal?.aborted) {
      finish(cancelValue);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      mounted = mount(finish);
      screen.start();
    } catch (error) {
      settle(() => reject(error));
    }
  });
}

const EXIT_REQUESTED = Symbol("exit-requested");

export async function pickSessionInteractively(
  cwd: string,
  sessionDir: string | undefined,
  agentDir: string,
  settingsManager: SettingsManager,
  sdk: typeof import("@earendil-works/pi-coding-agent"),
  options?: TransientScreenOptions & { exitProcessOnCancel?: boolean },
): Promise<string | null> {
  if (options?.signal?.aborted) return null;
  const screen = await openTransientScreen(agentDir, settingsManager, sdk, options);
  const { ui } = screen;
  const selected = await runTransientPrompt<string | null | typeof EXIT_REQUESTED>(
    screen,
    null,
    options?.signal,
    (finish) => {
      const selector = new sdk.SessionSelectorComponent(
        (onProgress, signal) => sdk.SessionManager.list(cwd, sessionDir, onProgress, signal),
        (onProgress, signal) => sdk.SessionManager.listAll(sessionDir, onProgress, signal),
        (selectedPath) => finish(selectedPath),
        () => finish(null),
        () => finish(EXIT_REQUESTED),
        () => ui.requestRender(),
        { showRenameHint: false },
      );
      // Register the selector's Pi KeybindingsManager (including user keybindings.json)
      // globally so child TUI inputs and SelectList honor user-configured keys.
      const selectorKeybindings = (selector as unknown as { keybindings?: Parameters<typeof screen.installKeybindings>[0] })
        .keybindings;
      if (selectorKeybindings) {
        screen.installKeybindings(selectorKeybindings);
      }
      ui.addChild(selector);
      ui.setFocus(selector.getSessionList());
      return {};
    },
  );
  if (selected === EXIT_REQUESTED) {
    if (options?.exitProcessOnCancel !== false && screen.isLocalProcessTerminal) process.exit(0);
    return null;
  }
  return selected;
}

/** Yes/No prompt drawn on the given terminal (works for daemon socket terminals, unlike readline). */
async function confirmInteractively(
  message: string,
  agentDir: string,
  settingsManager: SettingsManager,
  sdk: typeof import("@earendil-works/pi-coding-agent"),
  options?: TransientScreenOptions,
): Promise<boolean> {
  if (options?.signal?.aborted) return false;
  const screen = await openTransientScreen(agentDir, settingsManager, sdk, options);
  return runTransientPrompt(screen, false, options?.signal, (finish) => {
    const selector = new sdk.ExtensionSelectorComponent(
      message,
      ["Yes", "No"],
      (option) => finish(option === "Yes"),
      () => finish(false),
      { tui: screen.ui },
    );
    screen.ui.addChild(selector);
    screen.ui.setFocus(selector);
    return selector;
  });
}

export async function openInteractiveSessionManager(options: {
  parsed: Args;
  cwd: string;
  agentDir: string;
  sessionDir: string | undefined;
  settingsManager: SettingsManager;
  sdk: typeof import("@earendil-works/pi-coding-agent");
  terminal?: Terminal;
  exitProcessOnCancel?: boolean;
  /**
   * With `terminal` (the shared daemon) prompts leave process-wide TUI state alone, so the caller
   * must have called `initTheme` first.
   */
  /** Aborting closes any open session prompt and yields `{ kind: "cancelled" }` (daemon client disconnects). */
  signal?: AbortSignal;
}): Promise<{ kind: "ready"; sessionManager: SessionManager } | { kind: "cancelled" } | { kind: "error"; message: string }> {
  const { parsed, cwd, agentDir, sessionDir, settingsManager, sdk } = options;
  let sessionManager: SessionManager;
  if (parsed.noSession) {
    sessionManager = sdk.SessionManager.inMemory(
      cwd,
      parsed.sessionId !== undefined ? { id: parsed.sessionId } : undefined,
    );
  } else if (parsed.fork) {
    const resolved = await resolveSessionPathArg(parsed.fork, cwd, sessionDir, sdk.SessionManager);
    if (resolved.type === "not_found") {
      return { kind: "error", message: `No session found matching '${resolved.arg}'` };
    }
    sessionManager = sdk.SessionManager.forkFrom(
      resolved.path,
      cwd,
      sessionDir,
      parsed.sessionId ? { id: parsed.sessionId } : undefined,
    );
  } else if (parsed.session) {
    const resolved = await resolveSessionPathArg(parsed.session, cwd, sessionDir, sdk.SessionManager);
    if (resolved.type === "not_found") {
      return { kind: "error", message: `No session found matching '${resolved.arg}'` };
    }
    if (resolved.type === "global") {
      // Match pi: a session from another project is forked into this cwd, never reopened in place.
      const fork = await confirmInteractively(
        `Session found in different project: ${resolved.cwd || path.dirname(resolved.path)}\nFork this session into current directory?`,
        agentDir,
        settingsManager,
        sdk,
        {
          ...(options.terminal ? { terminal: options.terminal } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );
      if (!fork) return { kind: "cancelled" };
      try {
        sessionManager = sdk.SessionManager.forkFrom(resolved.path, cwd, sessionDir);
      } catch (error) {
        return { kind: "error", message: error instanceof Error ? error.message : String(error) };
      }
    } else {
      sessionManager = sdk.SessionManager.open(resolved.path, sessionDir);
    }
  } else if (parsed.resume) {
    const selectedPath = await pickSessionInteractively(cwd, sessionDir, agentDir, settingsManager, sdk, {
      ...(options.terminal ? { terminal: options.terminal } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.exitProcessOnCancel !== undefined ? { exitProcessOnCancel: options.exitProcessOnCancel } : {}),
    });
    if (!selectedPath) return { kind: "cancelled" };
    sessionManager = sdk.SessionManager.open(selectedPath, sessionDir);
  } else if (parsed.continue) {
    sessionManager = sdk.SessionManager.continueRecent(cwd, sessionDir);
  } else if (parsed.sessionId) {
    const existing = sdk.SessionManager.findById(cwd, parsed.sessionId, sessionDir);
    sessionManager = existing
      ? sdk.SessionManager.open(existing, sessionDir)
      : sdk.SessionManager.create(cwd, sessionDir, { id: parsed.sessionId });
  } else {
    sessionManager = sdk.SessionManager.create(cwd, sessionDir);
  }

  if (parsed.name?.trim()) {
    sessionManager.appendSessionInfo(parsed.name.trim());
  }
  return { kind: "ready", sessionManager };
}

function shellQuoteArg(arg: string): string {
  return /^[a-zA-Z0-9._/:=-]+$/.test(arg) ? arg : JSON.stringify(arg);
}

function sameDirectoryPath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** `--agent-dir` / `--session-dir` flags that put a new process in the same stores as this window. */
export function hostedStoreArgs(sessionManager: SessionManager, agentDir: string, defaultAgentDir: string): string[] {
  const args: string[] = [];
  if (!sameDirectoryPath(agentDir, defaultAgentDir)) {
    args.push("--agent-dir", path.resolve(agentDir));
  }
  const customSessionDir = typeof sessionManager.getCustomSessionDir === "function"
    ? sessionManager.getCustomSessionDir()
    : (!sessionManager.usesDefaultSessionDir() ? sessionManager.getSessionDir() : undefined);
  if (customSessionDir) {
    args.push("--session-dir", customSessionDir);
  }
  return args;
}

/**
 * `pi-fabric` arguments that reopen this window's saved session, or undefined when it has no file.
 * `byPath` always names the file, so the reopen never depends on the new process's cwd.
 */
export function hostedResumeArgs(
  sessionManager: SessionManager,
  agentDir: string,
  defaultAgentDir: string,
  options: { byPath?: boolean } = {},
): string[] | undefined {
  if (!sessionManager.isPersisted()) return undefined;
  const sessionFile = sessionManager.getSessionFile();
  if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;
  const args = hostedStoreArgs(sessionManager, agentDir, defaultAgentDir);
  // An ID only finds files in the session directory; a file opened from elsewhere is resumed by its path.
  const inSessionDir = sameDirectoryPath(path.dirname(sessionFile), sessionManager.getSessionDir());
  args.push("--session", inSessionDir && !options.byPath ? sessionManager.getSessionId() : sessionFile);
  return args;
}

/** Format a copyable `pi-fabric --session <id>` resume command without relying on daemon `process.stdout.isTTY`. */
export function formatHostedResumeCommand(
  sessionManager: SessionManager,
  agentDir: string,
  defaultAgentDir: string,
): string | undefined {
  const args = hostedResumeArgs(sessionManager, agentDir, defaultAgentDir);
  return args ? ["pi-fabric", ...args].map(shellQuoteArg).join(" ") : undefined;
}

export function resolveCliPathsFromCwd(cwd: string, values: string[] | undefined): string[] | undefined {
  return values?.map((value) => (isLocalPathSpec(value) ? path.resolve(cwd, expandHome(value)) : value));
}

function canonicalizeCwdForTrust(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

async function resolveProjectTrustInteractive(options: {
  cwd: string;
  trustStore: ProjectTrustStore;
  defaultProjectTrust: "ask" | "always" | "never";
  extensionsResult: LoadExtensionsResult;
  projectTrustContext: ProjectTrustContext | undefined;
  onExtensionError: (message: string) => void;
}): Promise<boolean> {
  const { cwd, trustStore, defaultProjectTrust, extensionsResult, projectTrustContext, onExtensionError } = options;

  const fallbackTrustContext: ProjectTrustContext = projectTrustContext ?? {
    cwd,
    mode: "tui",
    hasUI: false,
    ui: {
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
      notify: () => {},
    },
  };

  for (const extension of extensionsResult.extensions) {
    const handlers = extension.handlers.get("project_trust");
    if (!handlers || handlers.length === 0) continue;
    for (const handler of handlers) {
      try {
        const result = (await handler({ type: "project_trust", cwd }, fallbackTrustContext)) as
          | ProjectTrustEventResult
          | undefined;
        if (result && (result.trusted === "yes" || result.trusted === "no")) {
          const trusted = result.trusted === "yes";
          if (result.remember === true) {
            trustStore.set(cwd, trusted);
          }
          return trusted;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        onExtensionError(`Extension "${extension.path}" project_trust error: ${message}`);
      }
    }
  }

  const decision = trustStore.get(cwd);
  if (decision !== null) return decision;

  if (defaultProjectTrust === "always") return true;
  if (defaultProjectTrust === "never") return false;
  if (!fallbackTrustContext.hasUI) return false;

  const trustPath = canonicalizeCwdForTrust(cwd);
  const parentPath = path.dirname(trustPath);
  const trustOptions: Array<{ label: string; trusted: boolean; updates: ProjectTrustUpdate[] }> = [
    { label: "Trust", trusted: true, updates: [{ path: trustPath, decision: true }] },
  ];
  if (parentPath !== trustPath) {
    trustOptions.push({
      label: `Trust parent folder (${parentPath})`,
      trusted: true,
      updates: [
        { path: parentPath, decision: true },
        { path: trustPath, decision: null },
      ],
    });
  }
  trustOptions.push(
    { label: "Trust (this session only)", trusted: true, updates: [] },
    { label: "Do not trust", trusted: false, updates: [{ path: trustPath, decision: false }] },
    { label: "Do not trust (this session only)", trusted: false, updates: [] },
  );

  const prompt = `Trust project folder?\n${cwd}\n\nThis allows pi to load .pi settings and resources, install missing project packages, and execute project extensions.`;
  const selectedLabel = await fallbackTrustContext.ui.select(
    prompt,
    trustOptions.map((option) => option.label),
    { blockedKind: "permission" } as Parameters<ProjectTrustContext["ui"]["select"]>[2],
  );
  const selected = trustOptions.find((option) => option.label === selectedLabel);
  if (!selected) return false;
  if (selected.updates.length > 0) {
    trustStore.setMany(selected.updates);
  }
  return selected.trusted;
}

export interface CreateDurableInteractiveRuntimeOptions {
  cwd: string;
  agentDir: string;
  sessionManager: SessionManager;
  parsed: Args;
  /** Optional shared ModelRuntime reused across windows in the shared interactive host daemon. */
  sharedModelRuntime?: ModelRuntime;
  additionalExtensionPaths?: string[];
  /** Inject `selfExtensionPath` per session cwd whenever global/project settings do not already configure `pi-fabric`. */
  ensureFabricExtension?: boolean;
  /** Override path injected by `ensureFabricExtension` (defaults to Fabric's own extension-bootstrap entrypoint). */
  selfExtensionPath?: string;
  additionalSkillPaths?: string[];
  additionalPromptTemplatePaths?: string[];
  additionalThemePaths?: string[];
  packageCommandOutput?: "inherit" | "capture";
}

/**
 * Create a Pi `AgentSessionRuntime` whose initial session and every replacement
 * (`/new`, `/resume`, `/fork`, `/import`) run on `DurableAgent` + per-session
 * `pi-durable` SQLite WAL storage while preserving 100% of Pi's native
 * `InteractiveMode`, `ExtensionRunner`, custom TUI renderers, and settings.
 */
export async function createDurableInteractiveRuntime(
  options: CreateDurableInteractiveRuntimeOptions,
): Promise<{
  runtime: AgentSessionRuntime;
  closeActiveDurable(): Promise<void>;
}> {
  const sdk = await import("@earendil-works/pi-coding-agent");
  const {
    createAgentSessionRuntime,
    createAgentSessionServices,
    createCodemodeExtension,
    createMcpExtension,
    createToolSearchExtension,
    ProjectTrustStore,
    SettingsManager: SettingsManagerCtor,
    hasTrustRequiringProjectResources,
    resolveCliModel,
    resolveModelScopeWithDiagnostics,
  } = sdk;
  // Pi SDK and peer values load lazily so the caller's worker SDK hooks decide
  // which copy they bind. A static import would evaluate the peer copy first.
  const { modelsAreEqual } = await import("@earendil-works/pi-ai");
  const { createDurableInteractiveSession } = await import("../durable/session.js");

  const { parsed } = options;
  const trustStore = new ProjectTrustStore(options.agentDir);
  const startupGlobalSettings = SettingsManagerCtor.create(options.cwd, options.agentDir, { projectTrusted: false });
  const projectTrustByCwd = new Map<string, boolean>();
  const extensionFactories = [
    { name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true },
    { name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
    ...(parsed.noMcp
      ? []
      : [{ name: "mcp", factory: createMcpExtension(), replaceable: true, builtin: true }]),
  ];

  let activeClose: (() => Promise<void>) | undefined;
  const closeActiveDurable = async (): Promise<void> => {
    const close = activeClose;
    activeClose = undefined;
    if (close) await close();
  };

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd,
    agentDir,
    sessionManager,
    sessionStartEvent,
    projectTrustContext,
  }) => {
    await closeActiveDurable();

    const projectTrustDiagnostics: AgentSessionRuntimeDiagnostic[] = [];
    const cachedProjectTrust = projectTrustByCwd.get(cwd);
    const hasTrustResources = hasTrustRequiringProjectResources(cwd);
    const shouldResolveProjectTrust =
      parsed.projectTrustOverride === undefined && cachedProjectTrust === undefined && hasTrustResources;
    const projectTrusted = shouldResolveProjectTrust
      ? false
      : (cachedProjectTrust ?? parsed.projectTrustOverride ?? trustStore.get(cwd) ?? !hasTrustResources);
    const runtimeSettingsManager = SettingsManagerCtor.create(cwd, agentDir, { projectTrusted });
    if (parsed.useTheme !== undefined) {
      runtimeSettingsManager.applyOverrides({ theme: parsed.useTheme });
    }

    const baseExtensionPaths = [...(options.additionalExtensionPaths ?? [])];
    const selfExtensionPath = options.selfExtensionPath ?? resolveSelfExtensionPath();
    const globalDeclaresFabric = settingsDeclaresPiFabric(path.join(agentDir, "settings.json"));
    const projectDeclaresFabric = settingsDeclaresPiFabric(path.join(cwd, ".pi", "settings.json"));
    const runtimeAdditionalExtensionPaths = [...baseExtensionPaths];
    if (options.ensureFabricExtension && !globalDeclaresFabric) {
      if (!shouldResolveProjectTrust) {
        if (!(projectTrusted && projectDeclaresFabric)) {
          runtimeAdditionalExtensionPaths.unshift(selfExtensionPath);
        }
      } else if (!projectDeclaresFabric) {
        runtimeAdditionalExtensionPaths.unshift(selfExtensionPath);
      }
    }

    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      // Reuse the host daemon's shared ModelRuntime unless this window sets a per-window --api-key override.
      ...(options.sharedModelRuntime && !parsed.apiKey ? { modelRuntime: options.sharedModelRuntime } : {}),
      settingsManager: runtimeSettingsManager,
      modelRuntimeSignal: AbortSignal.timeout(15_000),
      extensionFlagValues: parsed.unknownFlags,
      ...(shouldResolveProjectTrust
        ? {
            resourceLoaderReloadOptions: {
              resolveProjectTrust: async ({ extensionsResult }) => {
                const trusted = await resolveProjectTrustInteractive({
                  cwd,
                  trustStore,
                  defaultProjectTrust: startupGlobalSettings.getDefaultProjectTrust(),
                  extensionsResult,
                  projectTrustContext,
                  onExtensionError: (message) => projectTrustDiagnostics.push({ type: "warning", message }),
                });
                projectTrustByCwd.set(cwd, trusted);
                if (options.ensureFabricExtension && !globalDeclaresFabric && projectDeclaresFabric && !trusted) {
                  runtimeAdditionalExtensionPaths.unshift(selfExtensionPath);
                }
                return trusted;
              },
            },
          }
        : {}),
      resourceLoaderOptions: {
        packageCommandOutput: options.packageCommandOutput ?? "capture",
        // Always pass the array reference so `resolveProjectTrust` can inject
        // `selfExtensionPath` if an untrusted project's `.pi/settings.json` is skipped.
        additionalExtensionPaths: runtimeAdditionalExtensionPaths,
        ...(options.additionalSkillPaths ? { additionalSkillPaths: options.additionalSkillPaths } : {}),
        ...(options.additionalPromptTemplatePaths
          ? { additionalPromptTemplatePaths: options.additionalPromptTemplatePaths }
          : {}),
        ...(options.additionalThemePaths ? { additionalThemePaths: options.additionalThemePaths } : {}),
        ...(parsed.noExtensions !== undefined ? { noExtensions: parsed.noExtensions } : {}),
        ...(parsed.noMcp ? { disabledBuiltinExtensions: ["mcp"] } : {}),
        ...(parsed.noSkills !== undefined ? { noSkills: parsed.noSkills } : {}),
        ...(parsed.noPromptTemplates !== undefined ? { noPromptTemplates: parsed.noPromptTemplates } : {}),
        ...(parsed.noThemes !== undefined ? { noThemes: parsed.noThemes } : {}),
        ...(parsed.noContextFiles !== undefined ? { noContextFiles: parsed.noContextFiles } : {}),
        ...(parsed.systemPrompt !== undefined ? { systemPrompt: parsed.systemPrompt } : {}),
        ...(parsed.appendSystemPrompt !== undefined ? { appendSystemPrompt: parsed.appendSystemPrompt } : {}),
        extensionFactories,
      },
    });

    const { settingsManager, modelRuntime, resourceLoader } = services;
    const diagnostics: AgentSessionRuntimeDiagnostic[] = [
      ...projectTrustDiagnostics,
      ...services.diagnostics,
      ...resourceLoader.getExtensions().errors.map(({ path: extPath, error }) => ({
        type: "error" as const,
        message: `Failed to load extension "${extPath}": ${error}`,
      })),
      ...(resourceLoader.getExtensions().warnings ?? []).map(({ path: extPath, warning }) => ({
        type: "warning" as const,
        message: `Extension package "${extPath}": ${warning}`,
      })),
    ];

    const modelPatterns = parsed.models ?? settingsManager.getEnabledModels();
    const { scopedModels, diagnostics: modelScopeDiagnostics } =
      modelPatterns && modelPatterns.length > 0
        ? await resolveModelScopeWithDiagnostics(modelPatterns, modelRuntime, {
            signal: AbortSignal.timeout(15_000),
          })
        : { scopedModels: [], diagnostics: [] };
    diagnostics.push(...modelScopeDiagnostics);

    const hasExistingSession = sessionManager.buildSessionContext().messages.length > 0;
    let selectedModel: Model<any> | undefined;
    let selectedThinking: ThinkingLevel | undefined;
    let cliThinkingFromModel = false;

    if (parsed.provider && !parsed.model) {
      diagnostics.push({
        type: "error",
        message: `--provider requires --model (for example: --provider ${parsed.provider} --model <pattern>)`,
      });
    }
    if (parsed.model) {
      const resolved = resolveCliModel({
        ...(parsed.provider !== undefined ? { cliProvider: parsed.provider } : {}),
        cliModel: parsed.model,
        ...(parsed.thinking !== undefined ? { cliThinking: parsed.thinking } : {}),
        inlineApiKey: Boolean(parsed.apiKey),
        modelRuntime,
      });
      if (resolved.warning) diagnostics.push({ type: "warning", message: resolved.warning });
      if (resolved.error) diagnostics.push({ type: "error", message: resolved.error });
      if (resolved.model) {
        selectedModel = resolved.model;
        if (!parsed.thinking && resolved.thinkingLevel) {
          selectedThinking = resolved.thinkingLevel;
          cliThinkingFromModel = true;
        }
      }
    }
    if (!selectedModel && scopedModels.length > 0 && !hasExistingSession) {
      const savedProvider = settingsManager.getDefaultProvider();
      const savedModelId = settingsManager.getDefaultModel();
      const savedModel =
        savedProvider && savedModelId ? modelRuntime.getModel(savedProvider, savedModelId) : undefined;
      const savedInScope = savedModel
        ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel))
        : undefined;
      const chosen = savedInScope ?? scopedModels[0]!;
      selectedModel = chosen.model;
      if (!parsed.thinking && chosen.thinkingLevel) {
        selectedThinking = chosen.thinkingLevel;
      }
    }
    if (parsed.thinking) {
      selectedThinking = parsed.thinking;
    }
    if (parsed.apiKey) {
      if (!selectedModel) {
        diagnostics.push({
          type: "error",
          message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
        });
      } else {
        await modelRuntime.setRuntimeApiKey(selectedModel.provider, parsed.apiKey);
      }
    }

    const noTools: "all" | "builtin" | undefined = parsed.noTools
      ? "all"
      : parsed.noBuiltinTools
        ? "builtin"
        : undefined;

    const storageHandle = await openInteractiveDurableStorage({
      agentDir,
      sessionId: sessionManager.getSessionId(),
      persisted: sessionManager.isPersisted(),
    });
    if (storageHandle.warning) {
      diagnostics.push({ type: "warning", message: storageHandle.warning });
    }

    try {
      const created = await createDurableInteractiveSession({
        services,
        sessionManager,
        storage: storageHandle.storage,
        ...(storageHandle.fabricJournalDirectory
          ? { fabricJournalDirectory: storageHandle.fabricJournalDirectory }
          : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(selectedThinking ? { thinkingLevel: selectedThinking } : {}),
        ...(scopedModels.length > 0
          ? {
              scopedModels: scopedModels.map((sm) => ({
                model: sm.model,
                ...(sm.thinkingLevel !== undefined ? { thinkingLevel: sm.thinkingLevel } : {}),
              })),
            }
          : {}),
        ...(parsed.tools ? { tools: [...parsed.tools] } : {}),
        ...(parsed.excludeTools ? { excludeTools: [...parsed.excludeTools] } : {}),
        ...(noTools ? { noTools } : {}),
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
      });

      const cliThinkingOverride = parsed.thinking !== undefined || cliThinkingFromModel;
      if (created.session.model && cliThinkingOverride) {
        created.session.setThinkingLevel(created.session.thinkingLevel);
      }
      if (created.modelFallbackMessage && created.session.model) {
        diagnostics.push({ type: "warning", message: created.modelFallbackMessage });
      }

      activeClose = async () => {
        try {
          await created.closeDurable();
        } finally {
          await storageHandle.close();
        }
      };

      return {
        session: created.session,
        extensionsResult: created.extensionsResult,
        ...(created.modelFallbackMessage !== undefined
          ? { modelFallbackMessage: created.modelFallbackMessage }
          : {}),
        services,
        diagnostics,
      };
    } catch (error) {
      await storageHandle.close();
      throw error;
    }
  };

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd: options.sessionManager.getCwd(),
    agentDir: options.agentDir,
    sessionManager: options.sessionManager,
  });

  // InteractiveMode.shutdown() calls `await runtime.dispose()` immediately before
  // `process.exit(0)`, and session replacements call `teardownCurrent()`. Hook
  // both so the pi-durable Harness closes and checkpoints SQLite WAL cleanly.
  const runtimeInternal = runtime as unknown as {
    teardownCurrent?: (reason: unknown, targetSessionFile?: string) => Promise<void>;
  };
  if (typeof runtimeInternal.teardownCurrent === "function") {
    const originalTeardown = runtimeInternal.teardownCurrent.bind(runtimeInternal);
    runtimeInternal.teardownCurrent = async (reason: unknown, targetSessionFile?: string) => {
      try {
        await originalTeardown(reason, targetSessionFile);
      } finally {
        await closeActiveDurable();
      }
    };
  }
  const originalDispose = runtime.dispose.bind(runtime);
  runtime.dispose = async () => {
    try {
      await originalDispose();
    } finally {
      await closeActiveDurable();
    }
  };

  return { runtime, closeActiveDurable };
}

/**
 * Launch Pi's native `InteractiveMode` backed by `DurableAgent` + per-session
 * `pi-durable` SQLite WAL storage, with `pi-fabric` and every user Pi extension
 * loaded natively (100% identical Pi UI, thinking traces, editor overlays,
 * `/fabric` dashboard, `/hide-models`, and crash-recoverable durable turns).
 */
export async function runInteractivePiCli(rawArgv: string[]): Promise<number> {
  installWorkerSdkHooks(import.meta.url);

  const { piArgv, cwdOverride, agentDirOverride, noExtensions, explicitFabricExtension } =
    extractInteractiveArgs(rawArgv);
  if (cwdOverride) process.chdir(cwdOverride);

  if (agentDirOverride) {
    process.env.PI_CODING_AGENT_DIR = agentDirOverride;
  } else if (process.env.PI_FABRIC_AGENT_DIR?.trim() && !process.env.PI_CODING_AGENT_DIR?.trim()) {
    process.env.PI_CODING_AGENT_DIR = path.resolve(expandHome(process.env.PI_FABRIC_AGENT_DIR.trim()));
  }

  const sdk = await import("@earendil-works/pi-coding-agent");
  const { setCapabilityOverrides, takeProgramResumeToken } = await import("@earendil-works/pi-tui");

  // Advertise the pinned worker SDK's ExtensionRunner so Fabric's tool-capture
  // interceptor recognizes it across module realms.
  const holder = globalThis as typeof globalThis & { [HOST_RUNNERS_SYMBOL]?: Set<unknown> };
  (holder[HOST_RUNNERS_SYMBOL] ??= new Set()).add(sdk.ExtensionRunner);

  const programResumeToken = takeProgramResumeToken();
  const parsed = sdk.parseArgs(piArgv);
  if (parsed.diagnostics.length > 0) {
    for (const diagnostic of parsed.diagnostics) {
      process.stderr.write(`${diagnostic.type === "error" ? "Error" : "Warning"}: ${diagnostic.message}\n`);
    }
    if (parsed.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
      return 1;
    }
  }
  if (parsed.offline || process.env.PI_OFFLINE === "1") {
    process.env.PI_OFFLINE = "1";
    process.env.PI_SKIP_VERSION_CHECK = "1";
  }

  const cwd = process.cwd();
  const agentDir = sdk.getAgentDir();
  const startupSettingsManager = sdk.SettingsManager.create(cwd, agentDir);
  if (parsed.useTheme !== undefined) {
    startupSettingsManager.applyOverrides({ theme: parsed.useTheme });
  }

  const envSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  const sessionDir =
    (parsed.sessionDir ? path.resolve(cwd, expandHome(parsed.sessionDir)) : undefined) ??
    (envSessionDir ? path.resolve(expandHome(envSessionDir)) : undefined) ??
    startupSettingsManager.getSessionDir();

  const opened = await openInteractiveSessionManager({
    parsed,
    cwd,
    agentDir,
    sessionDir,
    settingsManager: startupSettingsManager,
    sdk,
  });
  if (opened.kind === "cancelled") return 0;
  if (opened.kind === "error") {
    process.stderr.write(`Error: ${opened.message}\n`);
    return 1;
  }
  const sessionManager = opened.sessionManager;

  const additionalExtensionPaths = resolveCliPathsFromCwd(cwd, parsed.extensions) ?? [];
  const sessionCwd = sessionManager.getCwd();
  const additionalSkillPaths = resolveCliPathsFromCwd(cwd, parsed.skills);
  const additionalPromptTemplatePaths = resolveCliPathsFromCwd(cwd, parsed.promptTemplates);
  const additionalThemePaths = resolveCliPathsFromCwd(cwd, parsed.themes);

  const { runtime, closeActiveDurable } = await createDurableInteractiveRuntime({
    cwd: sessionCwd,
    agentDir,
    sessionManager,
    parsed,
    additionalExtensionPaths,
    ensureFabricExtension: !noExtensions && !explicitFabricExtension,
    ...(additionalSkillPaths ? { additionalSkillPaths } : {}),
    ...(additionalPromptTemplatePaths ? { additionalPromptTemplatePaths } : {}),
    ...(additionalThemePaths ? { additionalThemePaths } : {}),
    packageCommandOutput: "capture",
  });

  try {
    const { services, session, modelFallbackMessage } = runtime;
    const { settingsManager } = services;
    setCapabilityOverrides(settingsManager.getTerminalCapabilityOverrides());

    const startupDiagnostics = runtime.takeUnreportedDiagnostics();
    const hasRuntimeErrors = runtime.diagnostics.some((diagnostic) => diagnostic.type === "error");
    if (hasRuntimeErrors) {
      for (const diagnostic of startupDiagnostics) {
        process.stderr.write(`${diagnostic.type === "error" ? "Error" : "Warning"}: ${diagnostic.message}\n`);
      }
      await runtime.dispose();
      return 1;
    }

    const { initialMessage, initialImages, remainingMessages } = await prepareInitialMessage(
      parsed.fileArgs,
      parsed.messages,
      cwd,
      sdk.detectSupportedImageMimeTypeFromFile,
    );

    sdk.initTheme(settingsManager.getTheme(), true);
    const autoTrustOnReloadCwd =
      parsed.projectTrustOverride === undefined && !sdk.hasTrustRequiringProjectResources(sessionCwd)
        ? sessionCwd
        : undefined;

    const interactiveMode = new sdk.InteractiveMode(runtime, {
      startupDiagnostics,
      ...(!session.model && modelFallbackMessage ? { modelFallbackMessage } : {}),
      ...(autoTrustOnReloadCwd !== undefined ? { autoTrustOnReloadCwd } : {}),
      ...(initialMessage !== undefined ? { initialMessage } : {}),
      ...(initialImages !== undefined ? { initialImages } : {}),
      initialMessages: remainingMessages,
      ...(parsed.verbose !== undefined ? { verbose: parsed.verbose } : {}),
      ...(parsed.tuiMode !== undefined ? { tuiMode: parsed.tuiMode } : {}),
      ...(parsed.useTheme !== undefined ? { initialThemeSetting: parsed.useTheme } : {}),
      ...(programResumeToken !== undefined ? { programResumeToken } : {}),
      programResumeFlags: parsed.resumeFlags,
    });

    await interactiveMode.run();
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } finally {
    await closeActiveDurable();
  }
}

/**
 * Direct passthrough to Pi's native `main()` for CLI subcommands (`auth`,
 * `config`, `install`, `mcp`, `--list-models`, `--export`) and the explicit
 * `--compat-pi` escape hatch (non-durable vanilla Pi session).
 */
export async function runCompatPiCli(rawArgv: string[]): Promise<number> {
  installWorkerSdkHooks(import.meta.url);

  const { piArgv, cwdOverride, agentDirOverride, noExtensions, explicitFabricExtension } =
    extractInteractiveArgs(rawArgv);
  if (cwdOverride) process.chdir(cwdOverride);

  // Pi detects its installer from argv[1]. Calling main() here identifies Fabric instead.
  if (piArgv[0] === "update") {
    if (process.env.PI_FABRIC_UPDATE_DELEGATED === "1") {
      throw new Error("Pi update resolved back to Fabric. Set PI_FABRIC_PI_BINARY to the native Pi executable.");
    }

    const { default: spawn } = await import("cross-spawn");
    const binary = resolvePiBinary();
    const script = /\.[cm]?[jt]s$/i.test(binary);
    const env: NodeJS.ProcessEnv = { ...process.env, PI_FABRIC_UPDATE_DELEGATED: "1" };
    const profile = agentDirOverride ?? (process.env.PI_CODING_AGENT_DIR?.trim() || process.env.PI_FABRIC_AGENT_DIR?.trim());
    if (profile) env.PI_CODING_AGENT_DIR = path.resolve(expandHome(profile));
    const result = spawn.sync(script ? process.execPath : binary, script ? [binary, ...piArgv] : piArgv, {
      env, stdio: "inherit",
    });
    if (!result.error) {
      if (result.status === null && result.signal) {
        // Re-raise so shell callers see the native Pi's termination signal.
        try { process.kill(process.pid, result.signal); } catch { /* fall back to the shell convention */ }
        return 128 + (os.constants.signals[result.signal] ?? 1);
      }
      return result.status ?? 1;
    }
    // Standalone Fabric installs can still update extensions through the bundled SDK.
    if (!("code" in result.error) || result.error.code !== "ENOENT" || process.env.PI_FABRIC_PI_BINARY) throw result.error;
  }
  const [{ ExtensionRunner, getAgentDir, main }] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
  ]);

  const holder = globalThis as typeof globalThis & { [HOST_RUNNERS_SYMBOL]?: Set<unknown> };
  (holder[HOST_RUNNERS_SYMBOL] ??= new Set()).add(ExtensionRunner);

  const effectiveAgentDir =
    agentDirOverride ??
    (process.env.PI_FABRIC_AGENT_DIR?.trim()
      ? path.resolve(expandHome(process.env.PI_FABRIC_AGENT_DIR.trim()))
      : undefined) ??
    getAgentDir();

  const finalArgv = [...piArgv];
  if (agentDirOverride) {
    finalArgv.unshift("--agent-dir", agentDirOverride);
  } else if (process.env.PI_FABRIC_AGENT_DIR?.trim() && !process.env.PI_CODING_AGENT_DIR?.trim()) {
    finalArgv.unshift("--agent-dir", effectiveAgentDir);
  }

  const alreadyConfigured =
    explicitFabricExtension ||
    settingsDeclaresPiFabric(path.join(effectiveAgentDir, "settings.json")) ||
    settingsDeclaresPiFabric(path.join(process.cwd(), ".pi", "settings.json"));
  if (!noExtensions && !alreadyConfigured) {
    finalArgv.unshift("-e", resolveSelfExtensionPath());
  }

  await main(finalArgv);
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}
