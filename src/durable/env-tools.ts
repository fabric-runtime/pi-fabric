import { AsyncLocalStorage } from "node:async_hooks";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createBashTool, createEditTool, createFindTool, createGrepTool, createLsTool, createPowerShellTool, createReadTool, createWriteTool,
  type BashToolOptions, type ReadToolOptions,
} from "@earendil-works/pi-coding-agent";
import type { ExecutionEnv, Result } from "@earendil-works/pi-durable/env";

// Worker-only. The session host's native tools are built by AgentSession with a
// working directory and no environment, so a host-supplied ExecutionEnv never
// reaches their file and process operations. These replacements keep the same
// tool names, schemas and results, but run read/bash/edit/write through the
// environment when it is available; without it each tool keeps its local
// behavior. AgentSession's baseToolsOverride is the only seam that keeps their
// built-in provenance, allow/deny selection, and activation semantics.
//
// grep/find/ls and powershell keep their local implementations: they are not
// part of the four tools this adapter routes, but must stay registered so the
// override does not remove tools the session may activate. AgentSession rebuilds
// every overridden built-in from the AgentTool surface, so these use default
// rendering instead of the native renderers while an environment is configured.

/** Resolves the session's environment for one tool call; `undefined` keeps the tool local. */
type ResolveEnvironment = () => Promise<ExecutionEnv | undefined>;

const scoped = new AsyncLocalStorage<ExecutionEnv>();

const current = (): ExecutionEnv => {
  const env = scoped.getStore();
  if (!env) throw new Error("Durable session tool ran without an execution environment");
  return env;
};

const unwrap = <T>(result: Result<T, unknown>): T => {
  if (!result.ok) throw result.error;
  return result.value;
};

const requireFile = async (path: string, context: Context): Promise<void> => {
  const info = await current().fileInfo(path, context);
  if (!info.ok) throw info.error;
};

const readOperations = {
  readFile: async (path: string): Promise<Buffer> => Buffer.from(unwrap(await current().readBinaryFile(path, BACKGROUND_CONTEXT))),
  access: (path: string) => requireFile(path, BACKGROUND_CONTEXT),
  detectImageMimeType: async (path: string): Promise<string | undefined> => {
    const env = current();
    const opened = await env.openBinaryReader(path, undefined, BACKGROUND_CONTEXT);
    if (!opened.ok) return undefined;
    try {
      const head = await opened.value.read(0, IMAGE_SNIFF_BYTES, BACKGROUND_CONTEXT);
      return head.ok ? imageMimeType(head.value) : undefined;
    } finally {
      await opened.value.close(BACKGROUND_CONTEXT);
    }
  },
};

const writeOperations = {
  writeFile: async (path: string, content: string): Promise<void> => {
    const result = await current().writeFile(path, content, BACKGROUND_CONTEXT);
    if (!result.ok) throw result.error;
  },
  mkdir: async (dir: string): Promise<void> => {
    const result = await current().createDir(dir, { recursive: true }, BACKGROUND_CONTEXT);
    if (!result.ok) throw result.error;
  },
};

const editOperations = { readFile: readOperations.readFile, writeFile: writeOperations.writeFile, access: readOperations.access };

// The shells' `timeout` is in seconds, as for the local operations; the
// environment's shell reports its own aborts and timeouts as results. Its own
// environment is used rather than the host process environment the local
// operations would pass, so a sandbox never receives host variables.
const bashOperations = {
  exec: async (command: string, cwd: string, options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number }) => {
    const result = await current().exec(command, {
      cwd,
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
      onOutput: text => options.onData(Buffer.from(text, "utf-8")),
    }, options.signal ? withAbortSignal(options.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT);
    if (!result.ok) {
      // The bash tool turns these two messages into its timeout and abort results.
      if (result.error.code === "timeout" && options.timeout !== undefined) throw new Error(`timeout:${options.timeout}`);
      if (result.error.code === "aborted") throw new Error("aborted");
      throw result.error;
    }
    return { exitCode: result.value.exitCode };
  },
};

