import fs from "node:fs";
import path from "node:path";
import { FabricDaemonClient } from "../daemon/client.js";
import {
  resolveDaemonPaths,
  type DaemonConversationKind,
  type DaemonConversationStatus,
} from "../daemon/protocol.js";
import { InteractiveHostClient } from "./host/client.js";
import { type InteractiveHostStatusSnapshot } from "./host/protocol.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)} MiB`;
  return `${(mb / 1024).toFixed(2)} GiB`;
}

function formatDuration(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function daemonUsage(): string {
  return [
    "Usage: pi-fabric daemon <start|stop|status|ls|logs|abort|drain> [options]",
    "",
    "Subcommands:",
    "  start            Ensure the shared sharded pi-durable daemon is running",
    "  stop             Gracefully shut down the shared daemon and all shards",
    "  status           Show daemon PID, uptime, sockets, shards, RSS, and conversation counts",
    "  ls               List conversations across all shards",
    "  logs             Show recent daemon log output",
    "  abort <id|--all> Abort a running daemon conversation (or all active runs)",
    "  drain [--now]    Move windows on older interactive hosts to this build as they go idle",
    "",
    "Options:",
    "  --json                        Emit JSON output",
    "  --all                         Abort every active conversation (abort)",
    "  --now                         Migrate without waiting for idle; interrupts running turns (drain)",
    "  --max-shards <n>              Max shard processes (start)",
    "  --idle-exit-ms <ms>           Idle shutdown delay in ms, 0 disables (start)",
    "  --context-retention-ms <ms>   Inactive conversation eviction window (start)",
    "  --document-retention-ms <ms>  Inactive document eviction window (start)",
    "  --cwd <dir>                   Filter conversations by cwd (ls)",
    "  --kind <session|agent|actor>  Filter conversations by kind (ls)",
    "  --status <status>             Filter conversations by status (ls)",
    "  --limit <n>                   Max rows to list (ls, default 50)",
    "  --lines <n>                   Log lines to print (logs, default 50)",
    "  --agent-dir <dir>             Override Pi agent directory",
    "  --state-dir <dir>             Override daemon state directory",
    "  --runtime-dir <dir>           Override daemon runtime directory",
  ].join("\n");
}

interface DaemonSubOptions {
  json: boolean;
  all: boolean;
  now: boolean;
  targetId?: string;
  maxShards?: number;
  idleExitMs?: number;
  contextRetentionMs?: number;
  documentRetentionMs?: number;
  cwd?: string;
  kind?: DaemonConversationKind;
  status?: DaemonConversationStatus;
  limit: number;
  lines: number;
  agentDir?: string;
  stateDir?: string;
  runtimeDir?: string;
}

function parseDaemonOptions(argv: string[]): DaemonSubOptions {
  const opts: DaemonSubOptions = { json: false, all: false, now: false, limit: 50, lines: 50 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const take = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      return next;
    };
    switch (arg) {
      case "--json":
        opts.json = true;
        break;
      case "--all":
        opts.all = true;
        break;
      case "--now":
        opts.now = true;
        break;
      case "--max-shards":
        opts.maxShards = Number.parseInt(take(), 10);
        break;
      case "--idle-exit-ms":
        opts.idleExitMs = Number.parseInt(take(), 10);
        break;
      case "--context-retention-ms":
        opts.contextRetentionMs = Number.parseInt(take(), 10);
        break;
      case "--document-retention-ms":
        opts.documentRetentionMs = Number.parseInt(take(), 10);
        break;
      case "--cwd":
        opts.cwd = path.resolve(take());
        break;
      case "--kind":
        opts.kind = take() as DaemonConversationKind;
        break;
      case "--status":
        opts.status = take() as DaemonConversationStatus;
        break;
      case "--limit":
        opts.limit = Number.parseInt(take(), 10);
        break;
      case "--lines":
        opts.lines = Number.parseInt(take(), 10);
        break;
      case "--agent-dir":
        opts.agentDir = path.resolve(take());
        break;
      case "--state-dir":
        opts.stateDir = path.resolve(take());
        break;
      case "--runtime-dir":
        opts.runtimeDir = path.resolve(take());
        break;
      default:
        if (!arg.startsWith("-") && opts.targetId === undefined) {
          opts.targetId = arg;
          break;
        }
        throw new Error(`Unknown daemon option: ${arg}`);
    }
  }
  return opts;
}

