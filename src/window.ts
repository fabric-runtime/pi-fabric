/**
 * Per-window identity for code running in the shared interactive UI host
 * (`pi-fabric/window`). See docs/shared-daemon.md "Per-window identity in the
 * shared UI host". Lightweight: reads the host's window scope through a global
 * registry, so a separately installed copy of this module sees the same windows.
 */
export { getWindowEnv } from "./cli/host/window-scope.js";
