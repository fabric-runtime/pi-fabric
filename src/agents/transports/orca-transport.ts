import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AgentTransportAdapter,
  AgentTransportHandle,
  AgentTransportLaunch,
} from "../types.js";
import { EXTERNAL_TRANSPORT_LIVENESS_POLL_INTERVAL_MS } from "../constants.js";
import { executeFile, launchCommand, launchWrapped, shellQuote } from "./process-utils.js";

const ORCA_TIMEOUT_MS = 15_000;
/** Codes the Orca CLI reports for a terminal that no longer exists. */
const MISSING_TERMINAL_CODES = new Set(["terminal_handle_stale", "terminal_gone", "terminal_not_found"]);

/**
 * Variables that carry the run's budget, scope and paths to its children. An
 * Orca terminal starts from the Orca server's environment, not this process's.
 */
const INHERITED_VARIABLE = /^PI_(?:FABRIC|CODING_AGENT)_[A-Z0-9_]+$/;

interface OrcaResponse {
  ok?: boolean;
  result?: { terminal?: { handle?: unknown; connected?: unknown } };
  error?: { code?: string; message?: string };
}

export class OrcaCliError extends Error {
  constructor(readonly code: string, message: string) {
    super(`Orca: ${message}`);
    this.name = "OrcaCliError";
  }
}

const parseResponse = (stdout: unknown): OrcaResponse | undefined => {
  if (typeof stdout !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const missing = (error: unknown): boolean =>
  error instanceof OrcaCliError && MISSING_TERMINAL_CODES.has(error.code);

/** Child agents as terminal tabs of the Orca workspace the parent runs in. */
export class OrcaTransport implements AgentTransportAdapter {
  readonly kind = "orca" as const;

  constructor(private readonly environment: NodeJS.ProcessEnv = process.env) {}

  async available(): Promise<boolean> {
    // Orca types the command into the host's shell; the launch line is POSIX.
    if (process.platform === "win32") return false;
    const parent = this.environment.ORCA_TERMINAL_HANDLE;
    if (!parent) return false;
    try {
      // A handle inherited from a closed Orca (through tmux, say) is refused here.
      return (await this.#terminal("show", parent)).result?.terminal?.connected === true;
    } catch {
      return false;
    }
  }

  launch(request: AgentTransportLaunch): Promise<AgentTransportHandle> {
    return launchWrapped(this.kind, request, () => this.#launch(request));
  }

  async #launch(request: AgentTransportLaunch): Promise<AgentTransportHandle> {
    // Worker arguments can exceed the line a terminal accepts from a shell that
    // is still starting, so the typed command only names a script that removes
    // itself. `exec` makes the terminal's process the worker, so they end together.
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-fabric-orca-"));
    let handle: string;
    try {
      const script = path.join(directory, "launch.sh");
      await fs.writeFile(script, [
        `rm -rf -- ${shellQuote(directory)}`,
        `cd -- ${shellQuote(request.cwd)} || exit 1`,
        ...Object.entries(this.environment).flatMap(([name, value]) =>
          value !== undefined && INHERITED_VARIABLE.test(name) ? [`export ${name}=${shellQuote(value)}`] : []),
        `exec ${await launchCommand(request)}`,
        "",
      ].join("\n"), { mode: 0o600 });
      // Without --worktree Orca picks the workspace that contains cwd, and the
      // parent terminal's workspace when none does (a Fabric worktree).
      const response = await this.#orca([
        "terminal", "create", "--title", request.name, "--command", `exec sh ${shellQuote(script)}`,
      ], request.cwd);
      const created = response.result?.terminal?.handle;
      if (typeof created !== "string" || !created) throw new Error("Orca did not return a terminal handle");
      handle = created;
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true });
      throw error;
    }
    return {
      kind: this.kind,
      livenessPollIntervalMs: EXTERNAL_TRANSPORT_LIVENESS_POLL_INTERVAL_MS,
      sessionId: handle,
      attachCommand: `${shellQuoteIfNeeded(this.#command())} terminal switch --terminal ${handle}`,
      isAlive: async () => {
        try {
          return (await this.#terminal("show", handle)).result?.terminal?.connected === true;
        } catch (error) {
          if (missing(error)) return false;
          throw error;
        }
      },
      stop: async () => {
        try {
          await this.#terminal("close", handle);
        } catch (error) {
          if (!missing(error)) throw error;
        } finally {
          await fs.rm(directory, { recursive: true, force: true });
        }
      },
    };
  }

  /** Orca names its CLI for its own terminals; on Linux it is not `orca`. */
  #command(): string {
    return this.environment.ORCA_CLI_COMMAND || "orca";
  }

  #terminal(action: "show" | "close", handle: string): Promise<OrcaResponse> {
    return this.#orca(["terminal", action, "--terminal", handle]);
  }

  async #orca(args: string[], cwd?: string): Promise<OrcaResponse> {
    let stdout: unknown;
    let failure: unknown;
    try {
      ({ stdout } = await executeFile(this.#command(), [...args, "--json"], {
        timeoutMs: ORCA_TIMEOUT_MS,
        ...(cwd === undefined ? {} : { cwd }),
      }));
    } catch (error) {
      failure = error;
      stdout = (error as { stdout?: unknown }).stdout;
    }
    // A refused command exits 1 and still prints its reason as JSON.
    const response = parseResponse(stdout);
    if (response?.ok === true && failure === undefined) return response;
    if (response?.error) {
      throw new OrcaCliError(response.error.code ?? "unknown", response.error.message ?? "command failed");
    }
    throw failure ?? new Error("Orca returned an unreadable response");
  }
}

const shellQuoteIfNeeded = (value: string): string => /^[\w./-]+$/.test(value) ? value : shellQuote(value);
