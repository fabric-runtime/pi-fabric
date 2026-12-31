import releaseSyncVariant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import { runAbortable, settleWithin } from "../async-settlement.js";
import { fabricControlAbort } from "../core/control-abort.js";
import { piBashExitMetadata } from "../core/pi-bash-error.js";
import { PI_ARGUMENT_NORMALIZATION_SOURCE } from "../core/pi-arguments.js";
import { PI_CORE_TOOL_NAMES } from "../core/pi-tools.js";
import { providerGlobalNames } from "../provider-globals.js";
import { HumanWaitDeadlinePause } from "./deadline-pause.js";
import { collectGuestPayloadKeysFromCode, mayReferencePayloads } from "./guest-payload-refs.js";
import { createGuestStackMap, remapGuestErrorText } from "./guest-stack-map.js";

import type {
  FabricHostCall,
  FabricJournalDriver,
  FabricJournalOutcome,
  FabricSandboxOptions,
  FabricSandboxResult,
  FabricSandboxTerminationReason,
} from "./kernel.js";
// Preserve existing import paths for runtime consumers.
export type {
  FabricHostCall,
  FabricSandboxOptions,
  FabricSandboxResult,
  FabricSandboxTerminationReason,
} from "./kernel.js";

type QuickJsModule = Awaited<ReturnType<typeof newQuickJSWASMModuleFromVariant>>;

// Direct runtime callers (native scripts and journal replay) may not have a
// compiler AST. Scan lexically only when a literal or escape can spell π.
const referencedPiKeys = (code: string): readonly string[] =>
  mayReferencePayloads(code) ? collectGuestPayloadKeysFromCode(code) : [];

const WASM_PAGE_BYTES = 65_536;
/** The emscripten allocator grows by at least this factor when it may. */
const MINIMUM_HEAP_GROWTH = 1.05;
/** Growth allowed past the limit while the guest is being stopped. */
const STOP_HEADROOM_BYTES = 16 * 1024 * 1024;

let bundledModule: Promise<WebAssembly.Module | undefined> | undefined;

/**
 * Loads the bundled variant and keeps its compiled module, so later instances
 * share the optimized code. The variant inlines its bytes and exposes neither
 * them nor the module, so this observes its one `WebAssembly.instantiate` call.
 * If other wasm loads at the same moment the match is ambiguous and nothing is
 * kept: every instance then compiles again, slower and otherwise the same.
 */
const loadBundledVariant = async (): Promise<{ module: QuickJsModule; compiled: WebAssembly.Module | undefined }> => {
  const original = WebAssembly.instantiate;
  const seen: WebAssembly.Module[] = [];
  // Other callers may arrive meanwhile, so pass every argument through.
  const observe = (async (...args: Parameters<typeof WebAssembly.instantiate>) => {
    const result = await original(...args) as WebAssembly.WebAssemblyInstantiatedSource | WebAssembly.Instance;
    if ("module" in result) seen.push(result.module);
    return result;
  }) as typeof WebAssembly.instantiate;
  try { WebAssembly.instantiate = observe; } catch { /* a locked-down host keeps its own */ }
  try {
    const module = await newQuickJSWASMModuleFromVariant(releaseSyncVariant);
    return { module, compiled: seen.length === 1 ? seen[0] : undefined };
  } finally {
    if (WebAssembly.instantiate === observe) WebAssembly.instantiate = original;
  }
};

const loadQuickJsModule = async (wasmModule: WebAssembly.Module | undefined): Promise<QuickJsModule> => {
  if (wasmModule === undefined && bundledModule === undefined) {
    const loading = loadBundledVariant();
    bundledModule = loading.then(({ compiled }) => compiled, () => undefined);
    return (await loading).module;
  }
  if (wasmModule !== undefined) {
    return newQuickJSWASMModuleFromVariant(newVariant(releaseSyncVariant, { wasmModule }));
  }
  const compiled = await bundledModule;
  if (compiled !== undefined) {
    try {
      return await newQuickJSWASMModuleFromVariant(newVariant(releaseSyncVariant, { wasmModule: compiled }));
    } catch {
      bundledModule = Promise.resolve(undefined);
    }
  }
  return newQuickJSWASMModuleFromVariant(releaseSyncVariant);
};

interface QuickJsInstance {
  readonly module: QuickJsModule;
  /** Sets the guest's budget above the heap this instance started with. */
  limitGrowth(bytes: number): void;
  /** Whether the heap has outgrown the budget; the guest must then stop. */
  readonly exceeded: () => boolean;
  /** Runs guest code, during which the heap cannot outgrow the headroom. */
  runGuest<T>(run: () => T): T;
}

/**
 * One wasm instance per guest context. The bundled build's
 * `malloc_usable_size` returns 0, so QuickJS's own limit misses the bytes held
 * by separate allocations (#465). Every allocation still comes from the wasm
 * heap, so its size bounds them all; a heap shared between guests could not be
 * attributed to one of them, and never shrinks.
 *
 * Going over the budget marks the instance, and the interrupt handler stops
 * the guest. Growth is not simply refused at the budget: quickjs-emscripten
 * does not check its own small allocations, and writes through a null pointer
 * when one fails. Only a request larger than the headroom fails outright, and
 * only while the guest runs, so copying a large host result in never fails
 * halfway.
 *
 * The bundled variant compiles its inlined wasm bytes; hosts that forbid that
 * (Cloudflare Workers) pass a precompiled WebAssembly.Module of the same build.
 */
const createQuickJsInstance = async (wasmModule?: WebAssembly.Module): Promise<QuickJsInstance> => {
  const module = await loadQuickJsModule(wasmModule);
  const memory = module.getWasmMemory();
  const initialBytes = memory.buffer.byteLength;
  let budgetBytes = Number.POSITIVE_INFINITY;
  let guestRunning = false;
  const grow = memory.grow.bind(memory);
  memory.grow = (pages) => {
    const current = memory.buffer.byteLength;
    const next = current + pages * WASM_PAGE_BYTES;
    if (next > budgetBytes) {
      // The allocator first asks for more than it needs and retries with less
      // when growing throws, so refuse the padded sizes before spending headroom.
      const padded = next > current * MINIMUM_HEAP_GROWTH + WASM_PAGE_BYTES;
      if (guestRunning && (padded || next > budgetBytes + STOP_HEADROOM_BYTES)) {
        throw new RangeError("QuickJS memory limit reached");
      }
    }
    return grow(pages);
  };
  return {
    module,
    // Growth comes in steps of at least 5%, so a guest inside its limit may
    // already own a heap that much larger.
    limitGrowth(bytes) { budgetBytes = (initialBytes + bytes) * MINIMUM_HEAP_GROWTH; },
    exceeded: () => memory.buffer.byteLength > budgetBytes,
    runGuest(run) {
      const nested = guestRunning;
      guestRunning = true;
      try { return run(); } finally { guestRunning = nested; }
    },
  };
};

/** One macrotask turn; setImmediate is Node/Bun only, Workers have setTimeout. */
const nextMacrotask = (): Promise<void> => new Promise((resolve) => {
  if (typeof setImmediate === "function") setImmediate(() => resolve());
  else setTimeout(resolve, 0);
});

export interface QuickJsRuntimeOptions {
  /** A precompiled QuickJS wasm module (the `@jitl/quickjs-singlefile-mjs-release-sync` build), for hosts that cannot compile wasm from bytes. */
  readonly wasmModule?: WebAssembly.Module;
}

export const guestSetupSource = (fields?: Record<string, string[]>, nativeStoreEnabled = false, profile = "additive", nativeToolsEnabled = false, providerGlobals: readonly string[] = []): string =>
  `const __piCanonicalFields = ${JSON.stringify(fields ?? {})}; const __nativeStoreEnabled = ${nativeStoreEnabled}; const __nativeProfile = ${profile === "native"}; const __nativeToolsEnabled = ${nativeToolsEnabled}; const __providerGlobals = ${JSON.stringify(providerGlobalNames(providerGlobals))};\n${GUEST_SETUP}`;

import { NATIVE_CODEMODE_GUEST } from "./native-codemode-guest.js";

