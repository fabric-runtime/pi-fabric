import fs from "node:fs";
import path from "node:path";
import { worktreeRollbackError } from "./clone-first-worktree.js";
import { executeFile } from "./transports/process-utils.js";

export type WorktreeBackend = "auto" | "git" | "ovnfs";
export type ResolvedWorktreeBackend = "git" | "ovnfs";

export interface OvnfsWorktreeCreate {
  gitRoot: string;
  checkoutName: string;
  branch: string;
  startPoint?: string;
}

export interface OvnfsWorktreeResult {
  path: string;
  checkoutName: string;
}

const OVNFS_TIMEOUT_MS = 60_000;
const OVNFS_PROBE_TIMEOUT_MS = 5_000;
const OVNFS_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export const isValidOvnfsCheckoutName = (name: string): boolean => OVNFS_NAME_RE.test(name);

export const ovnfsCheckoutName = (id: string, name: string): string => {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "agent";
  const suffix = id.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 8) || "wt";
  return `pi-fabric-${slug}-${suffix}`.slice(0, 64).replace(/[-._]+$/, "");
};

/**
 * Return true when `ovnfs` (and `fusermount3` on Linux) are usable on this host.
 */
export const isOvnfsAvailable = async (): Promise<boolean> => {
  try {
    await executeFile("ovnfs", ["version"], { timeoutMs: OVNFS_PROBE_TIMEOUT_MS });
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      await executeFile("fusermount3", ["--version"], { timeoutMs: OVNFS_PROBE_TIMEOUT_MS });
    } catch {
      return false;
    }
  }
  return true;
};

export const resolveWorktreeBackend = async (
  requested: WorktreeBackend | undefined,
): Promise<ResolvedWorktreeBackend> => {
  if (!requested || requested === "git") return "git";
  const available = await isOvnfsAvailable();
  if (requested === "auto") return available ? "ovnfs" : "git";
  if (!available) {
    const extra = process.platform === "linux" ? " and fusermount3" : "";
    throw new Error(`agents.worktree.backend is set to "ovnfs", but ovnfs${extra} is not available on PATH`);
  }
  return "ovnfs";
};

const detectParentOvnfsCheckout = async (gitRoot: string): Promise<string | undefined> => {
  try {
    const out = await executeFile("git", ["config", "--get", "ovnfs.checkout"], {
      cwd: gitRoot,
      timeoutMs: OVNFS_PROBE_TIMEOUT_MS,
    });
    const name = out.stdout.trim();
    return name && isValidOvnfsCheckoutName(name) ? name : undefined;
  } catch {
    return undefined;
  }
};

const isMissingCheckoutError = (error: unknown): boolean => {
  const err = error as Error & { stderr?: string; stdout?: string };
  const text = `${err.message ?? ""}\n${err.stderr ?? ""}\n${err.stdout ?? ""}`.toLowerCase();
  return /not found|no such checkout|unknown checkout|does not exist/.test(text);
};

/**
 * Open an isolated ovnfs checkout (forking when already inside one) and create
 * the requested branch inside it so downstream git summary and branch checks
 * behave identically to standard Git worktrees.
 */
export const addOvnfsWorktree = async (
  options: OvnfsWorktreeCreate,
): Promise<OvnfsWorktreeResult> => {
  if (!isValidOvnfsCheckoutName(options.checkoutName)) {
    throw new Error(`Invalid ovnfs checkout name: ${options.checkoutName}`);
  }
  // Refuse to clobber a branch name that already exists in the parent repository.
  const existing = await executeFile("git", ["show-ref", "--verify", "--quiet", `refs/heads/${options.branch}`], {
    cwd: options.gitRoot,
    timeoutMs: 10_000,
  }).then(() => true, () => false);
  if (existing) {
    throw new Error(`Branch already exists: ${options.branch}`);
  }

  const parentCheckout = await detectParentOvnfsCheckout(options.gitRoot);
  const args = parentCheckout
    ? ["fork", parentCheckout, "--name", options.checkoutName]
    : ["new", options.gitRoot, "--name", options.checkoutName, "--rev", options.startPoint ?? "HEAD"];

  const created = await executeFile("ovnfs", args, {
    cwd: options.gitRoot,
    timeoutMs: OVNFS_TIMEOUT_MS,
  });
  const lines = created.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const checkoutPath = lines[lines.length - 1];
  if (!checkoutPath) {
    throw new Error("ovnfs did not return a checkout path");
  }

  try {
    await executeFile("git", ["checkout", "-qb", options.branch], {
      cwd: checkoutPath,
      timeoutMs: OVNFS_TIMEOUT_MS,
    });
    return { path: checkoutPath, checkoutName: options.checkoutName };
  } catch (error) {
    try {
      await removeOvnfsWorktree(options.checkoutName, { force: true });
    } catch (cleanupError) {
      throw worktreeRollbackError(options.gitRoot, checkoutPath, options.branch, error, cleanupError);
    }
    throw error;
  }
};

/**
 * Preserve commits made inside an ovnfs checkout on `branch` back into `gitRoot`
 * when tearing down the checkout with `deleteBranch = false`.
 */
export const preserveOvnfsBranch = async (
  gitRoot: string,
  checkoutPath: string,
  branch: string,
  baseRef?: string,
): Promise<void> => {
  if (!fs.existsSync(path.join(checkoutPath, ".git"))) return;
  const head = await executeFile("git", ["rev-parse", "HEAD"], {
    cwd: checkoutPath,
    timeoutMs: 15_000,
  }).then((r) => r.stdout.trim(), () => "");
  if (!head || (baseRef && head === baseRef)) return;
  await executeFile(
    "git",
    ["fetch", "--no-tags", checkoutPath, `refs/heads/${branch}:refs/heads/${branch}`],
    { cwd: gitRoot, timeoutMs: OVNFS_TIMEOUT_MS },
  );
};

/**
 * Remove an ovnfs checkout idempotently (treats an already-removed checkout as gone).
 */
export const removeOvnfsWorktree = async (
  checkoutName: string,
  options: { force?: boolean } = {},
): Promise<void> => {
  if (!isValidOvnfsCheckoutName(checkoutName)) {
    throw new Error(`Invalid ovnfs checkout name: ${checkoutName}`);
  }
  const args = options.force ? ["rm", "--force", checkoutName] : ["rm", checkoutName];
  try {
    await executeFile("ovnfs", args, { timeoutMs: OVNFS_TIMEOUT_MS });
  } catch (error) {
    if (isMissingCheckoutError(error)) return;
    throw error;
  }
};
