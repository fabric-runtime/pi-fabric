import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { computeInteractiveHostBuildHash } from "./protocol.js";

/** What the host can see about one window when deciding whether it may move to a new build. */
export interface WindowDrainSnapshot {
  /** The window has not finished starting (init, or its initial CLI prompts are not in yet). */
  starting: boolean;
  /** The session has a file on disk that a new process can reopen. */
  persisted: boolean;
  /** The conversation has any entries; an empty unsaved window loses nothing by moving. */
  hasMessages: boolean;
  /** No agent turn or compaction is running. */
  agentIdle: boolean;
  bashRunning: boolean;
  retrying: boolean;
  /** Queued steering/follow-up messages, unflushed bash output and typed-ahead input. */
  pendingMessages: number;
  editorText: string;
  /** An extension dialog (ask, confirm, input) or overlay is open. */
  dialogOpen: boolean;
  /** A built-in selector (model, session, settings) is open. */
  selectorOpen: boolean;
  /** The client is running an external editor or is suspended. */
  externalEditorOpen: boolean;
  /** Fabric shell jobs or child agents are still running for this session. */
  fabricBusy: boolean;
}

/** The reason a window must stay put for now, or undefined when it may move. */
export function windowDrainBlocker(s: WindowDrainSnapshot): string | undefined {
  if (s.starting) return "window starting";
  if (!s.agentIdle) return "agent turn running";
  if (s.bashRunning) return "bash command running";
  if (s.retrying) return "retry pending";
  if (s.pendingMessages > 0) return "queued messages";
  if (s.editorText.trim() !== "") return "unsent editor text";
  if (s.dialogOpen) return "dialog open";
  if (s.selectorOpen) return "selector open";
  if (s.externalEditorOpen) return "external editor open";
  if (s.fabricBusy) return "fabric tasks or agents running";
  if (!s.persisted && s.hasMessages) return "unsaved conversation";
  return undefined;
}

/**
 * With `now`, running work is interrupted, but a window still stays put while it starts, while
 * its client is busy in an external editor or suspended, or when its conversation cannot be reopened.
 */
export function drainBlocker(s: WindowDrainSnapshot, now: boolean): string | undefined {
  if (!now) return windowDrainBlocker(s);
  if (s.starting) return "window starting";
  if (s.externalEditorOpen) return "external editor open";
  return !s.persisted && s.hasMessages ? "unsaved conversation" : undefined;
}

export function findInstalledLauncher(pathValue: string | undefined): string | undefined {
  for (const dir of (pathValue ?? "").split(path.delimiter)) {
    if (!dir) continue;
    if (process.platform === "win32") {
      const exe = path.join(dir, "pi-fabric.exe");
      if (fs.existsSync(exe)) return exe;
      const entry = path.join(dir, "node_modules", "pi-fabric", "dist", "cli", "index.js");
      if (fs.existsSync(path.join(dir, "pi-fabric.cmd")) && fs.existsSync(entry)) return entry;
    }
    const candidate = path.join(dir, "pi-fabric");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  return undefined;
}

function findPackageRoot(file: string): string | undefined {
  let current = path.dirname(file);
  for (let i = 0; i < 6; i++) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(current, "package.json"), "utf8")) as { name?: string };
      if (parsed.name === "pi-fabric") return current;
    } catch {
      // No readable package.json at this level.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/**
 * Build hash of the `pi-fabric` a new terminal would run: the first `pi-fabric` on PATH,
 * resolved through symlinks to its package. Undefined when none is installed.
 */
export function resolveInstalledBuildHash(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const bin = findInstalledLauncher(env.PATH);
  if (!bin) return undefined;
  let real: string;
  try {
    real = fs.realpathSync(bin);
  } catch {
    return undefined;
  }
  const root = findPackageRoot(real);
  if (!root) return undefined;
  return computeInteractiveHostBuildHash(pathToFileURL(path.join(root, "dist", "cli", "host", "server.js")).href);
}
