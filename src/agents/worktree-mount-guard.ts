import fs from "node:fs";
import path from "node:path";
import { executeFile } from "./transports/process-utils.js";

const DOCKER_PROBE_TIMEOUT_MS = 3_000;
const DOCKER_INSPECT_CHUNK_SIZE = 200;
const CONTAINER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const DOCKER_PERMISSION_ERROR_RE = /permission denied|operation not permitted|access is denied/i;
const DOCKER_DAEMON_ABSENT_RE =
  /cannot connect to the docker daemon|is the docker daemon running|daemon not running|no such file or directory|connection refused|the system cannot find the file specified/i;
const DOCKER_DISAPPEARED_CONTAINER_RE = /no such (?:object|container)/i;
const DOCKER_WARNING_LINE_RE = /^warning:/i;

type ExecError = Error & {
  code?: unknown;
  killed?: unknown;
  signal?: unknown;
  stdout?: unknown;
  stderr?: unknown;
};

export type DockerBindMountProbe = () => Promise<readonly string[]>;

class WorktreeMountGuardError extends Error {
  constructor(
    readonly worktreePath: string,
    readonly mountPath: string,
  ) {
    super(
      `Refusing worktree removal: ${JSON.stringify(worktreePath)} overlaps Docker bind mount ${JSON.stringify(mountPath)}`,
    );
    this.name = "WorktreeMountGuardError";
  }
}

/**
 * Resolve symlinks (such as /var -> /private/var on macOS or 8.3 aliases on Windows)
 * for an existing path, or for the nearest existing ancestor when the leaf does not exist.
 */
const canonicalizeMountPath = (target: string): string => {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync.native(current), ...tail);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
};

const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

const isFilesystemRoot = (canonicalPath: string): boolean =>
  path.dirname(canonicalPath) === canonicalPath;

/**
 * True when a worktree path and a Docker bind-mount source are the same directory
 * or one is an ancestor/descendant of the other after canonical path resolution.
 */
const pathsOverlap = (worktreePath: string, mountPath: string): boolean => {
  if (!worktreePath.trim() || !mountPath.trim() || !path.isAbsolute(mountPath)) return false;
  const canonicalWorktree = canonicalizeMountPath(worktreePath);
  const canonicalMount = canonicalizeMountPath(mountPath);
  // Ignore bare filesystem roots (e.g. host monitoring containers mounting "/").
  if (isFilesystemRoot(canonicalMount)) return false;
  return isInside(canonicalWorktree, canonicalMount) || isInside(canonicalMount, canonicalWorktree);
};

const errorText = (error: ExecError): string =>
  [error.stderr, error.message]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n");

const errorSummary = (error: unknown): string => {
  if (!error || typeof error !== "object") return String(error);
  const execError = error as ExecError;
  if (execError.killed || execError.signal) {
    return `timed out or killed${execError.signal ? ` (${String(execError.signal)})` : ""}`;
  }
  const lines = errorText(execError)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const meaningful = lines.find((line) => !DOCKER_WARNING_LINE_RE.test(line)) ?? lines[0];
  return (meaningful || "unknown error").slice(0, 300);
};

/**
 * Only treat Docker as absent when the CLI binary is missing (ENOENT) or the
 * daemon is stopped/not running without permission errors or timeouts.
 * Permission denied, timeouts, and API errors fail closed.
 */
const isDockerUnavailableError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const execError = error as ExecError;
  if (execError.code === "ENOENT") return true;
  if (execError.killed || execError.signal) return false;
  const text = errorText(execError);
  if (!text || DOCKER_PERMISSION_ERROR_RE.test(text)) return false;
  return DOCKER_DAEMON_ABSENT_RE.test(text);
};

/**
 * `docker inspect` exits non-zero when a container disappears between `docker ps`
 * and `docker inspect` while still writing JSON lines for the remaining containers.
 * Accept that partial result only when every non-warning stderr line reports a
 * missing object/container and the command was not killed or timed out.
 */
const isDisappearedContainerInspectError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const execError = error as ExecError;
  if (execError.killed || execError.signal) return false;
  const stderr = typeof execError.stderr === "string" ? execError.stderr : "";
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !DOCKER_WARNING_LINE_RE.test(line));
  return lines.length > 0 && lines.every((line) => DOCKER_DISAPPEARED_CONTAINER_RE.test(line));
};

const parseBindMountSources = (output: string): string[] => {
  const sources: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "null") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error("Refusing worktree removal: invalid JSON from docker inspect mounts", {
        cause: error,
      });
    }
    if (!Array.isArray(parsed)) {
      throw new Error(
        "Refusing worktree removal: unexpected docker inspect mounts payload (expected array or null)",
      );
    }
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry === "object" &&
        (entry as { Type?: unknown }).Type === "bind" &&
        typeof (entry as { Source?: unknown }).Source === "string"
      ) {
        const source = (entry as { Source: string }).Source;
        if (source.trim()) sources.push(source);
      }
    }
  }
  return sources;
};

/**
 * Query known Docker containers for bind-mount host source paths.
 * Returns an empty list only when Docker is absent or its daemon is stopped;
 * fails closed on permission errors, timeouts, daemon errors, or invalid inspect output.
 */
export const probeDockerBindMounts = async (): Promise<string[]> => {
  let idsOutput: string;
  try {
    const listed = await executeFile("docker", ["ps", "-aq"], {
      timeoutMs: DOCKER_PROBE_TIMEOUT_MS,
    });
    idsOutput = listed.stdout;
  } catch (error) {
    if (isDockerUnavailableError(error)) return [];
    throw new Error(
      `Refusing worktree removal: unable to probe Docker bind mounts (${errorSummary(error)})`,
      { cause: error },
    );
  }
  const containerIds = idsOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((id) => CONTAINER_ID_RE.test(id));
  if (containerIds.length === 0) return [];

  const mounts: string[] = [];
  for (let start = 0; start < containerIds.length; start += DOCKER_INSPECT_CHUNK_SIZE) {
    const chunk = containerIds.slice(start, start + DOCKER_INSPECT_CHUNK_SIZE);
    let inspectOutput = "";
    try {
      const inspected = await executeFile(
        "docker",
        ["inspect", "--format", "{{json .Mounts}}", ...chunk],
        { timeoutMs: DOCKER_PROBE_TIMEOUT_MS },
      );
      inspectOutput = inspected.stdout;
    } catch (error) {
      if (!isDisappearedContainerInspectError(error)) {
        throw new Error(
          `Refusing worktree removal: docker inspect failed while checking bind mounts (${errorSummary(error)})`,
          { cause: error },
        );
      }
      const partial = (error as ExecError).stdout;
      if (typeof partial === "string" && partial.trim()) {
        inspectOutput = partial;
      }
    }
    if (inspectOutput) {
      mounts.push(...parseBindMountSources(inspectOutput));
    }
  }
  return mounts;
};

const findOverlappingDockerBindMount = async (
  worktreePath: string,
  probe: DockerBindMountProbe = probeDockerBindMounts,
): Promise<string | undefined> => {
  const mounts = await probe();
  for (const mount of mounts) {
    if (pathsOverlap(worktreePath, mount)) return mount;
  }
  return undefined;
};

export const assertWorktreeNotDockerMounted = async (
  worktreePath: string,
  probe: DockerBindMountProbe = probeDockerBindMounts,
): Promise<void> => {
  const overlap = await findOverlappingDockerBindMount(worktreePath, probe);
  if (overlap !== undefined) {
    throw new WorktreeMountGuardError(worktreePath, overlap);
  }
};
