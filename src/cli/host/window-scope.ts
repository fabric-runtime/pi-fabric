import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import type { InteractiveHostWindowIdentity } from "./protocol.js";

/**
 * Per-window process identity for the shared interactive host.
 *
 * One host process runs every window's session, so `process.env` and
 * `process.argv` would otherwise belong to whichever client started the host.
 * The host replaces both with views that resolve through an
 * `AsyncLocalStorage` scope entered for each window: code running on behalf of
 * a window (its session, extensions, and tools) sees that window's terminal
 * identity and launch argv. Node builds a child's environment from the original
 * environment when `options.env` is omitted, so the host also gives every
 * `node:child_process` call made inside a window, without an explicit `env`,
 * the window's view. Code outside every window scope sees the host's own values.
 */

/**
 * Terminal and terminal-multiplexer identity variables every client forwards.
 * Inside a window these always come from that window's client: a variable the
 * client does not have is unset in the window, never the host's value.
 */
export const WINDOW_ENV_NAMES: readonly string[] = Object.freeze([
  "TERM",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "COLORTERM",
  "TERM_SESSION_ID",
  "ITERM_SESSION_ID",
  "WINDOWID",
  "WT_SESSION",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
  "WEZTERM_PANE",
  "WEZTERM_UNIX_SOCKET",
  "KITTY_WINDOW_ID",
  "KITTY_LISTEN_ON",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
]);

/**
 * Client-side extension of {@link WINDOW_ENV_NAMES}: names separated by commas
 * or whitespace, where `PREFIX*` forwards every variable starting with `PREFIX`
 * (for example `PI_FABRIC_WINDOW_ENV="MY_MUX_*,SSH_AUTH_SOCK"`).
 */
export const WINDOW_ENV_EXTRA = "PI_FABRIC_WINDOW_ENV";

/** Host configuration variables a window may never override. */
const RESERVED_PREFIXES = ["PI_FABRIC_", "PI_CODING_AGENT"] as const;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MIN_PATTERN_PREFIX = 2;
const MAX_NAMES = 128;
const MAX_VALUES = 256;
const MAX_VALUE_CHARS = 4096;
const MAX_ARGV_ENTRIES = 4096;
const MAX_ARGV_CHARS = 1024 * 1024;
// C0 controls, DEL, and C1 controls.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

const caseInsensitiveEnv = process.platform === "win32";
const canonical = (name: string): string => (caseInsensitiveEnv ? name.toUpperCase() : name);

const isReserved = (name: string): boolean => {
  const key = canonical(name);
  return name.toLowerCase() === "__proto__" || RESERVED_PREFIXES.some((prefix) => key.startsWith(canonical(prefix)));
};

/** Parse a name list into exact names and `PREFIX*` patterns; drops malformed and reserved entries. */
function parseNames(
  entries: Iterable<unknown>,
  limit = MAX_NAMES,
): { exact: Set<string>; prefixes: string[]; listed: string[] } {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  const listed: string[] = [];
  let count = 0;
  for (const entry of entries) {
    if (count >= limit) break;
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    const isPattern = trimmed.endsWith("*");
    const name = isPattern ? trimmed.slice(0, -1) : trimmed;
    if (!NAME_RE.test(name)) continue;
    if (isPattern) {
      if (name.length < MIN_PATTERN_PREFIX) continue;
      // A pattern may not cover a reserved prefix wholesale (`PI_*`).
      if (RESERVED_PREFIXES.some((prefix) => canonical(prefix).startsWith(canonical(name)))) continue;
      if (isReserved(name)) continue;
      prefixes.push(canonical(name));
    } else {
      if (isReserved(name)) continue;
      exact.add(canonical(name));
    }
    listed.push(trimmed);
    count += 1;
  }
  return { exact, prefixes, listed };
}

export function splitWindowEnvNames(raw: string | undefined): string[] {
  return raw ? raw.split(/[\s,]+/).filter(Boolean) : [];
}

function lookupEnvValue(env: NodeJS.ProcessEnv, targetName: string): string | undefined {
  if (env[targetName] !== undefined) return env[targetName];
  if (!caseInsensitiveEnv) return undefined;
  const targetKey = canonical(targetName);
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && canonical(name) === targetKey) return value;
  }
  return undefined;
}

function sanitizeValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(CONTROL_CHARS_RE, "");
  // An over-long value is dropped, not truncated: a cut socket path or pane id
  // would address the wrong target.
  return cleaned.length <= MAX_VALUE_CHARS ? cleaned : undefined;
}

function sanitizeArgv(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ARGV_ENTRIES) return undefined;
  let total = 0;
  const out: string[] = [];
  for (const arg of value) {
    if (typeof arg !== "string" || arg.includes("\u0000")) return undefined;
    total += arg.length;
    if (total > MAX_ARGV_CHARS) return undefined;
    out.push(arg);
  }
  return out;
}

const BUILTIN_CANONICAL = new Set(WINDOW_ENV_NAMES.map(canonical));

/**
 * Collect this client's per-window identity: the built-in names, any names or
 * patterns listed in {@link WINDOW_ENV_EXTRA}, and the full `process.argv`.
 */
export function collectWindowIdentity(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): InteractiveHostWindowIdentity {
  const extra = splitWindowEnvNames(lookupEnvValue(env, WINDOW_ENV_EXTRA));
  const extraLimit = Math.max(0, MAX_NAMES - WINDOW_ENV_NAMES.length);
  const parsedExtra = parseNames(extra, extraLimit);
  const { exact, prefixes } = parseNames([...WINDOW_ENV_NAMES, ...parsedExtra.listed]);
  const values: Record<string, string> = {};
  let count = 0;
  const entries = Object.entries(env);
  // Emit built-in terminal identity variables first so broad custom wildcards
  // cannot crowd them out at MAX_VALUES.
  for (let pass = 0; pass < 2; pass++) {
    for (const [name, value] of entries) {
      if (count >= MAX_VALUES) break;
      if (value === undefined || !NAME_RE.test(name) || isReserved(name)) continue;
      const key = canonical(name);
      const isBuiltin = BUILTIN_CANONICAL.has(key);
      if (pass === 0) {
        if (!isBuiltin) continue;
      } else {
        if (isBuiltin || (!exact.has(key) && !prefixes.some((prefix) => key.startsWith(prefix)))) continue;
      }
      const clean = sanitizeValue(value);
      if (clean === undefined) continue;
      values[name] = clean;
      count += 1;
    }
  }
  return { env: values, envNames: parsedExtra.listed, argv: [...argv] };
}

/**
 * The argv a window sees when its client sent none (the native proxy, older
 * clients): the runtime, Pi-Fabric's CLI entry (`cli/index.js` beside the host's
 * `cli/host/bootstrap.js`), then the window's own arguments. This is what the
 * Node client and `--isolated` show.
 */
export function hostedWindowArgv(userArgs: readonly string[], hostArgv: readonly string[] = process.argv): string[] {
  const entry = hostArgv[1];
  const isHostBootstrap =
    entry !== undefined && /^bootstrap\.[cm]?[jt]s$/.test(path.basename(entry)) && path.basename(path.dirname(entry)) === "host";
  const cliEntry = isHostBootstrap ? path.join(path.dirname(path.dirname(entry)), `index${path.extname(entry)}`) : entry;
  return [hostArgv[0] ?? process.execPath, ...(cliEntry === undefined ? [] : [cliEntry]), ...userArgs];
}

/** One window's identity, resolved by the host-wide `process.env` and `process.argv` views. */
export class WindowScope {
  #exact = new Set<string>();
  #prefixes: string[] = [];
  #values = new Map<string, { name: string; value: string }>();
  #argv: string[] = [];

  /**
   * Build a scope from an untrusted attach message. Only names in the built-in
   * list or the client's listed names and patterns are copied; values are
   * stripped of control characters and size-capped. When the client sends no
   * usable argv, the window sees `fallbackArgv` (the host's `argv[0..1]`
   * followed by the window's arguments).
   */
  static fromIdentity(
    identity: unknown,
    fallbackArgv: readonly string[],
    extraCoveredNames: readonly string[] = [],
  ): WindowScope {
    const scope = new WindowScope();
    scope.assign(identity, fallbackArgv, extraCoveredNames);
    return scope;
  }

