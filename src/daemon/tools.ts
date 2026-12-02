import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { createBashTool, createCodingTools, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import type { DaemonWorkspaceCache } from "./repo-index.js";

const READ_FAST_MAX_LINES = 2_000;
const READ_FAST_MAX_BYTES = 50 * 1024;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif", ".heic", ".tiff", ".tif"]);

const MAX_OUTPUT_BYTES = 48 * 1024;
const DEFAULT_GREP_LIMIT = 100;
const DEFAULT_FIND_LIMIT = 500;
const DEFAULT_LS_LIMIT = 500;
const SKIP_DIRS = new Set([".git", "node_modules"]);

const truncateBytes = (text: string, maxBytes = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } => {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, "utf8").subarray(0, maxBytes);
  return { text: `${buf.toString("utf8")}\n[output truncated at ${maxBytes} bytes]`, truncated: true };
};

const resolveInCwd = (cwd: string, inputPath: string | undefined): string => {
  if (!inputPath || !inputPath.trim()) return cwd;
  const cleaned = inputPath.startsWith("@") ? inputPath.slice(1) : inputPath;
  return path.resolve(cwd, cleaned);
};

const globToRegExp = (pattern: string): RegExp => {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i++;
        if (pattern[i + 1] === "/") i++;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
};

const walkFiles = async (
  rootDir: string,
  baseDir: string,
  results: string[],
  limit: number,
  matcher: ((rel: string) => boolean) | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> => {
  if (signal?.aborted) return false;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true });
  } catch {
    return false;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (signal?.aborted) return false;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(rootDir, entry.name);
    const rel = path.relative(baseDir, full).replaceAll(path.sep, "/");
    if (entry.isDirectory()) {
      const hitLimit = await walkFiles(full, baseDir, results, limit, matcher, signal);
      if (hitLimit) return true;
    } else if (entry.isFile()) {
      if (!matcher || matcher(rel) || matcher(entry.name)) {
        results.push(rel);
        if (results.length >= limit) return true;
      }
    }
  }
  return false;
};

