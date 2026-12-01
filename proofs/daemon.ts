// Shared sharded pi-durable daemon policy kernels:
//   - daemonEligibility: Tier-1 shared daemon vs Tier-2 isolated worker routing
//   - daemonExtensionBridge: per-extension native/provider/scoped/skip/fallback classification
//   - daemonShardRouting: sharded Harness selection and maxShards bounds
//   - daemonAuthGate: local IPC handshake, protocol version, and token enforcement
//   - daemonApprovalStep: durable per-tool-call approval statechart
//   - daemonIdleStep: coordinator idle-exit and client/run lifecycle statechart
//   - daemonUiPromptStep: daemon <-> interactive TUI UI prompt lifecycle statechart
//
// Each law restates its requirement apart from the rule body. Broken variants
// must be refuted with a concrete counterexample (stuck: 'sat').
import { all, bool, chart, fun, nat, no, oneOf, when, yes } from "gdp-wired";
import type { Kernel } from "./kernel.js";

export const DAEMON_MODES = ["auto", "always", "off"] as const;
export const DAEMON_ENV_OVERRIDES = ["none", "auto", "always", "off"] as const;
export const EXTENSION_BRIDGE_DISPOSITIONS = [
  "NativeDurable",
  "BridgeProviderOnly",
  "BridgeScoped",
  "SkipUiOnly",
  "RequireIsolatedWorker",
] as const;
export const APPROVAL_PHASES = ["None", "Pending", "Approved", "Denied", "Expired"] as const;
export const APPROVAL_EVENTS = ["Request", "Approve", "Deny", "Expire"] as const;
export const APPROVAL_ACTIONS = ["Noop", "Park", "Allow", "Block"] as const;
export const IDLE_PHASES = ["Running", "IdleArmed", "Closing"] as const;
export const IDLE_EVENTS = ["ClientConnect", "ClientDisconnect", "RunStart", "RunEnd", "Tick", "Shutdown"] as const;
export const UI_PROMPT_PHASES = ["None", "Pending", "Resolved", "Cancelled"] as const;
export const UI_PROMPT_EVENTS = ["Request", "Answer", "Cancel", "ClientDisconnect", "Timeout"] as const;
export const UI_PROMPT_ACTIONS = ["Noop", "Dispatch", "Complete", "Abort"] as const;

const [MODE_AUTO, MODE_ALWAYS, MODE_OFF] = [0, 1, 2];
const [ENV_NONE, ENV_AUTO, ENV_ALWAYS, ENV_OFF] = [0, 1, 2, 3];
const [EXT_NATIVE, EXT_PROVIDER_ONLY, EXT_BRIDGE_SCOPED, EXT_SKIP_UI, EXT_ISOLATED] = [0, 1, 2, 3, 4];
const [APP_NONE, APP_PENDING, APP_APPROVED, APP_DENIED, APP_EXPIRED] = [0, 1, 2, 3, 4];
const [ACT_NOOP, ACT_PARK, ACT_ALLOW, ACT_BLOCK] = [0, 1, 2, 3];
const [IDLE_RUNNING, IDLE_ARMED, IDLE_CLOSING] = [0, 1, 2];
const [UIP_NONE, UIP_PENDING, UIP_RESOLVED, UIP_CANCELLED] = [0, 1, 2, 3];
const [UIA_NOOP, UIA_DISPATCH, UIA_COMPLETE, UIA_ABORT] = [0, 1, 2, 3];

export type DaemonBug =
  // Eligibility
  | "always bypasses launchWrapper"
  | "external runner ignored"
  | "custom worker hijacked"
  | "off mode ignored"
  | "env override ignored"
  | "non-durable runner admitted"
  | "third-party extension ignored"
  | "legacy recovery flag ignored"
  | "autoStart false without live owner admitted"
  | "auto refuses eligible"
  // Extension bridge classification
  | "bridge ignores loadFailed"
  | "bridge double-loads fabric"
  | "bridge ignores durableExport"
  | "bridge allows interactive custom TUI"
  | "bridge blocks headless UI-only"
  | "bridge ignores bridgeEnabled false"
  | "bridge scopes provider-only per conversation"
  | "bridge drops fallback flag"
  // Shard routing
  | "out-of-range shard accepted"
  | "spawns past maxShards"
  | "ignores softLimit pressure"
  | "ignores explicit shard"
  | "zero maxShards accepted"
  // Auth gate
  | "unauthenticated rpc allowed"
  | "bad token accepted"
  | "protocol mismatch accepted"
  | "closing admits rpc"
  // Approval statechart
  | "writeDenied bypassed"
  | "approve reopens denied"
  | "approve reopens expired"
  | "nested call parks"
  // Idle lifecycle statechart
  | "tick closes while busy"
  | "tick ignores idleExitMs zero"
  | "tick closes before deadline"
  | "connect reopens closing"
  // UI prompt lifecycle statechart
  | "ui prompt parks headless"
  | "ui prompt wrong client answers"
  | "ui prompt disconnect hangs"
  | "ui prompt answer reopens cancelled"
  | "ui prompt timeout ignored";

/* eslint-disable @typescript-eslint/no-explicit-any */

const expectedEffectiveMode = (configuredMode: any, envOverride: any) =>
  when(
    envOverride.is("none"),
    configuredMode,
    when(
      envOverride.is("auto"),
      configuredMode.of("auto"),
      when(envOverride.is("always"), configuredMode.of("always"), configuredMode.of("off")),
    ),
  );

const condEq = (a: any, b: any) => a.implies(b).and(b.implies(a));

