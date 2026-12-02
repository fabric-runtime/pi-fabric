import fs from "node:fs";
import path from "node:path";
import { addCloneFirstWorktree, removeWorktree, worktreeRollbackError } from "./clone-first-worktree.js";
import {
  addOvnfsWorktree,
  ovnfsCheckoutName,
  preserveOvnfsBranch,
  removeOvnfsWorktree,
  resolveWorktreeBackend,
  type ResolvedWorktreeBackend,
  type WorktreeBackend,
} from "./ovnfs-worktree.js";
import { executeFile } from "./transports/process-utils.js";
import {
  assertWorktreeNotDockerMounted,
  probeDockerBindMounts,
  type DockerBindMountProbe,
} from "./worktree-mount-guard.js";
import { assertWorktreePathSafe, fabricWorktreePath } from "./worktree-paths.js";

export type WorktreeCleanupPolicy = "manual" | "on-close" | "on-settle";

export interface WorktreeManagerOptions {
  dockerMountProbe?: DockerBindMountProbe;
}

export interface WorktreeLease {
  gitRoot: string;
  path: string;
  /** Effective child cwd inside the generated worktree. */
  cwd: string;
  branch: string;
  /** Commit the worktree branch started from. */
  baseRef?: string;
  /** Backend that created this worktree; absent in legacy leases means "git". */
  backend?: ResolvedWorktreeBackend;
  /** ovnfs checkout name when backend === "ovnfs". */
  ovnfsName?: string;
}

/** Settlement snapshot of a generated worktree. */
export interface AgentWorktreeResult {
  path: string;
  branch?: string;
  baseRef?: string;
  /** Sorted repository-relative paths, at most MAX_CHANGED_FILES. */
  changedFiles: string[];
  diffstat: { files: number; insertions: number; deletions: number };
  kept: boolean;
  diffError?: string;
}

const MAX_CHANGED_FILES = 500;
const GIT_SUMMARY_TIMEOUT_MS = 15_000;
const MAX_COUNTED_BYTES = 1024 * 1024;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const SETUP_OUTPUT_TAIL_CHARS = 2_000;

// Untracked text files count as insertions; binary or large files count as 0.
const countLines = (file: string): number => {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_COUNTED_BYTES) return 0;
    const content = fs.readFileSync(file);
    if (content.length === 0 || content.includes(0)) return 0;
    let lines = 0;
    for (const byte of content) if (byte === 0x0a) lines++;
    return content[content.length - 1] === 0x0a ? lines : lines + 1;
  } catch {
    return 0;
  }
};

const safeLabel = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30) || "agent";

const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

const worktreePrefixParts = (prefix: string): string[] | undefined => {
  const parts = prefix.split(/[\\/]+/).filter(Boolean);
  return parts.every((part) => part !== "." && part !== "..") ? parts : undefined;
};

export class WorktreeManager {
  readonly #leases = new Map<string, WorktreeLease>();
  readonly #cleaning = new Map<string, Promise<unknown>>();
  readonly #dockerMountProbe: DockerBindMountProbe;

  constructor(options: WorktreeManagerOptions = {}) {
    this.#dockerMountProbe = options.dockerMountProbe ?? probeDockerBindMounts;
  }

