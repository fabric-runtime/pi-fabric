# Shared sharded `pi-durable` daemon & `pi-fabric` CLI

`pi-fabric` includes a user-scoped, sharded `pi-durable` daemon that shares one
runtime across every `pi` process (with `pi-fabric` installed) and powers the
standalone `pi-fabric` interactive TUI and headless CLI.

## Why a shared daemon?

Running one isolated Pi SDK worker process per agent does not scale to hundreds
or thousands of agents on a single machine: each isolated worker imports
`@earendil-works/pi-coding-agent` and opens its own JSONL store, costing
~200–300 MiB RSS and 2–3 OS processes per agent.

The shared daemon collapses that overhead into a small, bounded pool of Node 24
processes (Shard 0 in-process in the coordinator, plus up to `maxShards - 1`
forked shard workers on demand):

- **One SQLite WAL `Harness` per shard** (`openNodeSqliteStorage`) with built-in
  group commit and configurable idle context/document eviction
  (`contextRetentionMs`, `documentRetentionMs`).
- **One shared `ModelRuntime` per shard** (credentials, model catalog, HTTP
  connection pool).
- **One shared QuickJS WASM module per shard** via `pi-fabric/durable-extension`
  (`fabric_exec`), granting per-conversation `pi.*`, `mesh.*`, `state.*`, and
  `agents.*` providers.
- **Native coding tools** (`read`, `write`, `edit`, `bash`, `grep`, `find`,
  `ls`) with per-conversation `cwd`, write confinement (`writePolicy`),
  exact-model pinning (`modelMatch: "exact"`), and durable `defineSignal` tool
  approval gates (`approvalMode: "ask"`).
- **Coordinator SQLite index (`index.sqlite`)** mapping external conversation
  IDs, prefixes, cwd recency, parent/root lineage, and status across all shards.

## Two-tier routing from `pi` (`AgentManager` & `ActorManager`)

Existing `pi` sessions with `pi-fabric` installed require no workflow changes:

1. **Tier 1 (Shared Daemon — default for eligible `pi-durable` runs)**:
   `AgentManager` and `ActorManager` route eligible `pi-durable` runs and
   persistent actors through `createSharedDaemonHostedRunner` over the local
   Unix socket / Windows named pipe. Persistent actors reuse one durable
   conversation (`actor:<actorId>`) across activations instead of spawning a new
   worker process per turn.
2. **Tier 2 (Isolated Pi Worker — automatic fallback)**:
   Runs automatically fall back to the isolated `dist/durable/worker.js` process
   when:
   - `agents.sharedDaemon.mode` is `"off"` (or `PI_FABRIC_SHARED_DAEMON=0`)
   - Third-party Pi `ExtensionAPI` extensions are enabled (non-Fabric entries in
     `~/.pi/agent/settings.json` or `.pi/extensions`)
   - `agents.launchWrapper`, `agents.durableWorkerRecovery`,
     `agents.durableWorkerSession`, or a custom test `workerPath` is configured
   - A different runner (`pi`, `claude`, `veda`) or a custom external hosted
     runner is selected.

### Configuration (`~/.pi/agent/fabric.json` or `.pi/fabric.json`)

```json
{
  "agents": {
    "maxConcurrent": 2000,
    "sharedDaemon": {
      "mode": "auto",
      "autoStart": true,
      "maxShards": 8,
      "idleExitMs": 120000,
      "contextRetentionMs": 60000,
      "documentRetentionMs": 60000
    }
  }
}
```

| Field | Default | Description |
| --- | --- | --- |
| `mode` | `"auto"` | `"auto"` (use daemon when eligible), `"always"` (force shared daemon for `pi-durable`), `"off"` (always use isolated worker). Overridable via `PI_FABRIC_SHARED_DAEMON=auto\|always\|off\|1\|0`. |
| `autoStart` | `true` | Automatically start the daemon on first use if not already running. |
| `maxShards` | `8` | Maximum shard count (1–32). Shard 0 runs in the coordinator; shards `1..maxShards-1` fork lazily as load grows. |
| `idleExitMs` | `120000` | Shut down cleanly after being idle with zero connected clients and zero active runs (`0` disables idle exit). |
| `contextRetentionMs` | `60000` | Evict idle conversation contexts from RAM while keeping full history in SQLite WAL. |
| `documentRetentionMs` | `60000` | Evict idle conversation documents from RAM. |

