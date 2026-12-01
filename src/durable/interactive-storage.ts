import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import type { Storage } from "@earendil-works/pi-durable";

// Reserve in-process before touching POSIX lease descriptors: closing another
// descriptor for the same inode can release POSIX locks in the same process.
const ownedDirectories = new Map<string, symbol>();

export interface InteractiveDurableStorageHandle {
  readonly storage: Storage;
  readonly persistent: boolean;
  readonly dbPath?: string;
  readonly fabricJournalDirectory?: string;
  readonly warning?: string;
  close(): Promise<void>;
}

const sessionDirectoryKey = (sessionId: string): string => {
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  if (safe && safe === sessionId && safe !== "." && safe !== "..") return safe;
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  return `${safe || "session"}-${digest}`;
};

const ensureRegularFile = async (filePath: string, allowMissing = false): Promise<void> => {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.nlink !== 1) {
      throw new Error(`Durable file must be a regular, singly-linked file: ${filePath}`);
    }
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
};

const isSqliteBusyError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const code = (error as { errcode?: number; code?: string }).code;
  const errcode = (error as { errcode?: number }).errcode;
  return (
    errcode === 5 ||
    errcode === 6 ||
    code === "ERR_SQLITE_ERROR" && /locked|busy/i.test(error.message)
  );
};

async function openMemoryFallback(warning?: string): Promise<InteractiveDurableStorageHandle> {
  const [{ MemoryStorage }, { BACKGROUND_CONTEXT }] = await Promise.all([
    import("@earendil-works/pi-durable"),
    import("@earendil-works/chord/context"),
  ]);
  const storage = new MemoryStorage();
  let closed: Promise<void> | undefined;
  return {
    storage,
    persistent: false,
    ...(warning ? { warning } : {}),
    close: () => (closed ??= storage.close(BACKGROUND_CONTEXT).catch(() => undefined)),
  };
}

/**
 * Open per-session `pi-durable` SQLite WAL storage for interactive `pi-fabric`.
 *
 * Uses a non-blocking exclusive SQLite lease beside `session.sqlite` so a single
 * interactive window owns the durable journal at a time. When `--no-session` is
 * active or another live window already holds the session's lease, falls back
 * cleanly to `MemoryStorage` instead of corrupting the journal or crashing.
 */
export async function openInteractiveDurableStorage(options: {
  agentDir: string;
  sessionId: string;
  persisted: boolean;
}): Promise<InteractiveDurableStorageHandle> {
  if (!options.persisted) {
    return openMemoryFallback();
  }

  const root = path.join(options.agentDir, "durable-sessions");
  const directory = path.join(root, sessionDirectoryKey(options.sessionId));
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonical = await realpath(directory);
  await chmod(canonical, 0o700).catch(() => undefined);

  if (ownedDirectories.has(canonical)) {
    return openMemoryFallback(
      `Durable journal for session "${options.sessionId}" is already open in this process; using in-memory durability for this window.`,
    );
  }

  const ownership = Symbol(canonical);
  ownedDirectories.set(canonical, ownership);
  const forget = (): void => {
    if (ownedDirectories.get(canonical) === ownership) ownedDirectories.delete(canonical);
  };

  let lease: import("node:sqlite").DatabaseSync | undefined;
  let leaseReleased = false;
  const releaseLease = (): void => {
    if (leaseReleased) return;
    leaseReleased = true;
    try {
      lease?.close();
    } catch {
      // Best-effort lease teardown.
    }
    forget();
  };

  try {
    const leasePath = path.join(canonical, "lease.sqlite");
    await ensureRegularFile(leasePath, true);
    try {
      const handle = await open(
        leasePath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      await handle.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await ensureRegularFile(leasePath);
    await chmod(leasePath, 0o600).catch(() => undefined);
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      await ensureRegularFile(leasePath + suffix, true);
    }

    const { DatabaseSync } = await import("node:sqlite");
    lease = new DatabaseSync(leasePath, { timeout: 0 });
    try {
      lease.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE;");
    } catch (error) {
      if (isSqliteBusyError(error)) {
        releaseLease();
        return openMemoryFallback(
          `Durable journal for session "${options.sessionId}" is held by another pi-fabric process; using in-memory durability for this window.`,
        );
      }
      throw error;
    }

    const dbPath = path.join(canonical, "session.sqlite");
    await ensureRegularFile(dbPath, true);
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      await ensureRegularFile(dbPath + suffix, true);
    }
    const fabricJournalDirectory = path.join(canonical, "fabric-journals");
    await mkdir(fabricJournalDirectory, { recursive: true, mode: 0o700 });

    const [{ openNodeSqliteStorage }, { BACKGROUND_CONTEXT }] = await Promise.all([
      import("@earendil-works/pi-durable/storage/sqlite/node"),
      import("@earendil-works/chord/context"),
    ]);
    const storage = await openNodeSqliteStorage(dbPath);
    await chmod(dbPath, 0o600).catch(() => undefined);

    let closed: Promise<void> | undefined;
    return {
      storage,
      persistent: true,
      dbPath,
      fabricJournalDirectory,
      close: () =>
        (closed ??= (async () => {
          try {
            await storage.close(BACKGROUND_CONTEXT);
          } finally {
            releaseLease();
          }
        })()),
    };
  } catch (error) {
    releaseLease();
    throw error;
  }
}