  /** Returns a per-sweep memoized wrapper over this manager's Docker bind-mount probe. */
  createSweepMountProbe(): DockerBindMountProbe {
    let cached: Promise<readonly string[]> | undefined;
    return () => (cached ??= this.#dockerMountProbe());
  }

  async create(
    id: string,
    cwd: string,
    name: string,
    preserveSourceSubdirectory = false,
    options: { root?: string; branch?: string; backend?: WorktreeBackend } = {},
  ): Promise<WorktreeLease> {
    let gitRoot: string;
    let sourcePrefix = "";
    try {
      const [root, prefix] = await Promise.all([
        executeFile("git", ["rev-parse", "--show-toplevel"], { cwd }),
        preserveSourceSubdirectory
          ? executeFile("git", ["rev-parse", "--show-prefix"], { cwd })
          : Promise.resolve({ stdout: "" }),
      ]);
      const output = root.stdout.trim();
      if (!output) throw new Error("Git did not return a worktree root");
      gitRoot = fs.realpathSync(output);
      sourcePrefix = prefix.stdout.trim();
    } catch (error) {
      const failure = error as Error & { stderr?: string };
      const detail = (failure.stderr?.trim() || failure.message || String(error)).split("\n", 1)[0]!.slice(0, 500);
      throw new Error(`Worktree isolation requires a Git repository: ${detail}`, { cause: error });
    }
    const template = options.branch ?? "pi-fabric/{name}-{id8}";
    const values: Record<string, string> = { name: safeLabel(name), id, id8: id.slice(0, 8) };
    const branch = template.replace(/\{([^{}]+)\}/g, (token, key: string) => Object.hasOwn(values, key) ? values[key]! : token);
    if (/[{}]/.test(branch) || !branch || branch.startsWith("-")) {
      throw new Error("Invalid agents.worktree.branch template (use {name}, {id}, {id8})");
    }
    await executeFile("git", ["check-ref-format", "--branch", branch], { cwd: gitRoot });
    const backend = await resolveWorktreeBackend(options.backend);
    let worktreePath: string;
    let ovnfsName: string | undefined;
    if (backend === "ovnfs") {
      ovnfsName = ovnfsCheckoutName(id, name);
      const created = await addOvnfsWorktree({
        gitRoot,
        checkoutName: ovnfsName,
        branch,
        startPoint: "HEAD",
      });
      worktreePath = created.path;
    } else {
      worktreePath = fabricWorktreePath(gitRoot, id, options.root);
      assertWorktreePathSafe(gitRoot, worktreePath);
      await addCloneFirstWorktree({
        gitRoot,
        dest: worktreePath,
        ...(options.root !== undefined ? { worktreeRoot: options.root } : {}),
        branch: { flag: "-b", name: branch },
        startPoint: "HEAD",
        dockerMountProbe: this.#dockerMountProbe,
      });
    }
    let canonicalWorktreePath: string;
    try {
      canonicalWorktreePath = fs.realpathSync(worktreePath);
    } catch (error) {
      try {
        if (backend === "ovnfs" && ovnfsName) {
          await assertWorktreeNotDockerMounted(worktreePath, this.#dockerMountProbe);
          await removeOvnfsWorktree(ovnfsName, { force: true });
        } else {
          await removeWorktree(gitRoot, worktreePath, branch, { dockerMountProbe: this.#dockerMountProbe });
        }
      } catch (cleanupError) {
        throw worktreeRollbackError(gitRoot, worktreePath, branch, error, cleanupError);
      }
      throw error;
    }
    const baseRef = await executeFile("git", ["rev-parse", "HEAD"], { cwd: worktreePath, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })
      .then((result) => result.stdout.trim() || undefined, () => undefined);
    const prefix = preserveSourceSubdirectory ? worktreePrefixParts(sourcePrefix) : undefined;
    let effectiveCwd = canonicalWorktreePath;
    if (prefix && prefix.length > 0) {
      // Git reports its own worktree-relative prefix with `/` on every platform.
      // This avoids comparing independently canonicalized Windows paths, whose
      // volume/casing representation can differ even for the same directory.
      const candidate = path.resolve(canonicalWorktreePath, ...prefix);
      try {
        const canonicalCandidate = fs.realpathSync(candidate);
        if (fs.statSync(canonicalCandidate).isDirectory() && isInside(canonicalWorktreePath, canonicalCandidate)) {
          effectiveCwd = canonicalCandidate;
        }
      } catch {
        // The selected subdirectory may be untracked or absent from HEAD;
        // use the valid worktree root in that case.
      }
    }
    const lease: WorktreeLease = {
      gitRoot,
      path: worktreePath,
      cwd: effectiveCwd,
      branch,
      ...(baseRef ? { baseRef } : {}),
      ...(backend === "ovnfs" ? { backend, ...(ovnfsName ? { ovnfsName } : {}) } : {}),
    };
    this.#leases.set(id, lease);
    return lease;
  }

  get(id: string): WorktreeLease | undefined {
    return this.#leases.get(id);
  }

  /** Run a setup command in the worktree root; failure throws with the output tail. */
  async setup(id: string, command: string): Promise<void> {
    const lease = this.#leases.get(id);
    if (!lease) throw new Error(`Unknown Fabric worktree: ${id}`);
    const [file, args] = process.platform === "win32"
      ? [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command]]
      : ["/bin/sh", ["-c", command]];
    try {
      await executeFile(file, args, { cwd: lease.path, timeoutMs: SETUP_TIMEOUT_MS });
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string; code?: unknown; killed?: boolean };
      const output = `${failure.stdout ?? ""}${failure.stderr ?? ""}`.trim();
      const tail = output.length > SETUP_OUTPUT_TAIL_CHARS ? `…${output.slice(-SETUP_OUTPUT_TAIL_CHARS)}` : output;
      const status = failure.killed ? "timed out" : `exited with ${String(failure.code ?? "an error")}`;
      throw new Error(`Worktree setup command ${status}${tail ? `:\n${tail}` : ""}`);
    }
  }

  /** Bounded diff against the base commit, including untracked files; git failures become diffError. */
  async summarize(id: string): Promise<AgentWorktreeResult | undefined> {
    const lease = this.#leases.get(id);
    if (!lease) return undefined;
    const result: AgentWorktreeResult = {
      path: lease.path,
      branch: lease.branch,
      ...(lease.baseRef ? { baseRef: lease.baseRef } : {}),
      changedFiles: [],
      diffstat: { files: 0, insertions: 0, deletions: 0 },
      kept: fs.existsSync(lease.path),
    };
    if (!result.kept) return result;
    try {
      const options = { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS };
      const [tracked, untracked] = await Promise.all([
        executeFile("git", ["-c", "core.quotepath=off", "diff", "--numstat", "--no-renames", lease.baseRef ?? "HEAD", "--"], options),
        executeFile("git", ["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard"], options),
      ]);
      const files = new Set<string>();
      for (const line of tracked.stdout.split("\n")) {
        const match = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
        if (!match) continue;
        files.add(match[3]!);
        if (match[1] !== "-") result.diffstat.insertions += Number(match[1]);
        if (match[2] !== "-") result.diffstat.deletions += Number(match[2]);
      }
      for (const file of untracked.stdout.split("\n")) {
        if (!file || files.has(file)) continue;
        files.add(file);
        if (files.size <= MAX_CHANGED_FILES) result.diffstat.insertions += countLines(path.join(lease.path, file));
      }
      result.diffstat.files = files.size;
      result.changedFiles = [...files].sort().slice(0, MAX_CHANGED_FILES);
    } catch (error) {
      result.diffError = (error instanceof Error ? error.message : String(error)).split("\n", 1)[0]!.slice(0, 500);
    }
    return result;
  }

  /**
   * True only when the leased worktree still exists, has no tracked or untracked
   * changes, has no commits ahead of baseRef, and still owns its created branch.
   * Fails closed on missing baseRef or any Git error.
   */
  async isClean(id: string, summary?: AgentWorktreeResult): Promise<boolean> {
    const lease = this.#leases.get(id);
    if (!lease || !lease.baseRef || !fs.existsSync(lease.path) || !fs.existsSync(path.join(lease.path, ".git"))) {
      return false;
    }
    if (summary && (summary.diffError || summary.diffstat.files > 0 || summary.changedFiles.length > 0)) {
      return false;
    }
    try {
      const options = { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS };
      const [head, branch, status] = await Promise.all([
        executeFile("git", ["rev-parse", "HEAD"], options),
        executeFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], options),
        executeFile("git", ["status", "--porcelain", "--untracked-files=normal"], options),
      ]);
      return (
        head.stdout.trim() === lease.baseRef &&
        branch.stdout.trim() === lease.branch &&
        status.stdout.trim() === ""
      );
    } catch {
      return false;
    }
  }