export interface DrainHostResult {
  buildHash: string;
  runtimeDir: string;
  windows?: number;
  refused?: string;
  /** The host's build has no drain support, so it would never answer drain_host. */
  unsupported?: true;
  error?: string;
}

type DrainableHost = {
  client: Pick<InteractiveHostClient, "status" | "drainHost" | "close">;
  buildHash: string;
  runtimeDir: string;
};

/** Ask each host to drain; hosts whose status lacks `draining` predate the feature and are skipped. */
export async function drainInteractiveHosts(
  hosts: DrainableHost[],
  options: { now?: boolean },
): Promise<DrainHostResult[]> {
  const results: DrainHostResult[] = [];
  for (const { client, buildHash, runtimeDir } of hosts) {
    try {
      const status = await client.status();
      if (typeof (status as { draining?: unknown }).draining !== "boolean") {
        results.push({ buildHash, runtimeDir, unsupported: true });
        continue;
      }
      const result = await client.drainHost(options.now ? { now: true } : {});
      results.push({ buildHash, runtimeDir, ...result });
    } catch (error) {
      results.push({ buildHash, runtimeDir, error: error instanceof Error ? error.message : String(error) });
    } finally {
      client.close();
    }
  }
  return results;
}

export async function runDaemonCli(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    process.stdout.write(`${daemonUsage()}\n`);
    return sub ? 0 : 2;
  }
  const opts = parseDaemonOptions(rest);
  const pathOpts = {
    ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
    ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
    ...(opts.runtimeDir ? { runtimeDir: opts.runtimeDir } : {}),
  };

  if (sub === "start") {
    const client = await FabricDaemonClient.ensureConnected({
      ...pathOpts,
      ...(opts.maxShards !== undefined ? { maxShards: opts.maxShards } : {}),
      ...(opts.idleExitMs !== undefined ? { idleExitMs: opts.idleExitMs } : {}),
      ...(opts.contextRetentionMs !== undefined ? { contextRetentionMs: opts.contextRetentionMs } : {}),
      ...(opts.documentRetentionMs !== undefined ? { documentRetentionMs: opts.documentRetentionMs } : {}),
    });
    try {
      const status = await client.status();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ running: true, ...status }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `pi-fabric daemon running (pid ${status.pid}, ${status.shards.length}/${status.maxShards} shards, socket ${status.socketPath})\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "drain") {
    const hosts = await InteractiveHostClient.connectOtherBuilds(
      opts.agentDir ? { agentDir: opts.agentDir } : {},
    );
    const results = await drainInteractiveHosts(hosts, opts.now ? { now: true } : {});
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ hosts: results }, null, 2)}\n`);
    } else if (results.length === 0) {
      process.stdout.write("No interactive hosts from other pi-fabric builds are running.\n");
    } else {
      for (const r of results) {
        const label = `build ${r.buildHash.slice(0, 12)} (${r.runtimeDir})`;
        if (r.error) process.stdout.write(`${label}: failed: ${r.error}\n`);
        else if (r.unsupported)
          process.stdout.write(
            `${label}: predates drain support; close its windows or run \`pi-fabric daemon stop\`\n`,
          );
        else if (r.refused) process.stdout.write(`${label}: refused: ${r.refused}\n`);
        else
          process.stdout.write(
            `${label}: draining ${r.windows} window(s)${opts.now ? " now" : " as they go idle"}\n`,
          );
      }
    }
    return results.some((r) => r.error) ? 1 : 0;
  }

  if (sub === "stop") {
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    const uiHostClients = await InteractiveHostClient.connectAllExisting(
      opts.agentDir ? { agentDir: opts.agentDir } : {},
    );
    const wasRunning = Boolean(client || uiHostClients.length > 0);
    if (client) {
      try {
        await client.shutdown();
      } catch {
        // Socket may close as server exits.
      } finally {
        client.close();
      }
    }
    await Promise.allSettled(
      uiHostClients.map(async (uiHostClient) => {
        try {
          await uiHostClient.shutdownHost();
        } catch {
          // Socket may close as server exits.
        } finally {
          uiHostClient.close();
        }
      }),
    );
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ stopped: true, wasRunning, daemonWasRunning: Boolean(client), interactiveHostWasRunning: uiHostClients.length > 0, interactiveHostShardsStopped: uiHostClients.length })}\n`,
      );
    } else if (!wasRunning) {
      process.stdout.write("pi-fabric daemon is not running.\n");
    } else {
      process.stdout.write("pi-fabric daemon stopped.\n");
    }
    return 0;
  }

  if (sub === "status") {
    const paths = resolveDaemonPaths(pathOpts);
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    const uiHostClients = await InteractiveHostClient.connectAllExisting(
      opts.agentDir ? { agentDir: opts.agentDir } : {},
    );
    const uiHostStatuses: InteractiveHostStatusSnapshot[] = [];
    for (const uiHostClient of uiHostClients) {
      try {
        uiHostStatuses.push(await uiHostClient.status());
      } catch {
        // Ignore transient status failure.
      } finally {
        uiHostClient.close();
      }
    }
    const uiHostStatus = uiHostStatuses[0];
    const formatUiHostLines = (): string[] => {
      if (uiHostStatuses.length === 0) return [];
      const totalActive = uiHostStatuses.reduce((sum, s) => sum + s.activeWindows, 0);
      const totalDetached = uiHostStatuses.reduce((sum, s) => sum + s.detachedWindows, 0);
      const totalRss = uiHostStatuses.reduce((sum, s) => sum + s.rssBytes, 0);
      const totalHeap = uiHostStatuses.reduce((sum, s) => sum + s.heapUsedBytes, 0);
      if (uiHostStatuses.length === 1 && uiHostStatus) {
        return [
          `pi-fabric interactive UI host`,
          `  PID:            ${uiHostStatus.pid}`,
          `  Uptime:         ${formatDuration(uiHostStatus.uptimeMs)}`,
          `  Socket:         ${uiHostStatus.socketPath}`,
          `  Windows:        ${uiHostStatus.activeWindows} attached / ${uiHostStatus.detachedWindows} detached`,
          `  RSS:            ${formatBytes(uiHostStatus.rssBytes)} (heap ${formatBytes(uiHostStatus.heapUsedBytes)})`,
        ];
      }
      return [
        `pi-fabric interactive UI host (${uiHostStatuses.length} shards)`,
        `  Windows:        ${totalActive} attached / ${totalDetached} detached`,
        `  Total RSS:      ${formatBytes(totalRss)} (heap ${formatBytes(totalHeap)})`,
        ...uiHostStatuses.map(
          (s) =>
            `    ui-shard-${s.shardIndex}: pid=${s.pid} windows=${s.activeWindows}/${s.maxWindows} rss=${formatBytes(s.rssBytes)} heap=${formatBytes(s.heapUsedBytes)}`,
        ),
      ];
    };
    if (!client) {
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({ running: false, socketPath: paths.socketPath, stateDir: paths.stateDir, buildHash: paths.buildHash, ...(uiHostStatus ? { interactiveHost: uiHostStatus, interactiveHosts: uiHostStatuses } : {}) }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(`pi-fabric daemon is not running (socket: ${paths.socketPath})\n`);
        const uiLines = formatUiHostLines();
        if (uiLines.length > 0) process.stdout.write(`${uiLines.join("\n")}\n`);
      }
      return 0;
    }
    try {
      const status = await client.status();
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({ running: true, ...status, ...(uiHostStatus ? { interactiveHost: uiHostStatus, interactiveHosts: uiHostStatuses } : {}) }, null, 2)}\n`,
        );
        return 0;
      }
      const lines = [
        `pi-fabric daemon`,
        `  PID:            ${status.pid}`,
        `  Uptime:         ${formatDuration(status.uptimeMs)}`,
        `  Build Hash:     ${status.buildHash}`,
        `  Socket:         ${status.socketPath}`,
        `  State Dir:      ${status.stateDir}`,
        `  Clients:        ${status.connectedClients}`,
        `  Conversations:  ${status.activeConversations} active / ${status.totalConversations} total`,
        `  Total RSS:      ${formatBytes(status.totalRssBytes)}`,
        `  Shards:         ${status.shards.length} open / ${status.maxShards} max`,
      ];
      for (const shard of status.shards) {
        lines.push(
          `    shard-${shard.shardId}: pid=${shard.pid}${shard.inProcess ? " (in-process)" : ""} rss=${formatBytes(shard.rssBytes)} heap=${formatBytes(shard.heapUsedBytes)} convs=${shard.activeConversations}/${shard.totalConversations}`,
        );
      }
      const uiLines = formatUiHostLines();
      if (uiLines.length > 0) {
        lines.push(``, ...uiLines);
      }
      process.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "ls") {
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      if (opts.json) {
        process.stdout.write("[]\n");
      } else {
        process.stdout.write("pi-fabric daemon is not running.\n");
      }
      return 0;
    }
    try {
      const { conversations: items } = await client.listConversations({
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.kind ? { kind: opts.kind } : {}),
        ...(opts.status ? { status: opts.status } : {}),
        limit: opts.limit,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
        return 0;
      }
      if (items.length === 0) {
        process.stdout.write("No conversations found.\n");
        return 0;
      }
      const header = `${"ID".padEnd(14)} ${"KIND".padEnd(8)} ${"STATUS".padEnd(9)} ${"SHARD".padEnd(6)} ${"MODEL".padEnd(28)} ${"NAME".padEnd(20)} CWD`;
      process.stdout.write(`${header}\n${"-".repeat(header.length + 12)}\n`);
      for (const item of items) {
        process.stdout.write(
          `${item.id.slice(0, 12).padEnd(14)} ${item.kind.padEnd(8)} ${item.status.padEnd(9)} ${String(item.shardId).padEnd(6)} ${(item.model ?? "-").slice(0, 26).padEnd(28)} ${item.name.slice(0, 18).padEnd(20)} ${item.cwd}\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "logs") {
    const paths = resolveDaemonPaths(pathOpts);
    if (!fs.existsSync(paths.logPath)) {
      process.stdout.write(`No daemon log at ${paths.logPath}\n`);
      return 0;
    }
    const content = fs.readFileSync(paths.logPath, "utf8");
    const lines = content.split(/\r?\n/);
    const tail = lines.slice(-Math.max(1, opts.lines)).join("\n");
    process.stdout.write(`${tail}\n`);
    return 0;
  }

  if (sub === "abort") {
    const abortAll = opts.all || opts.targetId === "all";
    if (!abortAll && !opts.targetId) {
      process.stderr.write("Usage: pi-fabric daemon abort <conversation-id|--all>\n");
      return 2;
    }
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ aborted: [], running: false })}\n`);
      } else {
        process.stdout.write("pi-fabric daemon is not running.\n");
      }
      return 0;
    }
    try {
      const aborted: string[] = [];
      if (abortAll) {
        const { conversations } = await client.listConversations({ limit: 500 });
        const active = conversations.filter((c) => c.status === "running" || c.status === "sleeping");
        for (const c of active) {
          await client.abort(c.id).catch(() => undefined);
          aborted.push(c.id);
        }
      } else {
        await client.abort(opts.targetId!);
        aborted.push(opts.targetId!);
      }
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ aborted })}\n`);
      } else if (aborted.length === 0) {
        process.stdout.write("No active daemon conversations to abort.\n");
      } else {
        process.stdout.write(`Abort requested for ${aborted.length} conversation(s): ${aborted.map((id) => id.slice(0, 12)).join(", ")}\n`);
      }
      return 0;
    } finally {
      client.close();
    }
  }

  process.stderr.write(`pi-fabric daemon: unknown subcommand ${JSON.stringify(sub)}\n${daemonUsage()}\n`);
  return 2;
}
