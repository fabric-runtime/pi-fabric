/**
 * Per-session "background work is running" probes, shared through `globalThis` so the
 * interactive host can ask whether a window's Fabric tasks or agents are still active
 * without importing the extension's module instance.
 */

type BusyProbe = () => boolean;
type SessionIdSource = string | (() => string | undefined);

interface ProbeEntry {
  sessionId: SessionIdSource;
  probe: BusyProbe;
}

const REGISTRY_KEY = Symbol.for("pi-fabric.session-busy-probes.v2");

function registry(): Set<ProbeEntry> {
  const holder = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Set<ProbeEntry> };
  return (holder[REGISTRY_KEY] ??= new Set());
}

function currentId(source: SessionIdSource): string | undefined {
  if (typeof source === "string") return source;
  try {
    return source();
  } catch {
    return undefined;
  }
}

/**
 * Register `probe` for a session. Pass a function for `sessionId` when the owner can switch
 * sessions (/new, /resume, /fork) without registering again. The returned stop removes it.
 */
export function registerSessionBusyProbe(sessionId: SessionIdSource, probe: BusyProbe): () => void {
  const entry: ProbeEntry = { sessionId, probe };
  registry().add(entry);
  return () => {
    registry().delete(entry);
  };
}

/** True when any probe for the session reports work, or throws (an unreadable probe counts as busy). */
export function isSessionBusy(sessionId: string): boolean {
  for (const entry of registry()) {
    if (currentId(entry.sessionId) !== sessionId) continue;
    try {
      if (entry.probe()) return true;
    } catch {
      return true;
    }
  }
  return false;
}