  /** Replace this scope's identity in place (initial attach or explicit reset). */
  assign(identity: unknown, fallbackArgv: readonly string[], extraCoveredNames: readonly string[] = []): void {
    const record = identity && typeof identity === "object" ? (identity as Record<string, unknown>) : {};
    this.assignEnv(identity, extraCoveredNames);
    this.#argv = sanitizeArgv(record.argv) ?? [...fallbackArgv];
  }

  /** Replace only this scope's environment identity (preserving original launch `argv` on reattach). */
  assignEnv(identity: unknown, extraCoveredNames: readonly string[] = []): void {
    const record = identity && typeof identity === "object" ? (identity as Record<string, unknown>) : {};
    const listed = Array.isArray(record.envNames) ? record.envNames : [];
    const { exact, prefixes } = parseNames([...WINDOW_ENV_NAMES, ...listed, ...extraCoveredNames]);
    // Only variables covered by built-ins or this client's own listed names are accepted as values;
    // host-inherited `extraCoveredNames` shadow the daemon's base env without accepting unlisted client vars.
    const accepted = parseNames([...WINDOW_ENV_NAMES, ...listed]);
    const values = new Map<string, { name: string; value: string }>();
    const rawEnv = record.env && typeof record.env === "object" ? (record.env as Record<string, unknown>) : {};
    let count = 0;
    for (const name of Object.keys(rawEnv)) {
      if (count >= MAX_VALUES) break;
      if (!NAME_RE.test(name) || isReserved(name)) continue;
      const key = canonical(name);
      if (!accepted.exact.has(key) && !accepted.prefixes.some((prefix) => key.startsWith(prefix))) continue;
      const value = sanitizeValue(rawEnv[name]);
      if (value === undefined) continue;
      values.set(key, { name, value });
      count += 1;
    }
    this.#exact = exact;
    this.#prefixes = prefixes;
    this.#values = values;
  }

