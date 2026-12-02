import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_READ_CACHE_ENTRIES = 1_024;
const MAX_READ_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_FILE_BYTES = 2 * 1024 * 1024;
const MAX_INDEX_FILES = 25_000;
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_INDEX_FILE_BYTES = 512 * 1024;
const INDEX_CONCURRENCY = 32;
const INDEX_UNWATCHED_TTL_MS = 2_000;

export interface CachedTextFile {
  fullPath: string;
  mtimeMs: number;
  size: number;
  ino: number;
  text: string;
  byteLength: number;
  lines?: string[];
  lowerText?: string;
}

/**
 * Stat-validated LRU text cache shared across all conversations on a daemon shard.
 * Every hit verifies `(mtimeMs, size, ino)` with `fsp.stat`, so external edits are
 * never served stale.
 */
export class StatValidatedReadCache {
  readonly #entries = new Map<string, CachedTextFile>();
  #totalBytes = 0;

  constructor(
    readonly maxEntries = MAX_READ_CACHE_ENTRIES,
    readonly maxBytes = MAX_READ_CACHE_BYTES,
  ) {}

  get size(): number {
    return this.#entries.size;
  }

  get bytes(): number {
    return this.#totalBytes;
  }

  invalidate(fullPath: string): void {
    const resolved = path.resolve(fullPath);
    const existing = this.#entries.get(resolved);
    if (!existing) return;
    this.#entries.delete(resolved);
    this.#totalBytes = Math.max(0, this.#totalBytes - existing.byteLength);
  }

  clear(): void {
    this.#entries.clear();
    this.#totalBytes = 0;
  }

  async readText(fullPath: string, knownStat?: fs.Stats): Promise<CachedTextFile | undefined> {
    const resolved = path.resolve(fullPath);
    const stat = knownStat ?? await fsp.stat(resolved).catch(() => undefined);
    if (!stat || !stat.isFile() || stat.size > MAX_CACHED_FILE_BYTES) {
      this.invalidate(resolved);
      return undefined;
    }

    const cached = this.#entries.get(resolved);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.ino === stat.ino
    ) {
      // Refresh LRU recency.
      this.#entries.delete(resolved);
      this.#entries.set(resolved, cached);
      return cached;
    }

    let raw: Buffer;
    try {
      raw = await fsp.readFile(resolved);
    } catch {
      this.invalidate(resolved);
      return undefined;
    }
    if (raw.includes(0)) {
      this.invalidate(resolved);
      return undefined;
    }
    const text = raw.toString("utf8");
    const entry: CachedTextFile = {
      fullPath: resolved,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      text,
      byteLength: raw.length,
    };
    this.#insert(resolved, entry);
    return entry;
  }

  /** Split and memoize lines on demand (avoids paying split cost until needed). */
  linesOf(entry: CachedTextFile): string[] {
    if (!entry.lines) entry.lines = entry.text.split(/\r?\n/);
    return entry.lines;
  }

  #insert(key: string, entry: CachedTextFile): void {
    const existing = this.#entries.get(key);
    if (existing) {
      this.#entries.delete(key);
      this.#totalBytes = Math.max(0, this.#totalBytes - existing.byteLength);
    }
    this.#entries.set(key, entry);
    this.#totalBytes += entry.byteLength;
    while (this.#entries.size > this.maxEntries || this.#totalBytes > this.maxBytes) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#entries.get(oldestKey);
      this.#entries.delete(oldestKey);
      if (oldest) this.#totalBytes = Math.max(0, this.#totalBytes - oldest.byteLength);
    }
  }
}

interface IndexedFile {
  id: number;
  rel: string;
  base: string;
  fullPath: string;
  mtimeMs: number;
  size: number;
  ino: number;
  text: string;
  lowerText: string;
  gitignored: boolean;
}

interface RepoIndexSnapshot {
  rootDir: string;
  rootMtimeMs: number;
  builtAt: number;
  dirty: boolean;
  oversized: boolean;
  complexGitignore: boolean;
  watched: boolean;
  watcher?: fs.FSWatcher;
  files: IndexedFile[];
  relPaths: string[];
  fileByFullPath: Map<string, IndexedFile>;
  trigrams: Map<string, number[]>;
  totalBytes: number;
}

interface ParsedGitignore {
  complex: boolean;
  match(rel: string, isDir: boolean): boolean;
}

