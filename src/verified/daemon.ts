import { bit } from "./machine.js";
import {
  daemonApprovalStep as approvalMachine,
  daemonAuthGate as authMachine,
  daemonEligibility as eligibilityMachine,
  daemonExtensionBridge as extensionBridgeMachine,
  daemonIdleStep as idleMachine,
  daemonShardRouting as shardRoutingMachine,
  daemonUiPromptStep as uiPromptMachine,
} from "./generated/daemon.js";

export const VERIFIED_DAEMON_MODES = ["auto", "always", "off"] as const;
export const VERIFIED_DAEMON_ENV_OVERRIDES = ["none", "auto", "always", "off"] as const;
export const VERIFIED_EXTENSION_BRIDGE_DISPOSITIONS = [
  "NativeDurable",
  "BridgeProviderOnly",
  "BridgeScoped",
  "SkipUiOnly",
  "RequireIsolatedWorker",
] as const;
export const VERIFIED_APPROVAL_PHASES = ["None", "Pending", "Approved", "Denied", "Expired"] as const;
export const VERIFIED_APPROVAL_EVENTS = ["Request", "Approve", "Deny", "Expire"] as const;
export const VERIFIED_APPROVAL_ACTIONS = ["Noop", "Park", "Allow", "Block"] as const;
export const VERIFIED_IDLE_PHASES = ["Running", "IdleArmed", "Closing"] as const;
export const VERIFIED_IDLE_EVENTS = ["ClientConnect", "ClientDisconnect", "RunStart", "RunEnd", "Tick", "Shutdown"] as const;
export const VERIFIED_UI_PROMPT_PHASES = ["None", "Pending", "Resolved", "Cancelled"] as const;
export const VERIFIED_UI_PROMPT_EVENTS = ["Request", "Answer", "Cancel", "ClientDisconnect", "Timeout"] as const;
export const VERIFIED_UI_PROMPT_ACTIONS = ["Noop", "Dispatch", "Complete", "Abort"] as const;

export type VerifiedDaemonMode = (typeof VERIFIED_DAEMON_MODES)[number];
export type VerifiedDaemonEnvOverride = (typeof VERIFIED_DAEMON_ENV_OVERRIDES)[number];
export type VerifiedExtensionBridgeDisposition = (typeof VERIFIED_EXTENSION_BRIDGE_DISPOSITIONS)[number];
export type VerifiedApprovalPhase = (typeof VERIFIED_APPROVAL_PHASES)[number];
export type VerifiedApprovalAction = (typeof VERIFIED_APPROVAL_ACTIONS)[number];
export type VerifiedIdlePhase = (typeof VERIFIED_IDLE_PHASES)[number];
export type VerifiedUiPromptPhase = (typeof VERIFIED_UI_PROMPT_PHASES)[number];
export type VerifiedUiPromptAction = (typeof VERIFIED_UI_PROMPT_ACTIONS)[number];

const indexOf = <T extends string>(values: readonly T[], value: T, label: string): number => {
  const idx = values.indexOf(value);
  if (idx < 0) throw new Error(`Invalid verified ${label}: ${value}`);
  return idx;
};

const nameOf = <T extends string>(values: readonly T[], idx: number | undefined, label: string): T => {
  const value = idx === undefined ? undefined : values[idx];
  if (value === undefined) throw new Error(`Invalid verified ${label} index: ${idx}`);
  return value;
};

