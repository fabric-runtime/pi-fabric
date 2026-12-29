import fs from "node:fs";
import path from "node:path";
import type { FabricThinking } from "../thinking.js";

export type CliMode = "tui" | "text" | "json" | "rpc" | "compat-pi";

export interface ParsedFabricCliArgs {
  subcommand?: "mesh" | "decisions" | "daemon" | "attach" | "help" | "version";
  subcommandArgv: string[];
  mode?: "text" | "json" | "rpc";
  print: boolean;
  compatPi: boolean;
  thinTui: boolean;
  continueLast: boolean;
  resume: boolean;
  resumeTarget?: string;
  sessionId?: string;
  noSession: boolean;
  model?: string;
  provider?: string;
  thinking?: FabricThinking;
  tools?: string[];
  noTools: boolean;
  fullCodeMode: boolean;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  cwd?: string;
  name?: string;
  maxTurns?: number;
  approvalMode?: "allow" | "ask";
  readOnly: boolean;
  writableRoots: string[];
  agentDir?: string;
  stateDir?: string;
  runtimeDir?: string;
  socketPath?: string;
  promptParts: string[];
  fileAttachments: string[];
}

const VALID_THINKING = new Set<FabricThinking>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const SUBCOMMANDS = new Set(["mesh", "decisions", "daemon", "attach"]);

export class UnknownCliOptionError extends Error {}