const parseRootGitignore = async (rootDir: string): Promise<ParsedGitignore> => {
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(rootDir, ".gitignore"), "utf8");
  } catch {
    return { complex: false, match: () => false };
  }
  const rules: Array<{ dirOnly: boolean; anchored: boolean; regex: RegExp }> = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // Negation rules have order-dependent semantics; let ripgrep handle them.
    if (trimmed.startsWith("!")) return { complex: true, match: () => false };
    let pat = trimmed;
    const dirOnly = pat.endsWith("/");
    if (dirOnly) pat = pat.slice(0, -1);
    const anchored = pat.startsWith("/") || pat.includes("/");
    if (pat.startsWith("/")) pat = pat.slice(1);
    if (!pat) continue;
    const regex = globToRegExp(pat);
    rules.push({ dirOnly, anchored, regex });
  }
  if (rules.length === 0) return { complex: false, match: () => false };
  return {
    complex: false,
    match(rel: string, isDir: boolean): boolean {
      const segments = rel.split("/");
      const base = segments[segments.length - 1] ?? rel;
      for (const rule of rules) {
        if (rule.anchored) {
          if (rule.dirOnly) {
            // Check exact dir or any ancestor prefix matching the rule.
            if (isDir && rule.regex.test(rel)) return true;
            let prefix = "";
            for (let i = 0; i < segments.length - 1; i++) {
              prefix = i === 0 ? segments[i]! : `${prefix}/${segments[i]!}`;
              if (rule.regex.test(prefix)) return true;
            }
          } else if (rule.regex.test(rel)) {
            return true;
          }
        } else {
          if (rule.dirOnly) {
            const limit = isDir ? segments.length : segments.length - 1;
            for (let i = 0; i < limit; i++) {
              if (rule.regex.test(segments[i]!)) return true;
            }
          } else {
            if (rule.regex.test(base) || rule.regex.test(rel)) return true;
            for (let i = 0; i < segments.length - 1; i++) {
              if (rule.regex.test(segments[i]!)) return true;
            }
          }
        }
      }
      return false;
    },
  };
};

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/;

/** Extract the longest literal run (length >= 3) from a regex pattern to prune candidates. */
const extractRegexLiteralAnchor = (pattern: string): string | undefined => {
  if (!REGEX_META_RE.test(pattern)) return pattern.length >= 3 ? pattern : undefined;
  // Bail out on top-level alternation (`foo|bar`) since neither side is required.
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") { i++; continue; }
    if (ch === "[" && !inClass) inClass = true;
    else if (ch === "]" && inClass) inClass = false;
    else if (!inClass) {
      if (ch === "(") depth++;
      else if (ch === ")" && depth > 0) depth--;
      else if (ch === "|" && depth === 0) return undefined;
    }
  }
  let best = "";
  let current = "";
  inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!next) break;
      // Escaped literal punctuation (e.g. `\.`, `\_`, `\-`) is safe to keep;
      // character classes (`\d`, `\w`, `\s`, `\b`) terminate the literal run.
      if (/^[a-zA-Z0-9]$/.test(next)) {
        if (current.length > best.length) best = current;
        current = "";
      } else if (!inClass) {
        current += next;
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      if (current.length > best.length) best = current;
      current = "";
      inClass = true;
      continue;
    }
    if ("*+?".includes(ch)) {
      // Quantifier makes the immediately preceding char optional/variable.
      if (current.length > 0) current = current.slice(0, -1);
      if (current.length > best.length) best = current;
      current = "";
      continue;
    }
    if (".^${}()|".includes(ch)) {
      if (ch === "{" && current.length > 0) current = current.slice(0, -1);
      if (current.length > best.length) best = current;
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.length > best.length) best = current;
  return best.length >= 3 ? best : undefined;
};

const indexFileTrigrams = (fileId: number, lowerText: string, trigrams: Map<string, number[]>): void => {
  if (lowerText.length < 3) return;
  const seen = new Set<string>();
  const end = lowerText.length - 2;
  for (let i = 0; i < end; i++) {
    const tri = lowerText.slice(i, i + 3);
    if (seen.has(tri)) continue;
    seen.add(tri);
    let list = trigrams.get(tri);
    if (!list) {
      list = [];
      trigrams.set(tri, list);
    }
    list.push(fileId);
  }
};

const intersectSorted = (a: readonly number[], b: readonly number[]): number[] => {
  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const va = a[i]!;
    const vb = b[j]!;
    if (va === vb) {
      out.push(va);
      i++;
      j++;
    } else if (va < vb) {
      i++;
    } else {
      j++;
    }
  }
  return out;
};