// Local reads detect images with pi-coding-agent's private MIME sniffer, which
// cannot be imported here; this is the same check over the bytes the environment
// returns, so both paths support and reject the same files.
const IMAGE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const startsWithBytes = (bytes: Uint8Array, prefix: readonly number[]): boolean => {
  if (bytes.length < prefix.length) return false;
  return prefix.every((value, index) => bytes[index] === value);
};
const startsWithText = (bytes: Uint8Array, offset: number, text: string): boolean => {
  if (bytes.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index++) if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  return true;
};
const unsigned = (bytes: Uint8Array, offset: number, length: number, littleEndian: boolean): number => {
  let value = 0;
  for (let index = 0; index < length; index++) {
    const byte = bytes[offset + index] ?? 0;
    value = littleEndian ? value + byte * 2 ** (8 * index) : value * 0x100 + byte;
  }
  return value;
};
function imageMimeType(bytes: Uint8Array): string | undefined {
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return bytes[3] === 0xf7 ? undefined : "image/jpeg";
  if (startsWithBytes(bytes, PNG_SIGNATURE)) return isPng(bytes) && !isAnimatedPng(bytes) ? "image/png" : undefined;
  if (startsWithText(bytes, 0, "GIF87a") || startsWithText(bytes, 0, "GIF89a")) return "image/gif";
  if (startsWithText(bytes, 0, "RIFF") && startsWithText(bytes, 8, "WEBP")) return "image/webp";
  if (startsWithText(bytes, 0, "BM") && isBmp(bytes)) return "image/bmp";
  return undefined;
}
function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 16 && unsigned(bytes, PNG_SIGNATURE.length, 4, false) === 13 && startsWithText(bytes, 12, "IHDR");
}
function isAnimatedPng(bytes: Uint8Array): boolean {
  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= bytes.length) {
    const chunkLength = unsigned(bytes, offset, 4, false);
    if (startsWithText(bytes, offset + 4, "acTL")) return true;
    if (startsWithText(bytes, offset + 4, "IDAT")) return false;
    const nextOffset = offset + 8 + chunkLength + 4;
    if (nextOffset <= offset || nextOffset > bytes.length) return false;
    offset = nextOffset;
  }
  return false;
}
function isBmp(bytes: Uint8Array): boolean {
  if (bytes.length < 26) return false;
  const declaredFileSize = unsigned(bytes, 2, 4, true);
  const pixelDataOffset = unsigned(bytes, 10, 4, true);
  const headerSize = unsigned(bytes, 14, 4, true);
  if (declaredFileSize !== 0 && declaredFileSize < 26) return false;
  if (pixelDataOffset < 14 + headerSize) return false;
  if (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize) return false;
  let colorPlanes: number;
  let bitsPerPixel: number;
  if (headerSize === 12) {
    colorPlanes = unsigned(bytes, 22, 2, true); bitsPerPixel = unsigned(bytes, 24, 2, true);
  } else if (headerSize >= 40 && headerSize <= 124) {
    if (bytes.length < 30) return false;
    colorPlanes = unsigned(bytes, 26, 2, true); bitsPerPixel = unsigned(bytes, 28, 2, true);
  } else return false;
  return colorPlanes === 1 && [1, 4, 8, 16, 24, 32].includes(bitsPerPixel);
}

/** Route one call to the environment-backed tool, resolving the environment once per call. */
const route = (local: AgentTool<any>, remote: AgentTool<any>, resolve: ResolveEnvironment): AgentTool<any> => ({
  ...local,
  async execute(toolCallId, params, signal, onUpdate) {
    const env = await resolve();
    return env
      ? scoped.run(env, () => remote.execute(toolCallId, params, signal, onUpdate))
      : local.execute(toolCallId, params, signal, onUpdate);
  },
});

export interface EnvBaseTools {
  /** Working directory the tool factories resolve relative paths against. */
  cwd: string;
  resolve: ResolveEnvironment;
  /** The read and shell options AgentSession passes to its own built-in tools. */
  read?: ReadToolOptions;
  bash?: BashToolOptions;
}

/**
 * Every built-in tool AgentSession would register, with read/bash/edit/write
 * routed through the resolved environment. Use as `baseToolsOverride`.
 */
export function createEnvBaseTools(options: EnvBaseTools): Record<string, AgentTool<any>> {
  const { cwd, resolve, read, bash } = options;
  return {
    read: route(createReadTool(cwd, read), createReadTool(cwd, { ...read, operations: readOperations }), resolve),
    bash: route(createBashTool(cwd, bash), createBashTool(cwd, { ...bash, operations: bashOperations }), resolve),
    edit: route(createEditTool(cwd), createEditTool(cwd, { operations: editOperations }), resolve),
    write: route(createWriteTool(cwd), createWriteTool(cwd, { operations: writeOperations }), resolve),
    grep: createGrepTool(cwd),
    find: createFindTool(cwd),
    ls: createLsTool(cwd),
    powershell: createPowerShellTool(cwd),
  };
}
