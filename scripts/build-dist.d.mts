export function removeStaleBuilds(root: string): void;
export function swapIntoPlace(root: string, stage: string, options?: { attempts?: number; delayMs?: number; rename?: (from: string, to: string) => void }): void;
export function resolveDeclarationStep(outdir: string, options?: {
  requested?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  execPath?: string;
  tscPath?: string;
}): string[];
export function buildDist(options: {
  root: string;
  steps: (outdir: string) => string[][];
  stage?: string;
}): void;
