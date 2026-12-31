export interface ResolvedTsCompiler {
  kind: "tsc" | "ftl-ts";
  command: string;
  argsPrefix: string[];
}

export function findFtlTsExecutable(options?: {
  binary?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}): string | undefined;

export function resolveTsCompiler(options?: {
  requested?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  execPath?: string;
  tscPath?: string;
}): ResolvedTsCompiler;
