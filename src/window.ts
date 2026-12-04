/**
 * Per-window identity for code running in the shared interactive UI host
 * (`pi-fabric/window`). See docs/shared-daemon.md "Per-window identity in the
 * shared UI host". Zero imports: reads the host's window scope through a global
 * registry, so a separately installed copy of this module sees the same windows
 * without loading host runtime modules or allocating AsyncLocalStorage.
 */

const STATE_SYMBOL = Symbol.for("pi-fabric.host-window-scope.v1");

interface WindowScopeRegistry {
  storage?: {
    getStore?: () => { envSnapshot?: () => Readonly<Record<string, string>> } | undefined;
  };
}

export function getWindowEnv(): Readonly<Record<string, string>> | undefined {
  const holder = globalThis as typeof globalThis & { [STATE_SYMBOL]?: WindowScopeRegistry };
  return holder[STATE_SYMBOL]?.storage?.getStore?.()?.envSnapshot?.();
}