export const GUEST_SETUP = `
(() => {
const __fabricBridge = globalThis.__fabricHostCall;
delete globalThis.__fabricHostCall;
const __successfulCalls = [];
const __resolvedCallRef = (ref, args) =>
  ref === "fabric.$call" && args && typeof args.ref === "string" ? args.ref : ref;
const __recordSuccessfulCall = (ref, args) => {
  __successfulCalls.push(Object.freeze({ ref: __resolvedCallRef(ref, args) }));
};
const __handoffFacts = () => {
  const calls = Object.freeze(__successfulCalls.slice());
  const count = (ref) => {
    if (ref === undefined) return calls.length;
    const refs = new Set(Array.isArray(ref) ? ref : [ref]);
    return calls.reduce((total, call) => total + (refs.has(call.ref) ? 1 : 0), 0);
  };
  return Object.freeze({ calls, count });
};
const __call = async (ref, args) => {
  const normalizedArgs = args ?? {};
  const value = await __fabricBridge(ref, normalizedArgs);
  __recordSuccessfulCall(ref, normalizedArgs);
  return value;
};
const __toolsBase = {
  providers: () => __call("fabric.$providers", {}),
  catalog: (args = {}) => __call("fabric.$catalog", args),
  list: (args = {}) => __call("fabric.$list", args),
  search: (args) => __call(
    "fabric.$search",
    typeof args === "string" ? { query: args } : args,
  ),
  describe: (args) => __call("fabric.$describe", args),
  call: (args) => __call("fabric.$call", args),
  progress: (args) => __call("fabric.$progress", args),
  models: () => __call("fabric.$models", {}),
};
${NATIVE_CODEMODE_GUEST}
const __nativeToolNames = new Set();
let __nativeCatalogReady = false;
globalThis.nativeTools = new Proxy(Object.create(null), {
  get(_target, property) {
    if (typeof property === "symbol" || (__nativeCatalogReady ? !__nativeToolNames.has(property) : property === "then")) return undefined;
    return args => __call("fabric.$nativeTool", { name: String(property), args: args === undefined ? {} : args });
  },
  ownKeys() { return [...__nativeToolNames]; },
  getOwnPropertyDescriptor(_target, property) { return __nativeToolNames.has(property) ? {enumerable:true, configurable:true} : undefined; },
  set() { return true; },
  deleteProperty() { return true; },
});
const __fabricTools = new Proxy(__toolsBase, {
  get(target, property) {
    if (property === "then" || typeof property === "symbol") return undefined;
    return Object.prototype.hasOwnProperty.call(target, property) ? target[property] : globalThis.nativeTools[property];
  },
  set() { return true; },
  deleteProperty() { return true; },
});
globalThis.fabric = Object.freeze({ tools: __fabricTools });
globalThis.tools = typeof __nativeProfile !== "undefined" && __nativeProfile ? globalThis.nativeTools : __fabricTools;
const __piStringFields = { bash: "command", powershell: "command", read: "path", ls: "path", grep: "pattern", find: "pattern" };
// Object aliases and coercions are shared with host preparation in core/pi-arguments.ts.

// Multi-arg positional order, used only when a call passes >= 2 args and the
// (primary, options) merge in __positionalToArgs does not apply. One-field
// tools (read/bash/ls) stay absent: their two-arg form is a bare string plus
// an options object, repaired by the merge instead of a wrong-arity (2554)
// type error; only a non-object second arg still fails 2554.
const __piPositionalFields = {
  grep: ["pattern", "path", "limit"],
  find: ["pattern", "path", "limit"],
  write: ["path", "content"],
  edit: ["path", "oldText", "newText"],
};

// (primary, options) two-arg merge for the string-primary tools:
// pi.read("index.ts", { limit: 120 }) becomes { path: "index.ts", limit: 120 }.
// A plain-object second arg is never a valid positional value for these tools
// (grep/find take (pattern, path, limit) strings/numbers), so merging is
// unambiguous; the positional string wins the primary field on conflict. The
// merged object flows through the same alias, unit, and numeric normalization
// in __normalizePiArgs as any other options object.
const __positionalToArgs = (name, rest) => {
  const first = rest[0];
  const second = rest[1];
  const primaryField = __piStringFields[name];
  if (
    rest.length === 2 &&
    typeof first === "string" &&
    primaryField !== undefined &&
    second !== null && typeof second === "object" && !Array.isArray(second)
  ) {
    const merged = { ...second };
    merged[primaryField] = first;
    return merged;
  }
  const order = __piPositionalFields[name];
  if (!order) return rest.length > 0 ? first : {};
  const out = {};
  for (let i = 0; i < rest.length && i < order.length; i++) {
    const v = rest[i];
    if (v !== undefined) out[order[i]] = v;
  }
  return out;
};
${PI_ARGUMENT_NORMALIZATION_SOURCE}
// shell/edit/write resolve envelope objects { ok, output, details }, and the
// type-checker deliberately suppresses property-miss (2339) diagnostics, so
// result.trim() on an envelope typechecks and then dies with QuickJS's terse
// "not a function" — an error models cannot localize (observed: misdirected
// debugging spirals probing unrelated globals). Guard envelopes with a proxy
// that throws an actionable TypeError for string-method access and iteration,
// naming the tool and the .output fix. Ordinary reads (ok/output/details/
// exitCode/error), destructuring, 'in' checks, and JSON marshaling pass through.
const __piEnvelopeTools = { bash: true, powershell: true, edit: true, write: true };
const __piEnvelopeStringTraps = new Set([
  "anchor", "at", "big", "blink", "bold", "charAt", "charCodeAt", "codePointAt",
  "concat", "endsWith", "fixed", "fontcolor", "fontsize", "includes", "indexOf",
  "italics", "lastIndexOf", "length", "link", "localeCompare", "match", "matchAll",
  "normalize", "padEnd", "padStart", "repeat", "replace", "replaceAll", "search",
  "slice", "small", "split", "startsWith", "strike", "sub", "substr", "substring",
  "sup", "toLocaleLowerCase", "toLocaleUpperCase", "toLowerCase", "toUpperCase",
  "trim", "trimEnd", "trimStart",
]);
const __piEnvelopeGuard = (name, value) => {
  if (value === null || typeof value !== "object" || typeof value.ok !== "boolean") return value;
  return new Proxy(value, {
    get(target, property, receiver) {
      if (property === Symbol.iterator || property === Symbol.asyncIterator) {
        throw new TypeError(
          "pi." + name + "(...) resolves an envelope { ok, output, details }, which is not iterable. " +
          "Iterate the text instead: (await pi." + name + "(...)).output.split('\\\\n')"
        );
      }
      if (typeof property === "string" && __piEnvelopeStringTraps.has(property)) {
        throw new TypeError(
          "pi." + name + "(...) resolves an envelope { ok, output, details }, not a string, so ." + property +
          " is unavailable on it. Read the text first: const out = (await pi." + name + "(...)).output; then out." + property +
          "(...). Shell commands reject on a nonzero exit — pass settle: true to receive an ok:false envelope instead."
        );
      }
      return Reflect.get(target, property, receiver);
    },
  });
};
// The pi proxy accepts: a bare string (primary field), an options object, a
// (primary, options) two-arg merge for the string-primary tools, or a
// positional spread mapped by __piPositionalFields. 0/1 args preserve the
// legacy (args = {}) default so existing programs are unchanged.
globalThis.pi = new Proxy({}, {
  get(_target, property) {
    if (property === "then") return undefined;
    const name = String(property);
    return (...rest) => {
      let args;
      if (rest.length <= 1) {
        const first = rest.length === 1 ? rest[0] : undefined;
        args = first === undefined ? {} : first;
      } else {
        args = __positionalToArgs(name, rest);
      }
      // Shell tools reject on an ordinary nonzero exit; settle:true returns
      // {ok:false, exitCode, ...} instead (opt-in). Other failures still reject.
      const settle = (name === "bash" || name === "powershell") &&
        typeof args === "object" && args !== null && args.settle === true;
      const call = __call("pi." + name, __normalizePiArgs(name, args, typeof __piCanonicalFields === "undefined" ? undefined : __piCanonicalFields[name]));
      const promise = settle ? call.catch((error) => {
        // node-process bridge errors originate in a different VM realm.
        const message = typeof error?.message === "string" ? error.message : String(error);
        const exit = error?.__fabricBashExit;
        if (!exit || !Number.isSafeInteger(exit.exitCode) || exit.exitCode <= 0 ||
            typeof exit.output !== "string") throw error;
        return {
          ok: false,
          output: exit.output,
          details: null,
          exitCode: exit.exitCode,
          error: message,
        };
      }) : call;
      return __piEnvelopeTools[name] === true
        ? promise.then((value) => __piEnvelopeGuard(name, value))
        : promise;
    };
  },
});
const __piToolNames = ${JSON.stringify(PI_CORE_TOOL_NAMES)};
let __piStrings = (typeof globalThis["π"] === "object" && globalThis["π"] !== null) ? globalThis["π"] : {};
globalThis["π"] = new Proxy(Object.create(null), {
  get(_target, property) {
    if (typeof property === "symbol") return undefined;
    const name = String(property);
    if (name === "then" || name === "toJSON" || name === "constructor") return undefined;
    if (Object.prototype.hasOwnProperty.call(__piStrings, name)) return __piStrings[name];
    if (__piToolNames.indexOf(name) >= 0) {
      throw new Error(
        "π." + name + " is the strings accessor, not a tool. For the Pi core tool, call pi." + name + "(args)."
      );
    }
    const provided = Object.keys(__piStrings);
    throw new Error(
      "π." + name + " is not defined. π only exposes keys from the fabric_exec payloads parameter" +
      (provided.length ? " (provided: " + provided.join(", ") + ")" : " (none provided)") +
      ". Pass payloads: { " + name + ": '...' } to use π." + name + "." +
      " For large or quote-heavy content, keep it in top-level payloads and reference π." + name + " instead of escaping it inside code."
    );
  },
  ownKeys() { return Reflect.ownKeys(__piStrings); },
  getOwnPropertyDescriptor(_target, prop) {
    const desc = Reflect.getOwnPropertyDescriptor(__piStrings, prop);
    return desc ? { ...desc, configurable: true } : undefined;
  },
  has(_target, prop) { return Object.prototype.hasOwnProperty.call(__piStrings, prop); }
});
// Stable providers share a lazy dispatch proxy; the guest declarations keep
// their known actions typed while the registry remains the runtime authority.
// extensions' per-tool surface is additionally rendered from the captured
// catalog by guestTypeDeclarations (runtime/dynamic-guest-types.ts).
const __memorySelectionKeys = [
  "indices",
  "entryIds",
  "operationAddresses",
  "entryRange",
  "index",
  "entry_ids",
  "operation_addresses",
  "entry_range",
];
const __hasMemorySelection = (args) => __memorySelectionKeys.some((key) => {
  const value = args[key];
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null;
});
const __memoryWalk = async (args, visitor) => {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("memory.walk expects an expansion options object");
  }
  if (typeof visitor !== "function") {
    throw new TypeError("memory.walk expects a visitor function as its second argument");
  }

  let request = { ...args };
  if (Number(request.textOffset ?? request.text_offset ?? 0) !== 0) {
    throw new TypeError("memory.walk must start at text offset 0 to yield complete entries");
  }
  if (!__hasMemorySelection(request)) {
    if (request.entryOffset !== undefined || request.entry_offset !== undefined ||
        request.textOffset !== undefined || request.text_offset !== undefined) {
      throw new TypeError("memory.walk continuation offsets require an explicit selection");
    }
    if (Number(request.before ?? 0) > 0 || Number(request.after ?? 0) > 0) {
      throw new TypeError("memory.walk before/after requires an explicit selection");
    }
    const head = await __call("memory.expand", request);
    if (!head || typeof head !== "object") {
      throw new Error("memory.expand returned an invalid metadata response");
    }
    if (head.error) return { visited: 0, stopped: false, error: head.error };
    if (!Number.isSafeInteger(head.entryCount) || head.entryCount < 0) {
      throw new Error("memory.expand metadata omitted a valid entryCount");
    }
    if (head.entryCount === 0) return { visited: 0, stopped: false };
    request = {
      ...request,
      session: head.session ?? request.session,
      expectedSourceHash: head.sourceHash,
      expectedLineageFingerprint: head.lineageFingerprint,
      branches: head.branches,
      entryRange: { first: 0, last: head.entryCount - 1 },
    };
  }

  let visited = 0;
  let pending = null;
  let pendingStart = 0;
  let pendingEnd = 0;
  let pendingTotal = 0;
  const seen = new Set([JSON.stringify({ ref: "memory.expand", args: request })]);
  let page = await __call("memory.expand", request);

  while (true) {
    if (!page || typeof page !== "object") {
      throw new Error("memory.expand returned an invalid page");
    }
    if (page.error) return { visited, stopped: false, error: page.error };
    if (!Array.isArray(page.entries)) {
      throw new Error("memory.expand page omitted entries");
    }

    for (const chunk of page.entries) {
      if (!chunk || typeof chunk !== "object" || typeof chunk.text !== "string") {
        throw new Error("memory.expand returned an invalid entry chunk");
      }
      const range = chunk.textRange;
      if (!range || typeof range !== "object" ||
          !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
          !Number.isSafeInteger(range.total) || range.start < 0 ||
          range.end < range.start || range.total < range.end) {
        throw new Error("memory.expand returned an invalid textRange");
      }
      if (chunk.text.length !== range.end - range.start) {
        throw new Error("memory.expand entry chunk disagrees with textRange");
      }

      if (pending === null) {
        pending = { ...chunk, text: "" };
        pendingStart = range.start;
        pendingEnd = range.start;
        pendingTotal = range.total;
      } else if (pending.index !== chunk.index) {
        throw new Error("memory.expand advanced before completing an entry");
      }
      if (range.start !== pendingEnd || range.total !== pendingTotal) {
        throw new Error("memory.expand returned discontinuous entry chunks");
      }
      for (const key of Object.keys(chunk)) {
        if (pending[key] === undefined) pending[key] = chunk[key];
      }
      pending.text += chunk.text;
      pendingEnd = range.end;

      if (range.complete) {
        pending.textRange = {
          start: pendingStart,
          end: pendingEnd,
          total: pendingTotal,
          complete: true,
        };
        const entry = pending;
        pending = null;
        const keepGoing = await visitor(entry, visited);
        visited += 1;
        if (keepGoing === false) return { visited, stopped: true };
      }
    }

    if (page.next === null || page.next === undefined) {
      if (pending !== null) {
        throw new Error("memory.expand ended before completing an entry");
      }
      return { visited, stopped: false };
    }
    if (page.next.ref !== "memory.expand" || !page.next.args ||
        typeof page.next.args !== "object" || Array.isArray(page.next.args)) {
      throw new Error("memory.expand returned an invalid continuation");
    }
    const continuationKey = JSON.stringify(page.next);
    if (seen.has(continuationKey)) {
      throw new Error("memory.expand returned a cyclic continuation");
    }
    seen.add(continuationKey);
    page = await __call(page.next.ref, page.next.args);
  }
};

const __providerProxy = (provider, local = {}) => new Proxy(local, {
  get(target, property) {
    if (property === "then" || typeof property === "symbol") return undefined;
    if (Object.prototype.hasOwnProperty.call(target, property)) return target[property];
    return (args = {}) => __call(provider + "." + String(property), args);
  },
});
globalThis.extensions = __providerProxy("extensions");
globalThis.memory = __providerProxy("memory", { walk: __memoryWalk });
globalThis.state = __providerProxy("state");
globalThis.schema = __providerProxy("schema");
globalThis.components = __providerProxy("components");
globalThis.compact = __providerProxy("compact");
globalThis.cache = __providerProxy("cache");
globalThis.thinking = __providerProxy("thinking");
globalThis.decisions = __providerProxy("decisions");
globalThis.programs = __providerProxy("programs");
globalThis.prewalk = __providerProxy("prewalk");
globalThis.jev = __providerProxy("jev");
const __createActor = async (args = {}) => {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("agents.create expects an options object");
  }
  const request = { ...args };
  const validWhile = request.validWhile;
  if (validWhile !== undefined) {
    if (typeof validWhile !== "function") {
      throw new TypeError("agents.create validWhile must be a pure predicate function");
    }
    const source = Function.prototype.toString.call(validWhile);
    if (source.trimStart().startsWith("async")) {
      throw new TypeError("agents.create validWhile must be synchronous");
    }
    request.validWhile = { version: 1, source };
  }
  return __call("agents.create", request);
};
const __handoff = async (args = {}) => {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("agents.handoff expects an options object");
  }
  const request = { ...args };
  const when = request.when;
  delete request.when;
  if (when !== undefined) {
    if (typeof when !== "function") {
      throw new TypeError("agents.handoff when must be a pure predicate function");
    }
    const decision = when(__handoffFacts());
    if (decision && typeof decision.then === "function") {
      throw new TypeError("agents.handoff when must return a boolean synchronously");
    }
    if (decision !== true) {
      throw new Error("agents.handoff predicate returned false; no agent was started");
    }
  }
  return __call("agents.handoff", request);
};
globalThis.agents = Object.freeze({
  run: (args) => __call("agents.run", args),
  handoff: __handoff,
  spawn: (args) => __call("agents.spawn", args),
  observe: (args) => __call("agents.observe", args),
  wait: (args) => __call("agents.wait", args),
  join: (args) => __call("agents.join", args),
  status: (args) => __call("agents.status", args),
  list: (args = {}) => __call("agents.list", args),
  members: (args = {}) => __call("agents.members", args),
  self: () => __call("agents.self", {}),
  main: () => __call("agents.main", {}),
  sessions: () => __call("agents.sessions", {}),
  peers: () => __call("agents.peers", {}),
  departed: (args = {}) => __call("agents.departed", args),
  definitions: () => __call("agents.definitions", {}),
  subscribe: (args) => __call("agents.subscribe", args),
  subscriptions: (args = {}) => __call("agents.subscriptions", args),
  unsubscribe: (args) => __call("agents.unsubscribe", args),
  models: (args = {}) => __call("agents.models", args),
  stop: (args) => __call("agents.stop", args),
  cleanup: (args) => __call("agents.cleanup", args),
  sleep: (args) => __call("agents.sleep", args),
  wake: (args) => __call("agents.wake", args),
  create: __createActor,
  ask: (args) => __call("agents.ask", args),
  tell: (args) => __call("agents.tell", args),
  steer: (args) => __call("agents.steer", args),
  followUp: (args) => __call("agents.followUp", args),
  setSteeringMode: (args) => __call("agents.setSteeringMode", args),
  setFollowUpMode: (args) => __call("agents.setFollowUpMode", args),
  compact: (args) => __call("agents.compact", args),
  actorStatus: (args) => __call("agents.actorStatus", args),
  setModel: (args) => __call("agents.setModel", args),
  switchModel: (args) => __call("agents.switchModel", args),
  setThinking: (args) => __call("agents.setThinking", args),
  setTools: (args) => __call("agents.setTools", args),
  setEvents: (args) => __call("agents.setEvents", args),
  setDeliveryPolicy: (args) => __call("agents.setDeliveryPolicy", args),
  clearMessages: (args) => __call("agents.clearMessages", args),
  setInstructions: (args) => __call("agents.setInstructions", args),
  actors: (args = {}) => __call("agents.actors", args),
  messages: (args) => __call("agents.messages", args),
  remove: (args) => __call("agents.remove", args),
  // Keyword keys for the actor-template routes, spelled as the provider,
  // audit projection, and docs already spell them.
  "import": (args) => __call("agents.import", args),
  "export": (args) => __call("agents.export", args),
  log: (args) => __call("agents.log", args),
});
globalThis.mesh = Object.freeze({
  self: () => __call("mesh.self", {}),
  publish: (args) => __call("mesh.publish", args),
  read: (args = {}) => __call("mesh.read", args),
  members: (args = {}) => __call("mesh.members", args),
  get: (args) => __call("mesh.get", args),
  list: (args = {}) => __call("mesh.list", args),
  put: (args) => __call("mesh.put", args),
  delete: (args) => __call("mesh.delete", args),
  scheduled: (args = {}) => __call("mesh.scheduled", args),
  unschedule: (args) => __call("mesh.unschedule", args),
  grant: (args) => __call("mesh.grant", args),
  revoke: (args) => __call("mesh.revoke", args),
  grants: () => __call("mesh.grants", {}),
});
// The mcp proxy itself stays schema-less — the registry validates args at
// dispatch — but guestTypeDeclarations renders per-server argument types from
// the live descriptor cache (runtime/dynamic-guest-types.ts), so known tools
// fail type-check on argument-shape mistakes before this proxy ever runs.
globalThis.mcp = new Proxy({}, {
  get(_target, server) {
    if (server === "then") return undefined;
    if (server === "servers") return () => __call("mcp.$servers", {});
    if (server === "reload") return () => __call("mcp.$reload", {});
    if (server === "register") return (args) => __call("mcp.$register", args);
    if (server === "call") return (args) => __call("mcp.$call", args);
    return new Proxy({}, {
      get(_serverTarget, tool) {
        if (tool === "then") return undefined;
        return (args = {}) => __call("mcp." + String(server) + "." + String(tool), args);
      },
    });
  },
});
let __workflowSpentTokens = 0;
let __workflowBudgetTotal = Number.isFinite(globalThis.__fabricTokenBudget)
  ? Math.max(0, globalThis.__fabricTokenBudget)
  : Number.POSITIVE_INFINITY;
globalThis.__fabricConfigureTurn = (strings, budget) => {
  delete globalThis.__fabricConfigureTurn;
  if (strings && typeof strings === "object") __piStrings = strings;
  __workflowBudgetTotal = Number.isFinite(budget)
    ? Math.max(0, budget)
    : Number.POSITIVE_INFINITY;
};
const __recordAgentUsage = (result) => {
  const usage = result && result.usage;
  if (usage) __workflowSpentTokens += Number(usage.input || 0) + Number(usage.output || 0);
  return result;
};
const __workflowAgent = async (prompt, options = {}) => {
  if (__workflowSpentTokens >= __workflowBudgetTotal) {
    throw new Error("Fabric workflow token budget exhausted");
  }
  const { label, ...agentOptions } = options;
  const workerName = String(label || agentOptions.name || "Fabric workflow agent");
  const result = __recordAgentUsage(await agents.run({
    ...agentOptions,
    ...(label && !agentOptions.name ? { name: label } : {}),
    task: prompt,
  }));
  if (!result || result.status !== "completed") {
    const reason = result && result.error ? result.error : "agent did not complete";
    throw new Error(workerName + " failed: " + reason);
  }
  return result.value !== undefined ? result.value : result.text;
};
// Budget-aware agents.run used by council.run and rlm.query so their usage is
// counted in budget.spent() and the tokenBudget guard can preempt them, just
// like workflow.agent(). Without this, councils bypass the budget entirely.
const __budgetedRun = async (args) => {
  if (__workflowSpentTokens >= __workflowBudgetTotal) {
    throw new Error("Fabric workflow token budget exhausted");
  }
  return __recordAgentUsage(await agents.run(args));
};
let __nextWorkflowSpanId = 0;
const __workflowSpanMetadata = (kind, items, options, stageCount) => {
  const itemCount = Array.isArray(items) ? items.length : undefined;
  let concurrency;
  if (kind === "parallel" && itemCount !== undefined) {
    if (itemCount === 0) concurrency = 0;
    else {
      const concurrencyOpt = typeof options === "number" ? { concurrency: options } : options ?? {};
      const requested = Number(concurrencyOpt.concurrency ?? itemCount);
      if (Number.isFinite(requested) && requested >= 1) {
        concurrency = Math.max(1, Math.min(itemCount, Math.floor(requested)));
      }
    }
  }
  return {
    kind,
    ...(itemCount !== undefined ? { itemCount } : {}),
    ...(stageCount !== undefined ? { stageCount } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
  };
};
const __withWorkflowSpan = async (metadata, body) => {
  const id = "span-" + __nextWorkflowSpanId++;
  await __call("fabric.$spanStart", { id, ...metadata });
  try {
    const value = await body();
    await __call("fabric.$spanEnd", { id, outcome: "succeeded" });
    return value;
  } catch (error) {
    try { await __call("fabric.$spanEnd", { id, outcome: "failed" }); } catch { /* preserve the workflow error */ }
    throw error;
  }
};
const __runParallel = async (thunks, options) => {
  if (!Array.isArray(thunks) || thunks.some((thunk) => typeof thunk !== "function")) {
    throw new TypeError("workflow.parallel expects an array of functions or (items, mapper)");
  }
  if (thunks.length === 0) return [];
  const concurrencyOpt = typeof options === "number" ? { concurrency: options } : options ?? {};
  const requestedConcurrency = Number(concurrencyOpt.concurrency ?? thunks.length);
  if (!Number.isFinite(requestedConcurrency) || requestedConcurrency < 1) {
    throw new RangeError("workflow.parallel concurrency must be a positive finite number");
  }
  const concurrency = Math.max(1, Math.min(thunks.length || 1, Math.floor(requestedConcurrency)));
  const results = new Array(thunks.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < thunks.length) {
      const index = cursor++;
      results[index] = await thunks[index]();
    }
  }));
  return results;
};
const __workflowParallel = async (items, arg2, arg3) => {
  const options = typeof arg2 === "function" ? arg3 : arg2;
  return __withWorkflowSpan(
    __workflowSpanMetadata("parallel", items, options),
    async () => {
      if (typeof arg2 === "function") {
        if (!Array.isArray(items)) throw new TypeError("workflow.parallel expects an array as the first argument");
        return __runParallel(items.map((item, index) => () => arg2(item, index)), arg3);
      }
      return __runParallel(items, arg2);
    },
  );
};
const __workflowPipeline = async (items, ...stages) =>
  __withWorkflowSpan(
    __workflowSpanMetadata("pipeline", items, undefined, stages.length),
    async () => {
      if (!Array.isArray(items) || stages.some((stage) => typeof stage !== "function")) {
        throw new TypeError("workflow.pipeline expects an array followed by stage functions");
      }
      return __workflowParallel(items.map((original, index) => async () => {
        let value = original;
        for (const stage of stages) value = await stage(value, original, index);
        return value;
      }));
    },
  );
globalThis.workflow = Object.freeze({
  agent: __workflowAgent,
  parallel: __workflowParallel,
  pipeline: __workflowPipeline,
  configure: (args) => __call("fabric.$configure", args),
  phase: (nameOrInput, options = {}) => {
    const input =
      nameOrInput && typeof nameOrInput === "object" && !Array.isArray(nameOrInput)
        ? { ...nameOrInput }
        : { ...options, name: nameOrInput };
    return __call("fabric.$phase", input);
  },
  item: (args) => __call("fabric.$item", args),
  event: (args) => __call("fabric.$event", args),
  log: (...values) => print(...values),
  budget: Object.freeze({
    total: __workflowBudgetTotal,
    spent: () => __workflowSpentTokens,
    remaining: () => Math.max(0, __workflowBudgetTotal - __workflowSpentTokens),
  }),
});
globalThis.agent = __workflowAgent;
globalThis.parallel = __workflowParallel;
globalThis.pipeline = __workflowPipeline;
globalThis.phase = workflow.phase;
globalThis.log = workflow.log;
globalThis.budget = workflow.budget;
globalThis.rlm = Object.freeze({
  query: (args) => {
    if (args && args.runner && args.runner !== "pi" && args.runner !== "pi-durable") {
      throw new Error("rlm.query requires a Pi runner (pi-durable or pi) for recursive Fabric");
    }
    return __budgetedRun({ ...args, runner: args?.runner ?? "pi-durable", recursive: true });
  },
});
globalThis.council = Object.freeze({
  async run(args) {
    const { task, roles, synthesize = true, ...agentOptions } = args;
    const results = await Promise.all(roles.map((role) => __budgetedRun({
      ...agentOptions,
      name: role,
      task: "Act as the " + role + " council member. Independently analyze this task:\\n\\n" + task,
    })));
    if (!synthesize) return results;
    return __budgetedRun({
      ...agentOptions,
      name: "council-synthesizer",
      task: "Synthesize the council's independent reports into one decision. Preserve disagreements and cite which role raised each concern.\\n\\nTask:\\n" + task + "\\n\\nReports:\\n" + JSON.stringify(results),
    });
  },
});
globalThis.console = Object.freeze({ log: print, info: print, warn: print, error: print, debug: print });
const __timerCallbacks = new Map();
let __nextTimerId = 1;
globalThis.setTimeout = (callback, ms = 0) => {
  const id = __nextTimerId++;
  __timerCallbacks.set(id, { callback, interval: false });
  __call("fabric.$timer", { ms }).then(() => {
    const entry = __timerCallbacks.get(id);
    if (!entry) return;
    __timerCallbacks.delete(id);
    try { entry.callback(); } catch { /* swallow timer callback errors */ }
  });
  return id;
};
globalThis.setInterval = (callback, ms = 0) => {
  const id = __nextTimerId++;
  __timerCallbacks.set(id, { callback, interval: true });
  const schedule = () => {
    __call("fabric.$timer", { ms }).then(() => {
      const entry = __timerCallbacks.get(id);
      if (!entry) return;
      try { entry.callback(); } catch { /* swallow timer callback errors */ }
      if (__timerCallbacks.has(id)) schedule();
    });
  };
  schedule();
  return id;
};
globalThis.clearTimeout = (id) => { __timerCallbacks.delete(id); };
globalThis.clearInterval = (id) => { __timerCallbacks.delete(id); };
// Providers other extensions register, as globals named after them. The host
// lists only names src/provider-globals.ts accepts; installing last, and only
// where no global exists, keeps every Fabric and language global intact.
// Each call is tools.call, so it takes the same host path, policy and limits.
const __providerGlobal = (provider) => new Proxy(Object.create(null), {
  get(_target, property) {
    if (typeof property === "symbol" || property === "then" || property === "toJSON") return undefined;
    const ref = provider + "." + property;
    return (args = {}) => {
      if (args === null || typeof args !== "object" || Array.isArray(args)) {
        return Promise.reject(new TypeError(ref + " takes one argument object"));
      }
      return __call("fabric.$call", { ref, args });
    };
  },
  set() { return false; },
  defineProperty() { return false; },
  deleteProperty() { return false; },
});
for (const __name of (typeof __providerGlobals === "undefined" ? [] : __providerGlobals)) {
  if (typeof __name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(__name) || __name in globalThis) continue;
  globalThis[__name] = __providerGlobal(__name);
}
})();
`;