  /** Whether `name` is a per-window variable in this scope. */
  covers(name: string): boolean {
    const key = canonical(name);
    if (this.#exact.has(key)) return true;
    if (!this.#prefixes.some((prefix) => key.startsWith(prefix))) return false;
    return NAME_RE.test(name) && !isReserved(name);
  }

  getEnv(name: string): string | undefined {
    return this.#values.get(canonical(name))?.value;
  }

  hasEnv(name: string): boolean {
    return this.#values.has(canonical(name));
  }

  setEnv(name: string, value: unknown): void {
    if (!this.covers(name)) return;
    const key = canonical(name);
    const existing = this.#values.get(key);
    this.#values.set(key, { name: existing?.name ?? name, value: String(value) });
  }

  deleteEnv(name: string): void {
    this.#values.delete(canonical(name));
  }

  envNames(): string[] {
    return [...this.#values.values()].map((entry) => entry.name);
  }

  /** A frozen copy of the per-window variables this window has set, by their client names. */
  envSnapshot(): Readonly<Record<string, string>> {
    const snapshot: Record<string, string> = {};
    for (const { name, value } of this.#values.values()) snapshot[name] = value;
    return Object.freeze(snapshot);
  }

  get argv(): string[] {
    return this.#argv;
  }

  set argv(value: string[]) {
    this.#argv = value;
  }
}

const STATE_SYMBOL = Symbol.for("pi-fabric.host-window-scope.v1");

interface WindowScopeState {
  storage: AsyncLocalStorage<WindowScope>;
  installed: boolean;
}

function existingState(): WindowScopeState | undefined {
  const holder = globalThis as typeof globalThis & { [STATE_SYMBOL]?: WindowScopeState };
  return holder[STATE_SYMBOL];
}

function state(): WindowScopeState {
  const holder = globalThis as typeof globalThis & { [STATE_SYMBOL]?: WindowScopeState };
  return (holder[STATE_SYMBOL] ??= { storage: new AsyncLocalStorage<WindowScope>(), installed: false });
}

/** The window scope the current async context runs in, if any. */
export function currentWindowScope(): WindowScope | undefined {
  return existingState()?.storage.getStore();
}

/**
 * The per-window variables of the shared-host window the calling code acts for:
 * the built-in names and the client's `PI_FABRIC_WINDOW_ENV` names that the
 * window's terminal set, by name, as a frozen snapshot. Returns `{}` in a window
 * whose terminal set none of them, and `undefined` outside every shared-host
 * window (host boot, `--isolated`, plain Pi).
 *
 * This reads the window scope directly, not the scoped `process.env` view, so an
 * extension can tell "this window has no `TMUX_PANE`" from "not in a shared
 * window" and does not depend on the host's `process.env` replacement.
 */
export function getWindowEnv(): Readonly<Record<string, string>> | undefined {
  return currentWindowScope()?.envSnapshot();
}

/** Run `fn` (and every async continuation it starts) as code acting for `scope`'s window. */
export function runInWindowScope<T>(scope: WindowScope | undefined, fn: () => T): T {
  return scope ? state().storage.run(scope, fn) : fn();
}

/** Run `fn` outside any window scope so host-shared singletons and daemon timers never pin a window. */
export function runOutsideWindowScope<T>(fn: () => T): T {
  const current = existingState();
  return current ? current.storage.exit(fn) : fn();
}

function createEnvView(base: NodeJS.ProcessEnv, storage: AsyncLocalStorage<WindowScope>): NodeJS.ProcessEnv {
  const scoped = (key: string | symbol): WindowScope | undefined => {
    if (typeof key !== "string") return undefined;
    const scope = storage.getStore();
    return scope?.covers(key) ? scope : undefined;
  };
  return new Proxy(base, {
    get(target, key) {
      const scope = scoped(key);
      if (!scope) return Reflect.get(target, key);
      if (scope.hasEnv(key as string)) return scope.getEnv(key as string);
      const proto = Object.getPrototypeOf(target);
      return proto ? Reflect.get(proto, key, target) : undefined;
    },
    set(target, key, value) {
      const scope = scoped(key);
      if (!scope) return Reflect.set(target, key, value);
      scope.setEnv(key as string, value);
      return true;
    },
    has(target, key) {
      const scope = scoped(key);
      if (!scope) return Reflect.has(target, key);
      if (scope.hasEnv(key as string)) return true;
      const proto = Object.getPrototypeOf(target);
      return proto ? Reflect.has(proto, key) : false;
    },
    deleteProperty(target, key) {
      const scope = scoped(key);
      if (!scope) return Reflect.deleteProperty(target, key);
      scope.deleteEnv(key as string);
      return true;
    },
    defineProperty(target, key, descriptor) {
      const scope = scoped(key);
      if (!scope) return Reflect.defineProperty(target, key, descriptor);
      if (!("value" in descriptor)) return false;
      scope.setEnv(key as string, descriptor.value);
      return true;
    },
    getOwnPropertyDescriptor(target, key) {
      const scope = scoped(key);
      if (!scope) return Reflect.getOwnPropertyDescriptor(target, key);
      const value = scope.getEnv(key as string);
      return value === undefined ? undefined : { value, writable: true, enumerable: true, configurable: true };
    },
    ownKeys(target) {
      const scope = storage.getStore();
      const keys = Reflect.ownKeys(target);
      if (!scope) return keys;
      const own = keys.filter((key) => typeof key !== "string" || !scope.covers(key));
      return [...own, ...scope.envNames()];
    },
  });
}

function createArgvView(getBase: () => string[], storage: AsyncLocalStorage<WindowScope>): string[] {
  const target = (): string[] => storage.getStore()?.argv ?? getBase();
  return new Proxy(getBase(), {
    get(_base, key) {
      const argv = target();
      return Reflect.get(argv, key, argv);
    },
    set(_base, key, value) {
      const argv = target();
      return Reflect.set(argv, key, value, argv);
    },
    has(_base, key) {
      return Reflect.has(target(), key);
    },
    deleteProperty(_base, key) {
      return Reflect.deleteProperty(target(), key);
    },
    defineProperty(_base, key, descriptor) {
      return Reflect.defineProperty(target(), key, descriptor);
    },
    getOwnPropertyDescriptor(base, key) {
      const argv = target();
      if (argv === base || key !== "length") return Reflect.getOwnPropertyDescriptor(argv, key);
      // `length` is non-configurable on the proxy target; report the window's value with the target's attributes.
      const own = Reflect.getOwnPropertyDescriptor(base, key)!;
      return { ...own, value: argv.length };
    },
    ownKeys() {
      return Reflect.ownKeys(target());
    },
  });
}

type SpawnFunctionName = "spawn" | "spawnSync" | "execFile" | "execFileSync" | "fork" | "exec" | "execSync";

const isOptionsObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Give one call's arguments an explicit `env` (the window's view) when the caller
 * passed none. `withArgs` functions take `(file, args?, options?, callback?)`;
 * the others take `(command, options?, callback?)`.
 */
function withWindowEnv(args: unknown[], withArgs: boolean): unknown[] {
  const next = [...args];
  const index = withArgs && (Array.isArray(next[1]) || (next[1] == null && next.length > 1)) ? 2 : 1;
  const candidate = next[index];
  if (isOptionsObject(candidate)) {
    if (candidate.env == null) {
      const env = { ...process.env };
      const proto = Object.getPrototypeOf(candidate);
      next[index] =
        proto === Object.prototype || proto === null
          ? { ...candidate, env }
          : Object.assign(Object.create(proto), candidate, { env });
    }
  } else if (candidate == null) {
    next[index] = { env: { ...process.env } };
  } else if (typeof candidate === "function") {
    next.splice(index, 0, { env: { ...process.env } });
  }
  return next;
}

function patchChildProcess(storage: AsyncLocalStorage<WindowScope>): void {
  const target = childProcess as unknown as Record<SpawnFunctionName, (...args: unknown[]) => unknown>;
  const shapes: Record<SpawnFunctionName, boolean> = {
    spawn: true,
    spawnSync: true,
    execFile: true,
    execFileSync: true,
    fork: true,
    exec: false,
    execSync: false,
  };
  for (const [name, withArgs] of Object.entries(shapes) as Array<[SpawnFunctionName, boolean]>) {
    const original = target[name];
    if (typeof original !== "function") continue;
    const wrap = (fn: (...args: unknown[]) => unknown) => {
      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        return fn.apply(this, storage.getStore() ? withWindowEnv(args, withArgs) : args);
      };
      Object.defineProperty(wrapped, "name", { value: fn.name });
      return wrapped;
    };
    const wrapped = wrap(original) as ((...args: unknown[]) => unknown) & { [promisify.custom]?: unknown };
    // promisify(exec/execFile) uses a separate custom implementation that resolves { stdout, stderr }.
    const custom = (original as { [promisify.custom]?: unknown })[promisify.custom];
    if (typeof custom === "function") {
      Object.defineProperty(wrapped, promisify.custom, {
        value: wrap(custom as (...args: unknown[]) => unknown),
        enumerable: false,
        writable: false,
        configurable: true,
      });
    }
    target[name] = wrapped;
  }
  // Update ESM named imports of node:child_process to the wrapped functions.
  syncBuiltinESMExports();
}

/**
 * Replace `process.env` and `process.argv` with window-scoped views, and make
 * `node:child_process` calls inside a window default to the window's view of
 * the environment. Idempotent.
 * Outside every window scope both views read and write the original objects,
 * so host code and child processes spawned outside a window are unaffected.
 */
export function installWindowScopes(): void {
  const current = state();
  if (current.installed) return;
  current.installed = true;
  let baseArgv = process.argv;
  const env = createEnvView(process.env, current.storage);
  const argv = createArgvView(() => baseArgv, current.storage);
  Object.defineProperty(process, "env", { value: env, writable: true, enumerable: true, configurable: true });
  Object.defineProperty(process, "argv", {
    get: () => argv,
    set: (value: string[]) => {
      const scope = current.storage.getStore();
      if (scope) scope.argv = value;
      else baseArgv = value;
    },
    enumerable: true,
    configurable: true,
  });
  patchChildProcess(current.storage);
}