const safeNat = (value: number, label: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Verified daemon ${label} must be a non-negative safe integer`);
  }
  return value;
};

const flag = (value: number | undefined, label: string): boolean => {
  if (value !== 0 && value !== 1) throw new Error(`Invalid verified daemon ${label} flag`);
  return value === 1;
};

export interface VerifiedDaemonEligibilityInput {
  configuredMode: VerifiedDaemonMode;
  envOverride: VerifiedDaemonEnvOverride;
  runnerIsDurable: boolean;
  transportEligible: boolean;
  hasLaunchWrapper: boolean;
  hasCustomWorkerPath: boolean;
  hasExternalRunner: boolean;
  durableWorkerRecovery: boolean;
  durableWorkerSession: boolean;
  hasChildSkills: boolean;
  hasSessionPins: boolean;
  extensionsEnabled: boolean;
  hasThirdPartyExtensions: boolean;
  autoStart: boolean;
  liveOwnerPresent: boolean;
}

export interface VerifiedDaemonEligibilityDecision {
  effectiveMode: VerifiedDaemonMode;
  useSharedDaemon: boolean;
}

/** Authoritative compiled Tier-1 vs Tier-2 shared daemon eligibility decision. */
export function decideSharedDaemonEligibility(
  input: VerifiedDaemonEligibilityInput,
): VerifiedDaemonEligibilityDecision {
  const out = eligibilityMachine.step({}, eligibilityMachine.init({}), {
    configuredMode: indexOf(VERIFIED_DAEMON_MODES, input.configuredMode, "daemon mode"),
    envOverride: indexOf(VERIFIED_DAEMON_ENV_OVERRIDES, input.envOverride, "daemon env override"),
    runnerIsDurable: bit(input.runnerIsDurable),
    transportEligible: bit(input.transportEligible),
    hasLaunchWrapper: bit(input.hasLaunchWrapper),
    hasCustomWorkerPath: bit(input.hasCustomWorkerPath),
    hasExternalRunner: bit(input.hasExternalRunner),
    durableWorkerRecovery: bit(input.durableWorkerRecovery),
    durableWorkerSession: bit(input.durableWorkerSession),
    hasChildSkills: bit(input.hasChildSkills),
    hasSessionPins: bit(input.hasSessionPins),
    extensionsEnabled: bit(input.extensionsEnabled),
    hasThirdPartyExtensions: bit(input.hasThirdPartyExtensions),
    autoStart: bit(input.autoStart),
    liveOwnerPresent: bit(input.liveOwnerPresent),
  }).scalars;
  return {
    effectiveMode: nameOf(VERIFIED_DAEMON_MODES, out["out.effectiveMode"], "daemon mode"),
    useSharedDaemon: flag(out["out.useSharedDaemon"], "useSharedDaemon"),
  };
}

export interface VerifiedExtensionBridgeInput {
  isFabric: boolean;
  hasDurableExport: boolean;
  loadFailed: boolean;
  bridgeEnabled: boolean;
  isInteractive: boolean;
  registersProvider: boolean;
  hasRuntimeHooks: boolean;
  hasCustomTools: boolean;
  hasCustomTuiRenderer: boolean;
}

export interface VerifiedExtensionBridgeDecision {
  disposition: VerifiedExtensionBridgeDisposition;
  requiresFallback: boolean;
}

/** Authoritative compiled per-extension bridge disposition decision. */
export function decideDaemonExtensionBridge(
  input: VerifiedExtensionBridgeInput,
): VerifiedExtensionBridgeDecision {
  const out = extensionBridgeMachine.step({}, extensionBridgeMachine.init({}), {
    isFabric: bit(input.isFabric),
    hasDurableExport: bit(input.hasDurableExport),
    loadFailed: bit(input.loadFailed),
    bridgeEnabled: bit(input.bridgeEnabled),
    isInteractive: bit(input.isInteractive),
    registersProvider: bit(input.registersProvider),
    hasRuntimeHooks: bit(input.hasRuntimeHooks),
    hasCustomTools: bit(input.hasCustomTools),
    hasCustomTuiRenderer: bit(input.hasCustomTuiRenderer),
  }).scalars;
  return {
    disposition: nameOf(
      VERIFIED_EXTENSION_BRIDGE_DISPOSITIONS,
      out["out.disposition"],
      "extension bridge disposition",
    ),
    requiresFallback: flag(out["out.requiresFallback"], "requiresFallback"),
  };
}

export interface VerifiedShardRouteInput {
  maxShards: number;
  openShards: number;
  softLimit: number;
  requestedShard?: number | undefined;
  leastLoadedShard: number;
  leastLoadedCount: number;
}

export interface VerifiedShardRouteDecision {
  valid: boolean;
  selectedShard: number;
  openNewShard: boolean;
}

/** Authoritative compiled shard selection and maxShards bounds decision. */
export function decideDaemonShardRoute(input: VerifiedShardRouteInput): VerifiedShardRouteDecision {
  const hasRequest = input.requestedShard !== undefined;
  const requestedValid = hasRequest && Number.isSafeInteger(input.requestedShard) && input.requestedShard! >= 0;
  // Invalid negative/NaN explicit requests fail closed as out-of-range (>= maxShards).
  const encodedRequested = !hasRequest ? 0 : requestedValid ? input.requestedShard! : Math.max(1, input.maxShards);
  const out = shardRoutingMachine.step({}, shardRoutingMachine.init({}), {
    maxShards: Number.isSafeInteger(input.maxShards) && input.maxShards >= 0 ? input.maxShards : 0,
    openShards: Number.isSafeInteger(input.openShards) && input.openShards >= 0 ? input.openShards : 0,
    softLimit: Number.isSafeInteger(input.softLimit) && input.softLimit >= 0 ? input.softLimit : 0,
    requestedValid: bit(hasRequest),
    requestedShard: encodedRequested,
    leastLoadedShard: Number.isSafeInteger(input.leastLoadedShard) && input.leastLoadedShard >= 0 ? input.leastLoadedShard : 0,
    leastLoadedCount: Number.isSafeInteger(input.leastLoadedCount) && input.leastLoadedCount >= 0 ? input.leastLoadedCount : 0,
  }).scalars;
  return {
    valid: flag(out["out.valid"], "shard valid"),
    selectedShard: out["out.selectedShard"]!,
    openNewShard: flag(out["out.openNewShard"], "openNewShard"),
  };
}

export interface VerifiedDaemonAuthInput {
  authenticated: boolean;
  isHello: boolean;
  protocolMatches: boolean;
  tokenMatches: boolean;
  closing: boolean;
}

export interface VerifiedDaemonAuthDecision {
  allowed: boolean;
  nextAuthenticated: boolean;
  closeConnection: boolean;
}

/** Authoritative compiled IPC handshake & auth gate decision. */
export function decideDaemonAuth(input: VerifiedDaemonAuthInput): VerifiedDaemonAuthDecision {
  const out = authMachine.step({}, authMachine.init({}), {
    authenticated: bit(input.authenticated),
    isHello: bit(input.isHello),
    protocolMatches: bit(input.protocolMatches),
    tokenMatches: bit(input.tokenMatches),
    closing: bit(input.closing),
  }).scalars;
  return {
    allowed: flag(out["out.allowed"], "allowed"),
    nextAuthenticated: flag(out["out.nextAuthenticated"], "nextAuthenticated"),
    closeConnection: flag(out["out.closeConnection"], "closeConnection"),
  };
}

export type VerifiedApprovalEvent =
  | { type: "Request"; writeDenied: boolean; requiresApproval: boolean; isNested: boolean }
  | { type: "Approve" | "Deny" | "Expire" };

export interface VerifiedApprovalOutcome {
  phase: VerifiedApprovalPhase;
  action: VerifiedApprovalAction;
}

/** Authoritative compiled durable tool approval statechart step. */
export function stepDaemonApproval(
  phase: VerifiedApprovalPhase,
  event: VerifiedApprovalEvent,
): VerifiedApprovalOutcome {
  const state = {
    scalars: {
      phase: indexOf(VERIFIED_APPROVAL_PHASES, phase, "approval phase"),
      action: 0,
    },
    maps: {},
  };
  const next = approvalMachine.step({}, state, {
    event: indexOf(VERIFIED_APPROVAL_EVENTS, event.type, "approval event"),
    writeDenied: bit(event.type === "Request" && event.writeDenied),
    requiresApproval: bit(event.type === "Request" && event.requiresApproval),
    isNested: bit(event.type === "Request" && event.isNested),
  }).scalars;
  return {
    phase: nameOf(VERIFIED_APPROVAL_PHASES, next.phase, "approval phase"),
    action: nameOf(VERIFIED_APPROVAL_ACTIONS, next.action, "approval action"),
  };
}

export interface VerifiedIdleState {
  phase: VerifiedIdlePhase;
  clients: number;
  activeRuns: number;
  idleSince: number;
}

export type VerifiedIdleEvent =
  | { type: "ClientConnect" | "ClientDisconnect" | "RunStart" | "RunEnd" | "Shutdown" }
  | { type: "Tick"; now: number };

export interface VerifiedIdleOutcome {
  next: VerifiedIdleState;
  shouldClose: boolean;
}

/** Authoritative compiled coordinator idle-exit lifecycle statechart step. */
export function stepDaemonIdle(
  idleExitMs: number,
  state: VerifiedIdleState,
  event: VerifiedIdleEvent,
): VerifiedIdleOutcome {
  const params = { idleExitMs: safeNat(idleExitMs, "idleExitMs") };
  const encoded = {
    scalars: {
      phase: indexOf(VERIFIED_IDLE_PHASES, state.phase, "idle phase"),
      clients: safeNat(state.clients, "clients"),
      activeRuns: safeNat(state.activeRuns, "activeRuns"),
      idleSince: safeNat(state.idleSince, "idleSince"),
      shouldClose: 0,
    },
    maps: {},
  };
  const out = idleMachine.step(params, encoded, {
    event: indexOf(VERIFIED_IDLE_EVENTS, event.type, "idle event"),
    now: event.type === "Tick" ? safeNat(event.now, "now") : 0,
  }).scalars;
  return {
    next: {
      phase: nameOf(VERIFIED_IDLE_PHASES, out.phase, "idle phase"),
      clients: out.clients!,
      activeRuns: out.activeRuns!,
      idleSince: out.idleSince!,
    },
    shouldClose: flag(out.shouldClose, "shouldClose"),
  };
}

export type VerifiedUiPromptEvent =
  | { type: "Request"; hasInteractiveClient: boolean }
  | { type: "Answer"; clientMatches: boolean }
  | { type: "ClientDisconnect"; clientMatches: boolean }
  | { type: "Cancel" | "Timeout" };

export interface VerifiedUiPromptOutcome {
  phase: VerifiedUiPromptPhase;
  action: VerifiedUiPromptAction;
}

/** Authoritative compiled daemon <-> interactive TUI UI prompt lifecycle statechart step. */
export function stepDaemonUiPrompt(
  phase: VerifiedUiPromptPhase,
  event: VerifiedUiPromptEvent,
): VerifiedUiPromptOutcome {
  const state = {
    scalars: {
      phase: indexOf(VERIFIED_UI_PROMPT_PHASES, phase, "ui prompt phase"),
      action: 0,
    },
    maps: {},
  };
  const next = uiPromptMachine.step({}, state, {
    event: indexOf(VERIFIED_UI_PROMPT_EVENTS, event.type, "ui prompt event"),
    hasInteractiveClient: bit(event.type === "Request" && event.hasInteractiveClient),
    clientMatches: bit((event.type === "Answer" || event.type === "ClientDisconnect") && event.clientMatches),
  }).scalars;
  return {
    phase: nameOf(VERIFIED_UI_PROMPT_PHASES, next.phase, "ui prompt phase"),
    action: nameOf(VERIFIED_UI_PROMPT_ACTIONS, next.action, "ui prompt action"),
  };
}