export const approvalChart = (bug?: DaemonBug) => {
  const TERMINAL = ["Approved", "Denied", "Expired"] as const;
  const approveFrom =
    bug === "approve reopens denied"
      ? (["Pending", "Denied"] as const)
      : bug === "approve reopens expired"
        ? (["Pending", "Expired"] as const)
        : (["Pending"] as const);

  return chart("daemon approval gate")
    .events(...APPROVAL_EVENTS)
    .inputs({ writeDenied: bool, requiresApproval: bool, isNested: bool })
    .outputs({ action: oneOf(...APPROVAL_ACTIONS).from("Noop") })
    .states(
      {
        None: {},
        Pending: {},
        Approved: { final: true },
        Denied: { final: true },
        Expired: { final: true },
      },
      { field: "phase" },
    )
    .on("Request", {
      from: "None",
      to: "Denied",
      when: ({ writeDenied }) => (bug === "writeDenied bypassed" ? writeDenied.and(writeDenied.not()) : writeDenied),
      set: () => ({ action: "Block" as const }),
    })
    .on("Request", {
      from: "None",
      to: "Pending",
      when: ({ writeDenied, requiresApproval, isNested }) =>
        bug === "writeDenied bypassed"
          ? requiresApproval.and(isNested.not())
          : bug === "nested call parks"
            ? writeDenied.not().and(requiresApproval)
            : all(writeDenied.not(), requiresApproval, isNested.not()),
      set: () => ({ action: "Park" as const }),
    })
    .on("Request", {
      from: "None",
      to: "Approved",
      when: ({ writeDenied, requiresApproval, isNested }) =>
        bug === "writeDenied bypassed"
          ? requiresApproval.not().or(isNested)
          : bug === "nested call parks"
            ? writeDenied.not().and(requiresApproval.not())
            : writeDenied.not().and(requiresApproval.not().or(isNested)),
      set: () => ({ action: "Allow" as const }),
    })
    .on("Approve", {
      from: [...approveFrom],
      to: "Approved",
      set: () => ({ action: "Allow" as const }),
    })
    .on("Deny", {
      from: "Pending",
      to: "Denied",
      set: () => ({ action: "Block" as const }),
    })
    .on("Expire", {
      from: "Pending",
      to: "Expired",
      set: () => ({ action: "Block" as const }),
    })
    .on("Request", { from: ["Pending", ...TERMINAL], set: () => ({ action: "Noop" as const }) });
};

export const idleChart = (bug?: DaemonBug) => {
  const OPEN = ["Running", "IdleArmed"] as const;
  const connectFrom = bug === "connect reopens closing" ? ([...IDLE_PHASES] as const) : OPEN;
  const empty = ({ clients, activeRuns }: any) => clients.eq(0).and(activeRuns.eq(0));

  return chart("daemon idle lifecycle")
    .params({ idleExitMs: nat })
    .events(...IDLE_EVENTS)
    .inputs({ now: nat })
    .context({ clients: 0, activeRuns: 0, idleSince: 0 })
    .outputs({ shouldClose: bool.from(false) })
    .states(
      {
        Running: {},
        IdleArmed: {},
        Closing: { final: true },
      },
      { field: "phase" },
    )
    .on("ClientConnect", {
      from: [...connectFrom],
      to: "Running",
      set: ({ clients }) => ({ clients: clients.plus(1), idleSince: 0, shouldClose: no }),
    })
    .on("ClientDisconnect", {
      from: [...OPEN],
      to: "Running",
      when: ({ clients }) => clients.atLeast(1),
      set: ({ clients }) => ({ clients: clients.minus(1), idleSince: 0, shouldClose: no }),
    })
    .on("RunStart", {
      from: [...OPEN],
      to: "Running",
      set: ({ activeRuns }) => ({ activeRuns: activeRuns.plus(1), idleSince: 0, shouldClose: no }),
    })
    .on("RunEnd", {
      from: [...OPEN],
      to: "Running",
      when: ({ activeRuns }) => activeRuns.atLeast(1),
      set: ({ activeRuns }) => ({ activeRuns: activeRuns.minus(1), idleSince: 0, shouldClose: no }),
    })
    .on("Tick", {
      from: "Running",
      to: "IdleArmed",
      when: (e) =>
        bug === "tick closes while busy"
          ? e.idleExitMs.gt(0)
          : bug === "tick ignores idleExitMs zero"
            ? empty(e)
            : empty(e).and(e.idleExitMs.gt(0)),
      set: ({ now }) => ({ idleSince: now, shouldClose: no }),
    })
    .on("Tick", {
      from: "IdleArmed",
      to: "Closing",
      when: (e) => {
        const deadlineHit =
          bug === "tick closes before deadline"
            ? e.now.atLeast(e.idleSince)
            : e.now.atLeast(e.idleSince.plus(e.idleExitMs));
        const busyOk = bug === "tick closes while busy" ? e.now.atLeast(0) : empty(e);
        const enabledOk = bug === "tick ignores idleExitMs zero" ? e.now.atLeast(0) : e.idleExitMs.gt(0);
        return all(busyOk, enabledOk, deadlineHit);
      },
      set: () => ({ shouldClose: yes }),
    })
    .on("Tick", {
      from: "IdleArmed",
      to: "Running",
      when: (e) => empty(e).not().or(e.idleExitMs.eq(0)),
      set: () => ({ idleSince: 0, shouldClose: no }),
    })
    .on("Shutdown", {
      from: [...OPEN],
      to: "Closing",
      set: () => ({ shouldClose: yes }),
    });
};

