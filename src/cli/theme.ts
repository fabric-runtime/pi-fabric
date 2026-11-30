import fs from "node:fs";
import path from "node:path";
import type { EditorTheme, MarkdownTheme, SelectListTheme } from "@earendil-works/pi-tui";
import { resolveDaemonPaths } from "../daemon/protocol.js";

const RESET = "\x1b[0m";

export interface FabricCliTheme {
  accent: (s: string) => string;
  accentBold: (s: string) => string;
  dim: (s: string) => string;
  muted: (s: string) => string;
  bold: (s: string) => string;
  italic: (s: string) => string;
  success: (s: string) => string;
  warning: (s: string) => string;
  error: (s: string) => string;
  border: (s: string) => string;
  userPrefix: (s: string) => string;
  toolHeader: (s: string) => string;
  thinking: (s: string) => string;
  markdown: MarkdownTheme;
  editor: EditorTheme;
  selectList: SelectListTheme;
}

function hexToFgAnsi(hex: string): string | undefined {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return undefined;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `\x1b[38;2;${r};${g};${b}m`;
}

function colorFn(ansi: string): (s: string) => string {
  return (s: string) => (s ? `${ansi}${s}${RESET}` : "");
}

function readPiThemeColors(agentDir: string): Record<string, string> {
  try {
    const settingsPath = path.join(agentDir, "settings.json");
    if (!fs.existsSync(settingsPath)) return {};
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { theme?: string };
    const themeName = typeof settings.theme === "string" ? settings.theme.trim() : "";
    if (!themeName) return {};
    const themePath = path.join(agentDir, "themes", `${themeName}.json`);
    if (!fs.existsSync(themePath)) return {};
    const raw = JSON.parse(fs.readFileSync(themePath, "utf8")) as {
      vars?: Record<string, string>;
      colors?: Record<string, string>;
    };
    const vars = raw.vars ?? {};
    const colors = raw.colors ?? {};
    const resolved: Record<string, string> = {};
    for (const [key, val] of Object.entries(colors)) {
      if (typeof val !== "string") continue;
      const expanded = val.startsWith("$") ? vars[val.slice(1)] ?? val : vars[val] ?? val;
      if (typeof expanded === "string" && expanded.startsWith("#")) {
        resolved[key] = expanded;
      }
    }
    return resolved;
  } catch {
    return {};
  }
}

/**
 * Load a Pi-compatible ANSI theme from `~/.pi/agent/settings.json` +
 * `~/.pi/agent/themes/<name>.json` with a crisp built-in dark fallback.
 * Never imports `@earendil-works/pi-coding-agent`.
 */
export function loadFabricCliTheme(agentDir = resolveDaemonPaths().agentDir): FabricCliTheme {
  const custom = readPiThemeColors(agentDir);
  const pick = (keys: string[], fallbackAnsi: string): (s: string) => string => {
    for (const key of keys) {
      const hex = custom[key];
      if (hex) {
        const ansi = hexToFgAnsi(hex);
        if (ansi) return colorFn(ansi);
      }
    }
    return colorFn(fallbackAnsi);
  };

  const accent = pick(["accent", "mdHeading", "borderAccent"], "\x1b[38;5;75m");
  const accentBold = (s: string) => (s ? `\x1b[1m${accent(s)}` : "");
  const dim = pick(["dim", "muted"], "\x1b[38;5;242m");
  const muted = pick(["muted", "mdQuote"], "\x1b[38;5;246m");
  const success = pick(["success", "toolDiffAdded"], "\x1b[38;5;114m");
  const warning = pick(["warning"], "\x1b[38;5;215m");
  const error = pick(["error", "toolDiffRemoved"], "\x1b[38;5;203m");
  const border = pick(["border", "borderMuted"], "\x1b[38;5;239m");
  const code = pick(["mdCode", "syntaxString"], "\x1b[38;5;180m");
  const link = pick(["mdLink", "accent"], "\x1b[38;5;81m");
  const bold = (s: string) => (s ? `\x1b[1m${s}${RESET}` : "");
  const italic = (s: string) => (s ? `\x1b[3m${s}${RESET}` : "");
  const underline = (s: string) => (s ? `\x1b[4m${s}${RESET}` : "");
  const strikethrough = (s: string) => (s ? `\x1b[9m${s}${RESET}` : "");

  const selectList: SelectListTheme = {
    selectedPrefix: (s) => accentBold(s),
    selectedText: (s) => accentBold(s),
    description: (s) => muted(s),
    scrollInfo: (s) => dim(s),
    noMatch: (s) => warning(s),
  };

  const editor: EditorTheme = {
    borderColor: (s) => border(s),
    selectList,
  };

  const markdown: MarkdownTheme = {
    heading: (s) => accentBold(s),
    link: (s) => underline(link(s)),
    linkUrl: (s) => dim(s),
    code: (s) => code(s),
    codeBlock: (s) => s,
    codeBlockBorder: (s) => border(s),
    quote: (s) => italic(muted(s)),
    quoteBorder: (s) => border(s),
    hr: (s) => border(s),
    listBullet: (s) => accent(s),
    bold,
    italic,
    strikethrough,
    underline,
  };

  return {
    accent,
    accentBold,
    dim,
    muted,
    bold,
    italic,
    success,
    warning,
    error,
    border,
    userPrefix: accentBold,
    toolHeader: warning,
    thinking: (s) => italic(dim(s)),
    markdown,
    editor,
    selectList,
  };
}
