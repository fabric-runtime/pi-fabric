import type { LanguageRegistration } from "shiki";
import { importShikiModule } from "./shiki-catalog.js";

// Resolve bundled language grammars through pi-fabric's dependency graph.
// Shiki's own lazy imports are not resolvable from Pi's jiti extension host.
const LANGUAGE_IMPORTS = {
  bash: { specifier: "@shikijs/langs/shellscript", load: () => import("@shikijs/langs/shellscript") },
  typescript: { specifier: "@shikijs/langs/typescript", load: () => import("@shikijs/langs/typescript") },
  tsx: { specifier: "@shikijs/langs/tsx", load: () => import("@shikijs/langs/tsx") },
  javascript: { specifier: "@shikijs/langs/javascript", load: () => import("@shikijs/langs/javascript") },
  jsx: { specifier: "@shikijs/langs/jsx", load: () => import("@shikijs/langs/jsx") },
  json: { specifier: "@shikijs/langs/json", load: () => import("@shikijs/langs/json") },
  markdown: { specifier: "@shikijs/langs/markdown", load: () => import("@shikijs/langs/markdown") },
  yaml: { specifier: "@shikijs/langs/yaml", load: () => import("@shikijs/langs/yaml") },
  toml: { specifier: "@shikijs/langs/toml", load: () => import("@shikijs/langs/toml") },
  css: { specifier: "@shikijs/langs/css", load: () => import("@shikijs/langs/css") },
} as const satisfies Record<
  string,
  { specifier: string; load: () => Promise<{ default: LanguageRegistration[] }> }
>;

/**
 * Resolve the language registrations used during highlighter initialization.
 * Passing objects prevents Shiki from issuing host-fragile lazy imports.
 */
export async function resolveShikiLanguageObjects(
  languageIds: readonly string[],
): Promise<LanguageRegistration[]> {
  const modules = await Promise.all(
    languageIds.map(async (languageId) => {
      const entry = LANGUAGE_IMPORTS[languageId as keyof typeof LANGUAGE_IMPORTS];
      if (!entry) throw new Error(`Unsupported preloaded Shiki language: ${languageId}`);
      const mod = await importShikiModule(entry.specifier, entry.load);
      return Array.isArray(mod) ? (mod as LanguageRegistration[]) : mod.default;
    }),
  );
  return modules.flat();
}
