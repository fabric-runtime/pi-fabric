import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { DynamicImportLanguageRegistration, LanguageRegistration } from "shiki";

const JITI_IMPORT_KEY = Symbol.for("pi-fabric.jitiImport");
const JITI_REQUIRE_KEY = Symbol.for("pi-fabric.jitiRequire");

// Render callbacks are synchronous. Resolve optional catalogs on the first
// preview, not while loading the extension (even metadata has a static graph).
const require = createRequire(import.meta.url);
let languages: Record<string, DynamicImportLanguageRegistration> | undefined;
let themeTypes: Map<string, "light" | "dark"> | undefined;

export const importShikiModule = async <T>(
  specifier: string,
  nativeLoad: () => Promise<T>,
): Promise<T> => {
  try {
    return await nativeLoad();
  } catch (error) {
    const jitiLoad = (globalThis as Record<symbol, unknown>)[JITI_IMPORT_KEY];
    if (typeof jitiLoad === "function") {
      return await (jitiLoad as (id: string) => Promise<T>)(specifier);
    }
    throw error;
  }
};

const requireShikiModule = <T>(specifier: string): T => {
  // Compiled Bun hosts need import.meta.resolve (or jiti's require when built
  // without --compile-autoload-package-json) to resolve package.json exports (#445).
  try {
    return require(fileURLToPath(import.meta.resolve(specifier))) as T;
  } catch (error) {
    const jitiLoad = (globalThis as Record<symbol, unknown>)[JITI_REQUIRE_KEY];
    if (typeof jitiLoad === "function") {
      return (jitiLoad as (id: string) => T)(specifier);
    }
    throw error;
  }
};

export const shikiLanguages = (): Record<string, DynamicImportLanguageRegistration> =>
  languages ??= {
    ...requireShikiModule<typeof import("shiki/langs")>("shiki/langs").bundledLanguages,
    bend: () => import("./languages/bend.js"),
    go: async () => {
      const mod = await importShikiModule("@shikijs/langs/go", () => import("@shikijs/langs/go"));
      const [grammar] = Array.isArray(mod) ? (mod as LanguageRegistration[]) : mod.default;
      // Full Go declarations can stall the JS regex engine on one line. Keep lexical scopes only.
      const patterns = [
        "comments", "raw_string_literals", "string_literals", "runes", "package_name",
        "keywords", "storage_types", "language_constants", "numeric_literals", "operators",
      ].map(rule => ({ include: `#${rule}` }));
      return { default: [{ ...grammar!, patterns }] };
    },
  };

export const shikiThemeType = (id: string): "light" | "dark" | undefined => {
  themeTypes ??= new Map(requireShikiModule<typeof import("shiki/themes")>("shiki/themes").bundledThemesInfo.map(theme => [theme.id, theme.type]));
  return themeTypes.get(id);
};