export const uiPromptChart = (bug?: DaemonBug) => {
  const answerFrom =
    bug === "ui prompt answer reopens cancelled"
      ? (["Pending", "Cancelled"] as const)
      : (["Pending"] as const);

  return chart("daemon ui prompt gate")
    .events(...UI_PROMPT_EVENTS)
    .inputs({ hasInteractiveClient: bool, clientMatches: bool })
    .outputs({ action: oneOf(...UI_PROMPT_ACTIONS).from("Noop") })
    .states(
      {
        None: {},
        Pending: {},
        Resolved: { final: true },
        Cancelled: { final: true },
      },
      { field: "phase" },
    )
    .on("Request", {
      from: "None",
      to: "Pending",
      when: ({ hasInteractiveClient }) =>
        bug === "ui prompt parks headless"
          ? hasInteractiveClient.or(hasInteractiveClient.not())
          : hasInteractiveClient,
      set: () => ({ action: "Dispatch" as const }),
    })
    .on("Request", {
      from: "None",
      to: "Cancelled",
      when: ({ hasInteractiveClient }) =>
        bug === "ui prompt parks headless"
          ? hasInteractiveClient.and(hasInteractiveClient.not())
          : hasInteractiveClient.not(),
      set: () => ({ action: "Abort" as const }),
    })
    .on("Answer", {
      from: [...answerFrom],
      to: "Resolved",
      when: ({ clientMatches }) =>
        bug === "ui prompt wrong client answers"
          ? clientMatches.or(clientMatches.not())
          : clientMatches,
      set: () => ({ action: "Complete" as const }),
    })
    .on("Cancel", {
      from: "Pending",
      to: "Cancelled",
      set: () => ({ action: "Abort" as const }),
    })
    .on("ClientDisconnect", {
      from: "Pending",
      to: "Cancelled",
      when: ({ clientMatches }) =>
        bug === "ui prompt disconnect hangs"
          ? clientMatches.and(clientMatches.not())
          : clientMatches,
      set: () => ({ action: "Abort" as const }),
    })
    .on("Timeout", {
      from: "Pending",
      to: "Cancelled",
      when: ({ clientMatches }) =>
        bug === "ui prompt timeout ignored"
          ? clientMatches.and(clientMatches.not())
          : clientMatches.or(clientMatches.not()),
      set: () => ({ action: "Abort" as const }),
    })
    .on("Request", {
      from: ["Pending", "Resolved", "Cancelled"],
      set: () => ({ action: "Noop" as const }),
    });
};

