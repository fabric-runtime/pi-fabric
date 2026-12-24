import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../dist/cli/index.js", import.meta.url));

it("passes update --all to the native Pi launcher with the selected profile and exit status", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric update "));
  try {
    const binary = path.join(dir, "pi.cjs");
    fs.writeFileSync(binary, `console.log(JSON.stringify([process.argv.slice(2), process.env.PI_CODING_AGENT_DIR, process.cwd()])); process.exitCode = 17;`);
    const result = spawnSync(process.execPath, [cli, "update", "--all", "--help", "--agent-dir", dir, "--cwd", dir], {
      env: { ...process.env, PI_FABRIC_PI_BINARY: binary }, encoding: "utf8", timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(17);
    expect(JSON.parse(result.stdout)).toEqual([["update", "--all", "--help"], dir, fs.realpathSync(dir)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("stops an update loop when the configured Pi is Fabric itself", () => {
  const result = spawnSync(process.execPath, [cli, "update", "--self", "--help"], {
    env: { ...process.env, PI_FABRIC_PI_BINARY: cli }, encoding: "utf8", timeout: 15000,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Pi update resolved back to Fabric");
});

// Windows terminates the process with an exit code, not a POSIX wait signal.
it.skipIf(process.platform === "win32")("propagates a signal that terminates the native Pi launcher", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric update "));
  try {
    const binary = path.join(dir, "pi.cjs");
    fs.writeFileSync(binary, 'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 10000);');
    const result = spawnSync(process.execPath, [cli, "update", "--help", "--agent-dir", dir, "--cwd", dir], {
      env: { ...process.env, PI_FABRIC_PI_BINARY: binary }, encoding: "utf8", timeout: 15000,
    });
    expect(result.signal, result.stderr).toBe("SIGTERM");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