const candidateIdsForLiteral = (
  trigrams: Map<string, number[]>,
  literal: string,
): number[] | undefined => {
  const lower = literal.toLowerCase();
  if (lower.length < 3) return undefined;
  const lists: number[][] = [];
  const seen = new Set<string>();
  for (let i = 0; i <= lower.length - 3; i++) {
    const tri = lower.slice(i, i + 3);
    if (seen.has(tri)) continue;
    seen.add(tri);
    const list = trigrams.get(tri);
    if (!list || list.length === 0) return [];
    lists.push(list);
  }
  if (lists.length === 0) return undefined;
  lists.sort((a, b) => a.length - b.length);
  let acc: number[] = lists[0]!;
  for (let i = 1; i < lists.length; i++) {
    acc = intersectSorted(acc, lists[i]!);
    if (acc.length === 0) return [];
  }
  return acc;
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

export interface DaemonGrepQuery {
  cwd: string;
  target: string;
  pattern: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  contextLines?: number;
  limit: number;
  signal?: AbortSignal;
}

export interface DaemonFindQuery {
  cwd: string;
  target: string;
  pattern: string;
  limit: number;
  signal?: AbortSignal;
}

/**
 * Shared per-shard workspace accelerator combining:
 *  - `StatValidatedReadCache` (zero-staleness stat-checked text cache)
 *  - `WarmDaemonRepoIndex` (parallel-built file list + lowercase trigram inverted
 *    index with V8 SIMD `indexOf` scanning, `fs.watch` + mutation-hook invalidation)
 */
export class DaemonWorkspaceCache {
  readonly readCache: StatValidatedReadCache;
  readonly #repos = new Map<string, RepoIndexSnapshot>();
  readonly #building = new Map<string, Promise<RepoIndexSnapshot>>();
  readonly #maxRepos: number;

  constructor(options?: { maxRepos?: number; maxReadEntries?: number; maxReadBytes?: number }) {
    this.#maxRepos = Math.max(1, options?.maxRepos ?? 8);
    this.readCache = new StatValidatedReadCache(options?.maxReadEntries, options?.maxReadBytes);
  }

  /** Mark a repository root dirty (e.g. after `bash` or file creation/deletion). */
  invalidateRepo(cwd: string): void {
    const resolved = path.resolve(cwd);
    for (const [root, snap] of this.#repos) {
      if (resolved === root || resolved.startsWith(`${root}${path.sep}`) || root.startsWith(`${resolved}${path.sep}`)) {
        snap.dirty = true;
      }
    }
  }

  /** Invalidate a single modified file path across both the read cache and repo index. */
  invalidateFile(fullPath: string): void {
    const resolved = path.resolve(fullPath);
    this.readCache.invalidate(resolved);
    for (const [root, snap] of this.#repos) {
      if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) {
        snap.dirty = true;
      }
    }
  }

  /** Hook called by `ToolTask.afterTool` whenever a mutating tool executes in the daemon. */
  invalidateOnToolMutation(cwd: string, toolName: string, args: Record<string, unknown> | undefined): void {
    if (toolName === "write" || toolName === "edit") {
      const targetPath = typeof args?.path === "string" ? args.path : undefined;
      if (targetPath) {
        const cleaned = targetPath.startsWith("@") ? targetPath.slice(1) : targetPath;
        this.invalidateFile(path.resolve(cwd, cleaned));
      } else {
        this.invalidateRepo(cwd);
      }
      return;
    }
    if (toolName === "bash" || toolName === "powershell" || toolName === "fabric_exec") {
      this.invalidateRepo(cwd);
    }
  }

  dispose(): void {
    for (const snap of this.#repos.values()) {
      try { snap.watcher?.close(); } catch { /* ignore */ }
    }
    this.#repos.clear();
    this.#building.clear();
    this.readCache.clear();
  }

  async #getOrBuildRepo(rootDir: string): Promise<RepoIndexSnapshot | undefined> {
    const resolvedRoot = path.resolve(rootDir);
    const rootStat = await fsp.stat(resolvedRoot).catch(() => undefined);
    if (!rootStat || !rootStat.isDirectory()) return undefined;

    const existing = this.#repos.get(resolvedRoot);
    if (existing) {
      const staleByMtime = existing.rootMtimeMs !== rootStat.mtimeMs;
      const staleByTtl = !existing.watched && Date.now() - existing.builtAt > INDEX_UNWATCHED_TTL_MS;
      if (!existing.dirty && !staleByMtime && !staleByTtl) {
        // Refresh LRU order.
        this.#repos.delete(resolvedRoot);
        this.#repos.set(resolvedRoot, existing);
        return existing;
      }
    }

    const inFlight = this.#building.get(resolvedRoot);
    if (inFlight) return inFlight;

    const buildPromise = this.#buildRepo(resolvedRoot, rootStat.mtimeMs, existing);
    this.#building.set(resolvedRoot, buildPromise);
    try {
      const snapshot = await buildPromise;
      if (existing && existing !== snapshot && existing.watcher && existing.watcher !== snapshot.watcher) {
        try { existing.watcher.close(); } catch { /* ignore */ }
      }
      this.#repos.delete(resolvedRoot);
      this.#repos.set(resolvedRoot, snapshot);
      while (this.#repos.size > this.#maxRepos) {
        const oldestKey = this.#repos.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.#repos.get(oldestKey);
        this.#repos.delete(oldestKey);
        try { oldest?.watcher?.close(); } catch { /* ignore */ }
      }
      return snapshot;
    } finally {
      if (this.#building.get(resolvedRoot) === buildPromise) {
        this.#building.delete(resolvedRoot);
      }
    }
  }

  async #buildRepo(
    resolvedRoot: string,
    rootMtimeMs: number,
    previous: RepoIndexSnapshot | undefined,
  ): Promise<RepoIndexSnapshot> {
    const discovered: Array<{ fullPath: string; rel: string; base: string; gitignored: boolean }> = [];
    const gitignore = await parseRootGitignore(resolvedRoot);
    let complexGitignore = gitignore.complex;
    let oversized = false;

    const walkDir = async (dir: string, dirIgnored: boolean): Promise<void> => {
      if (oversized) return;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const subdirs: Array<{ full: string; ignored: boolean }> = [];
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = path.relative(resolvedRoot, full).replaceAll(path.sep, "/");
        if (entry.isDirectory()) {
          const childIgnored = dirIgnored || gitignore.match(rel, true);
          subdirs.push({ full, ignored: childIgnored });
        } else if (entry.isFile()) {
          if (entry.name === ".gitignore" && dir !== resolvedRoot) {
            complexGitignore = true;
          }
          const fileIgnored = dirIgnored || gitignore.match(rel, false);
          discovered.push({ fullPath: full, rel, base: entry.name, gitignored: fileIgnored });
          if (discovered.length > MAX_INDEX_FILES) {
            oversized = true;
            return;
          }
        }
      }
      if (subdirs.length > 0 && !oversized) {
        await Promise.all(subdirs.map((sub) => walkDir(sub.full, sub.ignored)));
      }
    };

    await walkDir(resolvedRoot, false);

    const files: IndexedFile[] = [];
    const relPaths: string[] = [];
    const fileByFullPath = new Map<string, IndexedFile>();
    const trigrams = new Map<string, number[]>();
    let totalBytes = 0;

    if (!oversized) {
      discovered.sort((a, b) => a.rel.localeCompare(b.rel));
      for (const item of discovered) relPaths.push(item.rel);

      const loaded: Array<IndexedFile | undefined> = new Array(discovered.length);
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (!oversized) {
          const idx = cursor++;
          if (idx >= discovered.length) break;
          const item = discovered[idx]!;
          if (item.gitignored) continue;
          const stat = await fsp.stat(item.fullPath).catch(() => undefined);
          if (!stat || !stat.isFile() || stat.size > MAX_INDEX_FILE_BYTES) continue;

          // Reuse unchanged indexed file text & lowercase text across incremental rebuilds!
          const prev = previous?.fileByFullPath.get(item.fullPath);
          if (
            prev &&
            prev.mtimeMs === stat.mtimeMs &&
            prev.size === stat.size &&
            prev.ino === stat.ino
          ) {
            totalBytes += prev.size;
            if (totalBytes > MAX_INDEX_BYTES) { oversized = true; return; }
            loaded[idx] = { ...prev, id: 0, gitignored: item.gitignored };
            continue;
          }

          const cached = await this.readCache.readText(item.fullPath, stat);
          if (!cached) continue;
          totalBytes += cached.byteLength;
          if (totalBytes > MAX_INDEX_BYTES) { oversized = true; return; }
          cached.lowerText ??= cached.text.toLowerCase();
          loaded[idx] = {
            id: 0,
            rel: item.rel,
            base: item.base,
            fullPath: item.fullPath,
            mtimeMs: cached.mtimeMs,
            size: cached.size,
            ino: cached.ino,
            text: cached.text,
            lowerText: cached.lowerText,
            gitignored: item.gitignored,
          };
        }
      };

      await Promise.all(Array.from({ length: Math.min(INDEX_CONCURRENCY, discovered.length || 1) }, () => worker()));

      if (!oversized) {
        for (const item of loaded) {
          if (!item) continue;
          const id = files.length;
          item.id = id;
          files.push(item);
          fileByFullPath.set(item.fullPath, item);
          indexFileTrigrams(id, item.lowerText, trigrams);
        }
      }
    }

    let watcher = previous?.watcher;
    let watched = previous?.watched ?? false;
    if (!oversized && !watcher) {
      try {
        watcher = fs.watch(resolvedRoot, { recursive: true }, () => {
          const current = this.#repos.get(resolvedRoot);
          if (current) current.dirty = true;
        });
        watcher.unref();
        watcher.on("error", () => {
          const current = this.#repos.get(resolvedRoot);
          if (current) {
            current.watched = false;
            current.dirty = true;
          }
          try { watcher?.close(); } catch { /* ignore */ }
        });
        watched = true;
      } catch {
        watched = false;
      }
    }

    return {
      rootDir: resolvedRoot,
      rootMtimeMs,
      builtAt: Date.now(),
      dirty: false,
      oversized,
      complexGitignore,
      watched,
      ...(watcher ? { watcher } : {}),
      files,
      relPaths,
      fileByFullPath,
      trigrams,
      totalBytes,
    };
  }

  /**
   * Fast warm `find` against the cached file list. Returns `undefined` when the
   * target is outside `cwd` or oversized so the caller can fall back to `walkFiles`.
   */
  async find(query: DaemonFindQuery): Promise<{ results: string[]; hitLimit: boolean } | undefined> {
    if (query.signal?.aborted) return { results: [], hitLimit: false };
    const resolvedCwd = path.resolve(query.cwd);
    const resolvedTarget = path.resolve(query.target);
    const relTarget = path.relative(resolvedCwd, resolvedTarget).replaceAll(path.sep, "/");
    if (relTarget.startsWith("..") || path.isAbsolute(relTarget)) return undefined;

    const repo = await this.#getOrBuildRepo(resolvedCwd);
    if (!repo || repo.oversized) return undefined;

    // Also validate target subdirectory mtime if searching a subdir.
    if (relTarget !== "") {
      const targetStat = await fsp.stat(resolvedTarget).catch(() => undefined);
      if (!targetStat || !targetStat.isDirectory()) return undefined;
    }

    const matcher = globToRegExp(query.pattern);
    const prefix = relTarget === "" ? "" : `${relTarget}/`;
    const results: string[] = [];
    for (const rel of repo.relPaths) {
      if (query.signal?.aborted) break;
      let scopedRel: string;
      if (prefix === "") {
        scopedRel = rel;
      } else {
        if (!rel.startsWith(prefix)) continue;
        scopedRel = rel.slice(prefix.length);
      }
      const slash = scopedRel.lastIndexOf("/");
      const base = slash >= 0 ? scopedRel.slice(slash + 1) : scopedRel;
      if (matcher.test(scopedRel) || matcher.test(base)) {
        results.push(scopedRel);
        if (results.length >= query.limit) {
          return { results, hitLimit: true };
        }
      }
    }
    return { results, hitLimit: false };
  }

  /**
   * Fast warm `grep` using trigram intersection + V8 SIMD `indexOf` scanning.
   * Returns `undefined` when the query cannot be answered reliably from the warm
   * index (e.g., outside `cwd`, oversized repo, or unanchored regex), letting the
   * caller fall back transparently to `rg` / pure-JS scan.
   */
  async grep(query: DaemonGrepQuery): Promise<string[] | undefined> {
    if (query.signal?.aborted) return [];
    const resolvedCwd = path.resolve(query.cwd);
    const resolvedTarget = path.resolve(query.target);
    const targetStat = await fsp.stat(resolvedTarget).catch(() => undefined);
    if (!targetStat) return undefined;

    const isLiteral = query.literal === true || !REGEX_META_RE.test(query.pattern);
    const ctxLines = typeof query.contextLines === "number" && query.contextLines > 0
      ? Math.min(20, Math.floor(query.contextLines))
      : 0;

    let regex: RegExp | undefined;
    if (!isLiteral) {
      try {
        regex = new RegExp(query.pattern, query.ignoreCase ? "i" : "");
      } catch {
        return undefined;
      }
    }

    // Single-file grep: serve directly from stat-validated read cache (zero rg spawn!).
    if (targetStat.isFile()) {
      const cached = await this.readCache.readText(resolvedTarget, targetStat);
      if (!cached) return undefined;
      const rel = path.relative(resolvedCwd, resolvedTarget).replaceAll(path.sep, "/") || path.basename(resolvedTarget);
      const matches: string[] = [];
      scanFileMatches(
        cached.text,
        cached.lowerText ?? (query.ignoreCase ? (cached.lowerText = cached.text.toLowerCase()) : undefined),
        rel,
        query.pattern,
        isLiteral,
        query.ignoreCase === true,
        regex,
        ctxLines,
        query.limit,
        matches,
      );
      return matches;
    }

    const relTarget = path.relative(resolvedCwd, resolvedTarget).replaceAll(path.sep, "/");
    if (relTarget.startsWith("..") || path.isAbsolute(relTarget)) return undefined;

    const anchor = isLiteral
      ? (query.pattern.length >= 3 ? query.pattern : undefined)
      : extractRegexLiteralAnchor(query.pattern);
    if (!anchor) return undefined;

    const repo = await this.#getOrBuildRepo(resolvedCwd);
    if (!repo || repo.oversized || repo.complexGitignore) return undefined;

    const candidateIds = candidateIdsForLiteral(repo.trigrams, anchor);
    if (!candidateIds) return undefined;

    const globRe = query.glob ? globToRegExp(query.glob) : undefined;
    const prefix = relTarget === "" ? "" : `${relTarget}/`;
    const matches: string[] = [];

    for (const id of candidateIds) {
      if (query.signal?.aborted || matches.length >= query.limit) break;
      const file = repo.files[id];
      if (!file) continue;
      if (prefix !== "" && !file.rel.startsWith(prefix)) continue;
      if (globRe && !globRe.test(file.rel) && !globRe.test(file.base)) continue;
      scanFileMatches(
        file.text,
        file.lowerText,
        file.rel,
        query.pattern,
        isLiteral,
        query.ignoreCase === true,
        regex,
        ctxLines,
        query.limit,
        matches,
      );
    }
    return matches;
  }
}

