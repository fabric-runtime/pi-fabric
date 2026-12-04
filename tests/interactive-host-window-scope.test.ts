import { exec, execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  collectWindowIdentity,
  installWindowScopes,
  runInWindowScope,
  runOutsideWindowScope,
  WindowScope,
} from "../src/cli/host/window-scope.js";

const childEnv = (name: string): string =>
  execFileSync(process.execPath, ["-e", `process.stdout.write(process.env[${JSON.stringify(name)}] ?? "<unset>")`], {
    encoding: "utf8",
  });

const touched = ["TMUX_PANE", "PF_SCOPE_MUX_PANE", "PF_SCOPE_SHARED", "PATH_LIKE_SECRET"];
const saved = new Map(touched.map((name) => [name, process.env[name]]));
afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("collectWindowIdentity", () => {
  it("copies only built-in and listed terminal identity variables, cleaned and capped", () => {
    const identity = collectWindowIdentity(
      {
        TMUX: "/tmp/tmux-1/default,1,0",
        TMUX_PANE: "%3\u001b]0;evil\u0007\n",
        WEZTERM_PANE: "x".repeat(5000),
        PI_FABRIC_WINDOW_ENV: "MY_MUX_*, EXTRA_ONE PI_FABRIC_SHARED_HOST,PI_*",
        MY_MUX_PANE_ID: "p1",
        MY_MUX_SOCKET: "/run/mux.sock",
        EXTRA_ONE: "one",
        PI_FABRIC_SHARED_HOST: "0",
        PATH: "/usr/bin",
        SECRET_TOKEN: "s3cret",
      },
      ["/usr/bin/node", "/opt/pi-fabric/dist/cli/index.js", "-c"],
    );
    expect(identity.env).toEqual({
      TMUX: "/tmp/tmux-1/default,1,0",
      TMUX_PANE: "%3]0;evil",
      MY_MUX_PANE_ID: "p1",
      MY_MUX_SOCKET: "/run/mux.sock",
      EXTRA_ONE: "one",
    });
    expect(identity.envNames).toEqual(["MY_MUX_*", "EXTRA_ONE"]);
    expect(identity.argv).toEqual(["/usr/bin/node", "/opt/pi-fabric/dist/cli/index.js", "-c"]);
  });
});

describe("WindowScope.fromIdentity", () => {
  it("ignores names outside the allowlist, reserved names, bad values, and malformed argv from a hostile client", () => {
    const raw = JSON.parse(
      JSON.stringify({
        env: {
          TMUX_PANE: "%9\r\nINJECTED=1",
          PATH: "/evil/bin",
          LD_PRELOAD: "/evil.so",
          PI_CODING_AGENT_DIR: "/elsewhere",
          KITTY_WINDOW_ID: 42,
          ZELLIJ_PANE_ID: "z".repeat(4097),
          OPEN_ALL: "x",
        },
        envNames: ["*", "O*", "PI_*", "__proto__", "bad name"],
        argv: ["node", "a\u0000b"],
      }).replace('"OPEN_ALL"', '"__proto__"'),
    ) as unknown;
    const scope = WindowScope.fromIdentity(raw, ["host-node", "host-entry", "--flag"]);
    expect(scope.getEnv("TMUX_PANE")).toBe("%9INJECTED=1");
    expect(scope.covers("PATH")).toBe(false);
    expect(scope.covers("LD_PRELOAD")).toBe(false);
    expect(scope.covers("PI_CODING_AGENT_DIR")).toBe(false);
    expect(scope.covers("OPEN_ALL")).toBe(false);
    expect(scope.covers("__proto__")).toBe(false);
    expect(scope.hasEnv("KITTY_WINDOW_ID")).toBe(false);
    expect(scope.hasEnv("ZELLIJ_PANE_ID")).toBe(false);
    expect(scope.envNames()).toEqual(["TMUX_PANE"]);
    expect(scope.argv).toEqual(["host-node", "host-entry", "--flag"]);
  });
});

