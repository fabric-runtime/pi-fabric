#!/usr/bin/env node
/**
 * Build the unified Rust multi-call native binary (`native/` -> `pi-fabric-native`)
 * providing both the `PFU2` interactive TTY proxy and the `PFX2` multiplexed
 * exec forwarder into `<outdir>/bin/pi-fabric-native-<os>-<arch>[.exe]`.
 *
 * Toolchain priority (zero Zig required):
 *   1. Cross-compilation (all 6 targets: darwin/linux/win32 x arm64/x64):
 *      `cargo-portable` (combining with Forge `forge` / `rforge` when available
 *      for faster, smaller zero-LLVM builds, and `cargo portable build` for
 *      targets requiring cross-SDK stubs such as Windows ARM64 MSVC).
 *   2. Host-only builds when `cargo-portable` is absent:
 *      `forge build --release` (preferred) or `cargo build --release`.
 *
 * Local builds on macOS and Linux x86-64 require Forge and compile the host
 * target with FORGE_NO_LLVM_FALLBACK=1. PI_FABRIC_RUST_BUILDER=cargo opts out;
 * CI=true keeps Forge optional. See scripts/rust-builder.mjs.
 *
 * Uses content-addressed caching under `.native-cache/pi-fabric-native/` so
 * incremental `bun run build` invocations take milliseconds.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { forgeBinDir, missingForgeMessage, rustBuilderPolicy } from "./rust-builder.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nativeDir = join(root, "native");
const { values: options } = parseArgs({
  options: {
    outdir: { type: "string", default: "dist" },
    "require-all-targets": { type: "boolean", default: false },
    "host-only": { type: "boolean", default: false },
    audit: { type: "boolean", default: false },
  },
});

// Settle the builder before writing anything, so a missing Forge fails fast.
const builderPolicy = rustBuilderPolicy({ env: process.env, platform: process.platform, arch: process.arch });
const prismForge = builderPolicy === "cargo" ? undefined : resolvePrismForge();
const forgeRequired = builderPolicy === "forge-required";
if (forgeRequired && !prismForge) {
  console.error(missingForgeMessage({ platform: process.platform, arch: process.arch }));
  process.exit(1);
}
const strictForgeEnv = forgeRequired ? { FORGE_NO_LLVM_FALLBACK: "1" } : {};
const strictTag = forgeRequired ? ":no-llvm-fallback" : "";

const outdir = resolve(root, options.outdir);
const binOutDir = join(outdir, "bin");
mkdirSync(binOutDir, { recursive: true });

const ALL_TARGETS = [
  { id: "darwin-arm64", triple: "aarch64-apple-darwin", ext: "", forgeSupported: true, rustflags: "" },
  { id: "darwin-x64", triple: "x86_64-apple-darwin", ext: "", forgeSupported: true, rustflags: "" },
  { id: "linux-x64", triple: "x86_64-unknown-linux-musl", ext: "", forgeSupported: true, rustflags: "" },
  { id: "linux-arm64", triple: "aarch64-unknown-linux-musl", ext: "", forgeSupported: true, rustflags: "" },
  // +crt-static links libunwind statically so the Windows PE imports only built-in OS/UCRT DLLs.
  { id: "win32-x64", triple: "x86_64-pc-windows-gnullvm", ext: ".exe", forgeSupported: false, rustflags: "-C target-feature=+crt-static" },
  { id: "win32-arm64", triple: "aarch64-pc-windows-gnullvm", ext: ".exe", forgeSupported: false, rustflags: "-C target-feature=+crt-static" },
];

function resolveExecutable(name, dirs = (process.env.PATH || "").split(delimiter)) {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      try {
        accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Skip missing or sandbox-restricted PATH entries.
      }
    }
  }
  return undefined;
}

function commandVersion(cmdPath, args = ["--version"]) {
  if (!cmdPath) return undefined;
  const res = spawnSync(cmdPath, args, { encoding: "utf8" });
  if (res.error || res.status !== 0) return undefined;
  return (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "ok";
}

function hostTarget() {
  const osTag =
    process.platform === "darwin"
      ? "darwin"
      : process.platform === "linux"
        ? "linux"
        : process.platform === "win32"
          ? "win32"
          : undefined;
  const archTag = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : undefined;
  if (!osTag || !archTag) return undefined;
  return ALL_TARGETS.find((t) => t.id === `${osTag}-${archTag}`);
}

/**
 * Find Prism Forge on PATH, then in its install directory, which non-interactive
 * shells often leave off PATH. The version flag rules out Foundry's `forge`.
 */