function scanFileMatches(
  text: string,
  lowerText: string | undefined,
  rel: string,
  pattern: string,
  isLiteral: boolean,
  ignoreCase: boolean,
  regex: RegExp | undefined,
  ctxLines: number,
  limit: number,
  matches: string[],
): void {
  if (isLiteral && pattern.length > 0 && ctxLines === 0) {
    // Fast path: V8 SIMD indexOf jumps straight to matching offsets without splitting the whole file!
    const haystack = ignoreCase ? (lowerText ?? text.toLowerCase()) : text;
    if (!ignoreCase || haystack.length === text.length) {
      const needle = ignoreCase ? pattern.toLowerCase() : pattern;
      let pos = haystack.indexOf(needle, 0);
      if (pos === -1) return;
      let lineNum = 1;
      let scanFrom = 0;
      while (pos !== -1 && matches.length < limit) {
        for (let k = scanFrom; k < pos; k++) {
          if (text.charCodeAt(k) === 10) lineNum++;
        }
        const lineStart = text.lastIndexOf("\n", pos) + 1;
        let lineEnd = text.indexOf("\n", pos);
        if (lineEnd === -1) lineEnd = text.length;
        const line = lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13
          ? text.slice(lineStart, lineEnd - 1)
          : text.slice(lineStart, lineEnd);
        matches.push(`${rel}:${lineNum}:${line}`);
        scanFrom = lineEnd;
        if (lineEnd >= text.length) break;
        pos = haystack.indexOf(needle, lineEnd + 1);
      }
      return;
    }
  }

  // Regex or context-lines path: split lines and emit matches with optional context.
  const lines = text.split(/\r?\n/);
  const needle = isLiteral && ignoreCase ? pattern.toLowerCase() : pattern;
  for (let i = 0; i < lines.length && matches.length < limit; i++) {
    const line = lines[i]!;
    const hit = isLiteral
      ? (ignoreCase ? line.toLowerCase().includes(needle) : line.includes(needle))
      : regex!.test(line);
    if (!hit) continue;
    const start = Math.max(0, i - ctxLines);
    const end = Math.min(lines.length - 1, i + ctxLines);
    for (let j = start; j <= end && matches.length < limit; j++) {
      const sep = j === i ? ":" : "-";
      matches.push(`${rel}:${j + 1}${sep}${lines[j]}`);
    }
  }
}
