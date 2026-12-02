import fs from "node:fs";
import path from "node:path";
import { parseSafeReadOnlyBashCommand } from "./safe-bash.js";

// Freshness checks give served speculation results an at-serve-time guarantee
// beyond the mutation epoch: the stored promise resolves from state the world
// was in at launch, and the checker confirms that state still holds. Every
// checker is conservative — any doubt returns false and the call re-executes.
export type FabricFreshnessChecker = () => boolean;

interface FileSignature {
  mtimeMs: number;
  size: number;
}

const statSignature = (filePath: string): FileSignature | "missing" | "error" => {
  try {
    const stats = fs.statSync(filePath);
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  } catch (error) {
    const code =
      error instanceof Error && "code" in error
        ? (error as { code?: string }).code
        : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "error";
  }
};

const signatureEquals = (left: FileSignature | "missing", right: FileSignature | "missing"): boolean =>
  left === "missing" || right === "missing"
    ? left === right
    : left.mtimeMs === right.mtimeMs && left.size === right.size;

const readFreshness = (
  args: Record<string, unknown>,
  cwd: string,
): FabricFreshnessChecker | undefined => {
  const target = args.path;
  if (typeof target !== "string" || target.length === 0) return undefined;
  const resolved = path.resolve(cwd, target);
  const snapshot = statSignature(resolved);
  if (snapshot === "error") return undefined;
  return () => {
    const current = statSignature(resolved);
    return current !== "error" && signatureEquals(snapshot, current);
  };
};

const resolveGitDir = (startDir: string): string | undefined => {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 32; depth++) {
    const dotGit = path.join(current, ".git");
    try {
      const stats = fs.statSync(dotGit);
      if (stats.isDirectory()) return dotGit;
      if (stats.isFile()) {
        const text = fs.readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(text);
        if (match?.[1]) return path.resolve(current, match[1].trim());
      }
    } catch {
      // Walk up to parent directory.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
};

const gitReadFreshness = (
  args: Record<string, unknown>,
  cwd: string,
): FabricFreshnessChecker => {
  const effectiveCwd = typeof args.cwd === "string" && args.cwd.trim()
    ? path.resolve(cwd, args.cwd)
    : cwd;
  const gitDir = resolveGitDir(effectiveCwd);
  if (!gitDir) return () => false;
  const headPath = path.join(gitDir, "HEAD");
  const indexPath = path.join(gitDir, "index");
  const headSnap = statSignature(headPath);
  const indexSnap = statSignature(indexPath);
  if (headSnap === "error" || indexSnap === "error") return () => false;
  return () => {
    const headNow = statSignature(headPath);
    const indexNow = statSignature(indexPath);
    return (
      headNow !== "error" &&
      indexNow !== "error" &&
      signatureEquals(headSnap, headNow) &&
      signatureEquals(indexSnap, indexNow)
    );
  };
};

/**
 * Build a serve-time freshness checker for a speculated call, or undefined
 * when the ref relies on epoch invalidation alone (tree-walking reads,
 * session-local stores). The epoch already covers every effect executed inside
 * the program; checkers exist for state that can move independently of the
 * program (the working tree) on refs where checking is O(1).
 */
export const createFreshnessChecker = (
  ref: string,
  preparedArgs: Record<string, unknown>,
  cwd: string,
): FabricFreshnessChecker | undefined => {
  if (ref === "pi.read") return readFreshness(preparedArgs, cwd);
  if (ref === "pi.bash") {
    const parsed = parseSafeReadOnlyBashCommand(preparedArgs.command);
    if (parsed?.kind === "git-read") return gitReadFreshness(preparedArgs, cwd);
    if (parsed?.kind === "fs-read") {
      // Check freshness of any explicit file argument on `wc` / `ls`, falling back to epoch.
      const fileArg = parsed.args.find((token) => !token.startsWith("-"));
      if (fileArg) {
        const effectiveCwd = typeof preparedArgs.cwd === "string" && preparedArgs.cwd.trim()
          ? path.resolve(cwd, preparedArgs.cwd)
          : cwd;
        return readFreshness({ path: fileArg }, effectiveCwd);
      }
    }
  }
  return undefined;
};
