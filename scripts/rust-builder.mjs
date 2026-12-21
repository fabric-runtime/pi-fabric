import { join } from "node:path";

/**
 * Rust builder policy for scripts/build-native-proxy.mjs.
 *
 * Local builds on macOS and Linux x86-64 require Prism Forge. CI and other
 * hosts use it when it is installed. PI_FABRIC_RUST_BUILDER overrides both.
 */
const FORGE_INSTALL =
  "curl --proto '=https' --tlsv1.2 -fsSL https://raw.githubusercontent.com/0xtlt/forge/main/install.sh | sh";

/** Returns "cargo", "forge-required" or "forge-preferred". */
export function rustBuilderPolicy({ env, platform, arch }) {
  const requested = env.PI_FABRIC_RUST_BUILDER;
  if (requested === "cargo") return "cargo";
  if (requested === "forge") return "forge-required";
  if (requested) {
    throw new Error(`PI_FABRIC_RUST_BUILDER must be "forge" or "cargo", got ${JSON.stringify(requested)}`);
  }
  if (env.CI === "true" || env.CI === "1") return "forge-preferred";
  const required = platform === "darwin" || (platform === "linux" && arch === "x64");
  return required ? "forge-required" : "forge-preferred";
}

/** Where the Forge installer puts its binaries. */
export function forgeBinDir({ env, home }) {
  return join(env.FORGE_HOME || join(home, ".forge"), "bin");
}

export function missingForgeMessage({ platform, arch }) {
  const install =
    platform === "darwin" && arch === "x64"
      ? ["Forge has no prebuilt release for Intel Macs. Build it from source:", "  https://github.com/0xtlt/forge#quick-start"]
      : ["Install it:", `  ${FORGE_INSTALL}`];
  return [
    "Prism Forge (https://forge.prismsdk.dev) is required for local Rust builds, but it was not found on PATH or in ${FORGE_HOME:-~/.forge}/bin.",
    ...install,
    "To build with cargo instead, set PI_FABRIC_RUST_BUILDER=cargo.",
  ].join("\n");
}