/** Pi-compatible `grep` tool backed by warm trigram index + ripgrep with pure-JS fallback. */
export const createDaemonGrepTool = (
  workspaceCache?: DaemonWorkspaceCache,
): ToolRegistration<any, any, any> =>
  defineTool({
    name: "grep",
    description: "Search file contents for a pattern. Returns matching lines with file paths and line numbers.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
      path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
      glob: Type.Optional(Type.String({ description: "Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'" })),
      ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search" })),
      literal: Type.Optional(Type.Boolean({ description: "Treat pattern as literal string instead of regex" })),
      context: Type.Optional(Type.Number({ description: "Number of lines to show before and after each match" })),
      limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const cwd = api.env?.cwd ?? process.cwd();
      const target = resolveInCwd(cwd, args.path);
      const limit = Math.max(1, Math.min(Math.floor(args.limit ?? DEFAULT_GREP_LIMIT), 2_000));

      if (workspaceCache) {
        const indexedMatches = await workspaceCache.grep({
          cwd,
          target,
          pattern: args.pattern,
          ...(args.glob ? { glob: args.glob } : {}),
          ...(args.ignoreCase ? { ignoreCase: true } : {}),
          ...(args.literal ? { literal: true } : {}),
          ...(typeof args.context === "number" ? { contextLines: args.context } : {}),
          limit,
          ...(context.abortSignal ? { signal: context.abortSignal } : {}),
        });
        if (indexedMatches !== undefined) {
          if (indexedMatches.length === 0) return { output: [{ type: "text", text: "No matches found" }] };
          const { text } = truncateBytes(indexedMatches.join("\n"));
          return { output: [{ type: "text", text }] };
        }
      }

      if (api.env) {
        const rgArgs = ["--no-heading", "--line-number", "--color=never", "--max-count", String(limit)];
        if (args.ignoreCase) rgArgs.push("-i");
        if (args.literal) rgArgs.push("-F");
        if (args.glob) rgArgs.push("--glob", args.glob);
        if (typeof args.context === "number" && args.context > 0) rgArgs.push("-C", String(Math.min(20, Math.floor(args.context))));
        rgArgs.push("--", args.pattern, target);

        let stdout = "";
        let stderr = "";
        const execResult = await api.env.exec(["rg", ...rgArgs], {
          cwd,
          onOutput: (chunk, _ctx, info) => {
            if (info.stream === "stderr") stderr += chunk;
            else if (Buffer.byteLength(stdout, "utf8") < MAX_OUTPUT_BYTES * 2) stdout += chunk;
          },
        }, context);
        if (execResult.ok) {
          if (execResult.value.exitCode === 0) {
            const lines = stdout.trimEnd().split("\n").slice(0, limit).map((line) => {
              const rel = path.relative(cwd, target);
              if (line.startsWith(`${target}${path.sep}`)) {
                return `${rel ? `${rel}/` : ""}${line.slice(target.length + 1)}`;
              }
              return line;
            });
            const { text } = truncateBytes(lines.join("\n"));
            return { output: [{ type: "text", text }] };
          }
          if (execResult.value.exitCode === 1) {
            return { output: [{ type: "text", text: "No matches found" }] };
          }
          if (execResult.value.exitCode === 2 && stderr.trim()) {
            return { isError: true, output: [{ type: "text", text: stderr.trim() }] };
          }
        }
      }

      // Pure-JS fallback when rg is unavailable.
      const regex = args.literal
        ? new RegExp(args.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), args.ignoreCase ? "i" : "")
        : new RegExp(args.pattern, args.ignoreCase ? "i" : "");
      const globRe = args.glob ? globToRegExp(args.glob) : undefined;
      const stat = await fsp.stat(target).catch(() => undefined);
      if (!stat) return { isError: true, output: [{ type: "text", text: `Path not found: ${target}` }] };

      const files: string[] = [];
      if (stat.isFile()) {
        files.push(path.relative(cwd, target) || path.basename(target));
      } else {
        await walkFiles(target, cwd, files, 5_000, globRe ? (rel) => globRe.test(rel) : undefined, context.abortSignal);
      }

      const matches: string[] = [];
      const ctxLines = typeof args.context === "number" && args.context > 0 ? Math.min(20, Math.floor(args.context)) : 0;
      for (const rel of files) {
        if (context.abortSignal?.aborted || matches.length >= limit) break;
        const full = path.resolve(cwd, rel);
        let content: string;
        try {
          const info = await fsp.stat(full);
          if (info.size > 2 * 1024 * 1024) continue;
          content = await fsp.readFile(full, "utf8");
          if (content.includes("\0")) continue;
        } catch {
          continue;
        }
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length && matches.length < limit; i++) {
          if (!regex.test(lines[i]!)) continue;
          const start = Math.max(0, i - ctxLines);
          const end = Math.min(lines.length - 1, i + ctxLines);
          for (let j = start; j <= end; j++) {
            const sep = j === i ? ":" : "-";
            matches.push(`${rel}:${j + 1}${sep}${lines[j]}`);
          }
        }
      }
      if (matches.length === 0) return { output: [{ type: "text", text: "No matches found" }] };
      const { text } = truncateBytes(matches.join("\n"));
      return { output: [{ type: "text", text }] };
    },
  });

/** Pi-compatible `find` tool for locating files by glob pattern. */
export const createDaemonFindTool = (
  workspaceCache?: DaemonWorkspaceCache,
): ToolRegistration<any, any, any> =>
  defineTool({
    name: "find",
    description: "Search for files by glob pattern. Returns matching file paths relative to the search directory.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Glob pattern to match files, e.g. '*.ts', '**/*.json', or 'src/**/*.spec.ts'" }),
      path: Type.Optional(Type.String({ description: "Directory to search in (default: current directory)" })),
      limit: Type.Optional(Type.Number({ description: "Maximum number of results (default: 500)" })),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const cwd = api.env?.cwd ?? process.cwd();
      const target = resolveInCwd(cwd, args.path);
      const limit = Math.max(1, Math.min(Math.floor(args.limit ?? DEFAULT_FIND_LIMIT), 5_000));

      if (workspaceCache) {
        const cached = await workspaceCache.find({
          cwd,
          target,
          pattern: args.pattern,
          limit,
          ...(context.abortSignal ? { signal: context.abortSignal } : {}),
        });
        if (cached !== undefined) {
          if (cached.results.length === 0) return { output: [{ type: "text", text: "No files found matching pattern" }] };
          const body = cached.results.join("\n") + (cached.hitLimit ? `\n[${limit} results limit reached]` : "");
          const { text } = truncateBytes(body);
          return { output: [{ type: "text", text }] };
        }
      }
      const stat = await fsp.stat(target).catch(() => undefined);
      if (!stat || !stat.isDirectory()) {
        return { isError: true, output: [{ type: "text", text: `Directory not found: ${target}` }] };
      }
      const matcher = globToRegExp(args.pattern);
      const results: string[] = [];
      const hitLimit = await walkFiles(target, target, results, limit, (rel) => matcher.test(rel), context.abortSignal);
      if (results.length === 0) return { output: [{ type: "text", text: "No files found matching pattern" }] };
      const body = results.join("\n") + (hitLimit ? `\n[${limit} results limit reached]` : "");
      const { text } = truncateBytes(body);
      return { output: [{ type: "text", text }] };
    },
  });