export function parseFabricCliArgs(argv: string[]): ParsedFabricCliArgs {
  const result: ParsedFabricCliArgs = {
    subcommandArgv: [],
    print: false,
    compatPi: false,
    thinTui: false,
    continueLast: false,
    resume: false,
    noSession: false,
    noTools: false,
    fullCodeMode: true,
    readOnly: false,
    writableRoots: [],
    promptParts: [],
    fileAttachments: [],
  };

  const first = argv[0];
  if (first === "mesh" || first === "decisions" || first === "daemon" || first === "attach") {
    result.subcommand = first;
    result.subcommandArgv = argv.slice(1);
    return result;
  }
  if (first === "help") {
    result.subcommand = "help";
    result.subcommandArgv = argv.slice(1);
    return result;
  }

  let endOfFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (endOfFlags) {
      pushPositional(result, arg);
      continue;
    }
    if (arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      result.subcommand = "help";
      return result;
    }
    if (arg === "-v" || arg === "--version") {
      result.subcommand = "version";
      return result;
    }
    if (arg === "-p" || arg === "--print") {
      result.print = true;
      continue;
    }
    if (arg === "--compat-pi") {
      result.compatPi = true;
      continue;
    }
    if (arg === "--thin-tui") {
      result.thinTui = true;
      continue;
    }
    if (arg === "-c" || arg === "--continue") {
      result.continueLast = true;
      continue;
    }
    if (arg === "-r" || arg === "--resume") {
      result.resume = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        result.resumeTarget = next;
        i++;
      }
      continue;
    }
    if (arg === "--no-session") {
      result.noSession = true;
      continue;
    }
    if (arg === "--no-tools") {
      result.noTools = true;
      continue;
    }
    if (arg === "--no-full-code") {
      result.fullCodeMode = false;
      continue;
    }
    if (arg === "--read-only") {
      result.readOnly = true;
      continue;
    }

    const [flag, inlineValue] = splitFlag(arg);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${flag}`);
      return next;
    };

    switch (flag) {
      case "--mode": {
        const value = takeValue();
        if (value !== "text" && value !== "json" && value !== "rpc") {
          throw new Error(`Invalid --mode ${JSON.stringify(value)} (expected text, json, or rpc)`);
        }
        result.mode = value;
        break;
      }
      case "--model":
      case "-m":
        result.model = takeValue();
        break;
      case "--provider":
        result.provider = takeValue();
        break;
      case "--thinking": {
        const value = takeValue() as FabricThinking;
        if (!VALID_THINKING.has(value)) {
          throw new Error(`Invalid --thinking ${JSON.stringify(value)}`);
        }
        result.thinking = value;
        break;
      }
      case "--tools": {
        const list = takeValue()
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        result.tools = list;
        break;
      }
      case "--system-prompt":
        result.systemPrompt = takeValue();
        break;
      case "--append-system-prompt":
        result.appendSystemPrompt = takeValue();
        break;
      case "--session":
        result.sessionId = takeValue();
        break;
      case "--cwd":
        result.cwd = path.resolve(takeValue());
        break;
      case "--name":
        result.name = takeValue();
        break;
      case "--max-turns": {
        const value = Number.parseInt(takeValue(), 10);
        if (!Number.isSafeInteger(value) || value <= 0) {
          throw new Error("--max-turns must be a positive integer");
        }
        result.maxTurns = value;
        break;
      }
      case "--approval-mode": {
        const value = takeValue();
        if (value !== "allow" && value !== "ask") {
          throw new Error(`Invalid --approval-mode ${JSON.stringify(value)} (expected allow or ask)`);
        }
        result.approvalMode = value;
        break;
      }
      case "--writable-root":
        result.writableRoots.push(path.resolve(takeValue()));
        break;
      case "--agent-dir":
        result.agentDir = path.resolve(takeValue());
        break;
      case "--state-dir":
        result.stateDir = path.resolve(takeValue());
        break;
      case "--runtime-dir":
        result.runtimeDir = path.resolve(takeValue());
        break;
      case "--socket":
        result.socketPath = takeValue();
        break;
      default:
        if (arg.startsWith("-")) {
          throw new UnknownCliOptionError(`Unknown option: ${arg}`);
        }
        pushPositional(result, arg);
        break;
    }
  }

  return result;
}

function splitFlag(arg: string): [string, string | undefined] {
  const eq = arg.indexOf("=");
  if (eq === -1) return [arg, undefined];
  return [arg.slice(0, eq), arg.slice(eq + 1)];
}

function pushPositional(result: ParsedFabricCliArgs, arg: string): void {
  if (arg.startsWith("@") && arg.length > 1) {
    result.fileAttachments.push(arg.slice(1));
  } else {
    result.promptParts.push(arg);
  }
}

/**
 * Expand `@file` arguments into inline text sections or image attachments.
 */
export function buildPromptContent(
  promptText: string,
  fileAttachments: readonly string[],
  cwd: string,
): string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
  if (fileAttachments.length === 0) return promptText;
  const parts: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
  const textBlocks: string[] = [];

  for (const raw of fileAttachments) {
    const resolved = path.resolve(cwd, raw);
    const ext = path.extname(resolved).toLowerCase();
    const imageMime =
      ext === ".png"
        ? "image/png"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
              ? "image/gif"
              : undefined;
    if (imageMime) {
      const data = fs.readFileSync(resolved).toString("base64");
      parts.push({ type: "image", data, mimeType: imageMime });
    } else {
      const content = fs.readFileSync(resolved, "utf8");
      textBlocks.push(`<file path="${raw}">\n${content}\n</file>`);
    }
  }

  if (promptText.trim()) textBlocks.push(promptText);
  if (parts.length === 0) return textBlocks.join("\n\n");
  if (textBlocks.length > 0) {
    parts.unshift({ type: "text", text: textBlocks.join("\n\n") });
  }
  return parts;
}

export function formatCliUsage(): string {
  return [
    "Usage: pi-fabric [options] [@files...] [prompt...]",
    "       pi-fabric <command> [options]",
    "",
    "Commands:",
    "  daemon <start|stop|status|ls|logs|abort>  Manage the shared sharded pi-durable daemon",
    "  attach <conversation-id>                  Attach the lightweight TUI to a running daemon conversation",
    "  mesh <subcommand>                         Inspect or publish to the Fabric project mesh",
    "  decisions <subcommand>                    Manage routed human decisions",
    "  auth | config | install | update | mcp    Forwarded directly to Pi's CLI",
    "",
    "Interactive Mode (default in a TTY):",
    "  Runs Pi's full InteractiveMode UI backed by per-session pi-durable SQLite",
    "  storage with pi-fabric and all Pi extensions (thinking traces, overlays,",
    "  /fabric, /hide-models, /resume, themes, etc.). Windows share one warm",
    "  host daemon for ~100ms startup and low multi-window memory.",
    "  All standard Pi flags (-c, -r, -m, --thinking, --offline, etc.) apply.",
    "  Headless options unknown to Fabric use native Pi instead of the daemon.",
    "  --isolated                           Run interactive Pi in-process instead of the shared UI host",
    "  --attach-ui <window-id>              Reattach to a detached interactive window",
    "  --thin-tui                           Use the lightweight zero-SDK daemon socket TUI instead",
    "",
    "Headless Daemon Options (zero Pi SDK import):",
    "  -p, --print                          Run one prompt non-interactively and print the answer",
    "  --mode <text|json|rpc>               Headless output/protocol mode (text, NDJSON, or Pi RPC)",
    "  -c, --continue                       Continue the most recent conversation in cwd",
    "  -r, --resume [id]                    Resume a conversation (opens picker in TUI if id omitted)",
    "  --session <id>                       Use or create a specific conversation ID",
    "  --no-session                         Use a fresh ephemeral conversation ID",
    "  -m, --model <provider/id>            Select model (supports provider/id or fuzzy match)",
    "  --provider <name>                    Restrict model selection to provider",
    "  --thinking <level>                   off | minimal | low | medium | high | xhigh | max",
    "  --tools <list>                       Comma-separated tool allowlist",
    "  --no-tools                           Disable all tools",
    "  --no-full-code                       Expose raw tools instead of full-code fabric_exec",
    "  --system-prompt <text>               Add custom system prompt",
    "  --append-system-prompt <text>        Append to system prompt",
    "  --cwd <dir>                          Working directory for the conversation",
    "  --name <name>                        Display name for the conversation",
    "  --max-turns <n>                      Limit agent turns per submission",
    "  --approval-mode <allow|ask>          Require interactive approval for mutating tools",
    "  --read-only                          Disallow file writes and shell execution",
    "  --writable-root <dir>                Restrict writes to directory (repeatable)",
    "  --compat-pi                          Launch full Pi InteractiveMode on pi-durable",
    "  -v, --version                        Show pi-fabric version",
    "  -h, --help                           Show this help",
  ].join("\n");
}
