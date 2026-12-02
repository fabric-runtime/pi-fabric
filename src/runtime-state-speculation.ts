import { nativeMcpIdentity } from "./core/native-mcp-identity.js";
import { FABRIC_TOOLS_MEMBERS, speculativeNativeRef } from "./core/native-tool-names.js";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { FabricConfig } from "./config.js";
import type { ActionRegistry, ResolvedFabricAction } from "./core/action-registry.js";
import type { FabricInvocationContext } from "./protocol.js";
import {
  isSafeReadOnlyBashArgs,
  isSpeculationEligible,
  mcpAllowlistMatch,
  TIER_A_SPECULATION_REFS,
} from "./speculation/eligibility.js";
import { createFreshnessChecker } from "./speculation/freshness.js";
import { FabricSpeculationStore } from "./speculation/store.js";
import { FabricSpeculationStreamTap } from "./speculation/stream-tap.js";
import type { FabricSpeculationCandidate, FabricSpeculationReplay, FabricSpeculationServeResult } from "./speculation/types.js";

export interface RuntimeStateSpeculationHooks {
  /** Called once when a `fabric_exec` tool call begins streaming to pre-warm runtime/compiler. */
  onFabricExecStart?(toolCallId: string, context: ExtensionContext): void;
  /** Called when a `fabric_exec` tool call finishes streaming to pre-compile before `message_end`. */
  onFabricExecEnd?(toolCallId: string, code: string, context: ExtensionContext): void;
  /** Optional direct-tool eligibility callback for non-`fabric_exec` read calls at `toolcall_end`. */
  allowDirectTool?(ref: string, args: Record<string, unknown>): boolean;
}

/** Session-local speculative execution; runtime state owns reset ordering. */
export class RuntimeStateSpeculation {
  #store: FabricSpeculationStore | undefined;
  readonly tap: FabricSpeculationStreamTap | undefined;

