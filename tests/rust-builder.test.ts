import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/build-native-proxy.mjs", import.meta.url));

describe("Rust builder", () => {
  function withoutToolchain(...args: string[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-rust-builder-"));
    try {
      return spawnSync(process.execPath, [script, "--outdir", path.join(dir, "dist"), ...args], {
        env: { PATH: dir, HOME: dir, SystemRoot: process.env.SystemRoot },
        encoding: "utf8",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("keeps the Node fallback available for local builds without Cargo", () => {
    const result = withoutToolchain("--host-only");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("using Node fallback");
  });

  it("requires cargo-portable for a release build", () => {
    const result = withoutToolchain("--require-all-targets");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cargo-portable");
  });
});
