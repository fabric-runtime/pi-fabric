import { afterEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ titles: [] as Array<{ entry: string; title: string }> }));

vi.mock("../src/cli/compat-pi.js", () => ({
  runInteractivePiCli: async () => {
    seen.titles.push({ entry: "isolated", title: process.title });
    return 0;
  },
}));
vi.mock("../src/cli/host/client.js", () => ({
  runSharedInteractiveClient: async () => {
    seen.titles.push({ entry: "shared", title: process.title });
    return 0;
  },
}));

const { runFabricCli } = await import("../src/cli/index.js");

const originalTitle = process.title;
const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

const restore = (stream: NodeJS.ReadStream | NodeJS.WriteStream, descriptor: PropertyDescriptor | undefined) => {
  if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
  else delete (stream as { isTTY?: boolean }).isTTY;
};

afterEach(() => {
  process.title = originalTitle;
  restore(process.stdin, stdinTty);
  restore(process.stdout, stdoutTty);
  seen.titles.length = 0;
});

describe("interactive pi-fabric process title", () => {
  it("names the process 'pi', like Pi's CLI, before the shared client or the in-process host starts", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    process.title = "node";
    await runFabricCli([]);
    process.title = "node";
    await runFabricCli(["--isolated"]);
    expect(seen.titles).toEqual([
      { entry: "shared", title: "pi" },
      { entry: "isolated", title: "pi" },
    ]);
  });
});
