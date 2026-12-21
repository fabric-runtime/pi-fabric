// Strict zero-ambiguity shell command classifiers for two independent fast paths:
//   1. parseSafeReadOnlyBashCommand: read-only git/fs inspection commands safe
//      to pre-launch under sPTC with working-tree freshness checks.
//   2. parseDirectExecCommand: simple argv commands with zero shell syntax or
//      builtins that can bypass `/bin/bash` via the C11 posix_spawn forwarder.

// Any shell metacharacter, quote, glob, redirection, subshell, expansion, or
// line break disqualifies a command from both fast paths (fail closed to bash).
const SHELL_META_RE = /[;|&`$><\n\r()\\{}*?~'"!=\[\]]/;
const DIRECT_SHELL_META_RE = /[;|&`$><\n\r()\\{}*?~'"!\[\]]/;

const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "branch",
]);

const UNSAFE_GIT_FLAGS: ReadonlySet<string> = new Set([
  "-c",
  "--config-env",
  "--git-dir",
  "--work-tree",
  "--exec-path",
  "-o",
  "-D",
  "-d",
  "-m",
  "-M",
  "-C",
  "-f",
  "--force",
  "--delete",
  "--move",
  "--copy",
  "--edit-description",
  "--set-upstream-to",
  "--unset-upstream",
  "--track",
]);

const SAFE_GIT_BRANCH_FLAGS: ReadonlySet<string> = new Set([
  "--list",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "--show-current",
  "-v",
  "-vv",
  "--verbose",
  "--no-color",
]);

const SAFE_FS_READ_BINS: ReadonlySet<string> = new Set([
  "wc",
  "ls",
  "pwd",
  "uname",
]);

// Shell builtins / keywords that must stay in bash rather than execvp().
const SHELL_BUILTINS: ReadonlySet<string> = new Set([
  ".",
  ":",
  "[",
  "alias",
  "bg",
  "bind",
  "break",
  "builtin",
  "caller",
  "case",
  "cd",
  "command",
  "compgen",
  "complete",
  "continue",
  "declare",
  "dirs",
  "disown",
  "echo",
  "enable",
  "eval",
  "exec",
  "exit",
  "export",
  "false",
  "fc",
  "fg",
  "for",
  "function",
  "getopts",
  "hash",
  "help",
  "history",
  "if",
  "jobs",
  "kill",
  "let",
  "local",
  "logout",
  "mapfile",
  "popd",
  "printf",
  "pushd",
  "pwd",
  "read",
  "readarray",
  "readonly",
  "return",
  "select",
  "set",
  "shift",
  "shopt",
  "source",
  "suspend",
  "test",
  "time",
  "times",
  "trap",
  "true",
  "type",
  "typeset",
  "ulimit",
  "umask",
  "unalias",
  "unset",
  "until",
  "wait",
  "while",
]);

export interface ParsedSafeReadOnlyBash {
  bin: string;
  args: string[];
  kind: "git-read" | "fs-read";
}

/**
 * Parse a `pi.bash` command that is guaranteed read-only and free of shell
 * syntax, config injection, or output redirection. Returns undefined for any
 * ambiguous or potentially mutating command.
 */
export const parseSafeReadOnlyBashCommand = (
  command: unknown,
): ParsedSafeReadOnlyBash | undefined => {
  if (typeof command !== "string") return undefined;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 2_048 || SHELL_META_RE.test(trimmed)) return undefined;
  const argv = trimmed.split(/\s+/);
  const bin = argv[0];
  if (!bin) return undefined;
  if (bin === "git") {
    const sub = argv[1];
    if (!sub || !SAFE_GIT_SUBCOMMANDS.has(sub)) return undefined;
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (
        UNSAFE_GIT_FLAGS.has(token) ||
        token.startsWith("--output=") ||
        token.startsWith("--git-dir=") ||
        token.startsWith("--work-tree=") ||
        token.startsWith("--exec-path=") ||
        token.startsWith("--config-env=") ||
        token.startsWith("-c")
      ) {
        return undefined;
      }
    }
    if (sub === "branch") {
      // `git branch <name>` creates a branch; allow only no-arg or pure read flags.
      for (let i = 2; i < argv.length; i++) {
        if (!SAFE_GIT_BRANCH_FLAGS.has(argv[i]!)) return undefined;
      }
    }
    return { bin: "git", args: argv.slice(1), kind: "git-read" };
  }
  if (SAFE_FS_READ_BINS.has(bin)) {
    return { bin, args: argv.slice(1), kind: "fs-read" };
  }
  return undefined;
};

export interface ParsedDirectExecCommand {
  bin: string;
  args: string[];
}

/**
 * Parse a simple whitespace-separated external command with zero shell syntax
 * or builtins so it can execute directly via `posix_spawnp` without `/bin/bash`.
 */
export const parseDirectExecCommand = (
  command: unknown,
): ParsedDirectExecCommand | undefined => {
  if (typeof command !== "string") return undefined;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 8_192 || DIRECT_SHELL_META_RE.test(trimmed)) return undefined;
  if (trimmed.includes("#")) return undefined;
  const argv = trimmed.split(/\s+/);
  const bin = argv[0];
  if (!bin || bin.includes("=") || SHELL_BUILTINS.has(bin)) return undefined;
  // Require a simple command name or explicit path without weird control chars.
  if (!/^[A-Za-z0-9_./+-]+$/.test(bin)) return undefined;
  if (argv.length > 120) return undefined;
  return { bin, args: argv.slice(1) };
};

// Cheap pre-filter for the native Rust forwarder's fast shell-subset engine
// (quotes, VAR=val, `cd dir &&`, &&/||/;, pipelines `|`, 2>&1, >/dev/null).
// The Rust tokenizer is strictly fail-closed and returns SPAWN_FALLBACK on any
// unsupported construct (globs, $VAR, $(...), file redirects, shell loops/builtins).
const SHELL_SUBSET_REJECT_RE = /[\n\r\0`$<>()[\]{}*?~#]/;

/**
 * Return a trimmed shell command eligible for the native forwarder's fast
 * shell-subset engine, or undefined if it clearly requires a full OS shell.
 */
export const parseNativeShellSubsetCommand = (
  command: unknown,
): string | undefined => {
  if (typeof command !== "string") return undefined;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 16_384) return undefined;
  // Allow only the explicit null/merge redirects handled natively; reject other `<`/`>`.
  const strippedRedirects = trimmed
    .replaceAll("2>&1", " ")
    .replaceAll("&>/dev/null", " ")
    .replaceAll("1>/dev/null", " ")
    .replaceAll("2>/dev/null", " ")
    .replaceAll(">/dev/null", " ");
  // Only check unquoted segments for shell-only metacharacters (globs, `$`, `<`, `>`, etc.).
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < strippedRedirects.length; i++) {
    const ch = strippedRedirects[i]!;
    if (ch === "\0" || ch === "\n" || ch === "\r") return undefined;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inDouble = false;
      } else if (ch === "$" || ch === "`") {
        return undefined;
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "\"") {
      inDouble = true;
      continue;
    }
    if (SHELL_SUBSET_REJECT_RE.test(ch)) return undefined;
  }
  if (inSingle || inDouble || escaped) return undefined;
  return trimmed;
};