const formatValue = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const jsonText = (value: unknown): string => {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return "null";
  return serialized;
};

const jsonHandle = (
  context: any,
  jsonObject: any,
  jsonParse: any,
  value: unknown,
): any => {
  if (value === undefined) return context.undefined;
  if (value === null) return context.null;
  if (typeof value === "string") return context.newString(value);
  if (typeof value === "boolean") return value ? context.true : context.false;
  if (typeof value === "number") {
    return Number.isFinite(value) ? context.newNumber(value) : context.null;
  }
  const serialized = context.newString(jsonText(value));
  try {
    return context.unwrapResult(context.callFunction(jsonParse, jsonObject, serialized));
  } finally {
    serialized.dispose();
  }
};

const HOST_TASK_SETTLE_GRACE_MS = 250;

// The release-sync WASM variant otherwise exhausts the host stack before
// QuickJS can throw its guest-catchable InternalError.
const QUICKJS_MAX_STACK_SIZE_BYTES = 256 * 1024;
const QUICKJS_GC_LIST_ASSERTION = "list_empty(&rt->gc_obj_list)";

// Preserve an already-computed result for this known Emscripten teardown
// assertion while allowing every unrelated disposal failure to escape.
const disposeQuickJsContext = (context: any): void => {
  try {
    context.dispose();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes(QUICKJS_GC_LIST_ASSERTION) && message.includes("JS_FreeRuntime")) return;
    throw error;
  }
};