  // Speculative PTC: the store is the epoch-checked promise cache consumed by
  // ActionRegistry.invoke; the tap watches fabric_exec argument streaming and
  // launches statically resolvable read calls early (docs/speculation.md).
  constructor(
    readonly registry: ActionRegistry,
    readonly readConfig: () => FabricConfig["speculation"] | undefined,
    readonly readCapabilityView: () => FabricInvocationContext["capabilityView"],
    readonly allowRef: (ref: string) => boolean = () => true,
    kernel: "typescript" | "python" = "typescript",
    readonly nativeDefinitions: () => readonly ToolDefinition[] = () => [],
    readonly nativeProfile: () => boolean = () => false,
    readonly hooks: RuntimeStateSpeculationHooks = {},
  ) {
    const speculation = readConfig();
    if (!speculation?.enabled) return;
    const store = new FabricSpeculationStore(speculation);
    registry.setSpeculation(store, (action: ResolvedFabricAction, args?: Record<string, unknown>) => {
      const cfg = this.readConfig();
      return cfg?.enabled === true && this.allowRef(action.ref) && isSpeculationEligible(
        {
          ref: action.ref,
          provider: action.provider,
          risk: action.risk,
          effectKind: action.effect?.kind,
          ...(action.annotations ? { annotations: action.annotations } : {}),
        },
        cfg.mcpAllowlist ?? [],
        { safeBash: cfg.safeBash === true, ...(args ? { args } : {}) },
      );
    });
    this.#store = store;
    this.tap = new FabricSpeculationStreamTap({
      enabled: () => this.readConfig()?.enabled === true,
      maxBufferBytes: () => this.readConfig()?.maxBufferBytes ?? 2 * 1024 * 1024,
      isEligible: (ref, args) => {
        const cfg = this.readConfig();
        if (!cfg?.enabled || !this.allowRef(ref)) return false;
        if (TIER_A_SPECULATION_REFS.has(ref)) return true;
        if (ref === "pi.bash" && cfg.safeBash === true && isSafeReadOnlyBashArgs(args)) return true;
        return ref.startsWith("mcp.") && mcpAllowlistMatch(ref.slice("mcp.".length), cfg.mcpAllowlist ?? []);
      },
      launch: (toolCallId, candidate, extensionContext) => {
        void this.#launchSpeculation(toolCallId, candidate, extensionContext).catch(
          () => undefined,
        );
      },
      onFabricExecStart: (toolCallId, extensionContext) => {
        if (this.readConfig()?.prewarm !== false) {
          this.hooks.onFabricExecStart?.(toolCallId, extensionContext);
        }
      },
      onFabricExecEnd: (toolCallId, code, extensionContext) => {
        if (this.readConfig()?.prewarm !== false) {
          this.hooks.onFabricExecEnd?.(toolCallId, code, extensionContext);
        }
      },
      onDirectToolCallEnd: (toolCallId, toolName, args, extensionContext) => {
        // Direct built-in tools outside fabric_exec only benefit from
        // speculation when the host supplies an allow/consume integration.
        if (!this.hooks.allowDirectTool) return;
        const ref = speculativeNativeRef(toolName, this.nativeDefinitions(), nativeMcpIdentity);
        if (!ref) return;
        const cfg = this.readConfig();
        if (!cfg?.enabled) return;
        if (!this.hooks.allowDirectTool(ref, args)) return;
        void this.#launchSpeculation(
          `direct:${toolCallId}`,
          { ref, args, nativeToolResult: true },
          extensionContext,
        ).catch(() => undefined);
      },
    });
    // Load only the selected language parser in the background
    // so session startup never pays. Streams that open first are re-scanned in
    // full once the factory lands (their extractors buffered the prefix).
    const factory = kernel === "python"
      ? import("./speculation/python-scanner.js").then((module) => () => new module.PythonLiteralCallScanner())
      : import("./speculation/scanner.js").then((module) => () => new module.LiteralCallScanner((name, root) => root === "tools" && !this.nativeProfile() && FABRIC_TOOLS_MEMBERS.has(name) ? undefined : speculativeNativeRef(name, this.nativeDefinitions(), nativeMcpIdentity)));
    void factory.then((create) => this.tap?.setScannerFactory(create), () => undefined);
  }

  /** Expose the store's stats for diagnostics/tests. */
  get store(): FabricSpeculationStore | undefined {
    return this.#store;
  }

  /**
   * Consume a speculative execution pre-launched on `toolcall_end` for a
   * direct non-`fabric_exec` tool call using the live descriptor binding token.
   */
  async consumeDirect(
    toolCallId: string,
    ref: string,
    args: Record<string, unknown>,
    context: ExtensionContext,
  ): Promise<FabricSpeculationServeResult> {
    if (!this.#store) return { hit: false, reason: "absent" };
    const capabilityView = this.readCapabilityView();
    const binding = await this.registry.speculate(
      ref,
      args,
      {
        cwd: context.cwd,
        signal: undefined,
        parentToolCallId: `direct:${toolCallId}`,
        nestedToolCallId: "fabric-speculation-direct",
        extensionContext: context,
        nativeToolResult: true,
        update() {},
        ...(capabilityView ? { capabilityView } : {}),
      },
      {},
    );
    if (!binding) return { hit: false, reason: "absent" };
    return this.#store.tryServe(`direct:${toolCallId}`, ref, binding.preparedArgs, binding.bindingToken);
  }

  async #launchSpeculation(
    toolCallId: string,
    candidate: FabricSpeculationCandidate,
    context: ExtensionContext,
  ): Promise<void> {
    const registry = this.registry;
    const store = this.#store;
    if (!registry || !store || this.readConfig()?.enabled !== true || !this.allowRef(candidate.ref)) return;
    const isCurrent = store.captureLaunch(toolCallId);
    const replay: FabricSpeculationReplay = {};
    const capabilityView = this.readCapabilityView();
    const lightContext: FabricInvocationContext = {
      cwd: context.cwd,
      signal: undefined,
      parentToolCallId: toolCallId,
      nestedToolCallId: "fabric-speculation",
      extensionContext: context,
      ...(candidate.nativeToolResult ? { nativeToolResult: true } : {}),
      update() {},
      ...(capabilityView
        ? { capabilityView }
        : {}),
    };
    const speculation = await registry.speculate(
      candidate.ref,
      candidate.args,
      lightContext,
      replay,
    );
    if (!speculation || !isCurrent() || this.readConfig()?.enabled !== true || !this.allowRef(candidate.ref)) return;
    store.launch(
      toolCallId,
      candidate.ref,
      speculation.preparedArgs,
      speculation.execute,
      createFreshnessChecker(candidate.ref, speculation.preparedArgs, context.cwd),
      replay,
      speculation.bindingToken,
    );
  }

  reset(): void {
    this.tap?.reset();
    this.#store?.reset();
  }
}