export const daemonKernels = (bug?: DaemonBug): Kernel[] => {
  // 1. Tier-1 vs Tier-2 routing eligibility decision.
  const eligibility = fun("shared daemon eligibility")
    .inputs({
      configuredMode: oneOf(...DAEMON_MODES),
      envOverride: oneOf(...DAEMON_ENV_OVERRIDES),
      runnerIsDurable: bool,
      transportEligible: bool,
      hasLaunchWrapper: bool,
      hasCustomWorkerPath: bool,
      hasExternalRunner: bool,
      durableWorkerRecovery: bool,
      durableWorkerSession: bool,
      hasChildSkills: bool,
      hasSessionPins: bool,
      extensionsEnabled: bool,
      hasThirdPartyExtensions: bool,
      autoStart: bool,
      liveOwnerPresent: bool,
    })
    .returns((e) => {
      const effectiveMode =
        bug === "env override ignored"
          ? e.configuredMode
          : when(
              e.envOverride.is("none"),
              e.configuredMode,
              when(
                e.envOverride.is("auto"),
                e.configuredMode.of("auto"),
                when(e.envOverride.is("always"), e.configuredMode.of("always"), e.configuredMode.of("off")),
              ),
            );
      const hardGuards = all(
        bug === "non-durable runner admitted" ? e.transportEligible : e.runnerIsDurable,
        e.transportEligible,
        bug === "always bypasses launchWrapper" ? e.transportEligible : e.hasLaunchWrapper.not(),
        bug === "custom worker hijacked" ? e.transportEligible : e.hasCustomWorkerPath.not(),
        bug === "external runner ignored" ? e.transportEligible : e.hasExternalRunner.not(),
      );
      const autoGuards = all(
        bug === "legacy recovery flag ignored" ? e.transportEligible : e.durableWorkerRecovery.not(),
        e.durableWorkerSession.not(),
        e.hasChildSkills.not(),
        e.hasSessionPins.not(),
        bug === "third-party extension ignored"
          ? e.transportEligible
          : e.extensionsEnabled.and(e.hasThirdPartyExtensions).not(),
        bug === "autoStart false without live owner admitted"
          ? e.transportEligible
          : e.autoStart.or(e.liveOwnerPresent),
      );
      const useSharedDaemon =
        bug === "off mode ignored"
          ? hardGuards.and(effectiveMode.eq(MODE_ALWAYS).or(autoGuards))
          : bug === "auto refuses eligible"
            ? hardGuards.and(effectiveMode.eq(MODE_ALWAYS))
            : hardGuards.and(
                effectiveMode.eq(MODE_ALWAYS).or(effectiveMode.eq(MODE_AUTO).and(autoGuards)),
              );
      return { effectiveMode, useSharedDaemon };
    });

  // 2. Shard selection and bounds enforcement.
  const shardRouting = fun("daemon shard routing")
    .inputs({
      maxShards: nat,
      openShards: nat,
      softLimit: nat,
      requestedValid: bool,
      requestedShard: nat,
      leastLoadedShard: nat,
      leastLoadedCount: nat,
    })
    .returns((e) => {
      const configValid =
        bug === "zero maxShards accepted"
          ? all(e.maxShards.atLeast(0), e.openShards.atMost(e.maxShards), e.leastLoadedShard.atMost(e.openShards))
          : all(
              e.maxShards.gt(0),
              e.openShards.gt(0),
              e.openShards.atMost(e.maxShards),
              e.leastLoadedShard.lt(e.openShards),
            );
      const requestFits =
        bug === "out-of-range shard accepted"
          ? e.requestedValid.or(e.requestedValid.not())
          : e.requestedValid.not().or(e.requestedShard.lt(e.maxShards));
      const valid = configValid.and(requestFits);
      const shouldSpawnNew =
        bug === "spawns past maxShards"
          ? e.softLimit.gt(0).and(e.leastLoadedCount.atLeast(e.softLimit))
          : bug === "ignores softLimit pressure"
            ? e.maxShards.lt(0)
            : all(e.softLimit.gt(0), e.leastLoadedCount.atLeast(e.softLimit), e.openShards.lt(e.maxShards));
      const selectedShard = when(
        valid.not(),
        0,
        when(
          bug === "ignores explicit shard" ? e.maxShards.lt(0) : e.requestedValid,
          e.requestedShard,
          when(shouldSpawnNew, e.openShards, e.leastLoadedShard),
        ),
      );
      const openNewShard = valid.and(
        when(
          bug === "ignores explicit shard" ? e.maxShards.lt(0) : e.requestedValid,
          e.requestedShard.atLeast(e.openShards),
          shouldSpawnNew,
        ),
      );
      return { valid, selectedShard, openNewShard };
    });

  // 3. Handshake & authentication gate.
  const authGate = fun("daemon ipc auth gate")
    .inputs({
      authenticated: bool,
      isHello: bool,
      protocolMatches: bool,
      tokenMatches: bool,
      closing: bool,
    })
    .returns((e) => {
      const helloOk = all(
        bug === "protocol mismatch accepted" ? e.isHello : e.protocolMatches,
        bug === "bad token accepted" ? e.isHello : e.tokenMatches,
      );
      const notClosing = bug === "closing admits rpc" ? e.isHello.or(e.isHello.not()) : e.closing.not();
      const allowed = notClosing.and(
        when(
          e.isHello,
          helloOk,
          bug === "unauthenticated rpc allowed" ? e.isHello.not() : e.authenticated,
        ),
      );
      const nextAuthenticated = notClosing.and(
        when(e.isHello, helloOk, e.authenticated),
      );
      const closeConnection = e.closing.or(e.isHello.and(helloOk.not()));
      return { allowed, nextAuthenticated, closeConnection };
    });

  // 4. Durable tool approval statechart.
  const appChart = approvalChart(bug);
  const appRule = appChart.rule;
  const onApp = (name: (typeof APPROVAL_EVENTS)[number]) => ({ event }: any) => event.is(name);

  // 5. Coordinator idle-exit lifecycle statechart.
  const idleC = idleChart(bug);
  const idleRule = idleC.rule;
  const onIdle = (name: (typeof IDLE_EVENTS)[number]) => ({ event }: any) => event.is(name);

  // 7. Daemon <-> interactive TUI UI prompt lifecycle statechart.
  const uiPromptC = uiPromptChart(bug);
  const uiPromptRule = uiPromptC.rule;
  const onUiPrompt = (name: (typeof UI_PROMPT_EVENTS)[number]) => ({ event }: any) => event.is(name);

  // 6. Per-extension bridge classification (native durable, provider-only shared, scoped bridge, skip UI-only, or isolated fallback).
  const extensionBridge = fun("daemon extension bridge")
    .inputs({
      isFabric: bool,
      hasDurableExport: bool,
      loadFailed: bool,
      bridgeEnabled: bool,
      isInteractive: bool,
      registersProvider: bool,
      hasRuntimeHooks: bool,
      hasCustomTools: bool,
      hasCustomTuiRenderer: bool,
    })
    .returns((e) => {
      const fabricNative = bug === "bridge double-loads fabric" ? e.isFabric.and(e.isFabric.not()) : e.isFabric;
      const failed = bug === "bridge ignores loadFailed" ? e.loadFailed.and(e.loadFailed.not()) : e.loadFailed;
      const durableNative =
        bug === "bridge ignores durableExport" ? e.hasDurableExport.and(e.hasDurableExport.not()) : e.hasDurableExport;
      const interactiveCustomTui =
        bug === "bridge allows interactive custom TUI"
          ? e.isInteractive.and(e.isInteractive.not())
          : e.isInteractive.and(e.hasCustomTuiRenderer);
      const hasLegacyBehavior = e.registersProvider.or(e.hasRuntimeHooks).or(e.hasCustomTools);
      const uiOnly = hasLegacyBehavior.not();
      const canBridge =
        bug === "bridge ignores bridgeEnabled false" ? e.bridgeEnabled.or(e.bridgeEnabled.not()) : e.bridgeEnabled;
      const providerOnly = all(e.registersProvider, e.hasRuntimeHooks.not(), e.hasCustomTools.not());

      const disposition = when(
        fabricNative,
        EXT_NATIVE,
        when(
          failed,
          EXT_ISOLATED,
          when(
            durableNative,
            EXT_NATIVE,
            when(
              interactiveCustomTui,
              EXT_ISOLATED,
              when(
                uiOnly,
                bug === "bridge blocks headless UI-only" ? EXT_ISOLATED : EXT_SKIP_UI,
                when(
                  canBridge.not(),
                  EXT_ISOLATED,
                  when(
                    providerOnly,
                    bug === "bridge scopes provider-only per conversation" ? EXT_BRIDGE_SCOPED : EXT_PROVIDER_ONLY,
                    EXT_BRIDGE_SCOPED,
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      const requiresFallback =
        bug === "bridge drops fallback flag" ? disposition.eq(EXT_ISOLATED).and(disposition.ne(EXT_ISOLATED)) : disposition.eq(EXT_ISOLATED);
      return { disposition, requiresFallback };
    });

  const hardGuardsSpec = (e: any) =>
    all(e.runnerIsDurable, e.transportEligible, e.hasLaunchWrapper.not(), e.hasCustomWorkerPath.not(), e.hasExternalRunner.not());
  const autoGuardsSpec = (e: any) =>
    all(
      e.durableWorkerRecovery.not(),
      e.durableWorkerSession.not(),
      e.hasChildSkills.not(),
      e.hasSessionPins.not(),
      e.extensionsEnabled.and(e.hasThirdPartyExtensions).not(),
      e.autoStart.or(e.liveOwnerPresent),
    );
  const validShardConfigSpec = (e: any) =>
    all(e.maxShards.gt(0), e.openShards.gt(0), e.openShards.atMost(e.maxShards), e.leastLoadedShard.lt(e.openShards));

  return [
    {
      id: "daemonEligibility",
      fun: eligibility,
      decisions: [
        eligibility.law(
          "eligibility_env_precedence: env override determines effectiveMode and absent env preserves configuredMode",
          () => [],
          (o, e) => o.effectiveMode.eq(expectedEffectiveMode(e.configuredMode, e.envOverride)),
        ),
        eligibility.law(
          "eligibility_wrapper_never_bypassed: agents.launchWrapper always refuses shared daemon, even in always mode",
          (e) => e.hasLaunchWrapper,
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_external_runner_dominates: an external registered runner always takes precedence over built-in shared daemon",
          (e) => e.hasExternalRunner,
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_custom_worker_never_hijacked: a custom workerPath always stays on the worker path",
          (e) => e.hasCustomWorkerPath,
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_runner_and_transport_required: shared daemon requires pi-durable runner and an eligible transport",
          () => [],
          (o, e) => o.useSharedDaemon.implies(e.runnerIsDurable.and(e.transportEligible)),
        ),
        eligibility.law(
          "eligibility_off_always_denies: effective mode off always disables shared daemon",
          (e) => expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_OFF),
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_auto_third_party_safe: auto mode falls back when third-party Pi extensions are active",
          (e) => all(expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_AUTO), e.extensionsEnabled, e.hasThirdPartyExtensions),
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_auto_legacy_flags_safe: auto mode falls back when legacy worker-only flags or skills/pins are set",
          (e) =>
            expectedEffectiveMode(e.configuredMode, e.envOverride)
              .eq(MODE_AUTO)
              .and(e.durableWorkerRecovery.or(e.durableWorkerSession, e.hasChildSkills, e.hasSessionPins)),
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_auto_liveness_required: auto mode without autoStart refuses when no live daemon owner exists",
          (e) => all(expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_AUTO), e.autoStart.not(), e.liveOwnerPresent.not()),
          (o) => o.useSharedDaemon.not(),
        ),
        eligibility.law(
          "eligibility_always_complete: always mode admits every pi-durable request meeting hard guards",
          (e) => expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_ALWAYS).and(hardGuardsSpec(e)),
          (o) => o.useSharedDaemon,
        ),
        eligibility.law(
          "eligibility_auto_complete: auto mode admits every eligible request with autoStart or a live daemon",
          (e) => all(expectedEffectiveMode(e.configuredMode, e.envOverride).eq(MODE_AUTO), hardGuardsSpec(e), autoGuardsSpec(e)),
          (o) => o.useSharedDaemon,
        ),
      ],
    },
    {
      id: "daemonShardRouting",
      fun: shardRouting,
      decisions: [
        shardRouting.law(
          "shard_invalid_config_rejected: malformed shard bounds are rejected without opening a shard",
          (e) => validShardConfigSpec(e).not(),
          (o) => o.valid.not().and(o.openNewShard.not()),
        ),
        shardRouting.law(
          "shard_out_of_range_request_rejected: an explicit shard at or above maxShards is rejected",
          (e) => e.requestedValid.and(e.requestedShard.atLeast(e.maxShards)),
          (o) => o.valid.not().and(o.openNewShard.not()),
        ),
        shardRouting.law(
          "shard_valid_bounds_safe: every accepted routing decision picks a shard strictly below maxShards",
          () => [],
          (o, e) => o.valid.implies(o.selectedShard.lt(e.maxShards)),
        ),
        shardRouting.law(
          "shard_explicit_honored: an in-range explicit shard request is honored and flags openNewShard iff not yet open",
          (e) => all(validShardConfigSpec(e), e.requestedValid, e.requestedShard.lt(e.maxShards)),
          (o, e) => all(o.valid, o.selectedShard.eq(e.requestedShard), condEq(o.openNewShard, e.requestedShard.atLeast(e.openShards))),
        ),
        shardRouting.law(
          "shard_spawns_on_pressure: pressure at or above softLimit with room under maxShards opens the next shard",
          (e) => all(validShardConfigSpec(e), e.requestedValid.not(), e.softLimit.gt(0), e.leastLoadedCount.atLeast(e.softLimit), e.openShards.lt(e.maxShards)),
          (o, e) => all(o.valid, o.selectedShard.eq(e.openShards), o.openNewShard),
        ),
        shardRouting.law(
          "shard_reuses_under_limit: below softLimit or at maxShards reuses the least-loaded open shard without spawning",
          (e) =>
            validShardConfigSpec(e).and(
              e.requestedValid.not(),
              e.softLimit.eq(0).or(e.leastLoadedCount.lt(e.softLimit), e.openShards.eq(e.maxShards)),
            ),
          (o, e) => all(o.valid, o.selectedShard.eq(e.leastLoadedShard), o.openNewShard.not()),
        ),
        shardRouting.law(
          "shard_never_exceeds_max: opening a new shard implies openShards is strictly below maxShards",
          () => [],
          (o, e) => o.openNewShard.implies(all(o.valid, e.openShards.lt(e.maxShards), o.selectedShard.lt(e.maxShards))),
        ),
      ],
    },
    {
      id: "daemonAuthGate",
      fun: authGate,
      decisions: [
        authGate.law(
          "auth_closing_refuses_all: a closing daemon refuses every frame and marks the connection for close",
          (e) => e.closing,
          (o) => all(o.allowed.not(), o.nextAuthenticated.not(), o.closeConnection),
        ),
        authGate.law(
          "auth_unauthenticated_requires_hello: unauthenticated non-hello RPCs are always rejected without authenticating",
          (e) => e.authenticated.not().and(e.isHello.not()),
          (o) => o.allowed.not().and(o.nextAuthenticated.not()),
        ),
        authGate.law(
          "auth_hello_valid_complete: an open hello with matching protocol and token is allowed and authenticates the client",
          (e) => all(e.closing.not(), e.isHello, e.protocolMatches, e.tokenMatches),
          (o) => all(o.allowed, o.nextAuthenticated, o.closeConnection.not()),
        ),
        authGate.law(
          "auth_bad_hello_closes: any hello with wrong protocol or wrong token is refused and closes the connection",
          (e) => e.isHello.and(e.protocolMatches.not().or(e.tokenMatches.not())),
          (o) => all(o.allowed.not(), o.nextAuthenticated.not(), o.closeConnection),
        ),
        authGate.law(
          "auth_authenticated_rpc_allowed: an authenticated open connection admits non-hello RPCs and stays authenticated",
          (e) => all(e.closing.not(), e.authenticated, e.isHello.not()),
          (o) => all(o.allowed, o.nextAuthenticated, o.closeConnection.not()),
        ),
        authGate.law(
          "auth_never_authenticates_on_bad_token: transitioning from unauthenticated to authenticated requires matching protocol and token",
          () => [],
          (o, e) => o.nextAuthenticated.and(e.authenticated.not()).implies(all(e.closing.not(), e.isHello, e.protocolMatches, e.tokenMatches)),
        ),
      ],
    },
    {
      id: "daemonApprovalStep",
      rule: appRule,
      chart: appChart,
      stepLaws: [
        appRule.stepLaw(
          "approval_write_policy_dominates: writeDenied on an initial request always transitions to Denied with Block",
          (b, a) => b.phase.eq(APP_NONE).and(b.writeDenied).implies(a.phase.eq(APP_DENIED).and(a.action.eq(ACT_BLOCK))),
          onApp("Request"),
        ),
        appRule.stepLaw(
          "approval_auto_allow_exact: allowed non-prompting or nested initial requests transition to Approved with Allow",
          (b, a) =>
            all(b.phase.eq(APP_NONE), b.writeDenied.not(), b.requiresApproval.not().or(b.isNested)).implies(
              a.phase.eq(APP_APPROVED).and(a.action.eq(ACT_ALLOW)),
            ),
          onApp("Request"),
        ),
        appRule.stepLaw(
          "approval_ask_parks: top-level mutating initial requests requiring approval transition to Pending with Park",
          (b, a) =>
            all(b.phase.eq(APP_NONE), b.writeDenied.not(), b.requiresApproval, b.isNested.not()).implies(
              a.phase.eq(APP_PENDING).and(a.action.eq(ACT_PARK)),
            ),
          onApp("Request"),
        ),
        appRule.stepLaw(
          "approval_pending_approve_exact: Approve moves Pending to Approved with Allow and is a Noop from every other state",
          (b, a) =>
            b.phase
              .eq(APP_PENDING)
              .implies(a.phase.eq(APP_APPROVED).and(a.action.eq(ACT_ALLOW)))
              .and(b.phase.ne(APP_PENDING).implies(a.phase.eq(b.phase).and(a.action.eq(ACT_NOOP)))),
          onApp("Approve"),
        ),
        appRule.stepLaw(
          "approval_pending_deny_exact: Deny moves Pending to Denied with Block and is a Noop from every other state",
          (b, a) =>
            b.phase
              .eq(APP_PENDING)
              .implies(a.phase.eq(APP_DENIED).and(a.action.eq(ACT_BLOCK)))
              .and(b.phase.ne(APP_PENDING).implies(a.phase.eq(b.phase).and(a.action.eq(ACT_NOOP)))),
          onApp("Deny"),
        ),
        appRule.stepLaw(
          "approval_pending_expire_exact: Expire moves Pending to Expired with Block and is a Noop from every other state",
          (b, a) =>
            b.phase
              .eq(APP_PENDING)
              .implies(a.phase.eq(APP_EXPIRED).and(a.action.eq(ACT_BLOCK)))
              .and(b.phase.ne(APP_PENDING).implies(a.phase.eq(b.phase).and(a.action.eq(ACT_NOOP)))),
          onApp("Expire"),
        ),
        appRule.stepLaw(
          "approval_terminal_final: Approved, Denied, and Expired never change state on any event",
          (b, a) =>
            b.phase
              .eq(APP_APPROVED)
              .or(b.phase.eq(APP_DENIED), b.phase.eq(APP_EXPIRED))
              .implies(a.phase.eq(b.phase).and(a.action.eq(ACT_NOOP))),
        ),
      ],
    },
    {
      id: "daemonIdleStep",
      rule: idleRule,
      chart: idleC,
      laws: [
        idleRule.law(
          "idle_armed_requires_empty: IdleArmed holds only with zero clients, zero active runs, and positive idleExitMs",
          (s) => s.phase.eq(IDLE_ARMED).implies(all(s.clients.eq(0), s.activeRuns.eq(0), s.idleExitMs.gt(0))),
        ),
      ],
      stepLaws: [
        idleRule.stepLaw(
          "idle_never_closes_while_busy: Tick never closes or arms idle when clients or activeRuns remain",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .and(b.clients.gt(0).or(b.activeRuns.gt(0)))
              .implies(all(a.shouldClose.not(), a.phase.eq(IDLE_RUNNING))),
          onIdle("Tick"),
        ),
        idleRule.stepLaw(
          "idle_zero_disables_auto_exit: Tick never closes or arms idle when idleExitMs is zero",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .and(b.idleExitMs.eq(0))
              .implies(all(a.shouldClose.not(), a.phase.eq(IDLE_RUNNING))),
          onIdle("Tick"),
        ),
        idleRule.stepLaw(
          "idle_arms_when_empty: Tick from empty Running with positive idleExitMs arms idle without closing",
          (b, a) =>
            all(b.phase.eq(IDLE_RUNNING), b.clients.eq(0), b.activeRuns.eq(0), b.idleExitMs.gt(0)).implies(
              all(a.phase.eq(IDLE_ARMED), a.idleSince.eq(b.now), a.shouldClose.not()),
            ),
          onIdle("Tick"),
        ),
        idleRule.stepLaw(
          "idle_closes_only_after_deadline: Tick from empty IdleArmed closes iff now reaches idleSince + idleExitMs",
          (b, a) =>
            all(b.phase.eq(IDLE_ARMED), b.clients.eq(0), b.activeRuns.eq(0), b.idleExitMs.gt(0)).implies(
              b.now
                .atLeast(b.idleSince.plus(b.idleExitMs))
                .implies(a.phase.eq(IDLE_CLOSING).and(a.shouldClose))
                .and(
                  b.now
                    .lt(b.idleSince.plus(b.idleExitMs))
                    .implies(all(a.phase.eq(IDLE_ARMED), a.idleSince.eq(b.idleSince), a.shouldClose.not())),
                ),
            ),
          onIdle("Tick"),
        ),
        idleRule.stepLaw(
          "idle_connect_exact: ClientConnect on an open daemon increments clients by one and returns to Running",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .implies(all(a.phase.eq(IDLE_RUNNING), a.clients.eq(b.clients.plus(1)), a.activeRuns.eq(b.activeRuns), a.shouldClose.not())),
          onIdle("ClientConnect"),
        ),
        idleRule.stepLaw(
          "idle_disconnect_exact: ClientDisconnect decrements positive clients without underflow",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .implies(
                b.clients
                  .atLeast(1)
                  .implies(all(a.phase.eq(IDLE_RUNNING), a.clients.eq(b.clients.minus(1)), a.shouldClose.not()))
                  .and(b.clients.eq(0).implies(all(a.clients.eq(0), a.shouldClose.not()))),
              ),
          onIdle("ClientDisconnect"),
        ),
        idleRule.stepLaw(
          "idle_run_start_exact: RunStart on an open daemon increments activeRuns by one and returns to Running",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .implies(all(a.phase.eq(IDLE_RUNNING), a.activeRuns.eq(b.activeRuns.plus(1)), a.clients.eq(b.clients), a.shouldClose.not())),
          onIdle("RunStart"),
        ),
        idleRule.stepLaw(
          "idle_run_end_exact: RunEnd decrements positive activeRuns without underflow",
          (b, a) =>
            b.phase
              .ne(IDLE_CLOSING)
              .implies(
                b.activeRuns
                  .atLeast(1)
                  .implies(all(a.phase.eq(IDLE_RUNNING), a.activeRuns.eq(b.activeRuns.minus(1)), a.shouldClose.not()))
                  .and(b.activeRuns.eq(0).implies(all(a.activeRuns.eq(0), a.shouldClose.not()))),
              ),
          onIdle("RunEnd"),
        ),
        idleRule.stepLaw(
          "idle_shutdown_closes: Shutdown on an open daemon always transitions to Closing with shouldClose",
          (b, a) => b.phase.ne(IDLE_CLOSING).implies(a.phase.eq(IDLE_CLOSING).and(a.shouldClose)),
          onIdle("Shutdown"),
        ),
        idleRule.stepLaw(
          "idle_closing_final: once Closing, no event reopens the daemon or fires a second shouldClose",
          (b, a) =>
            b.phase
              .eq(IDLE_CLOSING)
              .implies(all(a.phase.eq(IDLE_CLOSING), a.clients.eq(b.clients), a.activeRuns.eq(b.activeRuns), a.shouldClose.not())),
        ),
      ],
    },
    {
      id: "daemonExtensionBridge",
      fun: extensionBridge,
      decisions: [
        extensionBridge.law(
          "ext_bridge_fabric_native: pi-fabric itself is always handled natively and never double-loaded",
          (e) => e.isFabric,
          (o) => o.disposition.eq(EXT_NATIVE).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_load_failure_fails_closed: unreadable or broken third-party extensions always require isolated fallback",
          (e) => [e.isFabric.not(), e.loadFailed],
          (o) => o.disposition.eq(EXT_ISOLATED).and(o.requiresFallback),
        ),
        extensionBridge.law(
          "ext_bridge_durable_export_native: healthy extensions exporting native pi-durable modules run natively without shims",
          (e) => [e.isFabric.not(), e.loadFailed.not(), e.hasDurableExport],
          (o) => o.disposition.eq(EXT_NATIVE).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_interactive_tui_isolates: interactive sessions with custom TUI renderers require isolated fallback",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.isInteractive,
            e.hasCustomTuiRenderer,
          ],
          (o) => o.disposition.eq(EXT_ISOLATED).and(o.requiresFallback),
        ),
        extensionBridge.law(
          "ext_bridge_ui_only_skips: UI-only extensions without providers, tools, or runtime hooks never force headless fallback",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.isInteractive.and(e.hasCustomTuiRenderer).not(),
            e.registersProvider.not(),
            e.hasRuntimeHooks.not(),
            e.hasCustomTools.not(),
          ],
          (o) => o.disposition.eq(EXT_SKIP_UI).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_disabled_isolates_legacy: disabling the bridge forces legacy provider, tool, or hook extensions to fall back",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.registersProvider.or(e.hasRuntimeHooks).or(e.hasCustomTools),
            e.bridgeEnabled.not(),
          ],
          (o) => o.disposition.eq(EXT_ISOLATED).and(o.requiresFallback),
        ),
        extensionBridge.law(
          "ext_bridge_provider_only_shared: provider-only legacy extensions share once per shard when bridging is enabled",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.isInteractive.and(e.hasCustomTuiRenderer).not(),
            e.bridgeEnabled,
            e.registersProvider,
            e.hasRuntimeHooks.not(),
            e.hasCustomTools.not(),
          ],
          (o) => o.disposition.eq(EXT_PROVIDER_ONLY).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_runtime_scoped: legacy runtime-hook or custom-tool extensions use the per-conversation scoped bridge",
          (e) => [
            e.isFabric.not(),
            e.loadFailed.not(),
            e.hasDurableExport.not(),
            e.isInteractive.and(e.hasCustomTuiRenderer).not(),
            e.bridgeEnabled,
            e.hasRuntimeHooks.or(e.hasCustomTools),
          ],
          (o) => o.disposition.eq(EXT_BRIDGE_SCOPED).and(o.requiresFallback.not()),
        ),
        extensionBridge.law(
          "ext_bridge_fallback_exact: requiresFallback holds if and only if disposition is RequireIsolatedWorker",
          () => [],
          (o) => condEq(o.requiresFallback, o.disposition.eq(EXT_ISOLATED)),
        ),
      ],
    },
    {
      id: "daemonUiPromptStep",
      rule: uiPromptRule,
      chart: uiPromptC,
      stepLaws: [
        uiPromptRule.stepLaw(
          "ui_prompt_headless_never_parks: Request from None without an interactive client immediately aborts to Cancelled",
          (b, a) =>
            all(b.phase.eq(UIP_NONE), b.hasInteractiveClient.not()).implies(
              a.phase.eq(UIP_CANCELLED).and(a.action.eq(UIA_ABORT)),
            ),
          onUiPrompt("Request"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_interactive_dispatches: Request from None with an interactive client transitions to Pending with Dispatch",
          (b, a) =>
            all(b.phase.eq(UIP_NONE), b.hasInteractiveClient).implies(
              a.phase.eq(UIP_PENDING).and(a.action.eq(UIA_DISPATCH)),
            ),
          onUiPrompt("Request"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_answer_requires_owner: Answer moves Pending to Resolved with Complete iff clientMatches, and is a Noop otherwise",
          (b, a) =>
            b.phase
              .eq(UIP_PENDING)
              .and(b.clientMatches)
              .implies(a.phase.eq(UIP_RESOLVED).and(a.action.eq(UIA_COMPLETE)))
              .and(
                b.phase
                  .ne(UIP_PENDING)
                  .or(b.clientMatches.not())
                  .implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP))),
              ),
          onUiPrompt("Answer"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_owner_disconnect_aborts: ClientDisconnect moves Pending to Cancelled with Abort iff clientMatches",
          (b, a) =>
            b.phase
              .eq(UIP_PENDING)
              .and(b.clientMatches)
              .implies(a.phase.eq(UIP_CANCELLED).and(a.action.eq(UIA_ABORT)))
              .and(
                b.phase
                  .ne(UIP_PENDING)
                  .or(b.clientMatches.not())
                  .implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP))),
              ),
          onUiPrompt("ClientDisconnect"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_cancel_aborts_pending: Cancel moves Pending to Cancelled with Abort and is a Noop otherwise",
          (b, a) =>
            b.phase
              .eq(UIP_PENDING)
              .implies(a.phase.eq(UIP_CANCELLED).and(a.action.eq(UIA_ABORT)))
              .and(b.phase.ne(UIP_PENDING).implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP)))),
          onUiPrompt("Cancel"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_timeout_aborts_pending: Timeout moves Pending to Cancelled with Abort and is a Noop otherwise",
          (b, a) =>
            b.phase
              .eq(UIP_PENDING)
              .implies(a.phase.eq(UIP_CANCELLED).and(a.action.eq(UIA_ABORT)))
              .and(b.phase.ne(UIP_PENDING).implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP)))),
          onUiPrompt("Timeout"),
        ),
        uiPromptRule.stepLaw(
          "ui_prompt_terminal_final: once Resolved or Cancelled, no event changes phase or fires a non-Noop action",
          (b, a) =>
            b.phase
              .eq(UIP_RESOLVED)
              .or(b.phase.eq(UIP_CANCELLED))
              .implies(a.phase.eq(b.phase).and(a.action.eq(UIA_NOOP))),
        ),
      ],
    },
  ];
};

