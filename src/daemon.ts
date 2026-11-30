/**
 * Public `pi-fabric/daemon` entrypoint for embedding hosts and custom runners.
 *
 * Allows an application that embeds Pi + pi-fabric to:
 * - Embed an in-process or multi-shard `FabricDaemonServer` with custom
 *   `models`, `extensions` (e.g. anchor-aware `read`), `providers`, or `storageFactory`
 * - Connect to or manage the shared user daemon via `FabricDaemonClient`
 * - Replace or wrap the built-in shared daemon runner process-wide via
 *   `setSharedDaemonRunnerFactory(...)` (or per-runner via `pi-fabric/runners`)
 * - Reuse the verified eligibility, policy, coding tool, and path helpers
 *
 * Never reachable from the extension startup graph.
 */
export { FabricDaemonServer, type DaemonServerOptions } from "./daemon/server.js";
export {
  FabricDaemonClient,
  readLiveDaemonOwner,
  type DaemonClientOptions,
  type DaemonClientWatchHandlers,
  type DaemonSettlementEvent,
} from "./daemon/client.js";
export {
  DaemonShard,
  type DaemonShardCoordinatorBridge,
  type DaemonShardOptions,
  type DaemonWatchCallbacks,
} from "./daemon/shard.js";
export { DaemonIndexDb } from "./daemon/index-db.js";
export {
  createSharedDaemonHostedRunner,
  type SharedDaemonHostedRunner,
  type SharedDaemonRunnerOptions,
} from "./daemon/hosted-runner.js";
export {
  getSharedDaemonRunnerFactory,
  setSharedDaemonRunnerFactory,
  type SharedDaemonRunnerFactory,
} from "./daemon/runner-factory.js";
export {
  effectiveSharedDaemonMode,
  hasThirdPartyPiExtensions,
  shouldUseSharedDaemon,
  type FabricSharedDaemonMode,
  type SharedDaemonEligibilityInput,
} from "./daemon/eligibility.js";
export {
  createDaemonPolicyExtension,
  DaemonApprovalSignal,
  FabricMetaDoc,
  readFabricMeta,
  toFabricMetaJson,
  type DaemonApprovalValue,
  type DaemonConversationMeta,
  type PolicyExtensionCallbacks,
} from "./daemon/policy-extension.js";
export {
  createDaemonCodingExtensions,
  createDaemonFindTool,
  createDaemonGrepTool,
  createDaemonLsTool,
  DAEMON_CODING_TOOL_NAMES,
} from "./daemon/tools.js";
export {
  computeDaemonBuildHash,
  DAEMON_ENV_RUNTIME_DIR,
  DAEMON_ENV_SHARED,
  DAEMON_ENV_STATE_DIR,
  DAEMON_OWNER_FORMAT,
  DAEMON_PROTOCOL_VERSION,
  DEFAULT_DAEMON_CONTEXT_RETENTION_MS,
  DEFAULT_DAEMON_DOCUMENT_RETENTION_MS,
  DEFAULT_DAEMON_IDLE_EXIT_MS,
  DEFAULT_DAEMON_MAX_SHARDS,
  DEFAULT_DAEMON_SHARD_SOFT_LIMIT,
  encodeWireMessage,
  NdjsonDecoder,
  resolveDaemonEntry,
  resolveDaemonPaths,
  type DaemonAnswerApprovalParams,
  type DaemonBashExecParams,
  type DaemonConfigureParams,
  type DaemonConversationKind,
  type DaemonConversationStatus,
  type DaemonConversationSummary,
  type DaemonCreateConversationParams,
  type DaemonEntriesParams,
  type DaemonListConversationsParams,
  type DaemonModelSummary,
  type DaemonOwnerRecord,
  type DaemonPaths,
  type DaemonPendingApproval,
  type DaemonRpcEvent,
  type DaemonRpcRequest,
  type DaemonRpcResponse,
  type DaemonShardStatus,
  type DaemonStatusSnapshot,
  type DaemonSubmitParams,
  type DaemonWatchParams,
  type DaemonWireMessage,
} from "./daemon/protocol.js";
