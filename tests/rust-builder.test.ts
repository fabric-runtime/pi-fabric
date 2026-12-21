import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { forgeBinDir, missingForgeMessage, rustBuilderPolicy } from "../scripts/rust-builder.mjs";

const script = fileURLToPath(new URL("../scripts/build-native-proxy.mjs", import.meta.url));
const localPolicy = (platform: string, arch: string) => rustBuilderPolicy({ env: {}, platform, arch });
const requiredHere = localPolicy(process.platform, process.arch) === "forge-required";

describe("Rust builder policy", () => {
  it("requires Forge for local builds on macOS and Linux x86-64 only", () => {
    expect(localPolicy("darwin", "arm64")).toBe("forge-required");
    expect(localPolicy("darwin", "x64")).toBe("forge-required");
    expect(localPolicy("linux", "x64")).toBe("forge-required");
    expect(localPolicy("linux", "arm64")).toBe("forge-preferred");
    expect(localPolicy("win32", "x64")).toBe("forge-preferred");
  });

  it("relaxes the requirement in CI and honours an explicit builder everywhere", () => {
    const host = { platform: "darwin", arch: "arm64" };
    expect(rustBuilderPolicy({ ...host, env: { CI: "true" } })).toBe("forge-preferred");
    expect(rustBuilderPolicy({ ...host, env: { CI: "false" } })).toBe("forge-required");
    expect(rustBuilderPolicy({ ...host, env: { PI_FABRIC_RUST_BUILDER: "cargo" } })).toBe("cargo");
    expect(rustBuilderPolicy({ ...host, env: { CI: "true", PI_FABRIC_RUST_BUILDER: "forge" } })).toBe("forge-required");
    expect(() => rustBuilderPolicy({ ...host, env: { PI_FABRIC_RUST_BUILDER: "carg" } })).toThrow("PI_FABRIC_RUST_BUILDER");
  });

  it("does not offer Intel Macs an installer that has no release for them", () => {
    expect(missingForgeMessage({ platform: "darwin", arch: "arm64" })).toContain("install.sh | sh");
    expect(missingForgeMessage({ platform: "darwin", arch: "x64" })).not.toContain("install.sh");
  });

  it("looks for an installed Forge under FORGE_HOME, else ~/.forge", () => {
    expect(forgeBinDir({ env: {}, home: "/home/dev" })).toBe(path.join("/home/dev", ".forge", "bin"));
    expect(forgeBinDir({ env: { FORGE_HOME: "/opt/forge" }, home: "/home/dev" })).toBe(path.join("/opt/forge", "bin"));
  });

  it.skipIf(!requiredHere)("stops before writing output when only Foundry's forge is on PATH", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-rust-builder-"));
    try {
      // Foundry's CLI rejects Prism Forge's version flag.
      fs.writeFileSync(path.join(dir, "forge"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
      const outdir = path.join(dir, "dist");
      const result = spawnSync(process.execPath, [script, "--outdir", outdir], { env: { PATH: dir, HOME: dir }, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("PI_FABRIC_RUST_BUILDER=cargo");
      expect(fs.existsSync(outdir)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