const OPAQUE_BLOB_MIN_CHARS = 16_384;
const OPAQUE_BLOB_KEY = "__fabricBlobRef";

/**
 * Sound, zero-dependency, Worker-safe static check: returns true only when
 * every `pi.read(...)` result in `code` is passed through verbatim (into
 * `return`, object/array literals, or `Promise.all([...])` destructuring)
 * without any property access, indexing, `typeof`, concatenation, or
 * function-call inspection inside the guest. Conservatively returns `false`
 * on any ambiguous syntax so the guest receives a normal string.
 */
const canUseOpaqueReadHandles = (code: string): boolean => {
  if (!code.includes("pi.read")) return false;

  type Tok = { kind: "ident" | "punct" | "lit"; text: string };
  const tokens: Tok[] = [];
  const n = code.length;
  let i = 0;
  let canRegex = true;
  const regexKeywords = new Set([
    "return", "throw", "case", "delete", "void", "typeof",
    "in", "instanceof", "of", "new", "await", "yield", "else", "do",
  ]);
  const regexPunct = new Set(["(", "[", "{", ",", ";", ":", "?", "!", "~", "+", "-", "*", "/", "%", "&", "|", "^", "=", "<", ">"]);

  while (i < n) {
    const ch = code[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i = i < n ? i + 2 : n;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      const q = ch;
      i++;
      while (i < n && code[i] !== q) {
        if (code[i] === "\\") i += 2;
        else i++;
      }
      if (i >= n) return false;
      i++;
      tokens.push({ kind: "lit", text: "\"\"" });
      canRegex = false;
      continue;
    }
    if (ch === "`") {
      // Template literal: conservatively bail if it contains `${` interpolation
      // because interpolated variables convert handles to strings.
      i++;
      while (i < n && code[i] !== "`") {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === "$" && code[i + 1] === "{") return false;
        i++;
      }
      if (i >= n) return false;
      i++;
      tokens.push({ kind: "lit", text: "``" });
      canRegex = false;
      continue;
    }
    if (ch === "/" && canRegex) {
      i++;
      let inClass = false;
      while (i < n) {
        const rc = code[i]!;
        if (rc === "\\") { i += 2; continue; }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i++;
          while (i < n && /[a-zA-Z]/.test(code[i]!)) i++;
          break;
        } else if (rc === "\n") return false;
        i++;
      }
      tokens.push({ kind: "lit", text: "//" });
      canRegex = false;
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[\w$]/.test(code[i]!)) i++;
      const text = code.slice(start, i);
      tokens.push({ kind: "ident", text });
      canRegex = regexKeywords.has(text);
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i++;
      while (i < n && /[\w.]/.test(code[i]!)) i++;
      tokens.push({ kind: "lit", text: "0" });
      canRegex = false;
      continue;
    }
    tokens.push({ kind: "punct", text: ch });
    canRegex = regexPunct.has(ch);
    i++;
  }

  // Pair brackets `( )`, `[ ]`, `{ }` and mark `{` that start object literals (not blocks).
  const matchClose = new Map<number, number>();
  const matchOpen = new Map<number, number>();
  const stack: Array<{ ch: string; idx: number }> = [];
  const objectOpeners = new Set<number>();
  const objExprPreceders = new Set(["return", "(", "[", "=", ":", ",", "?", "&&", "||"]);

  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx]!;
    if (t.kind === "punct" && (t.text === "(" || t.text === "[" || t.text === "{")) {
      stack.push({ ch: t.text, idx });
      if (t.text === "{") {
        const prev = tokens[idx - 1];
        if (prev && objExprPreceders.has(prev.text)) objectOpeners.add(idx);
      }
    } else if (t.kind === "punct" && (t.text === ")" || t.text === "]" || t.text === "}")) {
      const top = stack.pop();
      const expected = top?.ch === "(" ? ")" : top?.ch === "[" ? "]" : "}";
      if (!top || t.text !== expected) return false;
      matchClose.set(top.idx, idx);
      matchOpen.set(idx, top.idx);
    }
  }
  if (stack.length > 0) return false;

  // Map each token index to its innermost enclosing opener index (or -1 for top-level).
  const enclosingOpen: number[] = new Array(tokens.length).fill(-1);
  const openStack: number[] = [];
  for (let idx = 0; idx < tokens.length; idx++) {
    if (matchOpen.has(idx)) openStack.pop();
    enclosingOpen[idx] = openStack.length > 0 ? openStack[openStack.length - 1]! : -1;
    if (matchClose.has(idx)) openStack.push(idx);
  }

  const trackedNames = new Set<string>();
  const declTokenIndices = new Set<number>();

  // Expand a range `[start, end]` outward across enclosing `await` and `(...)`.
  const unwrapSpan = (start: number, end: number): [number, number] => {
    let s = start;
    let e = end;
    while (true) {
      if (s > 0 && tokens[s - 1]?.kind === "ident" && tokens[s - 1]?.text === "await") {
        s--;
        continue;
      }
      if (s > 0 && e + 1 < tokens.length && tokens[s - 1]?.text === "(" && matchClose.get(s - 1) === e + 1) {
        s--;
        e++;
        continue;
      }
      break;
    }
    return [s, e];
  };

  const isTerminator = (idx: number): boolean => {
    if (idx >= tokens.length) return true;
    const t = tokens[idx]!;
    return t.kind === "punct" && (t.text === ";" || t.text === "}");
  };

  const isSafeValueSpan = (start: number, end: number): boolean => {
    const [s, e] = unwrapSpan(start, end);
    const prev = s > 0 ? tokens[s - 1] : undefined;
    const next = e + 1 < tokens.length ? tokens[e + 1] : undefined;

    // 1. `return <expr>`
    if (prev?.kind === "ident" && prev.text === "return") {
      return isTerminator(e + 1) || next?.kind === "ident";
    }

    // 2. Variable declaration: `const|let|var x = <expr>` or `const [a, b] = <expr>`
    if (prev?.kind === "punct" && prev.text === "=") {
      const beforeEq = s - 2;
      if (beforeEq >= 1) {
        // Simple identifier (optionally with `: Type` skipped only for single ident)
        if (tokens[beforeEq]?.kind === "ident") {
          const kw = tokens[beforeEq - 1];
          if (kw?.kind === "ident" && (kw.text === "const" || kw.text === "let" || kw.text === "var")) {
            if (!isTerminator(e + 1) && next?.kind !== "ident") return false;
            trackedNames.add(tokens[beforeEq]!.text);
            declTokenIndices.add(beforeEq);
            return true;
          }
        }
        // Array destructuring: `const [a, b] = await Promise.all([...])`
        if (tokens[beforeEq]?.kind === "punct" && tokens[beforeEq]?.text === "]") {
          const openArr = matchOpen.get(beforeEq);
          if (openArr !== undefined && openArr >= 1) {
            const kw = tokens[openArr - 1];
            if (kw?.kind === "ident" && (kw.text === "const" || kw.text === "let" || kw.text === "var")) {
              if (!isTerminator(e + 1) && next?.kind !== "ident") return false;
              let expectIdent = true;
              for (let k = openArr + 1; k < beforeEq; k++) {
                const kt = tokens[k]!;
                if (kt.kind === "punct" && kt.text === ",") {
                  if (expectIdent) return false;
                  expectIdent = true;
                } else if (expectIdent && kt.kind === "ident") {
                  trackedNames.add(kt.text);
                  declTokenIndices.add(k);
                  expectIdent = false;
                } else {
                  return false;
                }
              }
              return true;
            }
          }
        }
      }
      return false;
    }

    // 3. Direct element of an array literal `[..., <expr>, ...]` (including `Promise.all([...])`)
    const enc = enclosingOpen[s] ?? -1;
    if (enc >= 0 && tokens[enc]?.text === "[") {
      const okBefore = prev?.text === "[" || prev?.text === ",";
      const okAfter = next?.text === "," || next?.text === "]";
      if (!okBefore || !okAfter) return false;
      const arrClose = matchClose.get(enc)!;
      // If this array is the sole argument to `Promise.all([...])`, verify `Promise.all(...)` itself is safe!
      if (
        enc >= 4 &&
        tokens[enc - 1]?.text === "(" &&
        matchClose.get(enc - 1) === arrClose + 1 &&
        tokens[enc - 2]?.kind === "ident" && tokens[enc - 2]?.text === "all" &&
        tokens[enc - 3]?.kind === "punct" && tokens[enc - 3]?.text === "." &&
        tokens[enc - 4]?.kind === "ident" && tokens[enc - 4]?.text === "Promise"
      ) {
        return isSafeValueSpan(enc - 4, arrClose + 1);
      }
      return true;
    }

    // 4. Direct property value in an object literal `{ key: <expr> }`
    if (enc >= 0 && objectOpeners.has(enc)) {
      const okBefore = prev?.text === ":";
      const okAfter = next?.text === "," || next?.text === "}";
      return okBefore && okAfter;
    }

    return false;
  };

  let sawRead = false;
  for (let idx = 0; idx < tokens.length - 3; idx++) {
    if (
      tokens[idx]?.kind === "ident" && tokens[idx]?.text === "pi" &&
      tokens[idx + 1]?.kind === "punct" && tokens[idx + 1]?.text === "." &&
      tokens[idx + 2]?.kind === "ident" && tokens[idx + 2]?.text === "read" &&
      tokens[idx + 3]?.kind === "punct" && tokens[idx + 3]?.text === "("
    ) {
      if (idx > 0 && tokens[idx - 1]?.text === ".") return false;
      const closeParen = matchClose.get(idx + 3);
      if (closeParen === undefined) return false;
      sawRead = true;
      if (!isSafeValueSpan(idx, closeParen)) return false;
    }
  }
  if (!sawRead) return false;
  if (trackedNames.size === 0) return true;

  // Verify every non-declaration reference to a tracked variable is a safe pass-through.
  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx]!;
    if (t.kind !== "ident" || !trackedNames.has(t.text)) continue;
    if (declTokenIndices.has(idx)) continue;
    const prev = idx > 0 ? tokens[idx - 1] : undefined;
    const next = idx + 1 < tokens.length ? tokens[idx + 1] : undefined;
    const enc = enclosingOpen[idx] ?? -1;

    // Property access on another object (`other.<trackedName>`) is not a reference to the variable.
    if (prev?.kind === "punct" && prev.text === ".") continue;
    // Property key in an object literal (`{ <trackedName>: expr }`) is not a read of the variable.
    if (enc >= 0 && objectOpeners.has(enc) && (prev?.text === "{" || prev?.text === ",") && next?.text === ":") {
      continue;
    }
    // Shorthand property in an object literal (`{ <trackedName> }`).
    if (enc >= 0 && objectOpeners.has(enc) && (prev?.text === "{" || prev?.text === ",") && (next?.text === "," || next?.text === "}")) {
      continue;
    }
    // Property value in an object literal (`{ key: <trackedName> }`).
    if (enc >= 0 && objectOpeners.has(enc) && prev?.text === ":" && (next?.text === "," || next?.text === "}")) {
      continue;
    }
    // Array literal element (`[ <trackedName> ]`).
    if (enc >= 0 && tokens[enc]?.text === "[" && (prev?.text === "[" || prev?.text === ",") && (next?.text === "," || next?.text === "]")) {
      continue;
    }
    // Direct return (`return <trackedName>;`).
    if (prev?.kind === "ident" && prev.text === "return" && (isTerminator(idx + 1) || next?.kind === "ident")) {
      continue;
    }
    return false;
  }

  return true;
};

