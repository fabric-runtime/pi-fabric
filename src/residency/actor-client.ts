import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../core/atomic-write.js";
import type { FabricActorInfo, FabricActorRequest } from "../actors/types.js";
import { BUILT_IN_RUNNER_IDS, getAgentRunner, requireAgentRunner } from "../agents/runner-registry.js";
import {
  isValidRunnerModuleSpecifier,
  loadRunnerModules,
  MAX_RUNNER_MODULE_ENTRIES,
} from "../agents/runner-modules.js";
import {
  abandonResidentRequest,
  RESIDENT_HOST_FORMAT,
  ResidentCommandError,
  residentRoot,
  sleepUnlessAborted,
  type ResidentCommand,
  type ResidentCommandResponse,
} from "./protocol.js";

const COMMAND_TIMEOUT_MS = 30_000;
const STATUS_POLL_MS = 100;

const readJson = <T>(filePath: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
};

/**
 * Durable actor lifecycle proxy for nested Fabric runtimes.
 * Communication remains on the Fabric control plane; only authoritative
 * registry mutations are routed through the root resident host.
 */
export class ResidentActorClient {
  readonly #rootId: string;
  readonly #configPath: string;
  readonly #requestsPath: string;
  readonly #responsesPath: string;
  readonly #ownerPath: string;
  readonly #defaultRunner: string | undefined;

  constructor(meshRoot: string, rootId: string, options: { defaultRunner?: string } = {}) {
    this.#rootId = rootId;
    const residencyDir = residentRoot(meshRoot, rootId);
    this.#configPath = path.join(residencyDir, "config.json");
    this.#requestsPath = path.join(residencyDir, "requests");
    this.#responsesPath = path.join(residencyDir, "responses");
    this.#ownerPath = path.join(residencyDir, "owner.json");
    this.#defaultRunner = options.defaultRunner;
  }

  static fromEnv(options: { defaultRunner?: string } = {}): ResidentActorClient | undefined {
    const rootId = process.env.PI_FABRIC_MAIN_AGENT_ID;
    const meshRoot = process.env.PI_FABRIC_MESH_ROOT;
    if (!rootId || !meshRoot) return undefined;
    return new ResidentActorClient(meshRoot, rootId, options);
  }

  async createActor(request: FabricActorRequest, signal?: AbortSignal): Promise<FabricActorInfo> {
    const rawConfig = readJson<{
      format?: unknown;
      rootId?: unknown;
      agents?: { runner?: unknown; runnerModules?: unknown };
    }>(this.#configPath);
    const hostConfig =
      rawConfig?.format === RESIDENT_HOST_FORMAT && rawConfig.rootId === this.#rootId
        ? rawConfig
        : undefined;
    const configuredRunner =
      typeof hostConfig?.agents?.runner === "string" ? hostConfig.agents.runner : undefined;
    const runner = request.runner ?? this.#defaultRunner ?? configuredRunner;
    if (runner && !BUILT_IN_RUNNER_IDS.has(runner) && !getAgentRunner(runner)) {
      const rawModules = hostConfig?.agents?.runnerModules;
      if (
        Array.isArray(rawModules) &&
        rawModules.length > 0 &&
        rawModules.length <= MAX_RUNNER_MODULE_ENTRIES &&
        rawModules.every((entry) => isValidRunnerModuleSpecifier(entry))
      ) {
        try {
          await loadRunnerModules(rawModules);
        } catch (error) {
          if (!getAgentRunner(runner)) throw error;
        }
      }
    }
    const runnerModule =
      runner && !BUILT_IN_RUNNER_IDS.has(runner) ? requireAgentRunner(runner).residentModule : undefined;
    if (runner && !BUILT_IN_RUNNER_IDS.has(runner) && !runnerModule) {
      throw new Error(`Fabric runner ${runner} declares no residentModule; durable residency needs one`);
    }
    const forwardedRequest =
      request.runner === undefined && runner !== undefined
        ? { ...request, runner }
        : request;
    const response = await this.#send({
      format: RESIDENT_HOST_FORMAT,
      operation: "createActor",
      requestId: randomUUID(),
      rootId: this.#rootId,
      request: forwardedRequest,
      ...(runnerModule ? { runnerModule } : {}),
      createdAt: Date.now(),
    }, signal);
    if (!response.actor) throw new Error("Resident host returned no actor from createActor");
    return response.actor;
  }

  async removeActor(id: string, signal?: AbortSignal): Promise<{ removed: true }> {
    await this.#send({
      format: RESIDENT_HOST_FORMAT,
      operation: "removeActor",
      requestId: randomUUID(),
      rootId: this.#rootId,
      id,
      createdAt: Date.now(),
    }, signal);
    return { removed: true };
  }

  async #send(command: ResidentCommand, signal?: AbortSignal): Promise<ResidentCommandResponse> {
    fs.mkdirSync(this.#requestsPath, { recursive: true });
    writeJsonAtomic(path.join(this.#requestsPath, `${command.requestId}.json`), command);
    const responsePath = path.join(this.#responsesPath, `${command.requestId}.json`);
    const deadline = Date.now() + COMMAND_TIMEOUT_MS;
    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("Resident host actor request was aborted");
        const response = readJson<ResidentCommandResponse>(responsePath);
        if (response?.format === RESIDENT_HOST_FORMAT && response.requestId === command.requestId) {
          fs.rmSync(responsePath, { force: true });
          if (!response.ok) {
            throw new ResidentCommandError(response.error ?? "Resident host rejected actor request", {
              outcome: response.outcome,
              actor: response.actor,
              handle: response.handle,
            });
          }
          return response;
        }
        const owner = readJson<{ pid?: number }>(this.#ownerPath);
        if (!owner?.pid) throw new Error("Root resident host exited during actor request");
        await sleepUnlessAborted(STATUS_POLL_MS, signal).catch(() => undefined);
      }
      throw new Error("Timed out waiting for resident host actor response");
    } catch (error) {
      abandonResidentRequest(this.#requestsPath, this.#responsesPath, command.requestId);
      throw error;
    }
  }
}
