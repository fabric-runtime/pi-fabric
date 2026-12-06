import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalRunnerModuleUrl, loadRunnerModule } from "../src/agents/runner-modules.js";

const LOADED_MODULES_SYMBOL = Symbol.for("pi-fabric.runnerModules.v1");

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

// A runner module reached through a linked directory (macOS /var -> /private/var,
// a symlinked ~/.pi, a dotfiles checkout, or a Windows junction) reports its real
// path in import.meta.url. The resident host compares that registered residentModule
// with the configured path, so both spellings must canonicalize to the same URL.
const linkedModule = (
  fileName = "runner.mjs",
): { root: string; realDir: string; real: string; viaLink: string; counter: string } => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-runner-realpath-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const realDir = path.join(root, "real");
  fs.mkdirSync(realDir);
  const link = path.join(root, "link");
  fs.symlinkSync(realDir, link, process.platform === "win32" ? "junction" : "dir");
  const counter = `__pfRealpathLoads_${path.basename(root).replace(/\W/g, "_")}`;
  const real = path.join(realDir, fileName);
  fs.writeFileSync(real, `globalThis[${JSON.stringify(counter)}] = (globalThis[${JSON.stringify(counter)}] ?? 0) + 1;\n`);
  const canonicalUrl = canonicalRunnerModuleUrl(real);
  cleanups.push(() => {
    delete (globalThis as Record<string, unknown>)[counter];
    const mods = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[LOADED_MODULES_SYMBOL];
    mods?.delete(canonicalUrl);
  });
  return { root, realDir, real, viaLink: path.join(link, fileName), counter };
};

describe("runner module canonical URLs", () => {
  it("canonicalizes a module reached through a linked directory to its real path", () => {
    const { real, viaLink } = linkedModule();
    expect(canonicalRunnerModuleUrl(viaLink)).toBe(pathToFileURL(real).href);
    expect(canonicalRunnerModuleUrl(pathToFileURL(viaLink).href)).toBe(pathToFileURL(real).href);
  });

  it("loads a module once whether it is named through the linked directory, file: URL, or real path", async () => {
    const { real, viaLink, counter } = linkedModule();
    await loadRunnerModule(viaLink);
    await loadRunnerModule(pathToFileURL(viaLink).href);
    await loadRunnerModule(real);
    expect((globalThis as Record<string, unknown>)[counter]).toBe(1);
  });

  it("keeps a missing module's resolved path so the import error names it", () => {
    const missing = path.join(os.tmpdir(), "pf-runner-realpath-missing", "nope.mjs");
    const expected = pathToFileURL(path.resolve(missing)).href;
    expect(canonicalRunnerModuleUrl(missing)).toBe(expected);
    expect(canonicalRunnerModuleUrl(pathToFileURL(missing).href)).toBe(expected);
  });

  it("canonicalizes and deduplicates differently-cased paths on case-insensitive filesystems", async () => {
    const { realDir, real, counter } = linkedModule("Runner.mjs");
    const altCase = path.join(realDir, "runner.mjs");
    if (!fs.existsSync(altCase)) return;
    expect(canonicalRunnerModuleUrl(altCase)).toBe(pathToFileURL(real).href);
    expect(canonicalRunnerModuleUrl(pathToFileURL(altCase).href)).toBe(pathToFileURL(real).href);
    await loadRunnerModule(altCase);
    await loadRunnerModule(real);
    expect((globalThis as Record<string, unknown>)[counter]).toBe(1);
  });

  it.skipIf(process.platform === "win32")(
    "canonicalizes direct file symlinks and keeps resolved paths for dangling symlinks",
    async () => {
      const { root, real, counter } = linkedModule();
      const fileLink = path.join(root, "direct-link.mjs");
      fs.symlinkSync(real, fileLink);
      expect(canonicalRunnerModuleUrl(fileLink)).toBe(pathToFileURL(real).href);
      expect(canonicalRunnerModuleUrl(pathToFileURL(fileLink).href)).toBe(pathToFileURL(real).href);
      await loadRunnerModule(fileLink);
      await loadRunnerModule(real);
      expect((globalThis as Record<string, unknown>)[counter]).toBe(1);

      const dangling = path.join(root, "dangling-link.mjs");
      fs.symlinkSync(path.join(root, "missing-target.mjs"), dangling);
      expect(canonicalRunnerModuleUrl(dangling)).toBe(pathToFileURL(path.resolve(dangling)).href);
    },
  );
});
