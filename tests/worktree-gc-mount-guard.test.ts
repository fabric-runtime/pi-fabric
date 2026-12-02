import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  docker: undefined as ((args: string[]) => Promise<{ stdout: string; stderr: string }>) | undefined,
  ovnfsMountRoot: undefined as string | undefined,
  ovnfsRemoved: [] as string[],
}));

vi.mock("../src/agents/transports/process-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agents/transports/process-utils.js")>();
  return {
    ...actual,
    executeFile: async (command: string, args: string[], options?: { cwd?: string; timeoutMs?: number }) => {
      if (command === "docker" && hooks.docker) {
        return hooks.docker(args);
      }
      if (command === "ovnfs" && hooks.ovnfsMountRoot) {
        const sub = args[0];
        if (sub === "version") return { stdout: "ovnfs v0.11.0\n", stderr: "" };
        if (sub === "new") {
          const srcDir = args[1]!;
          const coName = args[args.indexOf("--name") + 1]!;
          const dest = path.join(hooks.ovnfsMountRoot, coName);
          fs.cpSync(srcDir, dest, { recursive: true });
          return { stdout: `${dest}\n`, stderr: "" };
        }
        if (sub === "rm") {
          const coName = args[args.length - 1]!;
          hooks.ovnfsRemoved.push(coName);
          fs.rmSync(path.join(hooks.ovnfsMountRoot, coName), { recursive: true, force: true });
          return { stdout: "", stderr: "" };
        }
      }
      if (command === "fusermount3" && hooks.ovnfsMountRoot) {
        return { stdout: "fusermount3 version: 3.17.2\n", stderr: "" };
      }
      return actual.executeFile(command, args, options);
    },
  };
});

const { DEFAULT_FABRIC_CONFIG, normalizeFabricConfig } = await import("../src/config.js");
const { removeWorktree } = await import("../src/agents/clone-first-worktree.js");
const { WorktreeManager } = await import("../src/agents/worktree-manager.js");
const { normalizeDockerMountPaths } = await import("../src/agents/worktree-mount-guard.js");
const { AgentManager } = await import("../src/agents/manager.js");

const ID = "aaaaaaaa111122223333444455556666";
const roots: string[] = [];
const managers: Array<InstanceType<typeof AgentManager>> = [];
const lingeringPids: number[] = [];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const tempRoot = (prefix: string): string => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
};

const initRepository = (prefix = "pi-fabric-wt-gc-repo-"): string => {
  const repo = tempRoot(prefix);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "pi-fabric-tests@example.invalid");
  git(repo, "config", "user.name", "Pi Fabric tests");
  git(repo, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repo, "README.md"), "initial\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "initial");
  return repo;
};