interface StandbyQuickJsSlot {
  setupKey: string;
  instance: QuickJsInstance;
  context: any;
  jsonObject: any;
  jsonParse: any;
  setHostHandler(fn: ((refHandle: any, argsHandle: any) => any) | undefined): void;
  setPrintHandler(fn: ((...handles: any[]) => void) | undefined): void;
  dispose(): void;
}

export class QuickJsRuntime {
  readonly #wasmModule: WebAssembly.Module | undefined;
  #standby: StandbyQuickJsSlot | undefined;
  #standbyBuild: { setupKey: string; done: Promise<void> } | undefined;
  #replenishTimer: ReturnType<typeof setTimeout> | undefined;
  #disposed = false;

  constructor(options: QuickJsRuntimeOptions = {}) {
    this.#wasmModule = options.wasmModule;
  }

  /** Pre-warm the QuickJS WASM module and a 1-deep single-use standby context during streaming. */
  prewarm(setupOptions: {
    piToolCanonicalFields?: Record<string, string[]>;
    nativeStoreEnabled?: boolean;
    codemodeProfile?: "additive" | "native";
    nativeToolsEnabled?: boolean;
    providerGlobals?: readonly string[];
  } = {}): void {
    if (this.#disposed) return;
    const setupKey = guestSetupSource(
      setupOptions.piToolCanonicalFields,
      setupOptions.nativeStoreEnabled,
      setupOptions.codemodeProfile,
      setupOptions.nativeToolsEnabled,
      setupOptions.providerGlobals,
    );
    this.#startStandby(setupKey);
  }

  /** Builds the standby slot on its own instance; the newest request wins. */
  #startStandby(setupKey: string): void {
    if (this.#standby?.setupKey === setupKey || this.#standbyBuild?.setupKey === setupKey) return;
    const build = { setupKey, done: Promise.resolve() };
    this.#standbyBuild = build;
    build.done = createQuickJsInstance(this.#wasmModule).then((instance) => {
      if (this.#disposed || this.#standbyBuild !== build) return;
      this.#disposeStandby();
      this.#standby = this.#buildStandbySlot(instance, setupKey);
    }).catch(() => {
      // Pre-warm is opportunistic; normal execute builds a fresh context.
    }).finally(() => {
      if (this.#standbyBuild === build) this.#standbyBuild = undefined;
    });
  }

  dispose(): void {
    if (this.#replenishTimer !== undefined) {
      clearTimeout(this.#replenishTimer);
      this.#replenishTimer = undefined;
    }
    this.#standbyBuild = undefined;
    this.#disposeStandby();
  }

  #disposeStandby(): void {
    const slot = this.#standby;
    this.#standby = undefined;
    if (slot) {
      try { slot.dispose(); } catch { /* best effort */ }
    }
  }

  #buildStandbySlot(instance: QuickJsInstance, setupKey: string): StandbyQuickJsSlot {
    const context = instance.module.newContext();
    const jsonObject = context.getProp(context.global, "JSON");
    const jsonParse = context.getProp(jsonObject, "parse");
    let hostHandler: ((refHandle: any, argsHandle: any) => any) | undefined;
    let printHandler: ((...handles: any[]) => void) | undefined;
    try {
      const hostFunction = context.newFunction("__fabricHostCall", (refHandle: any, argsHandle: any) => {
        if (!hostHandler) return context.undefined;
        return hostHandler(refHandle, argsHandle);
      });
      context.setProp(context.global, "__fabricHostCall", hostFunction);
      hostFunction.dispose();

      const printFunction = context.newFunction("print", (...handles: any[]) => {
        printHandler?.(...handles);
      });
      context.setProp(context.global, "print", printFunction);
      printFunction.dispose();

      const emptyStrings = context.newObject();
      context.setProp(context.global, "π", emptyStrings);
      emptyStrings.dispose();
      const budget = context.newNumber(Number.POSITIVE_INFINITY);
      context.setProp(context.global, "__fabricTokenBudget", budget);
      budget.dispose();

      const setupResult = context.evalCode(setupKey, "pi-fabric-setup.js");
      if (setupResult.error) {
        const message = formatValue(context.dump(setupResult.error));
        setupResult.error.dispose();
        throw new Error(message);
      }
      setupResult.value.dispose();
    } catch (error) {
      jsonParse.dispose();
      jsonObject.dispose();
      disposeQuickJsContext(context);
      throw error;
    }
    return {
      setupKey,
      instance,
      context,
      jsonObject,
      jsonParse,
      setHostHandler(fn) { hostHandler = fn; },
      setPrintHandler(fn) { printHandler = fn; },
      dispose() {
        hostHandler = undefined;
        printHandler = undefined;
        jsonParse.dispose();
        jsonObject.dispose();
        disposeQuickJsContext(context);
      },
    };
  }

  #scheduleStandbyReplenish(setupKey: string): void {
    if (this.#disposed || this.#standby?.setupKey === setupKey || this.#replenishTimer !== undefined) return;
    const timer = setTimeout(() => {
      this.#replenishTimer = undefined;
      if (!this.#disposed) this.#startStandby(setupKey);
    }, 0);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    this.#replenishTimer = timer;
  }

  async execute(
    code: string,
    hostCall: FabricHostCall,
    options: FabricSandboxOptions,
  ): Promise<FabricSandboxResult> {
    if (options.signal?.aborted) {
      return {
        value: undefined,
        logs: [],
        terminationReason: "aborted",
        error: "Execution cancelled",
      };
    }
    const providedStrings = options.strings ?? {};
    const missingKeys = (options.payloadKeys ?? referencedPiKeys(code)).filter((key) => !(key in providedStrings));
    if (missingKeys.length > 0) {
      const provided = Object.keys(options.strings ?? {});
      return {
        value: undefined,
        logs: [],
        terminationReason: "runtime_error",
        error:
          "Pre-execution check: " + missingKeys.map((key) => "π." + key).join(", ")
          + (missingKeys.length === 1 ? " is referenced in code but its key is missing from the payloads parameter"
            : " are referenced in code but their keys are missing from the payloads parameter")
          + (provided.length ? " (provided: " + provided.join(", ") + ")" : " (none provided)")
          + ". Add payloads: { " + missingKeys.join(": '...', ") + ": '...' } to the fabric_exec arguments, then reference the value as π.<key>."
          + " For large or quote-heavy content, keep it in top-level payloads and reference π.<key> instead of escaping it inside code.",
      };
    }
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1) {
      return {
        value: undefined,
        logs: [],
        terminationReason: "runtime_error",
        error: "QuickJS timeout must be positive",
      };
    }
    if (options.maxLogChars !== undefined && (!Number.isSafeInteger(options.maxLogChars) || options.maxLogChars < 0)) {
      return {
        value: undefined,
        logs: [],
        terminationReason: "runtime_error",
        error: "QuickJS log limit must be a nonnegative safe integer",
      };
    }
    if (
      !Number.isSafeInteger(options.memoryLimitBytes) ||
      options.memoryLimitBytes < 1 ||
      options.memoryLimitBytes > 0xffff_ffff
    ) {
      return {
        value: undefined,
        logs: [],
        terminationReason: "runtime_error",
        error: "QuickJS memory limit must be an integer between 1 byte and 4294967295 bytes (WASM32 maximum)",
      };
    }
    const setupKey = guestSetupSource(
      options.piToolCanonicalFields,
      options.nativeStoreEnabled,
      options.codemodeProfile,
      options.nativeToolsEnabled,
      options.providerGlobals,
    );
    const eligibleStandby = !this.#disposed && options.memoryLimitBytes >= 4 * 1024 * 1024;
    let standbySlot: StandbyQuickJsSlot | undefined;
    // A slot already being built is ready sooner than a second one would be.
    if (eligibleStandby && this.#standbyBuild?.setupKey === setupKey) await this.#standbyBuild.done;
    if (eligibleStandby && this.#standby?.setupKey === setupKey) {
      standbySlot = this.#standby;
      this.#standby = undefined;
    }
    const instance = standbySlot?.instance ?? await createQuickJsInstance(this.#wasmModule);
    const context = standbySlot ? standbySlot.context : instance.module.newContext();
    const runtime = context.runtime;
    const jsonObject = standbySlot ? standbySlot.jsonObject : context.getProp(context.global, "JSON");
    const jsonParse = standbySlot ? standbySlot.jsonParse : context.getProp(jsonObject, "parse");
    const useOpaqueBlobs = !options.journal && canUseOpaqueReadHandles(code);
    const opaqueBlobs = new Map<string, string>();
    let nextBlobId = 1;
    const materializeBlobs = (value: unknown): unknown => {
      if (!useOpaqueBlobs || opaqueBlobs.size === 0 || value === null || typeof value !== "object") return value;
      if (Array.isArray(value)) {
        let changed = false;
        const mapped = value.map((item) => {
          const next = materializeBlobs(item);
          if (next !== item) changed = true;
          return next;
        });
        return changed ? mapped : value;
      }
      const record = value as Record<string, unknown>;
      const blobId = record[OPAQUE_BLOB_KEY];
      if (typeof blobId === "string" && opaqueBlobs.has(blobId) && Object.keys(record).length === 1) {
        return opaqueBlobs.get(blobId);
      }
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(record)) {
        const next = materializeBlobs(v);
        if (next !== v) changed = true;
        out[k] = next;
      }
      return changed ? out : value;
    };
    const toGuestValueHandle = (reference: string, value: unknown): any => {
      if (
        useOpaqueBlobs &&
        reference === "pi.read" &&
        typeof value === "string" &&
        value.length >= OPAQUE_BLOB_MIN_CHARS
      ) {
        const id = `__fb_${nextBlobId++}`;
        opaqueBlobs.set(id, value);
        const obj = context.newObject();
        const idHandle = context.newString(id);
        context.setProp(obj, OPAQUE_BLOB_KEY, idHandle);
        idHandle.dispose();
        return obj;
      }
      return jsonHandle(context, jsonObject, jsonParse, value);
    };
    const executionStartedAt = Date.now();
    let effectiveTimeoutMs = options.timeoutMs;
    let executionDeadlineAt = executionStartedAt + effectiveTimeoutMs;
    let interruptedByDeadline = false;
    let interruptedByCpu = false;
    let cpuDeadlineAt = Infinity;
    const pumpJobs = () => {
      cpuDeadlineAt = Date.now() + (options.maxCpuSliceMs ?? Infinity);
      const jobs = instance.runGuest(() => runtime.executePendingJobs());
      if (instance.exceeded()) stopForMemory();
      return jobs;
    };
    runtime.setMemoryLimit(options.memoryLimitBytes);
    instance.limitGrowth(options.memoryLimitBytes);
    runtime.setMaxStackSize(QUICKJS_MAX_STACK_SIZE_BYTES);
    runtime.setInterruptHandler(() => {
      if (options.signal?.aborted === true || instance.exceeded()) return true;
      if (interruptedByCpu || Date.now() > cpuDeadlineAt) {
        interruptedByCpu = true;
        return true;
      }
      if (Date.now() <= executionDeadlineAt) return false;
      interruptedByDeadline = true;
      return true;
    });
    const emittedSnapshot = (): unknown[] => {
      try {
        const handle = context.getProp(context.global, "__fabricEmitted");
        try { const value = context.dump(handle); return Array.isArray(value) ? value : []; }
        finally { handle.dispose(); }
      } catch { return []; }
    };
    const logs: string[] = [];
    const maxLogChars = options.maxLogChars ?? 100_000;
    let logChars = 0;
    let logsTruncated = false;
    const pendingHostPromises = new Set<any>();
    const hostTasks = new Set<Promise<void>>();
    const pendingTimers = new Set<NodeJS.Timeout>();
    let closing = false;
    let cancelled = false;
    let timedOut = false;
    let timeout: NodeJS.Timeout | undefined;
    let rejectDeadline: ((error: Error) => void) | undefined;
    let abortHandler: (() => void) | undefined;
    let activePromiseHandle: any;
    let executionGate: any;
    let pendingResolution: Promise<any> | undefined;
    const hostAbortController = new AbortController();
    const abortHostCalls = (reason: string): void => {
      if (!hostAbortController.signal.aborted) {
        hostAbortController.abort(fabricControlAbort(reason));
      }
    };

    const rejectExecutionGate = (message: string): void => {
      if (!executionGate || executionGate.alive === false) return;
      const errorHandle = context.newError(message);
      executionGate.reject(errorHandle);
      errorHandle.dispose();
      pumpJobs();
    };

    const timeoutMessage = (): string =>
      interruptedByCpu
        ? `Guest exceeded ${options.maxCpuSliceMs}ms uninterrupted CPU; await host work or program.sleep() in loops`
        : `Execution timed out after ${effectiveTimeoutMs}ms`;
    const memoryMessage = `QuickJS memory limit exceeded (executor.memoryLimitBytes: ${options.memoryLimitBytes})`;
    const guestFailure = (message: string): string => instance.exceeded() ? memoryMessage : message;
    // An interrupted job settles nothing, so end the wait as the deadline does.
    const stopForMemory = (): void => {
      if (closing || cancelled || timedOut) return;
      abortHostCalls(memoryMessage);
      rejectDeadline?.(new Error(memoryMessage));
    };
    const expireDeadline = (): void => {
      if (closing || cancelled || timedOut) return;
      timedOut = true;
      const message = timeoutMessage();
      abortHostCalls(message);
      rejectExecutionGate(message);
      rejectDeadline?.(new Error(message));
    };
    const scheduleDeadline = (): void => {
      if (!rejectDeadline || closing || cancelled || timedOut) return;
      clearTimeout(timeout);
      options.onDeadline?.(Number.isFinite(executionDeadlineAt) ? executionDeadlineAt : undefined);
      if (!Number.isFinite(executionDeadlineAt)) return;
      timeout = setTimeout(expireDeadline, Math.min(2_147_483_647, Math.max(0, executionDeadlineAt - Date.now())));
    };
    const extendExecutionTimeout = (
      ref: string,
      args: Record<string, unknown>,
    ): void => {
      const requestedTimeoutMs = options.minimumTimeoutMsForHostCall?.(ref, args);
      if (
        typeof requestedTimeoutMs !== "number" ||
        !Number.isFinite(requestedTimeoutMs)
      ) {
        return;
      }
      const requestedDurationMs = Math.max(1, Math.floor(requestedTimeoutMs));
      if (humanWait.paused) {
        humanWait.raise(requestedDurationMs);
        return;
      }
      const nextDeadlineAt = Date.now() + requestedDurationMs;
      const nextTimeoutMs = nextDeadlineAt - executionStartedAt;
      if (nextDeadlineAt <= executionDeadlineAt) return;
      effectiveTimeoutMs = nextTimeoutMs;
      executionDeadlineAt = nextDeadlineAt;
      scheduleDeadline();
    };

    const humanWait = new HumanWaitDeadlinePause({
      remainingMs: () => executionDeadlineAt - Date.now(),
      suspend: () => {
        clearTimeout(timeout);
        executionDeadlineAt = Infinity;
        options.onDeadline?.(undefined);
      },
      resume: (remainingMs) => {
        executionDeadlineAt = Date.now() + remainingMs;
        scheduleDeadline();
      },
    });

    // Journal mode (see exec-journal.ts). Each host call gets an issue number,
    // each result is recorded before the guest sees it, and results reach the
    // guest one at a time. On resume, calls wait in `held` until the recorded
    // results are served. The guest clock is the time of the latest result.
    const journal = options.journal;
    let issued = 0;
    let replaying = journal?.resuming === true;
    let logicalNow = journal?.startedAt ?? 0;
    let timerCount = 0;
    const held = new Map<number, { ref: string; args: Record<string, unknown>; promise: any }>();
    let stopReport: string | undefined;
    let journalFailure: string | undefined;
    const failJournal = (error: unknown): void => {
      if (journalFailure !== undefined) return;
      journalFailure = `Fabric could not write its journal: ${error instanceof Error ? error.message : String(error)}`;
      abortHostCalls(journalFailure);
      rejectExecutionGate(journalFailure);
    };
    const errorOutcome = (reference: string, error: unknown): FabricJournalOutcome => {
      const exit = reference === "pi.bash" || reference === "pi.powershell"
        ? piBashExitMetadata(error)
        : undefined;
      const fields = guestErrorFields(error);
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        ...(exit ? { bashExit: exit } : {}),
        ...(fields.length > 0 ? { fields } : {}),
      };
    };
    const deliverOutcome = (promise: any, outcome: FabricJournalOutcome): void => {
      if (outcome.ok) {
        const handle = outcome.json === undefined
          ? context.undefined
          : jsonHandle(context, jsonObject, jsonParse, JSON.parse(outcome.json));
        promise.resolve(handle);
        handle.dispose();
        return;
      }
      const errorHandle = context.newError(outcome.message);
      if (outcome.bashExit) {
        const metadata = jsonHandle(context, jsonObject, jsonParse, outcome.bashExit);
        context.setProp(errorHandle, "__fabricBashExit", metadata);
        metadata.dispose();
      }
      for (const [key, value] of outcome.fields ?? []) {
        const field = context.newNumber(value);
        context.setProp(errorHandle, key, field);
        field.dispose();
      }
      promise.reject(errorHandle);
      errorHandle.dispose();
    };
    // Record a result, hand it to the guest, and let the guest run to idle
    // before any other result arrives. A driver whose complete() returns a
    // promise is waited for: the guest sees the result only after it is saved,
    // and results reach the guest in the order complete() was called.
    let journalTail: Promise<void> | undefined;
    const journalStopped = (promise: any): boolean =>
      closing || promise.alive === false || journalFailure !== undefined || hostAbortController.signal.aborted;
    const recordAndDeliver = (
      seq: number,
      reference: string,
      args: Record<string, unknown>,
      promise: any,
      value: unknown,
      outcome: () => FabricJournalOutcome,
    ): void | Promise<void> => {
      // An aborted call is in flight when the run ends; it is never recorded.
      if (journalStopped(promise)) return;
      let result: FabricJournalOutcome;
      try {
        result = outcome();
      } catch (error) {
        result = errorOutcome(reference, error);
      }
      const deliver = (at: number): void => {
        if (journalStopped(promise)) return;
        logicalNow = at;
        cpuDeadlineAt = Date.now() + (options.maxCpuSliceMs ?? Infinity);
        deliverOutcome(promise, result);
        pumpJobs();
      };
      let saved: number | Promise<number>;
      try {
        saved = journal!.complete(seq, reference, args, value, result);
      } catch (error) {
        failJournal(error);
        return;
      }
      if (typeof saved === "number") {
        deliver(saved);
        return;
      }
      return saved.then(deliver, failJournal);
    };
    const settleJournaled = (
      seq: number,
      reference: string,
      args: Record<string, unknown>,
      promise: any,
      value: unknown,
      outcome: () => FabricJournalOutcome,
    ): void | Promise<void> => {
      const run = (): void | Promise<void> => recordAndDeliver(seq, reference, args, promise, value, outcome);
      const pending = journalTail ? journalTail.then(run) : run();
      if (pending === undefined) return;
      const tail: Promise<void> = pending.catch(failJournal).finally(() => {
        if (journalTail === tail) journalTail = undefined;
      });
      journalTail = tail;
      hostTasks.add(tail);
      void tail.finally(() => hostTasks.delete(tail));
      return tail;
    };
    const startTimer = (seq: number, args: Record<string, unknown>, promise: any): void => {
      const ms = Math.max(0, Number(args.ms ?? 0));
      const timer = setTimeout(() => {
        if (closing || promise.alive === false) return;
        if (journal) {
          settleJournaled(seq, "fabric.$timer", args, promise, undefined, () => ({ ok: true }));
          return;
        }
        promise.resolve(context.undefined);
        pumpJobs();
      }, ms);
      timer.unref?.();
      pendingTimers.add(timer);
      void promise.settled.then(() => pendingTimers.delete(timer));
    };
    const startHostCall = (
      seq: number,
      reference: string,
      args: Record<string, unknown>,
      promise: any,
    ): void => {
      const waitsForHuman = options.isHumanWaitHostCall?.(reference, args) === true;
      if (waitsForHuman) humanWait.enter();
      const call = runAbortable(hostAbortController.signal, () =>
        journal
          ? hostCall(reference, args, hostAbortController.signal, (wait) => humanWait.run(wait), { seq })
          : hostCall(reference, args, hostAbortController.signal, (wait) => humanWait.run(wait)),
      )
        .finally(() => {
          if (waitsForHuman) humanWait.leave();
        });
      const task = journal
        ? call
          .then(
            (value) => settleJournaled(seq, reference, args, promise, value, () => ({
              ok: true,
              ...(value === undefined ? {} : { json: jsonText(value) }),
            })),
            (error) => settleJournaled(seq, reference, args, promise, undefined, () => errorOutcome(reference, error)),
          )
          .catch(failJournal)
        : call
          .then((value) => {
            if (closing || promise.alive === false) return;
            cpuDeadlineAt = Date.now() + (options.maxCpuSliceMs ?? Infinity);
            const handle = toGuestValueHandle(reference, value);
            promise.resolve(handle);
            handle.dispose();
          })
          .catch((error) => {
            if (closing || promise.alive === false) return;
            deliverOutcome(promise, errorOutcome(reference, error));
          })
          .finally(() => {
            if (!closing) pumpJobs();
          });
      hostTasks.add(task);
      void task.finally(() => hostTasks.delete(task));
    };
    // Ask whether a call that may have run should run again. Only a yes repeats
    // it; a no, a dismissal, a failure, or a stopped program keeps the stop.
    const confirmRepeat = async (question: string): Promise<boolean> => {
      const confirm = options.confirmRepeat;
      if (!confirm) return false;
      if (confirm.pausesDeadline) humanWait.enter();
      try {
        return await confirm.ask(question, hostAbortController.signal) === true;
      } catch {
        return false;
      } finally {
        if (confirm.pausesDeadline) humanWait.leave();
      }
    };
    // Serve recorded results in their recorded order, then decide the calls
    // still waiting: a stop ends the program, otherwise they run live.
    const replayJournal = async (driver: FabricJournalDriver): Promise<string | undefined> => {
      for (const delivery of driver.replay) {
        if (cancelled || timedOut || closing) return undefined;
        const call = held.get(delivery.seq);
        if (!call || call.ref !== delivery.ref || driver.digest(call.args) !== delivery.digest) {
          const actual = call ?? [...held.entries()].sort(([left], [right]) => left - right)[0]?.[1];
          return driver.diverged(delivery, actual ? { ref: actual.ref, args: actual.args } : undefined);
        }
        held.delete(delivery.seq);
        try {
          await runAbortable(hostAbortController.signal, () => driver.served(delivery, call.args, hostAbortController.signal));
        } catch (error) {
          // A failed restore stops the run like a divergence: nothing after it runs.
          return error instanceof Error ? error.message : String(error);
        }
        if (cancelled || timedOut || closing || call.promise.alive === false) return undefined;
        logicalNow = delivery.at;
        cpuDeadlineAt = Date.now() + (options.maxCpuSliceMs ?? Infinity);
        deliverOutcome(call.promise, delivery.outcome);
        pumpJobs();
      }
      if (cancelled || timedOut || closing) return undefined;
      const waiting = [...held.entries()].sort(([left], [right]) => left - right);
      const stop = driver.frontier(waiting.map(([seq, call]) => ({ seq, ref: call.ref, args: call.args })));
      if (stop !== undefined) {
        // A stopped run keeps holding: no call it issues from here reaches the host.
        if (stop.question === undefined || !(await confirmRepeat(stop.question))) return stop.report;
        if (cancelled || timedOut || closing) return undefined;
      }
      if (cancelled || timedOut || closing) return undefined;
      replaying = false;
      held.clear();
      for (const [seq, call] of waiting) {
        if (call.ref === "fabric.$timer") startTimer(seq, call.args, call.promise);
        else startHostCall(seq, call.ref, call.args, call.promise);
      }
      return undefined;
    };

    try {
      const handleHostCall = (referenceHandle: any, argsHandle: any) => {
        const reference = context.getString(referenceHandle);
        const dumpedArgs = materializeBlobs(context.dump(argsHandle));
        const args =
          typeof dumpedArgs === "object" && dumpedArgs !== null && !Array.isArray(dumpedArgs)
            ? (dumpedArgs as Record<string, unknown>)
            : {};
        const seq = journal ? issued++ : -1;
        extendExecutionTimeout(reference, args);
        const promise = context.newPromise();
        pendingHostPromises.add(promise);
        void promise.settled.then(() => pendingHostPromises.delete(promise));
        if (reference === "fabric.$timer") {
          if (timerCount >= (options.maxPendingTimers ?? Infinity)) {
            const errorHandle = context.newError("Guest pending timer limit exceeded");
            promise.reject(errorHandle);
            errorHandle.dispose();
            return promise.handle;
          }
          timerCount++;
          void promise.settled.then(() => {
            timerCount--;
          });
          if (replaying || journalFailure !== undefined) held.set(seq, { ref: reference, args, promise });
          else startTimer(seq, args, promise);
          return promise.handle;
        }
        if (replaying || journalFailure !== undefined) {
          held.set(seq, { ref: reference, args, promise });
          return promise.handle;
        }
        startHostCall(seq, reference, args, promise);
        return promise.handle;
      };

      const handlePrint = (...handles: any[]) => {
        if (logsTruncated) return;
        const line = handles.map((handle) => formatValue(materializeBlobs(context.dump(handle)))).join(" ");
        const remaining = maxLogChars - logChars;
        if (line.length > remaining) {
          if (remaining > 0) logs.push(line.slice(0, remaining));
          logs.push("[Pi Fabric log output truncated]");
          logsTruncated = true;
          return;
        }
        logs.push(line);
        logChars += line.length;
      };

      if (standbySlot) {
        standbySlot.setHostHandler(handleHostCall);
        standbySlot.setPrintHandler(handlePrint);
        const configureFn = context.getProp(context.global, "__fabricConfigureTurn");
        const strings = jsonHandle(context, jsonObject, jsonParse, options.strings ?? {});
        const tokenBudget = context.newNumber(options.tokenBudget ?? Number.POSITIVE_INFINITY);
        try {
          const configured = context.callFunction(configureFn, context.global, strings, tokenBudget);
          if (configured.error) {
            const message = formatValue(context.dump(configured.error));
            configured.error.dispose();
            throw new Error(message);
          }
          configured.value.dispose();
        } finally {
          tokenBudget.dispose();
          strings.dispose();
          configureFn.dispose();
        }
      } else {
        const hostFunction = context.newFunction("__fabricHostCall", handleHostCall);
        context.setProp(context.global, "__fabricHostCall", hostFunction);
        hostFunction.dispose();

        const printFunction = context.newFunction("print", handlePrint);
        context.setProp(context.global, "print", printFunction);
        printFunction.dispose();

        const strings = jsonHandle(context, jsonObject, jsonParse, options.strings ?? {});
        context.setProp(context.global, "π", strings);
        strings.dispose();
        const tokenBudget = context.newNumber(options.tokenBudget ?? Number.POSITIVE_INFINITY);
        context.setProp(context.global, "__fabricTokenBudget", tokenBudget);
        tokenBudget.dispose();

        cpuDeadlineAt = Date.now() + (options.maxCpuSliceMs ?? Infinity);
        const setupResult = context.evalCode(setupKey, "pi-fabric-setup.js");
        if (setupResult.error) {
          const deadlineExceeded = interruptedByDeadline || interruptedByCpu || Date.now() > executionDeadlineAt;
          if (deadlineExceeded) timedOut = true;
          const error = options.signal?.aborted
            ? "Execution cancelled"
            : deadlineExceeded
              ? timeoutMessage()
              : guestFailure(formatValue(context.dump(setupResult.error)));
          setupResult.error.dispose();
          abortHostCalls(error);
          return {
            value: undefined,
            logs,
            terminationReason: options.signal?.aborted
              ? "aborted"
              : deadlineExceeded
                ? "timed_out"
                : "runtime_error",
            error,
          };
        }
        setupResult.value.dispose();
        const delResult = context.evalCode("delete globalThis.__fabricConfigureTurn;", "pi-fabric-setup-clean.js");
        if (delResult.error) delResult.error.dispose();
        else delResult.value.dispose();
      }
      if (journal) {
        // Pin the clock, Math.random, and the time zone so a resume reproduces
        // the program's calls. The guest clock reads `logicalNow`.
        const journalNow = context.newFunction("__fabricJournalNow", () => context.newNumber(logicalNow));
        context.setProp(context.global, "__fabricJournalNow", journalNow);
        journalNow.dispose();
        const shim = context.evalCode(journal.shim, "pi-fabric-journal-shim.js");
        if (shim.error) {
          const message = formatValue(context.dump(shim.error));
          shim.error.dispose();
          throw new Error(`Fabric journal shim failed: ${message}`);
        }
        shim.value.dispose();
      }

      executionGate = context.newPromise();
      context.setProp(context.global, "__fabricExecutionGate", executionGate.handle);
      const guestBundle = options.transpiledCode === undefined
        ? (await import("./transpile.js")).transpileFabricCodeWithSourceMap(code)
        : { code: options.transpiledCode, sourceMap: options.transpiledSourceMap };
      const guestStackMap = createGuestStackMap(guestBundle.sourceMap);
      const guestLineCount = guestBundle.code.split("\n").length;
      const wrappedCode = `${guestBundle.code}\nPromise.race([globalThis.__fabricRun(__piFabricMain), globalThis.__fabricExecutionGate])`;
      cpuDeadlineAt = Date.now() + (options.maxCpuSliceMs ?? Infinity);
      const evaluation = instance.runGuest(() => context.evalCode(wrappedCode, "pi-fabric-guest.js"));
      pumpJobs();
      if (evaluation.error) {
        const deadlineExceeded = interruptedByDeadline || interruptedByCpu || Date.now() > executionDeadlineAt;
        if (deadlineExceeded) timedOut = true;
        const error = options.signal?.aborted
          ? "Execution cancelled"
          : deadlineExceeded
            ? timeoutMessage()
            : guestFailure(remapGuestErrorText(formatValue(context.dump(evaluation.error)), guestStackMap, guestLineCount));
        evaluation.error.dispose();
        abortHostCalls(error);
        return {
          value: undefined,
          logs,
          terminationReason: options.signal?.aborted
            ? "aborted"
            : deadlineExceeded
              ? "timed_out"
              : "runtime_error",
          error,
        };
      }

      activePromiseHandle = evaluation.value;
      const cancellation = new Promise<never>((_resolve, reject) => {
        abortHandler = () => {
          cancelled = true;
          hostAbortController.abort(options.signal?.reason);
          rejectExecutionGate("Execution cancelled");
          reject(new Error("Execution cancelled"));
        };
        if (options.signal?.aborted) abortHandler();
        else options.signal?.addEventListener("abort", abortHandler, { once: true });
      });
      void cancellation.catch(() => undefined);
      const deadline = new Promise<never>((_resolve, reject) => {
        rejectDeadline = reject;
        scheduleDeadline();
      });
      // A resume can expire before the race below attaches its handler.
      void deadline.catch(() => undefined);
      pendingResolution = context.resolvePromise(activePromiseHandle);
      pumpJobs();
      // Restoration is execution too: a stalled hook must not hold the caller
      // past cancellation/deadline, nor touch QuickJS after its context closes.
      const execution = (async () => {
        if (journal?.resuming) {
          const report = await replayJournal(journal);
          if (report !== undefined && !cancelled && !timedOut && !closing) {
            stopReport = report;
            abortHostCalls(report);
            rejectExecutionGate(report);
          }
        }
        return pendingResolution;
      })();
      const resolution = await Promise.race([execution, deadline, cancellation]);
      pendingResolution = undefined;
      activePromiseHandle.dispose();
      activePromiseHandle = undefined;
      const stopped = stopReport ?? journalFailure;
      if (stopped !== undefined) {
        if (resolution.error) resolution.error.dispose();
        else resolution.value.dispose();
        return {
          value: undefined,
          logs,
          emitted: emittedSnapshot(),
          terminationReason: "runtime_error",
          error: stopped,
        };
      }
      if (resolution.error) {
        const deadlineExceeded = timedOut || interruptedByDeadline || interruptedByCpu || Date.now() > executionDeadlineAt;
        if (deadlineExceeded) timedOut = true;
        const error = options.signal?.aborted
          ? "Execution cancelled"
          : deadlineExceeded
            ? timeoutMessage()
            : guestFailure(remapGuestErrorText(formatValue(context.dump(resolution.error)), guestStackMap, guestLineCount));
        resolution.error.dispose();
        const emittedHandle = context.getProp(context.global, "__fabricEmitted");
        const emitted = context.dump(emittedHandle) as unknown[];
        emittedHandle.dispose();
        abortHostCalls(error);
        return {
          value: undefined,
          logs,
          emitted,
          terminationReason: options.signal?.aborted
            ? "aborted"
            : deadlineExceeded
              ? "timed_out"
              : "runtime_error",
          error,
        };
      }
      const value = materializeBlobs(context.dump(resolution.value));
      resolution.value.dispose();
      const emittedHandle = context.getProp(context.global, "__fabricEmitted");
      const emitted = context.dump(emittedHandle) as unknown[];
      emittedHandle.dispose();
      return { value, logs, emitted, terminationReason: "completed" };
    } catch (error) {
      const deadlineExceeded = timedOut || interruptedByDeadline || interruptedByCpu || Date.now() > executionDeadlineAt;
      if (deadlineExceeded) timedOut = true;
      abortHostCalls(error instanceof Error ? error.message : String(error));
      return {
        value: undefined,
        logs,
        emitted: emittedSnapshot(),
        terminationReason: cancelled ? "aborted" : deadlineExceeded ? "timed_out" : "runtime_error",
        error: cancelled
          ? "Execution cancelled"
          : deadlineExceeded
            ? timeoutMessage()
            : guestFailure(error instanceof Error ? error.message : String(error)),
      };
    } finally {
      if (timeout) clearTimeout(timeout);
      for (const timer of pendingTimers) clearTimeout(timer);
      if (abortHandler) options.signal?.removeEventListener("abort", abortHandler);
      if (hostTasks.size > 0) {
        abortHostCalls("Fabric guest execution ended before its host calls settled");
        const settled = await settleWithin(hostTasks, HOST_TASK_SETTLE_GRACE_MS);
        if (!settled) {
          abortHostCalls("Fabric guest execution ended before its host calls settled");
          await settleWithin(hostTasks, HOST_TASK_SETTLE_GRACE_MS);
        }
        pumpJobs();
      }
      closing = true;
      if (timedOut || cancelled || pendingHostPromises.size > 0) {
        const cleanupMessage = cancelled
          ? "Execution cancelled"
          : timedOut
            ? timeoutMessage()
            : "Fabric guest execution ended before its host calls settled";
        if (!hostAbortController.signal.aborted) hostAbortController.abort(fabricControlAbort(cleanupMessage));
        rejectExecutionGate(cleanupMessage);
        const errorHandle = context.newError(cleanupMessage);
        for (const promise of pendingHostPromises) promise.reject(errorHandle);
        errorHandle.dispose();
        pumpJobs();
        await nextMacrotask();
        const settled = await Promise.race<any>([
          pendingResolution ? pendingResolution.catch(() => undefined) : Promise.resolve(undefined),
          new Promise<undefined>((resolve) => {
            const timer = setTimeout(() => resolve(undefined), 1_000);
            timer.unref?.();
          }),
        ]);
        if (settled?.error) settled.error.dispose();
        if (settled?.value) settled.value.dispose();
        for (const promise of pendingHostPromises) {
          if (promise.alive !== false) promise.dispose();
        }
      }
      if (activePromiseHandle?.alive !== false) activePromiseHandle?.dispose();
      if (executionGate?.alive !== false) executionGate?.dispose();
      pumpJobs();
      // Interrupting a job leaks its frame, and QuickJS aborts when it frees a
      // runtime with leaks. Nothing else uses this instance, so a guest stopped
      // for memory is dropped with its whole heap.
      if (instance.exceeded()) {
        standbySlot = undefined;
      } else if (standbySlot) {
        standbySlot.dispose();
      } else {
        jsonParse.dispose();
        jsonObject.dispose();
        disposeQuickJsContext(context);
      }
      if (eligibleStandby && !this.#disposed) {
        this.#scheduleStandbyReplenish(setupKey);
      }
    }
  }
}

/**
 * Finite numeric fields a host error opts to expose on the guest's error
 * object (for example a Jev HTTP status), never its message internals.
 */
function guestErrorFields(error: unknown): Array<[string, number]> {
  const fields = error instanceof Error ? (error as { guestFields?: unknown }).guestFields : undefined;
  if (typeof fields !== "object" || fields === null) return [];
  return Object.entries(fields).filter((entry): entry is [string, number] =>
    /^[a-z][A-Za-z]{0,31}$/.test(entry[0]) && !["message", "name", "stack", "cause"].includes(entry[0]) &&
    typeof entry[1] === "number" && Number.isFinite(entry[1])).slice(0, 8);
}