function resolvePrismForge() {
  const names = ["rforge", "forge"];
  const installDir = [forgeBinDir({ env: process.env, home: homedir() })];
  const candidates = [
    ...names.map((name) => resolveExecutable(name)),
    ...names.map((name) => resolveExecutable(name, installDir)),
  ];
  for (const bin of candidates) {
    if (!bin) continue;
    const res = spawnSync(bin, ["--forge-version"], { encoding: "utf8" });
    if (!res.error && res.status === 0 && /forge/i.test(res.stdout || res.stderr || "")) {
      const ver = (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "forge";
      return { bin, version: ver };
    }
  }
  return undefined;
}

function hashNativeSources() {
  const hash = createHash("sha256");
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === "target" || entry.name === ".git") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.name === "Cargo.toml" ||
        entry.name === "Cargo.lock" ||
        entry.name === "rust-toolchain.toml" ||
        entry.name.endsWith(".rs")
      ) {
        hash.update(full.slice(nativeDir.length));
        hash.update("\0");
        hash.update(readFileSync(full));
        hash.update("\0");
      }
    }
  };
  walk(nativeDir);
  return hash.digest("hex").slice(0, 16);
}

function writeBuildHashStamp() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const serverJs = join(outdir, "cli", "host", "server.js");
  const contentHash = existsSync(serverJs)
    ? createHash("sha256").update(readFileSync(serverJs)).digest("hex").slice(0, 12)
    : createHash("sha256").update(root).digest("hex").slice(0, 12);
  const buildHash = createHash("sha256")
    .update(`pi-fabric-ui@${pkg.version ?? "0.0.0"}:${contentHash}`)
    .digest("hex")
    .slice(0, 12);
  const hostDir = join(outdir, "cli", "host");
  mkdirSync(hostDir, { recursive: true });
  writeFileSync(join(hostDir, "build-hash.txt"), `${buildHash}\n`, "utf8");
  return buildHash;
}

function writePosixLauncher() {
  const cliDir = join(outdir, "cli");
  mkdirSync(cliDir, { recursive: true });
  const launcherPath = join(cliDir, "pi-fabric");
  const launcher = `#!/bin/sh
# Zero-Node POSIX exec launcher for pi-fabric.
# Resolves symlinks (npm/bun global bin) and execs the unified Rust native binary
# in place (same PID, zero parent shell/Node process) on macOS & Linux.
SOURCE="$0"
while [ -L "$SOURCE" ]; do
  DIR=$(CDPATH= cd -- "$(dirname -- "$SOURCE")" && pwd -P)
  TARGET=$(readlink -- "$SOURCE")
  case "$TARGET" in
    /*) SOURCE="$TARGET" ;;
    *)  SOURCE="$DIR/$TARGET" ;;
  esac
done
CLI_DIR=$(CDPATH= cd -- "$(dirname -- "$SOURCE")" && pwd -P)
DIST_DIR=$(CDPATH= cd -- "$CLI_DIR/.." && pwd -P)

OS=$(uname -s 2>/dev/null || echo unknown)
ARCH=$(uname -m 2>/dev/null || echo unknown)
case "$OS" in
  Darwin) OS_TAG="darwin" ;;
  Linux)  OS_TAG="linux" ;;
  *)      OS_TAG="" ;;
esac
case "$ARCH" in
  arm64|aarch64) ARCH_TAG="arm64" ;;
  x86_64|amd64)  ARCH_TAG="x64" ;;
  *)             ARCH_TAG="" ;;
esac

if [ -n "$OS_TAG" ] && [ -n "$ARCH_TAG" ]; then
  NATIVE_BIN="$DIST_DIR/bin/pi-fabric-native-$OS_TAG-$ARCH_TAG"
  if [ -x "$NATIVE_BIN" ]; then
    PI_FABRIC_DIST_DIR="$DIST_DIR" exec "$NATIVE_BIN" "$@"
  fi
fi

exec "\${PI_FABRIC_NODE:-node}" "$CLI_DIR/index.js" "$@"
`;
  writeFileSync(launcherPath, launcher, "utf8");
  chmodSync(launcherPath, 0o755);
}