const worktreeCount = (repo: string): number =>
  git(repo, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;

const fabricBranches = (repo: string): string =>
  git(repo, "branch", "--list", "pi-fabric/*").trim();

// Deterministic child worker with no timers: performs optional file/git mutations
// based on task directives, writes terminal status, and exits immediately.
const workerSource = `
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index].slice(2), process.argv[index + 1]);
}
const statusFile = args.get("status-file");
const lifecycleFile = args.get("lifecycle-file");
const logFile = args.get("log-file");
const task = fs.readFileSync(args.get("task-file"), "utf8").trim();

let status = "completed";
let exitCode = 0;
if (task === "DIRTY_EDIT") {
  fs.writeFileSync(path.join(process.cwd(), "README.md"), "modified by child\\n");
} else if (task === "UNTRACKED_FILE") {
  fs.writeFileSync(path.join(process.cwd(), "notes.txt"), "untracked artifact\\n");
} else if (task === "EMPTY_COMMIT") {
  execFileSync("git", ["commit", "--allow-empty", "-qm", "child empty commit"], {
    cwd: process.cwd(),
    stdio: "ignore",
  });
} else if (task === "FAIL_CLEAN") {
  status = "failed";
  exitCode = 1;
} else if (task.startsWith("LINGER_AFTER_SETTLE:")) {
  const pidFile = task.slice("LINGER_AFTER_SETTLE:".length);
  fs.writeFileSync(pidFile, String(process.pid));
}

const now = Date.now();
const record = {
  id: args.get("id"),
  name: args.get("name"),
  task,
  status,
  runner: args.get("runner") || "pi",
  transport: args.get("transport"),
  cwd: process.cwd(),
  startedAt: now,
  updatedAt: now,
  finishedAt: now,
  turns: 1,
  toolCalls: 0,
  text: "done:" + task,
  ...(status === "failed" ? { error: "simulated clean failure" } : {}),
  exitCode,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
};
fs.mkdirSync(path.dirname(statusFile), { recursive: true });
fs.writeFileSync(statusFile, JSON.stringify(record));
fs.writeFileSync(logFile, JSON.stringify({ type: "agent_start" }) + "\\n");
fs.writeFileSync(lifecycleFile, JSON.stringify({ version: 1, event: "pi.agent_settled", occurredAt: now }) + "\\n");
if (task.startsWith("LINGER_AFTER_SETTLE:")) {
  // Stay alive until terminated by the test so AgentManager sees an alive transport after status settlement.
  const keepAlive = setInterval(() => {}, 60_000);
  process.on("SIGTERM", () => { clearInterval(keepAlive); process.exit(0); });
}
`;

const createWorker = (dir: string): string => {
  const file = path.join(dir, "wt-gc-worker.mjs");
  fs.writeFileSync(file, workerSource);
  return file;
};

const createAgentManager = (
  repo: string,
  worktreeConfig?: NonNullable<typeof DEFAULT_FABRIC_CONFIG.agents.worktree>,
  dockerMountProbe: () => Promise<readonly string[]> = async () => [],
): InstanceType<typeof AgentManager> => {
  const dir = tempRoot("pi-fabric-wt-gc-mgr-");
  const workerPath = createWorker(dir);
  const manager = new AgentManager(
    repo,
    {
      ...DEFAULT_FABRIC_CONFIG.agents,
      timeoutMs: 15_000,
      ...(worktreeConfig ? { worktree: worktreeConfig } : {}),
    },
    {
      workerPath,
      runRoot: path.join(dir, "runs"),
      fullCodeMode: false,
      dockerMountProbe,
    },
  );
  managers.push(manager);
  return manager;
};

afterEach(async () => {
  hooks.docker = undefined;
  hooks.ovnfsMountRoot = undefined;
  hooks.ovnfsRemoved.length = 0;
  for (const pid of lingeringPids.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
  }
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("worktree cleanup config normalization", () => {
  it("normalizes agents.worktree.cleanup values and ignores invalid ones", () => {
    expect(normalizeFabricConfig({ agents: { worktree: { cleanup: "on-settle" } } }).agents.worktree)
      .toEqual({ cleanup: "on-settle" });
    expect(normalizeFabricConfig({ agents: { worktree: { cleanup: "on-close" } } }).agents.worktree)
      .toEqual({ cleanup: "on-close" });
    expect(normalizeFabricConfig({ agents: { worktree: { cleanup: "manual" } } }).agents.worktree)
      .toEqual({ cleanup: "manual" });
    expect(
      normalizeFabricConfig({ agents: { worktree: { cleanup: "invalid" as unknown as "manual" } } }).agents.worktree,
    ).toEqual({});
    expect(normalizeFabricConfig({}).agents.worktree).toBeUndefined();
  });
});

describe("Docker bind-mount guard before worktree removal", () => {
  it("refuses WorktreeManager.cleanup and removeWorktree when a mount overlaps exact, parent, child, or symlink paths", async () => {
    const repo = initRepository();
    let mounts: string[] = [];
    const manager = new WorktreeManager({ dockerMountProbe: async () => mounts });
    const lease = await manager.create(ID, repo, "guarded");

    // 1. Exact worktree path mounted
    mounts = [lease.path];
    await expect(manager.cleanup(ID, true)).rejects.toThrow(
      new RegExp(`Refusing worktree removal:.*${JSON.stringify(lease.path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
    expect(fs.existsSync(lease.path)).toBe(true);
    expect(manager.get(ID)).toEqual(lease);
    expect(worktreeCount(repo)).toBe(2);
    expect(fabricBranches(repo)).toContain(lease.branch);

    // Direct removeWorktree also refuses without touching disk or branch
    await expect(removeWorktree(repo, lease.path, lease.branch, { dockerMountProbe: async () => mounts }))
      .rejects.toThrow(/Refusing worktree removal:/);
    expect(fs.existsSync(lease.path)).toBe(true);
    expect(fabricBranches(repo)).toContain(lease.branch);

    // 2. Symlink pointing to worktree (cross-platform, plus /var vs /private/var on macOS)
    const linkParent = tempRoot("pi-fabric-wt-link-");
    const aliasPath = path.join(linkParent, "mounted-alias");
    fs.symlinkSync(lease.path, aliasPath, process.platform === "win32" ? "junction" : "dir");
    mounts = [aliasPath];
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:/);
    expect(fs.existsSync(lease.path)).toBe(true);

    if (process.platform === "darwin" && (lease.path.startsWith("/private/var/") || lease.path.startsWith("/private/tmp/"))) {
      const macAlias = lease.path.slice("/private".length);
      mounts = [macAlias];
      await expect(manager.cleanup(ID, true)).rejects.toThrow(macAlias);
      expect(fs.existsSync(lease.path)).toBe(true);
    }

    // 3. Child subdirectory inside worktree (including non-existent leaf under symlink)
    const childMount = path.join(aliasPath, "nested", "data");
    mounts = [childMount];
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // 4. Parent directory containing the worktree
    mounts = [path.dirname(lease.path)];
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // 5. Sibling path sharing the same prefix and bare filesystem root must NOT block cleanup
    const fsRoot = path.parse(lease.path).root;
    mounts = [`${lease.path}-sibling`, path.join(linkParent, "unrelated"), fsRoot];
    await expect(manager.cleanup(ID, true)).resolves.toBe(true);
    expect(fs.existsSync(lease.path)).toBe(false);
    expect(manager.get(ID)).toBeUndefined();
    expect(worktreeCount(repo)).toBe(1);
    expect(fabricBranches(repo)).toBe("");
  });

  it("refuses ovnfs worktree cleanup when Docker bind-mounts the checkout path", async () => {
    const repo = initRepository();
    hooks.ovnfsMountRoot = tempRoot("pi-fabric-ovnfs-mounts-");
    let mounts: string[] = [];
    const manager = new WorktreeManager({ dockerMountProbe: async () => mounts });
    const lease = await manager.create(ID, repo, "ovnfs-guard", false, { backend: "ovnfs" });

    mounts = [lease.path];
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:/);
    expect(fs.existsSync(lease.path)).toBe(true);
    expect(hooks.ovnfsRemoved).toEqual([]);
    expect(manager.get(ID)).toEqual(lease);

    mounts = [];
    await expect(manager.cleanup(ID, true)).resolves.toBe(true);
    expect(fs.existsSync(lease.path)).toBe(false);
    expect(hooks.ovnfsRemoved).toEqual([lease.ovnfsName]);
  });

  it("default docker CLI probe parses bind mounts including spaces, ignores volumes/tmpfs, and degrades cleanly when Docker is absent or stopped", async () => {
    const repo = initRepository("pi-fabric wt gc repo ");
    const manager = new WorktreeManager();
    const lease = await manager.create(ID, repo, "docker-cli");

    // Docker inspects two containers (one disappeared mid-inspect; partial stdout still parsed):
    // ignores volume/tmpfs mounts and refuses on matching bind mount whose path contains spaces.
    const spacedChildMount = path.join(lease.path, "sub dir with spaces");
    hooks.docker = async (args) => {
      if (args[0] === "ps") return { stdout: "aaaa1111bbbb\ncccc2222dddd\n", stderr: "" };
      if (args[0] === "inspect") {
        const lines = [
          JSON.stringify([{ Type: "volume", Source: lease.path }, { Type: "tmpfs", Source: "" }]),
          JSON.stringify([{ Type: "bind", Source: spacedChildMount }]),
        ].join("\n") + "\n";
        throw Object.assign(new Error("Command failed: docker inspect"), {
          stdout: lines,
          stderr: "WARNING: sample warning\nError: No such object: cccc2222dddd\n",
        });
      }
      throw new Error(`Unexpected docker args: ${args.join(" ")}`);
    };
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // Non-bind mounts (volume / tmpfs) on the same path do not block cleanup.
    hooks.docker = async (args) => {
      if (args[0] === "ps") return { stdout: "aaaa1111bbbb\n", stderr: "" };
      if (args[0] === "inspect") {
        return {
          stdout: `${JSON.stringify([{ Type: "volume", Source: lease.path }, { Type: "tmpfs", Source: "" }])}\n`,
          stderr: "",
        };
      }
      throw new Error(`Unexpected docker args: ${args.join(" ")}`);
    };
    await expect(manager.cleanup(ID, true)).resolves.toBe(true);
    expect(fs.existsSync(lease.path)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);

    // Missing docker binary (ENOENT) and stopped daemon both degrade cleanly to empty mount lists.
    const secondId = "bbbbbbbb111122223333444455556666";
    const secondLease = await manager.create(secondId, repo, "docker-absent");
    hooks.docker = async () => {
      throw Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" });
    };
    await expect(manager.cleanup(secondId, true)).resolves.toBe(true);
    expect(fs.existsSync(secondLease.path)).toBe(false);

    const thirdId = "cccccccc111122223333444455556666";
    const thirdLease = await manager.create(thirdId, repo, "docker-stopped");
    hooks.docker = async () => {
      throw Object.assign(new Error("Cannot connect to the Docker daemon"), {
        code: 1,
        stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      });
    };
    await expect(manager.cleanup(thirdId, true)).resolves.toBe(true);
    expect(fs.existsSync(thirdLease.path)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
  });

  it("fails closed on docker ps permission errors, timeouts, daemon errors, and docker inspect failures or malformed JSON", async () => {
    const repo = initRepository();
    const manager = new WorktreeManager();
    const lease = await manager.create(ID, repo, "fail-closed");

    // 1. docker ps permission denied
    hooks.docker = async () => {
      throw Object.assign(new Error("Command failed: docker ps -aq"), {
        code: 1,
        stderr: "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock",
      });
    };
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:.*unable to probe Docker bind mounts/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // 2. docker ps timeout (killed: true)
    hooks.docker = async () => {
      throw Object.assign(new Error("Command failed: docker ps -aq"), {
        killed: true,
        signal: "SIGTERM",
        stderr: "",
      });
    };
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:.*timed out/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // 3. docker ps unexpected daemon API error
    hooks.docker = async () => {
      throw Object.assign(new Error("Command failed: docker ps -aq"), {
        code: 1,
        stderr: "Error response from daemon: 500 Internal Server Error",
      });
    };
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:.*500 Internal Server Error/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // 4. docker inspect timeout
    hooks.docker = async (args) => {
      if (args[0] === "ps") return { stdout: "aaaa1111bbbb\n", stderr: "" };
      throw Object.assign(new Error("Command failed: docker inspect"), {
        killed: true,
        signal: "SIGTERM",
        stdout: "[]\n",
        stderr: "",
      });
    };
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:.*docker inspect failed/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // 5. docker inspect daemon error (non-disappeared-container stderr)
    hooks.docker = async (args) => {
      if (args[0] === "ps") return { stdout: "aaaa1111bbbb\n", stderr: "" };
      throw Object.assign(new Error("Command failed: docker inspect"), {
        code: 1,
        stdout: "[]\n",
        stderr: "Error: No such object: aaaa1111bbbb\nError response from daemon: 500 Internal Server Error\n",
      });
    };
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:.*docker inspect failed/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // 6. docker inspect malformed JSON
    hooks.docker = async (args) => {
      if (args[0] === "ps") return { stdout: "aaaa1111bbbb\n", stderr: "" };
      return { stdout: "{not-valid-json\n", stderr: "" };
    };
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:.*invalid JSON/);
    expect(fs.existsSync(lease.path)).toBe(true);

    // 7. docker inspect non-array JSON payload
    hooks.docker = async (args) => {
      if (args[0] === "ps") return { stdout: "aaaa1111bbbb\n", stderr: "" };
      return { stdout: "{\"Type\":\"bind\"}\n", stderr: "" };
    };
    await expect(manager.cleanup(ID, true)).rejects.toThrow(/Refusing worktree removal:.*unexpected docker inspect mounts payload/);
    expect(fs.existsSync(lease.path)).toBe(true);
    expect(manager.get(ID)).toEqual(lease);

    // Once Docker reports no containers, cleanup succeeds.
    hooks.docker = async () => ({ stdout: "", stderr: "" });
    await expect(manager.cleanup(ID, true)).resolves.toBe(true);
    expect(fs.existsSync(lease.path)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
  });
});

describe("automatic settled-worktree cleanup policy", () => {
  it("removes clean settled worktrees immediately under on-settle with zero leaked worktrees or branches", async () => {
    const repo = initRepository();
    const manager = createAgentManager(repo, { cleanup: "on-settle" });

    const result = await manager.run({
      task: "CLEAN_RUN",
      name: "clean-worker",
      worktree: true,
      transport: "process",
    });

    expect(result.status).toBe("completed");
    expect(result.worktree).toBeDefined();
    expect(result.worktreeResult?.kept).toBe(false);
    expect(fs.existsSync(result.worktree!)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
    expect(fabricBranches(repo)).toBe("");

    // Clean failed runs also leak 0 worktrees or branches.
    const failed = await manager.run({
      task: "FAIL_CLEAN",
      name: "clean-failed",
      worktree: true,
      transport: "process",
    });
    expect(failed.status).toBe("failed");
    expect(failed.worktreeResult?.kept).toBe(false);
    expect(fs.existsSync(failed.worktree!)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
    expect(fabricBranches(repo)).toBe("");

    // Explicit cleanup afterward remains idempotent and cleans run metadata.
    await expect(manager.cleanup(result.id, true)).resolves.toMatchObject({ cleaned: true });
    await expect(manager.cleanup(failed.id, true)).resolves.toMatchObject({ cleaned: true });
  });

  it("keeps dirty, untracked, and committed worktrees under on-settle", async () => {
    const repo = initRepository();
    const manager = createAgentManager(repo, { cleanup: "on-settle" });

    const edited = await manager.run({ task: "DIRTY_EDIT", name: "edit", worktree: true, transport: "process" });
    const untracked = await manager.run({ task: "UNTRACKED_FILE", name: "untracked", worktree: true, transport: "process" });
    const committed = await manager.run({ task: "EMPTY_COMMIT", name: "commit", worktree: true, transport: "process" });

    for (const run of [edited, untracked, committed]) {
      expect(run.worktreeResult?.kept).toBe(true);
      expect(fs.existsSync(run.worktree!)).toBe(true);
    }
    expect(worktreeCount(repo)).toBe(4);

    // Session shutdown also preserves dirty and committed worktrees.
    await manager.close();
    for (const run of [edited, untracked, committed]) {
      expect(fs.existsSync(run.worktree!)).toBe(true);
    }
    expect(worktreeCount(repo)).toBe(4);
  });

  it("keeps a clean worktree on settlement when a Docker bind mount overlaps it and refuses explicit cleanup", async () => {
    const repo = initRepository();
    let activeMounts: string[] = [];
    const manager = createAgentManager(repo, { cleanup: "on-settle" }, async () => activeMounts);
    // Mount the managed worktree root so the newly created child worktree overlaps a parent bind mount.
    activeMounts = [path.join(repo, ".pi", "fabric", "worktrees")];

    const result = await manager.run({
      task: "CLEAN_RUN",
      name: "mounted-worker",
      worktree: true,
      transport: "process",
    });

    expect(result.status).toBe("completed");
    expect(result.worktreeResult?.kept).toBe(true);
    expect(fs.existsSync(result.worktree!)).toBe(true);
    expect(worktreeCount(repo)).toBe(2);

    await expect(manager.cleanup(result.id, true)).rejects.toThrow(/Refusing worktree removal:/);
    expect(fs.existsSync(result.worktree!)).toBe(true);

    // Closing the manager while mounted still refuses removal and keeps the worktree intact.
    await manager.close();
    expect(fs.existsSync(result.worktree!)).toBe(true);
    expect(worktreeCount(repo)).toBe(2);
  });

  it("default on-close policy retains clean worktrees during the session and sweeps them on close", async () => {
    const repo = initRepository();
    const manager = createAgentManager(repo);

    const clean = await manager.run({ task: "CLEAN_RUN", name: "clean", worktree: true, transport: "process" });
    const editedLater = await manager.run({ task: "CLEAN_RUN", name: "later", worktree: true, transport: "process" });

    // Both remain inspectable while the session is open.
    expect(clean.worktreeResult?.kept).toBe(true);
    expect(fs.existsSync(clean.worktree!)).toBe(true);
    expect(fs.existsSync(editedLater.worktree!)).toBe(true);
    expect(worktreeCount(repo)).toBe(3);

    // An edit made after settlement must prevent close() from deleting that worktree.
    fs.writeFileSync(path.join(editedLater.worktree!, "post-settle.txt"), "user work\n");

    await manager.close();

    expect(fs.existsSync(clean.worktree!)).toBe(false);
    expect(fs.existsSync(editedLater.worktree!)).toBe(true);
    expect(worktreeCount(repo)).toBe(2);
    expect(fabricBranches(repo)).not.toContain(clean.branch!);
    expect(fabricBranches(repo)).toContain(editedLater.branch!);
  });

  it("manual policy keeps clean worktrees across both settlement and session shutdown", async () => {
    const repo = initRepository();
    const manager = createAgentManager(repo, { cleanup: "manual" });

    const clean = await manager.run({ task: "CLEAN_RUN", name: "manual", worktree: true, transport: "process" });
    expect(clean.worktreeResult?.kept).toBe(true);
    expect(fs.existsSync(clean.worktree!)).toBe(true);

    await manager.close();
    expect(fs.existsSync(clean.worktree!)).toBe(true);
    expect(worktreeCount(repo)).toBe(2);
  });

  it("refuses on-settle auto-cleanup while the child worker process is still alive and cleans up after it exits", async () => {
    const repo = initRepository();
    const scratch = tempRoot("pi-fabric-wt-gc-linger-");
    const pidFile = path.join(scratch, "worker.pid");
    const manager = createAgentManager(repo, { cleanup: "on-settle" });

    const result = await manager.run({
      task: `LINGER_AFTER_SETTLE:${pidFile}`,
      name: "lingering",
      worktree: true,
      transport: "process",
    });

    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    lingeringPids.push(childPid);

    // Child is still alive after writing terminal status, so on-settle must keep the worktree.
    expect(result.status).toBe("completed");
    expect(result.worktreeResult?.kept).toBe(true);
    expect(fs.existsSync(result.worktree!)).toBe(true);
    expect(worktreeCount(repo)).toBe(2);

    // Terminate the lingering child, then close(): now dead and clean, so close() removes it.
    process.kill(childPid, "SIGTERM");
    await manager.close();
    expect(fs.existsSync(result.worktree!)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
    expect(fabricBranches(repo)).toBe("");
  });

  it("normalizes Docker Desktop VM and Windows extended-length mount source paths", () => {
    expect(normalizeDockerMountPaths("/run/desktop/mnt/host/c/Users/dev/repo", "win32")).toContain(
      "C:\\Users\\dev\\repo",
    );
    expect(normalizeDockerMountPaths("/host_mnt/d/work/tree", "win32")).toContain(
      "D:\\work\\tree",
    );
    expect(normalizeDockerMountPaths("\\\\?\\C:\\Users\\dev\\repo", "win32")).toContain(
      "C:\\Users\\dev\\repo",
    );
    expect(normalizeDockerMountPaths("/host_mnt/Users/dev/repo", "darwin")).toContain(
      "/Users/dev/repo",
    );
    expect(normalizeDockerMountPaths("/run/desktop/mnt/host/c/Users/dev/repo", "linux")).toContain(
      "/mnt/c/Users/dev/repo",
    );
  });

  it("memoizes the Docker mount probe to at most one call across multiple clean worktrees on close()", async () => {
    const repo = initRepository();
    const probe = vi.fn(async () => [] as readonly string[]);
    const manager = createAgentManager(repo, { cleanup: "on-close" }, probe);

    await manager.run({ task: "CLEAN_RUN", name: "clean-a", worktree: true, transport: "process" });
    await manager.run({ task: "CLEAN_RUN", name: "clean-b", worktree: true, transport: "process" });
    await manager.run({ task: "CLEAN_RUN", name: "clean-c", worktree: true, transport: "process" });

    expect(probe).toHaveBeenCalledTimes(0);
    await manager.close();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(worktreeCount(repo)).toBe(1);
  });
});
