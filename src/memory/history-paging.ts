import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Keep entry identities, parent links and the authoritative JSONL untouched.
// Only immutable, inactive historical message payloads become read-through.
const MIN_PAGE_BYTES = 16 * 1024;
const openArchives = new Set<PayloadArchive>();
let exitCleanupInstalled = false;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
let maxArchiveBytes = MAX_ARCHIVE_BYTES;
export interface HistoryPagingArchiveInspector {
  readonly directory: string;
  readonly file: string;
  readonly fd: number | undefined;
  readonly offset: number;
  readonly owners: number;
  readonly writers: number;
  readonly closed: boolean;
  write(json: string): { offset: number; bytes: number };
}

/** Test-only controls for bounded rotation and deterministic lease inspection. */
export const __historyPagingTest = {
  setMaxArchiveBytes(bytes = MAX_ARCHIVE_BYTES): void { maxArchiveBytes = bytes; },
  archives: (): readonly HistoryPagingArchiveInspector[] => [...openArchives],
  closeAllArchives(): void { for (const archive of openArchives) archive.close(); },
};

class PayloadArchive implements HistoryPagingArchiveInspector {
  readonly root: string;
  readonly directory: string;
  readonly file: string;
  fd: number | undefined;
  offset = 0;
  owners = 0;
  writers = 0;
  closed = false;
  private unlinked = false;

