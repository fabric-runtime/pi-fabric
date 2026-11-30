import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AgentUsage } from "../agents/types.js";
import type {
  DaemonConversationKind,
  DaemonConversationStatus,
  DaemonConversationSummary,
  DaemonListConversationsParams,
} from "./protocol.js";

const EMPTY_USAGE: AgentUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

interface ConversationRow {
  id: string;
  shard_id: number;
  durable_id: string;
  kind: string;
  name: string;
  cwd: string;
  project_root: string | null;
  mesh_root: string | null;
  parent_id: string | null;
  root_id: string | null;
  status: string;
  model: string | null;
  thinking: string | null;
  full_code_mode: number;
  turns: number;
  tool_calls: number;
  usage_json: string;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

const rowToSummary = (row: ConversationRow): DaemonConversationSummary => {
  let usage: AgentUsage = { ...EMPTY_USAGE };
  try {
    const parsed = JSON.parse(row.usage_json) as Partial<AgentUsage>;
    usage = {
      input: typeof parsed.input === "number" ? parsed.input : 0,
      output: typeof parsed.output === "number" ? parsed.output : 0,
      cacheRead: typeof parsed.cacheRead === "number" ? parsed.cacheRead : 0,
      cacheWrite: typeof parsed.cacheWrite === "number" ? parsed.cacheWrite : 0,
      cost: typeof parsed.cost === "number" ? parsed.cost : 0,
    };
  } catch {
    // Keep zero usage on corrupted JSON.
  }
  return {
    id: row.id,
    shardId: row.shard_id,
    durableId: row.durable_id,
    kind: (row.kind === "agent" || row.kind === "actor" ? row.kind : "session") as DaemonConversationKind,
    name: row.name,
    cwd: row.cwd,
    ...(row.project_root ? { projectRoot: row.project_root } : {}),
    ...(row.mesh_root ? { meshRoot: row.mesh_root } : {}),
    ...(row.parent_id ? { parentId: row.parent_id } : {}),
    ...(row.root_id ? { rootId: row.root_id } : {}),
    status: row.status as DaemonConversationStatus,
    ...(row.model ? { model: row.model } : {}),
    ...(row.thinking ? { thinking: row.thinking } : {}),
    fullCodeMode: row.full_code_mode === 1,
    turns: row.turns,
    toolCalls: row.tool_calls,
    usage,
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

/**
 * Coordinator SQLite index mapping conversation IDs -> shard IDs and storing
 * queryable summaries so listing/resuming across 2,000+ conversations stays
 * sub-millisecond without waking idle shards.
 */
export class DaemonIndexDb {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static async open(filePath: string): Promise<DaemonIndexDb> {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const { DatabaseSync: SqliteDatabaseSync } = await import("node:sqlite");
    const db = new SqliteDatabaseSync(filePath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        shard_id INTEGER NOT NULL,
        durable_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        cwd TEXT NOT NULL,
        project_root TEXT,
        mesh_root TEXT,
        parent_id TEXT,
        root_id TEXT,
        status TEXT NOT NULL,
        model TEXT,
        thinking TEXT,
        full_code_mode INTEGER NOT NULL DEFAULT 1,
        turns INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT NOT NULL DEFAULT '{}',
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_cwd ON conversations(cwd, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_kind ON conversations(kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_shard ON conversations(shard_id);
      CREATE INDEX IF NOT EXISTS idx_conversations_parent ON conversations(parent_id);
    `);
    return new DaemonIndexDb(db);
  }

  upsert(summary: DaemonConversationSummary): void {
    this.#db.prepare(`
      INSERT INTO conversations (
        id, shard_id, durable_id, kind, name, cwd, project_root, mesh_root,
        parent_id, root_id, status, model, thinking, full_code_mode,
        turns, tool_calls, usage_json, last_error, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        shard_id = excluded.shard_id,
        durable_id = excluded.durable_id,
        kind = excluded.kind,
        name = excluded.name,
        cwd = excluded.cwd,
        project_root = excluded.project_root,
        mesh_root = excluded.mesh_root,
        parent_id = excluded.parent_id,
        root_id = excluded.root_id,
        status = excluded.status,
        model = excluded.model,
        thinking = excluded.thinking,
        full_code_mode = excluded.full_code_mode,
        turns = excluded.turns,
        tool_calls = excluded.tool_calls,
        usage_json = excluded.usage_json,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `).run(
      summary.id,
      summary.shardId,
      summary.durableId,
      summary.kind,
      summary.name,
      summary.cwd,
      summary.projectRoot ?? null,
      summary.meshRoot ?? null,
      summary.parentId ?? null,
      summary.rootId ?? null,
      summary.status,
      summary.model ?? null,
      summary.thinking ?? null,
      summary.fullCodeMode ? 1 : 0,
      summary.turns,
      summary.toolCalls,
      JSON.stringify(summary.usage ?? EMPTY_USAGE),
      summary.lastError ?? null,
      summary.createdAt,
      summary.updatedAt,
    );
  }

  patch(
    id: string,
    update: Partial<Pick<
      DaemonConversationSummary,
      "name" | "cwd" | "status" | "model" | "thinking" | "fullCodeMode" | "turns" | "toolCalls" | "usage" | "lastError" | "updatedAt"
    >>,
  ): void {
    const existing = this.get(id);
    if (!existing) return;
    this.upsert({
      ...existing,
      ...(update.name !== undefined ? { name: update.name } : {}),
      ...(update.cwd !== undefined ? { cwd: update.cwd } : {}),
      ...(update.status !== undefined ? { status: update.status } : {}),
      ...(update.model !== undefined ? { model: update.model } : {}),
      ...(update.thinking !== undefined ? { thinking: update.thinking } : {}),
      ...(update.fullCodeMode !== undefined ? { fullCodeMode: update.fullCodeMode } : {}),
      ...(update.turns !== undefined ? { turns: update.turns } : {}),
      ...(update.toolCalls !== undefined ? { toolCalls: update.toolCalls } : {}),
      ...(update.usage !== undefined ? { usage: update.usage } : {}),
      ...(update.lastError !== undefined ? { lastError: update.lastError } : {}),
      updatedAt: update.updatedAt ?? Date.now(),
    });
  }

  get(id: string): DaemonConversationSummary | undefined {
    const row = this.#db
      .prepare("SELECT * FROM conversations WHERE id = ?")
      .get(id) as ConversationRow | undefined;
    return row ? rowToSummary(row) : undefined;
  }

  /** Prefix lookup (like Pi --session <prefix>). */
  resolve(idOrPrefix: string): DaemonConversationSummary | undefined {
    const exact = this.get(idOrPrefix);
    if (exact) return exact;
    const rows = this.#db
      .prepare("SELECT * FROM conversations WHERE id LIKE ? ORDER BY updated_at DESC LIMIT 2")
      .all(`${idOrPrefix}%`) as unknown as ConversationRow[];
    if (rows.length === 1) return rowToSummary(rows[0]!);
    return undefined;
  }

  latestForCwd(cwd: string, kind: DaemonConversationKind = "session"): DaemonConversationSummary | undefined {
    const row = this.#db
      .prepare("SELECT * FROM conversations WHERE cwd = ? AND kind = ? ORDER BY updated_at DESC LIMIT 1")
      .get(cwd, kind) as ConversationRow | undefined;
    return row ? rowToSummary(row) : undefined;
  }

  list(params: DaemonListConversationsParams = {}): DaemonConversationSummary[] {
    const clauses: string[] = [];
    const values: Array<string | number> = [];
    if (params.cwd) {
      clauses.push("cwd = ?");
      values.push(params.cwd);
    }
    if (params.kind) {
      clauses.push("kind = ?");
      values.push(params.kind);
    }
    if (params.parentId) {
      clauses.push("parent_id = ?");
      values.push(params.parentId);
    }
    if (params.rootId) {
      clauses.push("root_id = ?");
      values.push(params.rootId);
    }
    if (params.status) {
      clauses.push("status = ?");
      values.push(params.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(params.limit ?? 100, 5_000));
    const offset = Math.max(0, params.offset ?? 0);
    const rows = this.#db
      .prepare(`SELECT * FROM conversations ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
      .all(...values, limit, offset) as unknown as ConversationRow[];
    return rows.map(rowToSummary);
  }

  countByShard(): Map<number, number> {
    const rows = this.#db
      .prepare("SELECT shard_id, COUNT(*) as cnt FROM conversations GROUP BY shard_id")
      .all() as unknown as Array<{ shard_id: number; cnt: number }>;
    const counts = new Map<number, number>();
    for (const row of rows) counts.set(row.shard_id, Number(row.cnt));
    return counts;
  }

  totalCount(): number {
    const row = this.#db.prepare("SELECT COUNT(*) as cnt FROM conversations").get() as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  remove(id: string): boolean {
    const res = this.#db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  close(): void {
    this.#db.close();
  }
}