## Standalone `pi-fabric` CLI & TUI

The `pi-fabric` binary is a thin client over the shared daemon socket — it does
not import `@earendil-works/pi-coding-agent` on the fast path, so it boots in
milliseconds and feels like `pi` + `pi-fabric`:

```sh
# Interactive durable TUI (connects to / auto-starts the shared daemon)
pi-fabric
pi-fabric -c                          # continue latest conversation in cwd
pi-fabric -r                          # interactive conversation picker
pi-fabric attach <conversation-id>    # attach to any running session/agent/actor

# Headless modes (zero pi-coding-agent import)
pi-fabric -p "Summarize src/daemon"   # print streaming answer
pi-fabric --mode json -p "Inspect"    # NDJSON Chord watch + settlement stream
pi-fabric --mode rpc                  # Pi-compatible JSON-RPC loop over stdio

# Daemon administration
pi-fabric daemon start
pi-fabric daemon status [--json]
pi-fabric daemon ls [--cwd ...] [--kind session|agent|actor] [--json]
pi-fabric daemon logs [--lines 100]
pi-fabric daemon stop

# Legacy full Pi InteractiveMode escape hatch (third-party Pi ExtensionAPI extensions)
pi-fabric --compat-pi
```

### TUI shortcuts & commands

- **Shortcuts**: `Enter` send/steer, `Alt+Enter` queue follow-up, `Esc` abort,
  `Ctrl+C` clear input or detach (leaving active turns running in the daemon),
  `Ctrl+L` model picker, `Ctrl+O` expand/collapse tool outputs, `Ctrl+T` toggle
  thinking blocks, `Shift+Tab` cycle thinking level.
- **Inline tools**: `!command` runs shell commands via the daemon; `@file`
  attaches files or images with autocomplete.
- **Slash commands**: `/new`, `/resume`, `/agents` (jump to any of 2,000 live
  daemon agents/actors), `/fork`, `/tree`, `/compact`, `/model`, `/thinking`,
  `/name`, `/more` (load older history), `/daemon` (live shard & RSS stats),
  `/clear`, `/help`, `/quit`.

## Isolation & durability

- **Build-hashed socket & state isolation**: Runtime sockets live under a
  user-private `0700` temp directory (`pf-<uid>-<agentHash>-<buildTag>/d.sock`
  on POSIX to stay well under macOS's 104-byte `sun_path` limit; named pipes on
  Windows). Persistent SQLite databases live under
  `<agentDir>/fabric-daemon/<buildHash>/` (`index.sqlite` + `shard-N.sqlite`).
- **Authentication**: Clients authenticate with a per-daemon random token stored
  in `0600` `owner.json` beside a heartbeat timestamp.
- **Crash recovery**: Every conversation transcript, metadata document, and
  parked approval signal lives in SQLite WAL. Restarting the daemon rehydrates
  `index.sqlite` and all shard mappings automatically.

## 2,000-agent scale benchmark

Run the offline multi-shard scale benchmark:

```sh
node --expose-gc scripts/benchmark-shared-daemon.mjs --agents 2000 --shards 8 --concurrency 64
```

Measured on an 8 vCPU Linux x64 host (Node v24.22.3, 2,000 durable
conversations across 8 SQLite WAL shards, 64-way concurrency, 1.5 s idle
eviction window):

| Metric | Measured Result |
| --- | --- |
| Cold daemon + shard boot | **31.8 ms** |
| Create 2,000 durable conversations | **1.91 s** (1,048.6 convs/s, p50 51.0 ms, p95 111.6 ms) |
| Complete 2,000 durable turns (1 per agent) | **7.55 s** (264.9 turns/s, p50 55.0 ms) |
| Peak total RSS (all 2,000 agents) | **346 MiB** (**128.4 KiB / agent**, baseline 95.1 MiB) |
| JS heap used at peak → after 1.5 s eviction | **120.8 MiB → 52.0 MiB** |
| SQLite WAL disk footprint (8 shards + index) | **60.6 MiB** (**31.0 KiB / agent**) |

Compared to 2,000 separate Pi SDK worker processes (~213 MiB RSS each, ~426 GiB
total), the shared sharded daemon cuts memory overhead by **>1,200×** while
keeping every conversation durably persisted across crashes and restarts.
