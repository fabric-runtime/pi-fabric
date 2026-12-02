#!/usr/bin/env node
/**
 * Build the zero-heap C11 POSIX native TTY proxy (`native/pi-fabric-tty.c`)
 * into `<outdir>/bin/pi-fabric-tty-<os>-<arch>` using `zig cc` (all 4 POSIX
 * targets from a single toolchain) with host `cc`/`clang` fallback, plus write
 * `<outdir>/cli/pi-fabric` (zero-Node POSIX `exec` launcher) and
 * `<outdir>/cli/host/build-hash.txt`.
 *
 * Uses content-addressed caching under `.native-cache/pi-fabric-tty/` so
 * incremental `bun run build` invocations take milliseconds.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: options } = parseArgs({
  options: {
    outdir: { type: "string", default: "dist" },
    "require-all-targets": { type: "boolean", default: false },
    "host-only": { type: "boolean", default: false },
  },
});

const outdir = resolve(root, options.outdir);
const binOutDir = join(outdir, "bin");
mkdirSync(binOutDir, { recursive: true });

const NATIVE_BINARIES = [
  { name: "pi-fabric-tty", label: "native TTY proxy", srcFile: join(root, "native", "pi-fabric-tty.c") },
  { name: "pi-fabric-exec", label: "native exec forwarder", srcFile: join(root, "native", "pi-fabric-exec.c") },
];

const ALL_TARGETS = [
  { id: "darwin-arm64", zigTarget: "aarch64-macos", extraFlags: [] },
  { id: "darwin-x64", zigTarget: "x86_64-macos", extraFlags: [] },
  { id: "linux-x64", zigTarget: "x86_64-linux-musl", extraFlags: ["-static"] },
  { id: "linux-arm64", zigTarget: "aarch64-linux-musl", extraFlags: ["-static"] },
];

const COMMON_CFLAGS = [
  "-std=c11",
  "-Os",
  "-s",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-Wpedantic",
  "-Wconversion",
  "-Wshadow",
  "-Wformat=2",
  "-fstack-protector-strong",
];

function resolveExecutable(name) {
  const pathEnv = process.env.PATH || "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Skip missing or sandbox-restricted PATH entries (e.g. EPERM on macOS).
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

function hostTargetId() {
  const osTag = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : undefined;
  const archTag = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : undefined;
  return osTag && archTag ? `${osTag}-${archTag}` : undefined;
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
# Resolves symlinks (npm/bun global bin) and execs the native C11 TTY proxy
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
  NATIVE_BIN="$DIST_DIR/bin/pi-fabric-tty-$OS_TAG-$ARCH_TAG"
  if [ -x "$NATIVE_BIN" ]; then
    PI_FABRIC_DIST_DIR="$DIST_DIR" exec "$NATIVE_BIN" "$@"
  fi
fi

exec "\${PI_FABRIC_NODE:-node}" "$CLI_DIR/index.js" "$@"
`;
  writeFileSync(launcherPath, launcher, "utf8");
  chmodSync(launcherPath, 0o755);
}

const buildHash = writeBuildHashStamp();
writePosixLauncher();

const zigBin = resolveExecutable("zig");
const zigVersion = commandVersion(zigBin, ["version"]);
const requireAll = options["require-all-targets"] || process.env.PI_FABRIC_REQUIRE_NATIVE_ALL === "1";
const hostOnly = options["host-only"] || process.env.PI_FABRIC_NATIVE_HOST_ONLY === "1";

function buildBinary({ name, label, srcFile }) {
  if (!existsSync(srcFile)) {
    throw new Error(`Missing ${label} source: ${srcFile}`);
  }
  const sourceBytes = readFileSync(srcFile);
  const sourceSha = createHash("sha256").update(sourceBytes).digest("hex").slice(0, 16);

  if (zigBin && zigVersion && !hostOnly) {
    const cacheKey = createHash("sha256").update(`zig:${zigVersion}:${sourceSha}:${COMMON_CFLAGS.join(" ")}`).digest("hex").slice(0, 16);
    const cacheDir = join(root, ".native-cache", name, cacheKey);
    mkdirSync(cacheDir, { recursive: true });
    const zigCacheEnv = {
      ...process.env,
      ZIG_GLOBAL_CACHE_DIR: process.env.ZIG_GLOBAL_CACHE_DIR || join(root, ".native-cache", "zig-global"),
      ZIG_LOCAL_CACHE_DIR: process.env.ZIG_LOCAL_CACHE_DIR || join(root, ".native-cache", "zig-local"),
    };

    const built = [];
    for (const target of ALL_TARGETS) {
      const fileName = `${name}-${target.id}`;
      const cachedBin = join(cacheDir, fileName);
      const outBin = join(binOutDir, fileName);
      if (!existsSync(cachedBin)) {
        const args = ["cc", "-target", target.zigTarget, ...COMMON_CFLAGS, ...target.extraFlags, srcFile, "-o", cachedBin];
        const res = spawnSync(zigBin, args, { cwd: root, env: zigCacheEnv, encoding: "utf8" });
        if (res.error || res.status !== 0) {
          throw new Error(
            `zig cc failed for ${fileName} (${res.status ?? res.error?.message}):\n${res.stderr || res.stdout || ""}`,
          );
        }
        chmodSync(cachedBin, 0o755);
      }
      copyFileSync(cachedBin, outBin);
      chmodSync(outBin, 0o755);
      built.push(`${target.id} (${(statSync(outBin).size / 1024).toFixed(1)} KiB)`);
    }
    console.log(`${label} ready (zig ${zigVersion}, hash ${buildHash}): ${built.join(", ")}`);
    return;
  }

  if (requireAll) {
    throw new Error(`\`zig\` is required to cross-compile all POSIX ${label} targets (--require-all-targets)`);
  }
  const hostId = hostTargetId();
  const clangBin = resolveExecutable("clang");
  const ccBin = resolveExecutable("cc");
  const hostCc = hostId ? (commandVersion(clangBin) ? clangBin : commandVersion(ccBin) ? ccBin : undefined) : undefined;
  if (hostId && hostCc) {
    const ccVersion = commandVersion(hostCc) || hostCc;
    const cacheKey = createHash("sha256").update(`${hostCc}:${ccVersion}:${sourceSha}`).digest("hex").slice(0, 16);
    const cacheDir = join(root, ".native-cache", name, cacheKey);
    mkdirSync(cacheDir, { recursive: true });
    const fileName = `${name}-${hostId}`;
    const cachedBin = join(cacheDir, fileName);
    const outBin = join(binOutDir, fileName);
    if (!existsSync(cachedBin)) {
      const flags = COMMON_CFLAGS.filter((f) => f !== "-s");
      const res = spawnSync(hostCc, [...flags, srcFile, "-o", cachedBin], { cwd: root, encoding: "utf8" });
      if (res.error || res.status !== 0) {
        throw new Error(`${hostCc} failed for ${fileName}:\n${res.stderr || res.stdout || ""}`);
      }
      const stripBin = resolveExecutable("strip");
      if (stripBin) spawnSync(stripBin, [cachedBin], { stdio: "ignore" });
      chmodSync(cachedBin, 0o755);
    }
    copyFileSync(cachedBin, outBin);
    chmodSync(outBin, 0o755);
    console.log(
      `${label} ready (${hostCc} host-only, hash ${buildHash}): ${hostId} (${(statSync(outBin).size / 1024).toFixed(1)} KiB)`,
    );
  } else {
    console.log(`${label} skipped (no POSIX compiler on ${process.platform}/${process.arch}; using Node fallback, hash ${buildHash})`);
  }
}

for (const binary of NATIVE_BINARIES) {
  buildBinary(binary);
}
