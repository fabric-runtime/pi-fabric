export type RustBuilderPolicy = "cargo" | "forge-required" | "forge-preferred";

export function rustBuilderPolicy(host: {
  env: Record<string, string | undefined>;
  platform: string;
  arch: string;
}): RustBuilderPolicy;

export function forgeBinDir(host: { env: Record<string, string | undefined>; home: string }): string;

export function missingForgeMessage(host: { platform: string; arch: string }): string;
