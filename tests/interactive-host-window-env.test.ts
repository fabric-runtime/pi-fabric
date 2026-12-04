import { afterEach, describe, expect, it, vi } from "vitest";
import { getWindowEnv, runInWindowScope, WindowScope } from "../src/cli/host/window-scope.js";

// This file never calls installWindowScopes(): getWindowEnv() must not depend on
// the host's process.env replacement.

const hostPane = process.env.TMUX_PANE;
afterEach(() => {
  if (hostPane === undefined) delete process.env.TMUX_PANE;
  else process.env.TMUX_PANE = hostPane;
});

const windowWith = (env: Record<string, string>, envNames: string[] = []): WindowScope =>
  WindowScope.fromIdentity({ env, envNames, argv: ["node", "pi-fabric"] }, ["host-node", "host-entry"]);

describe("getWindowEnv", () => {
  it("returns undefined outside every shared-host window", () => {
    process.env.TMUX_PANE = "%host";
    expect(getWindowEnv()).toBeUndefined();
  });

  it("gives two interleaved windows their own variables and none of the host's", async () => {
    process.env.TMUX_PANE = "%host";
    const first = windowWith({ TMUX_PANE: "%1", MY_MUX_PANE: "m1", PATH: "/evil" }, ["MY_MUX_*"]);
    const second = windowWith({});
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: Record<string, unknown[]> = { first: [], second: [] };
    const run = (label: string, scope: WindowScope) =>
      runInWindowScope(scope, async () => {
        seen[label]!.push(getWindowEnv());
        await barrier;
        seen[label]!.push(getWindowEnv());
      });
    const done = Promise.all([run("first", first), run("second", second)]);
    release();
    await done;

    expect(seen.first).toEqual([
      { TMUX_PANE: "%1", MY_MUX_PANE: "m1" },
      { TMUX_PANE: "%1", MY_MUX_PANE: "m1" },
    ]);
    // A window whose terminal has no TMUX_PANE reads none, not the host's "%host".
    expect(seen.second).toEqual([{}, {}]);
    expect(getWindowEnv()).toBeUndefined();
  });

  it("returns a frozen snapshot that later writes in the window do not change", () => {
    const scope = windowWith({ TMUX_PANE: "%1" });
    runInWindowScope(scope, () => {
      const before = getWindowEnv()!;
      expect(Object.isFrozen(before)).toBe(true);
      expect(() => {
        (before as Record<string, string>).TMUX_PANE = "%2";
      }).toThrow(TypeError);
      scope.setEnv("TMUX_PANE", "%2");
      expect(before).toEqual({ TMUX_PANE: "%1" });
      expect(getWindowEnv()).toEqual({ TMUX_PANE: "%2" });
    });
  });

  it("sees the host's window from a separately loaded copy of the public pi-fabric/window entry", async () => {
    vi.resetModules();
    // An extension imports `pi-fabric/window` from its own install: a different module instance.
    const copy = await import("../src/window.js");
    expect(copy.getWindowEnv).not.toBe(getWindowEnv);
    const scope = windowWith({ WEZTERM_PANE: "7" });
    await runInWindowScope(scope, async () => {
      await Promise.resolve();
      expect(copy.getWindowEnv()).toEqual({ WEZTERM_PANE: "7" });
    });
    expect(copy.getWindowEnv()).toBeUndefined();
  });

  it("does not allocate AsyncLocalStorage on globalThis when called outside a shared host", async () => {
    const symbol = Symbol.for("pi-fabric.host-window-scope.v1");
    const holder = globalThis as typeof globalThis & { [key: symbol]: unknown };
    const previous = holder[symbol];
    delete holder[symbol];
    try {
      const publicEntry = await import("../src/window.js");
      expect(publicEntry.getWindowEnv()).toBeUndefined();
      expect(getWindowEnv()).toBeUndefined();
      expect(holder[symbol]).toBeUndefined();
    } finally {
      if (previous !== undefined) holder[symbol] = previous;
    }
  });
});