export const DAEMON_BUGS: DaemonBug[] = [
  "always bypasses launchWrapper",
  "external runner ignored",
  "custom worker hijacked",
  "off mode ignored",
  "env override ignored",
  "non-durable runner admitted",
  "third-party extension ignored",
  "legacy recovery flag ignored",
  "autoStart false without live owner admitted",
  "auto refuses eligible",
  "bridge ignores loadFailed",
  "bridge double-loads fabric",
  "bridge ignores durableExport",
  "bridge allows interactive custom TUI",
  "bridge blocks headless UI-only",
  "bridge ignores bridgeEnabled false",
  "bridge scopes provider-only per conversation",
  "bridge drops fallback flag",
  "out-of-range shard accepted",
  "spawns past maxShards",
  "ignores softLimit pressure",
  "ignores explicit shard",
  "zero maxShards accepted",
  "unauthenticated rpc allowed",
  "bad token accepted",
  "protocol mismatch accepted",
  "closing admits rpc",
  "writeDenied bypassed",
  "approve reopens denied",
  "approve reopens expired",
  "nested call parks",
  "tick closes while busy",
  "tick ignores idleExitMs zero",
  "tick closes before deadline",
  "connect reopens closing",
  "ui prompt parks headless",
  "ui prompt wrong client answers",
  "ui prompt disconnect hangs",
  "ui prompt answer reopens cancelled",
  "ui prompt timeout ignored",
];