/** Pi-compatible `ls` tool listing directory entries alphabetically with trailing `/` on folders. */
export const createDaemonLsTool = (): ToolRegistration<any, any, any> =>
  defineTool({
    name: "ls",
    description: "List directory contents. Entries are sorted alphabetically with '/' suffix for directories.",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Directory to list (default: current directory)" })),
      limit: Type.Optional(Type.Number({ description: "Maximum number of entries to return (default: 500)" })),
    }),
    replay: "safe",
    execute: async (args, api) => {
      const cwd = api.env?.cwd ?? process.cwd();
      const target = resolveInCwd(cwd, args.path);
      const limit = Math.max(1, Math.min(Math.floor(args.limit ?? DEFAULT_LS_LIMIT), 5_000));
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(target, { withFileTypes: true });
      } catch (error) {
        return { isError: true, output: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
      entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      const sliced = entries.slice(0, limit).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      if (sliced.length === 0) return { output: [{ type: "text", text: "(empty directory)" }] };
      const body = sliced.join("\n") + (entries.length > limit ? `\n[${limit} entries limit reached]` : "");
      const { text } = truncateBytes(body);
      return { output: [{ type: "text", text }] };
    },
  });

const createCachedDaemonReadTool = (
  workspaceCache: DaemonWorkspaceCache,
): ToolRegistration<any, any, any> => {
  const base = createReadTool();
  return {
    ...base,
    execute: async (args: { path: string; offset?: number; limit?: number }, api: any, context: any) => {
      const cwd = api.env?.cwd ?? process.cwd();
      const rawPath = typeof args.path === "string" ? args.path : "";
      const ext = path.extname(rawPath).toLowerCase();
      if (
        rawPath &&
        !IMAGE_EXTENSIONS.has(ext) &&
        (args.offset === undefined || (Number.isInteger(args.offset) && args.offset >= 1)) &&
        (args.limit === undefined || (Number.isInteger(args.limit) && args.limit >= 1))
      ) {
        const resolved = resolveInCwd(cwd, rawPath);
        const cached = await workspaceCache.readCache.readText(resolved);
        if (
          cached &&
          cached.byteLength <= 512 * 1024 &&
          !cached.text.startsWith("\uFEFF") &&
          (!cached.text.includes("\r") || (args.offset === undefined && args.limit === undefined))
        ) {
          const lines = workspaceCache.readCache.linesOf(cached);
          const totalLines = lines.length;
          const startLine = args.offset ? args.offset - 1 : 0;
          if (startLine < totalLines) {
            const endLine = args.limit !== undefined
              ? Math.min(startLine + args.limit, totalLines)
              : totalLines;
            const selectedCount = endLine - startLine;
            if (selectedCount <= READ_FAST_MAX_LINES) {
              const outputText = startLine === 0 && endLine === totalLines
                ? cached.text
                : lines.slice(startLine, endLine).join("\n");
              if (Buffer.byteLength(outputText, "utf8") <= READ_FAST_MAX_BYTES) {
                const diagnostics = args.limit !== undefined && endLine < totalLines
                  ? [{
                      severity: "info" as const,
                      message: `${totalLines - endLine} more lines in file. Use offset=${endLine + 1} to continue.`,
                    }]
                  : [];
                return {
                  output: outputText === "" ? [] : [{ type: "text" as const, text: outputText }],
                  structuredOutput: outputText,
                  diagnostics,
                };
              }
            }
          }
        }
      }
      return base.execute(args, api, context);
    },
  };
};

export const DAEMON_CODING_TOOL_NAMES = ["read", "write", "edit", "bash", "grep", "find", "ls"] as const;

export interface DaemonCodingToolsOptions {
  workspaceCache?: DaemonWorkspaceCache;
}

/** Combined Pi coding tool extensions: built-in pi-durable CodingTools + grep/find/ls. */
export function createDaemonCodingExtensions(options: DaemonCodingToolsOptions = {}): Extension[] {
  const cache = options.workspaceCache;
  const codingExtension = cache
    ? defineExtension({
        name: "coding-tools",
        tools: [
          createCachedDaemonReadTool(cache),
          createWriteTool(),
          createEditTool(),
          createBashTool(),
        ],
      })
    : createCodingTools();
  return [
    codingExtension,
    defineExtension({
      name: "fabric-daemon-search-tools",
      tools: [createDaemonGrepTool(cache), createDaemonFindTool(cache), createDaemonLsTool()],
    }),
  ];
}