  /**
   * Auto-cleanup helper that serializes against explicit cleanup(), checks
   * cleanliness before probing Docker (fast path for dirty worktrees), and
   * re-checks cleanliness immediately after the Docker probe to close TOCTOU.
   */
  async cleanupIfClean(
    id: string,
    summary?: AgentWorktreeResult,
    options: { dockerMountProbe?: DockerBindMountProbe } = {},
  ): Promise<boolean> {
    if (this.#cleaning.has(id) || !this.#leases.has(id)) return false;
    const task = (async (): Promise<boolean> => {
      const lease = this.#leases.get(id);
      if (!lease) return false;
      if (!(await this.isClean(id, summary))) return false;
      const probe = options.dockerMountProbe ?? this.#dockerMountProbe;
      if (lease.backend === "ovnfs" && lease.ovnfsName) {
        await assertWorktreeNotDockerMounted(lease.path, probe);
        if (!(await this.isClean(id))) return false;
        await removeOvnfsWorktree(lease.ovnfsName, { force: true });
        const existing = await executeFile("git", ["branch", "--list", lease.branch], { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })
          .then((r) => r.stdout.trim(), () => "");
        if (existing) {
          await executeFile("git", ["branch", "-D", lease.branch], { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS });
        }
        if (this.#leases.get(id) === lease) this.#leases.delete(id);
        return true;
      }
      assertWorktreePathSafe(lease.gitRoot, lease.path);
      await assertWorktreeNotDockerMounted(lease.path, probe);
      if (!(await this.isClean(id))) return false;
      await removeWorktree(lease.gitRoot, lease.path, lease.branch, { skipMountCheck: true });
      if (this.#leases.get(id) === lease) this.#leases.delete(id);
      return true;
    })();
    this.#cleaning.set(id, task);
    try {
      return await task;
    } finally {
      if (this.#cleaning.get(id) === task) this.#cleaning.delete(id);
    }
  }

  async cleanup(
    id: string,
    deleteBranch = false,
    options: { dockerMountProbe?: DockerBindMountProbe } = {},
  ): Promise<boolean> {
    const inflight = this.#cleaning.get(id);
    if (inflight) {
      await inflight.catch(() => undefined);
    }
    const lease = this.#leases.get(id);
    if (!lease) return false;
    const task = (async (): Promise<boolean> => {
      const probe = options.dockerMountProbe ?? this.#dockerMountProbe;
      if (lease.backend === "ovnfs" && lease.ovnfsName) {
        await assertWorktreeNotDockerMounted(lease.path, probe);
        if (deleteBranch && fs.existsSync(path.join(lease.path, ".git"))) {
          const actualBranch = (await executeFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })).stdout.trim();
          if (actualBranch !== lease.branch) throw new Error("Refusing cleanup: worktree branch ownership changed");
        }
        if (!deleteBranch) {
          await preserveOvnfsBranch(lease.gitRoot, lease.path, lease.branch, lease.baseRef);
        }
        await removeOvnfsWorktree(lease.ovnfsName, { force: true });
        if (deleteBranch) {
          const existing = await executeFile("git", ["branch", "--list", lease.branch], { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })
            .then((r) => r.stdout.trim(), () => "");
          if (existing) {
            await executeFile("git", ["branch", "-D", lease.branch], { cwd: lease.gitRoot, timeoutMs: GIT_SUMMARY_TIMEOUT_MS });
          }
        }
        if (this.#leases.get(id) === lease) this.#leases.delete(id);
        return true;
      }
      assertWorktreePathSafe(lease.gitRoot, lease.path);
      await assertWorktreeNotDockerMounted(lease.path, probe);
      if (deleteBranch && fs.existsSync(path.join(lease.path, ".git"))) {
        const actualBranch = (await executeFile("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: lease.path, timeoutMs: GIT_SUMMARY_TIMEOUT_MS })).stdout.trim();
        if (actualBranch !== lease.branch) throw new Error("Refusing cleanup: worktree branch ownership changed");
      }
      await removeWorktree(lease.gitRoot, lease.path, deleteBranch ? lease.branch : undefined, { skipMountCheck: true });
      if (this.#leases.get(id) === lease) this.#leases.delete(id);
      return true;
    })();
    this.#cleaning.set(id, task);
    try {
      return await task;
    } finally {
      if (this.#cleaning.get(id) === task) this.#cleaning.delete(id);
    }
  }
}
