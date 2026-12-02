import { afterEach, describe, expect, it, vi } from "vitest";

// pi-fabric runs Pi on its pinned worker SDK copy (`pi-fabric-worker-sdk`) by
// installing module resolve hooks at the start of runInteractivePiCli. Any
// module that compat-pi.ts imports statically is evaluated before that call,
// so a static Pi SDK or peer value import there binds the peer
// `@earendil-works/*` copy instead. Sessions then build their ExtensionRunner
// from a class Fabric's tool capture never patches: the captured catalog
// stays empty and nested mutating pi.* calls fail closed.
const order = vi.hoisted(() => [] as string[]);

vi.mock("../src/durable/sdk-hooks.js", () => ({
  installWorkerSdkHooks: () => {
    order.push("hooks");
  },
}));

// Every package installWorkerSdkHooks remaps: the SDK and its peers.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  order.push("@earendil-works/pi-coding-agent");
  const original = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...original,
    // End runInteractivePiCli right after its SDK import and runner advertisement.
    parseArgs: () => ({ diagnostics: [{ type: "error", message: "stop" }] }),
  };
});
vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
  order.push("@earendil-works/pi-ai");
  return importOriginal();
});
vi.mock("@earendil-works/pi-agent-core", async (importOriginal) => {
  order.push("@earendil-works/pi-agent-core");
  return importOriginal();
});
vi.mock("@earendil-works/pi-tui", async (importOriginal) => {
  order.push("@earendil-works/pi-tui");
  return importOriginal();
});
vi.mock("typebox", async (importOriginal) => {
  order.push("typebox");
  return importOriginal();
});

describe("runInteractivePiCli SDK binding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("installs worker SDK hooks before anything evaluates the Pi SDK or its peers", async () => {
    const { runInteractivePiCli } = await import("../src/cli/compat-pi.js");
    expect(order).toEqual([]);

    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(runInteractivePiCli([])).resolves.toBe(1);
    expect(stderr).toHaveBeenCalledWith("Error: stop\n");
    expect(order).toEqual(["hooks", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]);
  });
});
