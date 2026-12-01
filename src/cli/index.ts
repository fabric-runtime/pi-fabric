#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installWorkerSdkHooks } from "../durable/sdk-hooks.js";

/**
 * `pi-fabric` out-of-process CLI. A standalone entry: it never imports the
 * extension graph, and each command or mode module loads only when invoked.
 *
 * - Bare TTY invocation launches the instant-boot durable TUI on the shared daemon.
 * - `-p` / `--mode text|json|rpc` / piped stdin runs headlessly over the shared daemon.
 * - `daemon`, `attach`, `mesh`, and `decisions` dispatch to dedicated subcommand modules.
 * - `--compat-pi` launches Pi's full legacy `InteractiveMode` on `pi-durable`.
 */
type FabricCliCommand = (argv: string[]) => Promise<number>;

const commands: Record<string, () => Promise<FabricCliCommand>> = {
  mesh: async () => (await import("./mesh.js")).runMeshCli,
  decisions: async () => (await import("./decisions.js")).runDecisionsCli,
  daemon: async () => (await import("./daemon.js")).runDaemonCli,
};

function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export async function runFabricCli(argv: string[]): Promise<number> {
  const { parseFabricCliArgs, formatCliUsage } = await import("./args.js");
  let parsed;
  try {
    parsed = parseFabricCliArgs(argv);
  } catch (error) {
    process.stderr.write(`pi-fabric: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (parsed.subcommand === "help") {
    process.stdout.write(`${formatCliUsage()}\n`);
    return 0;
  }
  if (parsed.subcommand === "version") {
    process.stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }
  if (parsed.subcommand === "mesh" || parsed.subcommand === "decisions" || parsed.subcommand === "daemon") {
    const load = commands[parsed.subcommand]!;
    return (await load())(parsed.subcommandArgv);
  }
  if (parsed.subcommand === "attach") {
    const targetId = parsed.subcommandArgv[0];
    if (!targetId) {
      process.stderr.write("Usage: pi-fabric attach <conversation-id>\n");
      return 2;
    }
    const extraParsed = parseFabricCliArgs(parsed.subcommandArgv.slice(1));
    installWorkerSdkHooks(import.meta.url);
    const { runDurableTui } = await import("./tui.js");
    return runDurableTui(extraParsed, targetId);
  }

  if (parsed.compatPi) {
    const { runCompatPiCli } = await import("./compat-pi.js");
    return runCompatPiCli(parsed);
  }

  const hasPromptOrFiles = parsed.promptParts.length > 0 || parsed.fileAttachments.length > 0;
  const explicitHeadless = parsed.print || parsed.mode !== undefined;
  if (explicitHeadless) {
    const { runHeadlessCli } = await import("./headless.js");
    return runHeadlessCli(parsed);
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    if (hasPromptOrFiles) {
      const unknown = parsed.promptParts[0] ?? parsed.fileAttachments[0] ?? "";
      process.stderr.write(
        `pi-fabric: unknown command ${JSON.stringify(unknown)} (pass -p/--print to run a headless prompt)\n${formatCliUsage()}\n`,
      );
      return 2;
    }
    const { runHeadlessCli } = await import("./headless.js");
    return runHeadlessCli(parsed);
  }

  installWorkerSdkHooks(import.meta.url);
  const { runDurableTui } = await import("./tui.js");
  return runDurableTui(parsed);
}

const invokedPath = process.argv[1];
const isMain = (() => {
  if (!invokedPath) return false;
  try {
    // npm links bins through symlinks; compare canonical paths.
    return fs.realpathSync(path.resolve(invokedPath)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  try {
    process.exitCode = await runFabricCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`pi-fabric: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