/** Parse `cargo portable env --target <triple>` KEY=VALUE lines into an env map. */
function cargoPortableEnv(cargoExec, triple) {
  const res = spawnSync(cargoExec, ["portable", "env", "--target", triple], {
    cwd: nativeDir,
    encoding: "utf8",
  });
  if (res.error || res.status !== 0) return undefined;
  const env = { ...process.env };
  for (const line of (res.stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const stripped = trimmed.startsWith("export ") ? trimmed.slice(7) : trimmed;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    let val = stripped.slice(eq + 1).trim();
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith("\"") && val.endsWith("\""))) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

const buildHash = writeBuildHashStamp();
writePosixLauncher();

if (!existsSync(join(nativeDir, "Cargo.toml"))) {
  throw new Error(`Missing Rust native crate manifest: ${join(nativeDir, "Cargo.toml")}`);
}

const sourceSha = hashNativeSources();
const cargoBin = resolveExecutable("cargo");
const cargoPortableBin = resolveExecutable("cargo-portable");
const cargoPortableVersion =
  cargoBin && cargoPortableBin ? commandVersion(cargoBin, ["portable", "--version"]) : undefined;
const rustcVersion = commandVersion(resolveExecutable("rustc"), ["--version"]);
const requireAll = options["require-all-targets"] || process.env.PI_FABRIC_REQUIRE_NATIVE_ALL === "1";
const hostOnly = options["host-only"] || process.env.PI_FABRIC_NATIVE_HOST_ONLY === "1";
const runAudit = options.audit || process.env.PI_FABRIC_AUDIT_NATIVE === "1" || requireAll;
const useBuildStd = process.env.PI_FABRIC_RUST_MIN_SIZE === "1";
const cargoTargetDir = process.env.PI_FABRIC_CARGO_TARGET_DIR || join(root, ".native-cache", "cargo-target");

const buildStdFlags = useBuildStd
  ? ["-Z", "build-std=std,panic_abort", "-Z", "build-std-features=panic_immediate_abort"]
  : [];

function copyWithExecBit(src, dst, isExe) {
  copyFileSync(src, dst);
  if (!isExe && process.platform !== "win32") {
    chmodSync(dst, 0o755);
  }
}

if (cargoBin && cargoPortableBin && cargoPortableVersion && !hostOnly) {
  const compilerTag = prismForge
    ? `forge:${prismForge.version}${strictTag}+portable:${cargoPortableVersion}`
    : `cargo:${rustcVersion || "rustc"}+portable:${cargoPortableVersion}`;
  const cacheKey = createHash("sha256")
    .update(`${compilerTag}:${sourceSha}:buildstd=${useBuildStd}`)
    .digest("hex")
    .slice(0, 16);
  const cacheDir = join(root, ".native-cache", "pi-fabric-native", cacheKey);
  mkdirSync(cacheDir, { recursive: true });

  const hostId = hostTarget()?.id;
  const built = [];
  for (const target of ALL_TARGETS) {
    const fileName = `pi-fabric-native-${target.id}${target.ext}`;
    const cachedBin = join(cacheDir, fileName);
    const outBin = join(binOutDir, fileName);

    if (!existsSync(cachedBin)) {
      const targetArtifact = join(cargoTargetDir, target.triple, "release", `pi-fabric-native${target.ext}`);
      let compiled = false;

      // Prefer Prism Forge + cargo-portable cross-SDK env when supported for this target.
      if (prismForge && target.forgeSupported && !useBuildStd) {
        const portableEnv = cargoPortableEnv(cargoBin, target.triple);
        if (portableEnv) {
          const forgeEnv = {
            ...portableEnv,
            ...strictForgeEnv,
            CARGO_TARGET_DIR: cargoTargetDir,
            ...(target.experimentalWindows ? { FORGE_EXPERIMENTAL_WINDOWS: "1" } : {}),
          };
          const forgeRes = spawnSync(
            prismForge.bin,
            ["build", "--release", "--target", target.triple],
            { cwd: nativeDir, env: forgeEnv, encoding: "utf8" },
          );
          if (!forgeRes.error && forgeRes.status === 0 && existsSync(targetArtifact)) {
            compiled = true;
          } else if (forgeRequired) {
            const reason = `${forgeRes.status ?? forgeRes.error?.message}):\n${forgeRes.stderr || forgeRes.stdout || ""}`;
            if (target.id === hostId) throw new Error(`forge build failed for ${fileName} (${reason}`);
            console.warn(`forge build failed for ${fileName}; using cargo-portable (${reason}`);
          }
        } else if (forgeRequired && target.id === hostId) {
          throw new Error(`\`cargo portable env --target ${target.triple}\` failed, so forge cannot build ${fileName}`);
        }
      }

      if (!compiled) {
        const args = ["portable", "build", "--release", "--target", target.triple, ...buildStdFlags];
        const env = { ...process.env, CARGO_TARGET_DIR: cargoTargetDir };
        if (target.rustflags) {
          env.RUSTFLAGS = env.RUSTFLAGS ? `${env.RUSTFLAGS} ${target.rustflags}` : target.rustflags;
        }
        const res = spawnSync(cargoBin, args, {
          cwd: nativeDir,
          env,
          encoding: "utf8",
        });
        if (res.error || res.status !== 0 || !existsSync(targetArtifact)) {
          throw new Error(
            `cargo portable build failed for ${fileName} (${res.status ?? res.error?.message}):\n${res.stderr || res.stdout || ""}`,
          );
        }
      }

      if (runAudit) {
        const auditRes = spawnSync(cargoBin, ["portable", "audit", targetArtifact, "--target", target.triple], {
          cwd: nativeDir,
          encoding: "utf8",
        });
        if (auditRes.error || auditRes.status !== 0) {
          throw new Error(
            `cargo portable audit failed for ${fileName}:\n${auditRes.stderr || auditRes.stdout || ""}`,
          );
        }
      }

      copyWithExecBit(targetArtifact, cachedBin, Boolean(target.ext));
    }

    copyWithExecBit(cachedBin, outBin, Boolean(target.ext));
    built.push(`${target.id} (${(statSync(outBin).size / 1024).toFixed(1)} KiB)`);
  }

  console.log(
    `native binary ready (${prismForge ? `${prismForge.version} + ` : ""}${cargoPortableVersion}, hash ${buildHash}): ${built.join(", ")}`,
  );
} else if (requireAll) {
  throw new Error(
    "`cargo-portable` is required to cross-compile all 6 native targets (--require-all-targets)",
  );
} else {
  const host = hostTarget();
  const builder = prismForge
    ? {
        bin: prismForge.bin,
        label: `${prismForge.version}${strictTag}`,
        envExtra: { ...strictForgeEnv, ...(process.platform === "win32" ? { FORGE_EXPERIMENTAL_WINDOWS: "1" } : {}) },
      }
    : cargoBin
      ? { bin: cargoBin, label: rustcVersion || "cargo", envExtra: {} }
      : undefined;

  if (host && builder) {
    const cacheKey = createHash("sha256")
      .update(`${builder.label}:${sourceSha}:host=${host.id}:buildstd=${useBuildStd}`)
      .digest("hex")
      .slice(0, 16);
    const cacheDir = join(root, ".native-cache", "pi-fabric-native", cacheKey);
    mkdirSync(cacheDir, { recursive: true });

    const fileName = `pi-fabric-native-${host.id}${host.ext}`;
    const cachedBin = join(cacheDir, fileName);
    const outBin = join(binOutDir, fileName);

    if (!existsSync(cachedBin)) {
      const args = ["build", "--release", ...buildStdFlags];
      const res = spawnSync(builder.bin, args, {
        cwd: nativeDir,
        env: { ...process.env, ...builder.envExtra, CARGO_TARGET_DIR: cargoTargetDir },
        encoding: "utf8",
      });
      const artifact = join(cargoTargetDir, "release", `pi-fabric-native${host.ext}`);
      if (res.error || res.status !== 0 || !existsSync(artifact)) {
        throw new Error(
          `${builder.bin} build failed for ${fileName} (${res.status ?? res.error?.message}):\n${res.stderr || res.stdout || ""}`,
        );
      }
      copyWithExecBit(artifact, cachedBin, Boolean(host.ext));
    }

    copyWithExecBit(cachedBin, outBin, Boolean(host.ext));
    console.log(
      `native binary ready (${builder.label} host-only, hash ${buildHash}): ${host.id} (${(statSync(outBin).size / 1024).toFixed(1)} KiB)`,
    );
  } else {
    console.log(
      `native binary skipped (no forge/cargo toolchain on ${process.platform}/${process.arch}; using Node fallback, hash ${buildHash})`,
    );
  }
}