describe("window-scoped process.env and process.argv", () => {
  beforeAll(() => {
    installWindowScopes();
  });

  it("gives two interleaved windows their own identity, in process and in child processes", async () => {
    process.env.TMUX_PANE = "%host";
    process.env.PF_SCOPE_MUX_PANE = "host-pane";
    process.env.PF_SCOPE_SHARED = "host-shared";

    const one = WindowScope.fromIdentity(
      { env: { TMUX_PANE: "%1", PF_SCOPE_MUX_PANE: "pane-one" }, envNames: ["PF_SCOPE_MUX_*"], argv: ["node", "cli", "-c"] },
      [],
    );
    const two = WindowScope.fromIdentity(
      { env: { TMUX_PANE: "%2" }, envNames: ["PF_SCOPE_MUX_*"], argv: ["bun", "cli", "--session", "x"] },
      [],
    );

    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: Array<() => void> = [];
    const bothStarted = Promise.all([0, 1].map((i) => new Promise<void>((resolve) => (started[i] = resolve))));

    const probe = async (index: number) => {
      const before = process.env.TMUX_PANE;
      started[index]!();
      await barrier;
      return {
        before,
        after: process.env.TMUX_PANE,
        mux: process.env.PF_SCOPE_MUX_PANE,
        hasMux: "PF_SCOPE_MUX_PANE" in process.env,
        shared: process.env.PF_SCOPE_SHARED,
        spread: { ...process.env }.TMUX_PANE,
        keys: Object.keys(process.env).filter((key) => key === "PF_SCOPE_MUX_PANE"),
        child: childEnv("TMUX_PANE"),
        childMux: childEnv("PF_SCOPE_MUX_PANE"),
        argv: [...process.argv],
        args: process.argv.slice(2),
        isArray: Array.isArray(process.argv),
      };
    };

    const first = runInWindowScope(one, () => probe(0));
    const second = runInWindowScope(two, () => probe(1));
    await bothStarted;
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(a).toEqual({
      before: "%1",
      after: "%1",
      mux: "pane-one",
      hasMux: true,
      shared: "host-shared",
      spread: "%1",
      keys: ["PF_SCOPE_MUX_PANE"],
      child: "%1",
      childMux: "pane-one",
      argv: ["node", "cli", "-c"],
      args: ["-c"],
      isArray: true,
    });
    // Window two never sees window one's values, nor the host's value for a forwarded name it lacks.
    expect(b).toEqual({
      before: "%2",
      after: "%2",
      mux: undefined,
      hasMux: false,
      shared: "host-shared",
      spread: "%2",
      keys: [],
      child: "%2",
      childMux: "<unset>",
      argv: ["bun", "cli", "--session", "x"],
      args: ["--session", "x"],
      isArray: true,
    });

    // Outside every window the host keeps its own values.
    expect(process.env.TMUX_PANE).toBe("%host");
    expect(process.env.PF_SCOPE_MUX_PANE).toBe("host-pane");
    expect(childEnv("TMUX_PANE")).toBe("%host");
    expect(process.argv).not.toContain("--session");
  });

  it("applies the window's environment to every child_process call shape that omits env", async () => {
    process.env.TMUX_PANE = "%host";
    const scope = WindowScope.fromIdentity({ env: { TMUX_PANE: "%7" }, envNames: [], argv: ["node", "cli"] }, []);
    const script = "process.stdout.write(String(process.env.TMUX_PANE))";
    const results = await runInWindowScope(scope, async () => {
      const promisified = (await promisify(execFile)(process.execPath, ["-e", script])).stdout;
      const withCallback = await new Promise<string>((resolve, reject) =>
        execFile(process.execPath, ["-e", script], (error, stdout) => (error ? reject(error) : resolve(stdout))),
      );
      const shell = await new Promise<string>((resolve, reject) =>
        exec(`"${process.execPath}" -e "${script}"`, (error, stdout) =>
          error ? reject(error) : resolve(stdout),
        ),
      );
      const streamed = await new Promise<string>((resolve) => {
        const child = spawn(process.execPath, ["-e", script]);
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.on("close", () => resolve(out));
      });
      const explicit = execFileSync(process.execPath, ["-e", script], {
        encoding: "utf8",
        env: { ...process.env, TMUX_PANE: "%explicit" },
      });
      return { promisified, withCallback, shell, streamed, explicit };
    });
    expect(results).toEqual({
      promisified: "%7",
      withCallback: "%7",
      shell: "%7",
      streamed: "%7",
      explicit: "%explicit",
    });
  });

  it("keeps a window's writes to its forwarded variables inside that window", () => {
    process.env.TMUX_PANE = "%host";
    const scope = WindowScope.fromIdentity({ env: { TMUX_PANE: "%1" }, envNames: [], argv: ["node", "cli"] }, []);
    runInWindowScope(scope, () => {
      process.env.TMUX_PANE = "%changed";
      process.env.PF_SCOPE_SHARED = "written-by-window";
      expect(process.env.TMUX_PANE).toBe("%changed");
    });
    expect(process.env.TMUX_PANE).toBe("%host");
    // Variables outside the allowlist are host-wide, as before.
    expect(process.env.PF_SCOPE_SHARED).toBe("written-by-window");
    runInWindowScope(scope, () => {
      delete process.env.TMUX_PANE;
      expect(process.env.TMUX_PANE).toBeUndefined();
    });
    expect(process.env.TMUX_PANE).toBe("%host");
  });

  it("handles { env: null }, Object.prototype methods under matching prefixes, argv reassignment, host extra names, and runOutsideWindowScope", () => {
    process.env.TMUX_PANE = "%host";
    process.env.PF_SCOPE_MUX_PANE = "host-custom";

    const scope = WindowScope.fromIdentity(
      { env: { TMUX_PANE: "%8" }, envNames: ["to*", "has*"], argv: ["node", "cli", "--orig"] },
      [],
      ["PF_SCOPE_MUX_*"],
    );
    const script = "process.stdout.write(String(process.env.TMUX_PANE))";

    runInWindowScope(scope, () => {
      // { env: null } must inherit the window's env, not Node's native host environ.
      const withNullEnv = execFileSync(process.execPath, ["-e", script], {
        encoding: "utf8",
        env: null as unknown as NodeJS.ProcessEnv,
      });
      expect(withNullEnv).toBe("%8");

      // Unset covered names must not shadow Object.prototype methods on process.env.
      expect(typeof process.env.toString).toBe("function");
      expect("toString" in process.env).toBe(true);
      expect(typeof process.env.hasOwnProperty).toBe("function");
      expect(Object.prototype.hasOwnProperty.call(process.env, "TMUX_PANE")).toBe(true);

      // Host extraCoveredNames hide daemon-spawning custom vars from windows that lack them.
      expect(process.env.PF_SCOPE_MUX_PANE).toBeUndefined();

      // Reassigning process.argv stays inside this window scope.
      process.argv = ["node", "cli", "--reassigned"];
      expect(process.argv.slice(2)).toEqual(["--reassigned"]);

      // runOutsideWindowScope sees the host env/argv and exits the window scope.
      const outside = runOutsideWindowScope(() => ({
        pane: process.env.TMUX_PANE,
        mux: process.env.PF_SCOPE_MUX_PANE,
        hasReassigned: process.argv.includes("--reassigned"),
      }));
      expect(outside).toEqual({ pane: "%host", mux: "host-custom", hasReassigned: false });
    });

    // Host process.argv proxy remains intact and unmutated after window reassignment.
    expect(process.argv.includes("--reassigned")).toBe(false);
    expect(process.env.TMUX_PANE).toBe("%host");

    // Reattach assignEnv adopts new terminal env while preserving original launch argv.
    scope.assignEnv({ env: { TMUX_PANE: "%99" }, envNames: [], argv: ["node", "cli", "--attach-ui", "s0-1"] }, ["PF_SCOPE_MUX_*"]);
    expect(scope.getEnv("TMUX_PANE")).toBe("%99");
    expect(scope.argv).toEqual(["node", "cli", "--reassigned"]);
  });

  it("prioritizes built-in WINDOW_ENV_NAMES over noisy custom wildcards at MAX_VALUES", () => {
    const env: NodeJS.ProcessEnv = { PI_FABRIC_WINDOW_ENV: "NOISY_*" };
    for (let i = 0; i < 300; i++) env[`NOISY_VAR_${i}`] = `v${i}`;
    env.TMUX_PANE = "%important";
    env.TERM = "xterm-256color";
    const identity = collectWindowIdentity(env, ["node", "cli"]);
    expect(identity.env.TMUX_PANE).toBe("%important");
    expect(identity.env.TERM).toBe("xterm-256color");
    expect(Object.keys(identity.env).length).toBeLessThanOrEqual(256);
  });
});