  constructor(root: string) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    this.directory = fs.mkdtempSync(path.join(root, "pi-fabric-history-"));
    this.file = path.join(this.directory, "payloads.jsonl");
    try {
      this.fd = fs.openSync(this.file, "wx+", 0o600);
      if (process.platform !== "win32") {
        fs.unlinkSync(this.file);
        try {
          fs.rmdirSync(this.directory);
          this.unlinked = true;
        } catch (rmdirError) {
          const code = (rmdirError as NodeJS.ErrnoException | undefined)?.code;
          // NFS silly-rename (.nfsXXXX) keeps the directory non-empty while open;
          // retain the directory and clean it up once the fd closes.
          if (code !== "ENOTEMPTY" && code !== "EBUSY") throw rmdirError;
        }
      }
    } catch (error) {
      if (this.fd !== undefined) {
        try { fs.closeSync(this.fd); } catch { /* preserve original error */ }
        this.fd = undefined;
      }
      try { fs.rmSync(this.directory, { recursive: true, force: true, maxRetries: 5 }); } catch { /* preserve original error */ }
      throw error;
    }
    openArchives.add(this);
    if (!exitCleanupInstalled) {
      exitCleanupInstalled = true;
      process.once("exit", () => { for (const archive of openArchives) archive.close(); });
    }
  }

  write(json: string): { offset: number; bytes: number } {
    try {
      if (this.closed || this.fd === undefined || this.writers === 0) throw new Error("Historical payload archive is closed for writing");
      const data = Buffer.from(json, "utf8");
      const offset = this.offset;
      let written = 0;
      while (written < data.length) {
        const count = fs.writeSync(this.fd, data, written, data.length - written, offset + written);
        if (count === 0) throw new Error("Could not write historical payload archive");
        written += count;
      }
      this.offset += written;
      return { offset, bytes: written };
    } catch (error) {
      throw new Error(`Historical payload could not be written: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  read(slot: { offset: number; bytes: number }): unknown {
    try {
      if (this.closed || this.fd === undefined) throw new Error("archive is closed");
      const fd = this.fd;
      const data = Buffer.allocUnsafe(slot.bytes);
      let read = 0;
      while (read < data.length) {
        const count = fs.readSync(fd, data, read, data.length - read, slot.offset + read);
        if (count === 0) throw new Error("Historical payload archive is incomplete");
        read += count;
      }
      return JSON.parse(data.toString("utf8")) as unknown;
    } catch (error) {
      throw new Error(`Historical payload could not be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  beginWrites(): void {
    if (this.closed) throw new Error("Historical payload archive is closed for writing");
    this.writers++;
    this.owners++;
  }

  finishWrites(): void {
    if (this.writers > 0) {
      this.writers--;
      this.release();
    }
  }

  release(): void { if (this.owners > 0 && --this.owners === 0) this.close(); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    openArchives.delete(this);
    try { if (this.fd !== undefined) fs.closeSync(this.fd); } catch { /* finalizer/exit cleanup is best effort */ }
    this.fd = undefined;
    if (!this.unlinked) {
      try { fs.rmSync(this.directory, { recursive: true, force: true, maxRetries: 5 }); } catch { /* never throw from a finalizer */ }
    }
  }
}

// No entry/message references in holdings: a cached entry remains readable
// after session replacement; its archive is released once the entries are GC'd.
const releaseArchive = new FinalizationRegistry<PayloadArchive>(archive => archive.release());
function installPayload(owner: object, key: string, value: string | object, enumerable: boolean, writable: boolean, archive: PayloadArchive, slot: { offset: number; bytes: number }): void {
  const objectValue = typeof value === "object";
  // Objects retain identity while a reader holds them. Primitive strings need
  // a weak box; metadata readers never touch this accessor in the first place.
  let live = new WeakRef(objectValue ? value : { value });
  const unregisterToken = {};
  let released = false;
  const releaseOnce = (): void => {
    if (released) return;
    released = true;
    releaseArchive.unregister(unregisterToken);
    archive.release();
  };
  Object.defineProperty(owner, key, {
    configurable: true,
    enumerable,
    get() {
      let cached = live.deref();
      if (cached === undefined) {
        const decoded = archive.read(slot);
        cached = objectValue ? decoded as object : { value: decoded };
        live = new WeakRef(cached);
      }
      return objectValue ? cached : (cached as { value: unknown }).value;
    },
    ...(writable ? { set(replacement: unknown) {
      Object.defineProperty(owner, key, { value: replacement, configurable: true, enumerable, writable });
      releaseOnce();
    } } : {}),
  });
  archive.owners++;
  releaseArchive.register(owner, archive, unregisterToken);
}

export interface HistoryPagingResult { entries: number; bytes: number }

export interface HistoryPagingOptions {
  /**
   * Parent of the private archive directories, created when missing. Defaults to the system temp
   * directory, which many Linux systems keep in RAM (tmpfs): payloads paged there free no memory.
   */
  directory?: string;
}

/** Invoked at actual turn/compaction boundaries, never registration or idle boot.
 * Cooperative work keeps abort from waiting for a full historical scan/write. */
export async function pageSessionHistory(
  manager: ExtensionContext["sessionManager"],
  signal?: AbortSignal,
  options: HistoryPagingOptions = {},
): Promise<HistoryPagingResult> {
  const root = options.directory ?? os.tmpdir();
  const result = { entries: 0, bytes: 0 };
  if (signal?.aborted || typeof manager.buildContextEntries !== "function" || typeof manager.getEntries !== "function") return result;
  const active = new Set(manager.buildContextEntries().map(entry => entry.id));
  const entries = manager.getEntries();
  let archive: PayloadArchive | undefined;
  let yieldedAt = performance.now();
  try {
    for (let index = 0; index < entries.length; index++) {
      if (signal?.aborted) break;
      const entry = entries[index]!;
      if (entry.type === "message" && !active.has(entry.id)) {
        const descriptor = Object.getOwnPropertyDescriptor(entry, "message");
        // Keep the message itself resident: role/usage/timestamp scans (TPS,
        // accounting, tree metadata) must never hydrate the body as a side effect.
        if (descriptor && "value" in descriptor && descriptor.value && typeof descriptor.value === "object") {
          const message = descriptor.value as object;
          let paged = false;
          for (const [key, field] of Object.entries(Object.getOwnPropertyDescriptors(message))) {
            if (!field.configurable || !field.enumerable || !("value" in field)) continue;
            const value: unknown = field.value;
            if (typeof value === "string") {
              if (value.length < MIN_PAGE_BYTES / 4) continue;
            } else if (typeof value === "object" && value !== null) {
              const prototype = Object.getPrototypeOf(value);
              if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) continue;
            } else continue;
            let json: string | undefined;
            try { json = JSON.stringify(value); } catch { /* keep non-JSON state in memory */ }
            if (json === undefined || Buffer.byteLength(json, "utf8") < MIN_PAGE_BYTES) continue;
            if (typeof value === "object" && json[0] !== "{" && json[0] !== "[") continue;
            if (!archive || archive.closed || archive.offset >= maxArchiveBytes) {
              archive?.finishWrites();
              archive = undefined;
              const newest = [...openArchives].filter(open => open.root === root).at(-1);
              archive = newest && !newest.closed && newest.offset < maxArchiveBytes ? newest : new PayloadArchive(root);
              archive.beginWrites();
            }
            const slot = archive.write(json);
            installPayload(message, key, value, field.enumerable === true, field.writable === true, archive, slot);
            paged = true;
            result.bytes += slot.bytes;
          }
          if (paged) result.entries++;
        }
      }
      if (index % 32 === 31 || performance.now() - yieldedAt >= 8) {
        await new Promise<void>(resolve => setImmediate(resolve));
        yieldedAt = performance.now();
      }
    }
  } finally { archive?.finishWrites(); }
  return result;
}
