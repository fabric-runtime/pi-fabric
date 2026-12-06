import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalRunnerModuleUrl, loadRunnerModule } from "../src/agents/runner-modules.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

// A runner module reached through a symlinked directory (macOS /var -> /private/var,
// a symlinked ~/.pi, a dotfiles checkout) reports its real path in import.meta.url.
// The resident host compares that registered residentModule with the configured path,
// so both spellings must canonicalize to the same URL.
const symlinkedModule = (): { real: string; viaLink: string; counter: string } => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-runner-realpath-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const realDir = path.join(root, "real");
  fs.mkdirSync(realDir);
  const link = path.join(root, "link");
  fs.symlinkSync(realDir, link, "dir");
  const counter = `__pfRealpathLoads_${path.basename(root).replace(/\W/g, "_")}`;
  const real = path.join(realDir, "runner.mjs");
  fs.writeFileSync(real, `globalThis[${JSON.stringify(counter)}] = (globalThis[${JSON.stringify(counter)}] ?? 0) + 1;\n`);
  return { real, viaLink: path.join(link, "runner.mjs"), counter };
};

describe.skipIf(process.platform === "win32")("runner module canonical URLs", () => {
  it("canonicalizes a module reached through a symlinked directory to its real path", () => {
    const { real, viaLink } = symlinkedModule();
    expect(canonicalRunnerModuleUrl(viaLink)).toBe(pathToFileURL(real).href);
    expect(canonicalRunnerModuleUrl(pathToFileURL(viaLink).href)).toBe(pathToFileURL(real).href);
  });

  it("loads a module once whether it is named through the symlink or the real path", async () => {
    const { real, viaLink, counter } = symlinkedModule();
    await loadRunnerModule(viaLink);
    await loadRunnerModule(real);
    expect((globalThis as Record<string, unknown>)[counter]).toBe(1);
  });

  it("keeps a missing module's resolved path so the import error names it", () => {
    const missing = path.join(os.tmpdir(), "pf-runner-realpath-missing", "nope.mjs");
    expect(canonicalRunnerModuleUrl(missing)).toBe(pathToFileURL(path.resolve(missing)).href);
  });
});
