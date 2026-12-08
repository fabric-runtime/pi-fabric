import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => vi.fn());
const bendLoads = vi.hoisted(() => vi.fn());
vi.mock("../src/ui/languages/bend.js", async original => {
  bendLoads();
  return original<typeof import("../src/ui/languages/bend.js")>();
});
vi.mock("node:module", async original => {
  const actual = await original<typeof import("node:module")>();
  return { ...actual, createRequire: (base: string | URL) => {
    const require = actual.createRequire(base);
    return Object.assign((id: string) => { loads(id); return require(id); }, require);
  } };
});
beforeEach(() => { vi.resetModules(); loads.mockClear(); bendLoads.mockClear(); });

describe("optional preview startup", () => {
  it("formats explicit YAML when native require cannot resolve the package name", async () => {
    loads.mockImplementation((id: string) => {
      if (id === "yaml") throw new Error("Cannot find package 'yaml'");
    });
    const structured = await import("../src/ui/structured.js");
    expect(structured.formatFabricValue({ ok: true, answer: 6 * 7 }, "yaml")).toEqual({
      text: "ok: true\nanswer: 42",
      language: "yaml",
    });
  });

  it("keeps catalogs, serialization, and Python parsing out of import and configuration", async () => {
    const highlight = await import("../src/ui/highlight.js");
    const structured = await import("../src/ui/structured.js");
    const parser = await import("../src/ui/fabric-code-parser.js");
    highlight.configureHighlighting("auto", true);
    expect(structured.formatFabricValue("plain", "auto").text).toBe("plain");
    expect(parser.fabricExecTitleHint('return "hello";', "typescript")).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(loads).not.toHaveBeenCalled();
    expect(bendLoads).not.toHaveBeenCalled();
  });

  it("loads Bend only on its first preview, not during generic highlighting initialization", async () => {
    const highlight = await import("../src/ui/highlight.js");
    await highlight.initHighlighting("dark-plus", true);
    expect(bendLoads).not.toHaveBeenCalled();
    const invalidate = vi.fn();
    expect(highlight.highlightCode("law add_zero:", "bend", invalidate)).toBeNull();
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalled(), { timeout: 15_000 });
    expect(highlight.highlightCode("law add_zero:", "bend")).not.toBeNull();
    expect(highlight.highlightCode("def add_zero(x):", "bend")).not.toBeNull();
    expect(bendLoads).toHaveBeenCalledTimes(1);
    highlight.configureHighlighting("dark-plus", false);
  });

  it("loads synchronous preview dependencies once, on the first relevant use", async () => {
    const highlight = await import("../src/ui/highlight.js");
    const structured = await import("../src/ui/structured.js");
    const parser = await import("../src/ui/fabric-code-parser.js");
    expect(highlight.languageFromPath("main.py")).toBe("python");
    expect(highlight.languageFromPath("main.ts")).toBe("typescript");
    expect(highlight.languageFromPath("LAWS.bend")).toBe("bend");
    expect(bendLoads).not.toHaveBeenCalled();
    highlight.configureHighlighting("github-light", true);
    expect(highlight.effectiveShikiThemeIsLight()).toBe(true);
    expect(highlight.effectiveShikiThemeIsLight()).toBe(true);
    expect(structured.formatJsonAsYaml({ ok: true })).toBe("ok: true");
    expect(structured.formatJsonAsYaml({ ok: false })).toBe("ok: false");
    expect(parser.fabricExecTitleHint('await pi.read({"path": "example.py"})', "python")).toBeTruthy();
    parser.fabricExecTitleHint('await pi.read({"path": "other.py"})', "python");
    expect(loads.mock.calls.map(([id]) => id).sort()).toEqual([
      "@lezer/python",
      fileURLToPath(import.meta.resolve("shiki/langs")),
      fileURLToPath(import.meta.resolve("shiki/themes")),
      fileURLToPath(import.meta.resolve("yaml")),
    ].sort());
  });

  it("falls back to the compiled-host jitiRequire loader for shiki catalogs when native require fails (#445)", async () => {
    const JITI_REQUIRE_KEY = Symbol.for("pi-fabric.jitiRequire");
    const realLangs = await import("shiki/langs");
    const realThemes = await import("shiki/themes");
    const jitiRequire = vi.fn((specifier: string) => {
      if (specifier === "shiki/langs") return realLangs;
      if (specifier === "shiki/themes") return realThemes;
      throw new Error(`Unexpected specifier: ${specifier}`);
    });
    loads.mockImplementation((id: string) => {
      if (id.includes("shiki")) throw new Error("Cannot find package 'shiki'");
    });
    (globalThis as Record<symbol, unknown>)[JITI_REQUIRE_KEY] = jitiRequire;
    try {
      const catalog = await import("../src/ui/shiki-catalog.js");
      expect(Object.keys(catalog.shikiLanguages())).toContain("typescript");
      expect(catalog.shikiThemeType("github-light")).toBe("light");
      expect(jitiRequire).toHaveBeenCalledWith("shiki/langs");
      expect(jitiRequire).toHaveBeenCalledWith("shiki/themes");
    } finally {
      delete (globalThis as Record<symbol, unknown>)[JITI_REQUIRE_KEY];
    }
  });
});
