import type {
  FabricExecutorRuntime,
  FabricExecutorTypeCheckEngine,
  FabricExecutorTypeCheckMode,
} from "../config.js";
import type { FabricGuestTypeSources } from "../protocol.js";
import type { FabricKernelRuntime, FabricHostCall, FabricSandboxOptions } from "./kernel.js";
import { QuickJsRuntime } from "./quickjs-runtime.js";
import { BunProcessRuntime, NodeProcessRuntime } from "./node-process-runtime.js";
import { repairFabricGuestCode } from "./guest-code-repair.js";
import {
  fastTypeCheckFabricCode,
  prewarmTypeChecker,
  typeCheckFabricCode,
  wrapFabricGuestCode,
  type FabricTypeCheckResult,
} from "./type-checker.js";
import { guestTypeDeclarations } from "./guest-types.js";
import { buildDynamicGuestDeclarations } from "./dynamic-guest-types.js";
import { buildCoreOverrideGuestDeclarations, type FabricCoreOverrideTypeSource } from "./core-override-guest-types.js";

// TypeScript is one kernel, with several JavaScript execution engines.
// Keep compiler and guest declaration dependencies behind this lazy boundary.
export class TypeScriptKernelRuntime implements FabricKernelRuntime {
  readonly #runtime: FabricKernelRuntime;

  constructor(runtime: FabricExecutorRuntime, options?: { standby?: boolean }) {
    this.#runtime = runtime === "node-process"
      ? new NodeProcessRuntime("node", options)
      : runtime === "bun-process"
        ? new BunProcessRuntime(options)
        : new QuickJsRuntime();
  }

  prepare(
    source: string,
    fullCodeMode: boolean,
    unavailable: string[],
    sources: FabricGuestTypeSources,
    overrides: FabricCoreOverrideTypeSource[],
    includeTypeCorrectness = false,
    codemodeProfile: "additive" | "native" = "additive",
    typeCheckMode: FabricExecutorTypeCheckMode = "full",
    typeCheckEngine: FabricExecutorTypeCheckEngine = "auto",
    ftlTsBinary?: string,
  ): { code: string; checked: FabricTypeCheckResult } {
    // Native scripts are JavaScript, not repaired/type-checked TypeScript.
    // Dispatch still validates every tool argument and applies all policy.
    if (codemodeProfile === "native") return { code: source, checked: { errors: [], javascript: wrapFabricGuestCode(source) } };
    const code = repairFabricGuestCode(source);
    const coreOverrides = fullCodeMode
      ? buildCoreOverrideGuestDeclarations(overrides)
      : undefined;
    const declarations = guestTypeDeclarations(fullCodeMode, {
      excludeGlobals: unavailable,
      dynamic: buildDynamicGuestDeclarations(sources),
      ...(coreOverrides ? { coreOverrides } : {}),
    });
    const engineOptions = {
      engine: typeCheckEngine,
      ...(ftlTsBinary ? { ftlTsBinary } : {}),
    };
    const checked = typeCheckMode === "fast" && !includeTypeCorrectness
      ? fastTypeCheckFabricCode(code, declarations, {
          unavailableGlobals: unavailable,
          providerGlobals: sources.providers?.map((entry) => entry.provider) ?? [],
          includeTypeCorrectness,
          ...engineOptions,
        })
      : typeCheckFabricCode(code, declarations, includeTypeCorrectness, engineOptions);
    return { code, checked };
  }

  /** Pre-warm the QuickJS/Node standby worker and (when full type-checking) the TypeScript checker. */
  prewarm(options: {
    fullCodeMode: boolean;
    unavailable: string[];
    codemodeProfile: "additive" | "native";
    typeCheckMode: FabricExecutorTypeCheckMode;
    typeCheckEngine?: FabricExecutorTypeCheckEngine;
    ftlTsBinary?: string;
    piToolCanonicalFields?: Record<string, string[]>;
    nativeStoreEnabled?: boolean;
    providerGlobals?: readonly string[];
    memoryLimitBytes?: number;
  }): void {
    const inner = this.#runtime as {
      prewarm?(opts?: Record<string, unknown>): void;
    };
    inner.prewarm?.({
      piToolCanonicalFields: options.piToolCanonicalFields,
      nativeStoreEnabled: options.nativeStoreEnabled,
      codemodeProfile: options.codemodeProfile,
      nativeToolsEnabled: true,
      providerGlobals: options.providerGlobals,
      memoryLimitBytes: options.memoryLimitBytes,
    });
    if (options.codemodeProfile !== "native" && options.typeCheckMode === "full") {
      prewarmTypeChecker(
        guestTypeDeclarations(options.fullCodeMode, {
          excludeGlobals: options.unavailable,
        }),
        {
          engine: options.typeCheckEngine ?? "auto",
          ...(options.ftlTsBinary ? { ftlTsBinary: options.ftlTsBinary } : {}),
        },
      );
    }
  }

  dispose(): void {
    const inner = this.#runtime as { dispose?(): void };
    inner.dispose?.();
  }

  execute(code: string, hostCall: FabricHostCall, options: FabricSandboxOptions) {
    return this.#runtime.execute(code, hostCall, options);
  }
}
