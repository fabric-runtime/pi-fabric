import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRoutineInternalCall } from "../core/call-presentation.js";
import type { FabricKernel } from "../runtime/kernel.js";
import {
  closeScratch,
  createScratch,
  isOwnedScratchDirectory,
  ownedStat,
} from "../storage/scratch.js";
import { safeSliceEnd } from "../util.js";
import type { FabricAssessmentTraceV1 } from "./assessment.js";
import {
  isFabricExecutionTraceV1,
  type FabricExecutionTraceOperationV1,
  type FabricExecutionTraceV1,
} from "./trace-schema.js";

export const FABRIC_EXECUTION_DETAILS_MAX_BYTES = 16 * 1024;

const AUDIT_SIDECAR_KIND = "pi-fabric.audit-sidecar" as const;
const AUDIT_SIDECAR_VERSION = 1 as const;
const AUDIT_SIDECAR_FILENAME = "audits.json";
const AUDIT_SIDECAR_DIR_PATTERN = /^pi-fabric-audit-[A-Za-z0-9]{6}$/;
const AUDIT_SIDECAR_PATH_MAX_CHARS = 4_096;
const AUDIT_SIDECAR_PATH_MAX_JSON_BYTES = 4 * 1024;
const INLINE_ERROR_SOFT_MAX_JSON_BYTES = 4 * 1024;
/** Maximum byte size of a persisted audit sidecar file read back on card expand. */
const AUDIT_SIDECAR_MAX_BYTES = 8 * 1024 * 1024;

export interface FabricPersistedExecutionDetailsV1 {
  success: boolean;
  kernel?: FabricKernel;
  trace: FabricExecutionTraceV1;
  /** Opt-in (`trace.assessment`) timings and usage, separate from the deterministic trace. */
  assessment?: FabricAssessmentTraceV1;
  /** Rich render audits persisted verbatim (minus in-memory media) within the inline byte bound. */
  audits: FabricLegacyRenderAudit[];
  /** Managed scratch sidecar holding full persistable audits when inline audits exceeded the bound. */
  auditsPath?: string;
  phases: string[];
  error?: string;
  outputFormat?: "yaml" | "json";
  outputFormatStartLine?: number;
  outputFormatLines?: number;
  /** Audits the size bound dropped; the resumed card still counts them. */
  omittedCalls?: FabricOmittedCalls;
}

/**
 * The audit fields that cross into the session record; read back by
 * {@link legacyAudit}. In-memory-only payloads (image blocks, media notes)
 * never persist.
 */
export interface FabricPersistableAuditInput {
  ref: string;
  nestedToolCallId?: string;
  tool?: string;
  provider?: string;
  success?: boolean;
  error?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  resultTruncated?: boolean;
  preview?: unknown;
  startedAt?: number;
  endedAt?: number;
}

export interface FabricLegacyRenderAudit {
  ref: string;
  /** The call's opaque id; a proxied `tool_result` carries the same value as its `toolCallId`. Absent in older transcripts and trace-derived audits. */
  nestedToolCallId?: string;
  tool?: string;
  provider?: string;
  success?: boolean;
  error?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  resultTruncated?: boolean;
  preview?: unknown;
  /** Set only when reconstructed from the durable trace: args are privacy-projected and results/previews are not retained. */
  fromTrace?: boolean;
  startedAt?: number;
  endedAt?: number;
}

export interface FabricExecutionRenderDetails {
  success?: boolean;
  kernel?: FabricKernel;
  error?: string;
  progress?: string;
  outputFormat?: "yaml" | "json";
  outputFormatStartLine?: number;
  outputFormatLines?: number;
  phases: string[];
  audits: FabricLegacyRenderAudit[];
  /** Validated managed scratch sidecar holding full audits when inline audits spilled. */
  auditsPath?: string;
  /** Calls a progress update left out to stay bounded; the live card still counts them. */
  omittedCalls?: FabricOmittedCalls;
}

export interface FabricOmittedCalls {
  count: number;
  /** How many of the omitted calls had finished. */
  done: number;
  /** How many omitted calls failed (absent in older records). */
  failed?: number;
  /** Successful internal plumbing among these raw omitted calls; excluded only by UI projections. */
  internal?: number;
}

const serializedBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

/** Clip a string on a UTF-16 surrogate-safe boundary so JSON.stringify(result) fits in maxJsonBytes. */
const clipStringToJsonBytes = (value: string, maxJsonBytes: number): string => {
  if (maxJsonBytes <= 2) return "";
  if (serializedBytes(value) <= maxJsonBytes) return value;
  const suffix = "…";
  if (serializedBytes(suffix) > maxJsonBytes) return "";
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const end = safeSliceEnd(value, mid);
    if (serializedBytes(`${value.slice(0, end)}${suffix}`) <= maxJsonBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const finalEnd = safeSliceEnd(value, lo);
  return `${value.slice(0, finalEnd)}${suffix}`;
};

/**
 * Pops `items` from the end until `details` serializes within the cap, with
 * the same result as measuring after every pop, but without re-serializing
 * the whole record per pop: that was quadratic in a large run's results and
 * blocked the event loop at the end of every big fabric_exec. Removing the
 * last of m array members shrinks the JSON by its own bytes plus, when m > 1,
 * one comma. `drop` only grows counters, so the running estimate never
 * exceeds the true size; one real measurement then confirms each stop.
 */
const dropUntilFits = <T>(
  details: object,
  items: T[],
  drop: (item: T) => void,
  measured: number,
): number => {
  let bytes = measured;
  while (bytes > FABRIC_EXECUTION_DETAILS_MAX_BYTES && items.length > 0) {
    let estimate = bytes;
    while (estimate > FABRIC_EXECUTION_DETAILS_MAX_BYTES && items.length > 0) {
      const item = items.pop()!;
      estimate -= serializedBytes(item) + (items.length > 0 ? 1 : 0);
      drop(item);
    }
    bytes = serializedBytes(details);
  }
  return bytes;
};

const cloneTrace = (trace: FabricExecutionTraceV1): FabricExecutionTraceV1 =>
  structuredClone(trace);

const persistableAudit = (audit: FabricPersistableAuditInput): FabricLegacyRenderAudit =>
  structuredClone({
    ref: audit.ref,
    ...(audit.nestedToolCallId !== undefined ? { nestedToolCallId: audit.nestedToolCallId } : {}),
    ...(audit.tool !== undefined ? { tool: audit.tool } : {}),
    ...(audit.provider !== undefined ? { provider: audit.provider } : {}),
    ...(audit.success !== undefined ? { success: audit.success } : {}),
    ...(audit.error !== undefined ? { error: audit.error } : {}),
    ...(audit.args !== undefined ? { args: audit.args } : {}),
    ...(audit.result !== undefined ? { result: audit.result } : {}),
    ...(audit.resultTruncated !== undefined ? { resultTruncated: audit.resultTruncated } : {}),
    ...(audit.preview !== undefined ? { preview: audit.preview } : {}),
    ...(audit.startedAt !== undefined ? { startedAt: audit.startedAt } : {}),
    ...(audit.endedAt !== undefined ? { endedAt: audit.endedAt } : {}),
  });

const UNC_PATH_PREFIX = /^(?:\\\\|\/\/)/;

const isDirectChild = (parent: string, child: string, expectedName: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === expectedName && !rel.includes(path.sep) && !path.isAbsolute(rel);
};

const validAuditSidecarPath = (value: unknown): string | undefined => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > AUDIT_SIDECAR_PATH_MAX_CHARS ||
    value.includes("\0") ||
    UNC_PATH_PREFIX.test(value) ||
    serializedBytes(value) > AUDIT_SIDECAR_PATH_MAX_JSON_BYTES
  ) {
    return undefined;
  }
  if (!path.isAbsolute(value) || path.resolve(value) !== value) return undefined;
  if (path.basename(value) !== AUDIT_SIDECAR_FILENAME) return undefined;
  const dirName = path.basename(path.dirname(value));
  if (!AUDIT_SIDECAR_DIR_PATTERN.test(dirName)) return undefined;
  return value;
};

const readBoundedFd = (fd: number, expectedSize: number): string | undefined => {
  const buffer = Buffer.allocUnsafe(expectedSize + 1);
  let total = 0;
  while (total <= expectedSize) {
    const read = fs.readSync(fd, buffer, total, buffer.length - total, total);
    if (read === 0) break;
    total += read;
  }
  if (total > expectedSize) return undefined;
  return buffer.subarray(0, total).toString("utf8");
};

const writeAuditSidecar = (
  audits: readonly FabricLegacyRenderAudit[],
  sidecarRoot: string,
): string | undefined => {
  let directory: string | undefined;
  try {
    const payload = JSON.stringify({
      kind: AUDIT_SIDECAR_KIND,
      version: AUDIT_SIDECAR_VERSION,
      audits,
    });
    if (Buffer.byteLength(payload, "utf8") > AUDIT_SIDECAR_MAX_BYTES) return undefined;
    directory = createScratch("audit", path.resolve(sidecarRoot));
    const filePath = path.join(directory, AUDIT_SIDECAR_FILENAME);
    if (!validAuditSidecarPath(filePath)) {
      throw new Error("Invalid audit sidecar path");
    }
    fs.writeFileSync(filePath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    closeScratch(directory);
    return filePath;
  } catch {
    if (directory) {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of failed scratch allocation.
      }
    }
    return undefined;
  }
};

/**
 * Creates the only object stored in final fabric_exec details. The
 * privacy-projected trace stays the functional record for compaction and tool
 * ownership; rich call audits persist inline while the envelope fits within
 * FABRIC_EXECUTION_DETAILS_MAX_BYTES. When full audits exceed that bound and
 * `auditSidecarRoot` is supplied, the full persistable audits spill to a
 * managed scratch sidecar recorded at `auditsPath` so expanded cards still
 * render verbatim while the session JSONL stays bounded.
 */
export const createFabricPersistedExecutionDetails = (input: {
  success: boolean;
  kernel?: FabricKernel;
  trace: FabricExecutionTraceV1;
  assessment?: FabricAssessmentTraceV1;
  audits?: readonly FabricPersistableAuditInput[];
  phases?: readonly string[];
  error?: string;
  outputFormat?: "yaml" | "json";
  outputFormatStartLine?: number;
  outputFormatLines?: number;
  /** Optional managed scratch root; when set and audits overflow, full audits spill to a sidecar there. */
  auditSidecarRoot?: string;
}): FabricPersistedExecutionDetailsV1 => {
  const details: FabricPersistedExecutionDetailsV1 = {
    success: input.success,
    ...(input.kernel ? { kernel: input.kernel } : {}),
    trace: cloneTrace(input.trace),
    // The execution service builds the projection; it is cloned, not re-guarded.
    ...(input.assessment
      ? { assessment: structuredClone(input.assessment) }
      : {}),
    audits: (input.audits ?? []).map(persistableAudit),
    phases: (input.phases ?? []).filter((phase): phase is string => typeof phase === "string"),
    ...(typeof input.error === "string" && input.error ? { error: input.error } : {}),
    ...(input.outputFormat ? { outputFormat: input.outputFormat } : {}),
    ...(input.outputFormatStartLine !== undefined
      ? { outputFormatStartLine: Math.max(0, Math.floor(input.outputFormatStartLine)) }
      : {}),
    ...(input.outputFormatLines !== undefined
      ? { outputFormatLines: Math.max(0, Math.floor(input.outputFormatLines)) }
      : {}),
  };
  let bytes = serializedBytes(details);
  if (
    bytes > FABRIC_EXECUTION_DETAILS_MAX_BYTES &&
    details.audits.length > 0 &&
    typeof input.auditSidecarRoot === "string" &&
    input.auditSidecarRoot.length > 0
  ) {
    const auditsPath = writeAuditSidecar(details.audits, input.auditSidecarRoot);
    if (auditsPath) {
      details.auditsPath = auditsPath;
      bytes += Buffer.byteLength(`,"auditsPath":${JSON.stringify(auditsPath)}`, "utf8");
    }
  }
  // Each bound pops from the end, in this order, until the record fits.
  bytes = dropUntilFits(details, details.audits, (dropped) => {
    const omitted = details.omittedCalls ?? { count: 0, done: 0 };
    details.omittedCalls = {
      count: omitted.count + 1,
      done: omitted.done + (dropped.success !== undefined ? 1 : 0),
      ...((omitted.internal ?? 0) + Number(isRoutineInternalCall(dropped)) > 0
        ? { internal: (omitted.internal ?? 0) + Number(isRoutineInternalCall(dropped)) } : {}),
      ...((omitted.failed ?? 0) + (dropped.success === false ? 1 : 0) > 0
        ? { failed: (omitted.failed ?? 0) + (dropped.success === false ? 1 : 0) } : {}),
    };
  }, bytes);
  // Assessment rows are optional observability: they yield before the trace,
  // and their totals survive.
  const assessment = details.assessment;
  if (assessment) {
    bytes = dropUntilFits(details, assessment.operations, () => {
      assessment.counts.droppedOperations++;
    }, bytes);
  }
  // Bound oversized top-level error messages before shedding trace operations so
  // compaction and memory continuity survive large thrown errors.
  if (
    bytes > FABRIC_EXECUTION_DETAILS_MAX_BYTES &&
    typeof details.error === "string" &&
    serializedBytes(details.error) > INLINE_ERROR_SOFT_MAX_JSON_BYTES
  ) {
    details.error = clipStringToJsonBytes(details.error, INLINE_ERROR_SOFT_MAX_JSON_BYTES);
    bytes = serializedBytes(details);
  }
  bytes = dropUntilFits(details, details.trace.operations, () => {
    details.trace.counts.droppedOperations++;
  }, bytes);
  bytes = dropUntilFits(details, details.phases, () => undefined, bytes);
  bytes = dropUntilFits(details, details.trace.phases, () => {
    details.trace.counts.droppedValues++;
  }, bytes);
  if (bytes > FABRIC_EXECUTION_DETAILS_MAX_BYTES && details.trace.error !== undefined) {
    delete details.trace.error;
    details.trace.counts.droppedValues++;
    bytes = serializedBytes(details);
  }
  // Final hard-cap safeguard so inline details never exceed FABRIC_EXECUTION_DETAILS_MAX_BYTES.
  if (bytes > FABRIC_EXECUTION_DETAILS_MAX_BYTES && typeof details.error === "string") {
    const excess = bytes - FABRIC_EXECUTION_DETAILS_MAX_BYTES;
    const currentErrorBytes = serializedBytes(details.error);
    const targetErrorBytes = currentErrorBytes - excess;
    const clipped = targetErrorBytes > 2 ? clipStringToJsonBytes(details.error, targetErrorBytes) : "";
    if (clipped) details.error = clipped;
    else delete details.error;
    bytes = serializedBytes(details);
    if (bytes > FABRIC_EXECUTION_DETAILS_MAX_BYTES && details.error !== undefined) {
      delete details.error;
      bytes = serializedBytes(details);
    }
  }
  if (bytes > FABRIC_EXECUTION_DETAILS_MAX_BYTES && details.auditsPath !== undefined) {
    const droppedPath = details.auditsPath;
    delete details.auditsPath;
    try {
      fs.rmSync(path.dirname(droppedPath), { recursive: true, force: true });
    } catch {
      // Best-effort cleanup if the path itself exceeded the remaining envelope.
    }
  }
  return details;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const legacyAudit = (value: unknown): FabricLegacyRenderAudit | undefined => {
  if (!isRecord(value) || typeof value.ref !== "string") return undefined;
  return {
    ref: value.ref,
    ...(typeof value.nestedToolCallId === "string" ? { nestedToolCallId: value.nestedToolCallId } : {}),
    ...(typeof value.tool === "string" ? { tool: value.tool } : {}),
    ...(typeof value.provider === "string" ? { provider: value.provider } : {}),
    ...(typeof value.success === "boolean" ? { success: value.success } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(isRecord(value.args) ? { args: value.args } : {}),
    ...(value.result !== undefined ? { result: value.result } : {}),
    ...(typeof value.resultTruncated === "boolean"
      ? { resultTruncated: value.resultTruncated }
      : {}),
    ...(value.preview !== undefined ? { preview: value.preview } : {}),
    ...(typeof value.startedAt === "number" ? { startedAt: value.startedAt } : {}),
    ...(typeof value.endedAt === "number" ? { endedAt: value.endedAt } : {}),
  };
};

/**
 * Loads full persistable audits from a managed audit scratch sidecar confined
 * to `sidecarRoot` (default `os.tmpdir()`). Validates path shape, root
 * confinement, scratch directory ownership, file metadata, and JSON envelope;
 * returns undefined on any mismatch, corruption, or I/O error.
 */
export const readFabricAuditSidecar = (
  sidecarPath: unknown,
  sidecarRoot = os.tmpdir(),
): FabricLegacyRenderAudit[] | undefined => {
  const validPath = validAuditSidecarPath(sidecarPath);
  if (!validPath || typeof sidecarRoot !== "string" || sidecarRoot.length === 0) return undefined;
  let fd: number | undefined;
  try {
    const dir = path.dirname(validPath);
    const dirName = path.basename(dir);
    const resolvedRoot = path.resolve(sidecarRoot);
    let realRoot: string | undefined;
    if (!isDirectChild(resolvedRoot, dir, dirName)) {
      realRoot = fs.realpathSync(resolvedRoot);
      if (!isDirectChild(realRoot, dir, dirName)) return undefined;
    }
    if (!isOwnedScratchDirectory(dir, "audit")) return undefined;
    realRoot ??= fs.realpathSync(resolvedRoot);
    if (!isDirectChild(realRoot, fs.realpathSync(dir), dirName)) return undefined;
    const stat = ownedStat(validPath);
    if (!stat?.isFile() || stat.size > AUDIT_SIDECAR_MAX_BYTES) return undefined;
    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    const nonBlock = typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;
    fd = fs.openSync(validPath, fs.constants.O_RDONLY | noFollow | nonBlock);
    const openStat = fs.fstatSync(fd);
    if (
      !openStat.isFile() ||
      openStat.nlink !== 1 ||
      openStat.size > AUDIT_SIDECAR_MAX_BYTES ||
      (process.getuid && openStat.uid !== process.getuid())
    ) {
      return undefined;
    }
    const raw = readBoundedFd(fd, openStat.size);
    if (raw === undefined) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.kind !== AUDIT_SIDECAR_KIND ||
      parsed.version !== AUDIT_SIDECAR_VERSION ||
      !Array.isArray(parsed.audits) ||
      parsed.audits.length === 0
    ) {
      return undefined;
    }
    const audits: FabricLegacyRenderAudit[] = [];
    for (const entry of parsed.audits) {
      const normalized = legacyAudit(entry);
      if (!normalized) return undefined;
      audits.push(normalized);
    }
    return audits;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
};

const auditFromOperation = (
  operation: FabricExecutionTraceOperationV1,
): FabricLegacyRenderAudit => ({
  ref: operation.ref,
  fromTrace: true,
  ...(operation.action ? { tool: operation.action } : {}),
  ...(operation.provider ? { provider: operation.provider } : {}),
  success: operation.outcome === "succeeded",
  ...(operation.error ? { error: operation.error } : {}),
  ...(Object.keys(operation.args).length > 0 ? { args: operation.args } : {}),
  ...(operation.result !== undefined ? { result: operation.result } : {}),
  ...(operation.resultTruncated === true ? { resultTruncated: true } : {}),
});

/**
 * Adapts both old audit-bearing session details and current trace-only details
 * for rendering. Legacy audits win when present so old transcripts retain
 * their historical rich previews. When `loadAuditSidecar` is true and a valid
 * `auditsPath` sidecar is readable, full audits from the sidecar replace the
 * trimmed inline summary.
 */
export const readFabricExecutionRenderDetails = (
  value: unknown,
  options?: { loadAuditSidecar?: boolean; auditSidecarRoot?: string },
): FabricExecutionRenderDetails => {
  if (!isRecord(value)) return { audits: [], phases: [] };
  const trace = isFabricExecutionTraceV1(value.trace) ? value.trace : undefined;
  const auditsPath = validAuditSidecarPath(value.auditsPath);
  const sidecarAudits = options?.loadAuditSidecar && auditsPath
    ? readFabricAuditSidecar(auditsPath, options.auditSidecarRoot)
    : undefined;
  const oldAudits = Array.isArray(value.audits)
    ? value.audits.map(legacyAudit).filter((audit): audit is FabricLegacyRenderAudit => audit !== undefined)
    : undefined;
  const oldPhases = Array.isArray(value.phases)
    ? value.phases.filter((phase): phase is string => typeof phase === "string")
    : undefined;
  const omitted = sidecarAudits ? undefined : omittedCalls(value.omittedCalls);
  return {
    ...(value.kernel === "typescript" || value.kernel === "python" ? { kernel: value.kernel } : {}),
    ...(typeof value.success === "boolean"
      ? { success: value.success }
      : trace
        ? { success: trace.outcome === "succeeded" }
        : {}),
    ...(typeof value.error === "string"
      ? { error: value.error }
      : trace?.error
        ? { error: trace.error }
        : {}),
    ...(typeof value.progress === "string" ? { progress: value.progress } : {}),
    ...(value.outputFormat === "yaml" || value.outputFormat === "json"
      ? { outputFormat: value.outputFormat }
      : {}),
    ...(typeof value.outputFormatStartLine === "number" &&
      Number.isFinite(value.outputFormatStartLine) &&
      value.outputFormatStartLine >= 0
      ? { outputFormatStartLine: Math.floor(value.outputFormatStartLine) }
      : {}),
    ...(typeof value.outputFormatLines === "number" &&
      Number.isFinite(value.outputFormatLines) &&
      value.outputFormatLines >= 0
      ? { outputFormatLines: Math.floor(value.outputFormatLines) }
      : {}),
    phases: oldPhases ?? trace?.phases ?? [],
    audits: sidecarAudits ?? oldAudits ?? trace?.operations.map(auditFromOperation) ?? [],
    ...(auditsPath ? { auditsPath } : {}),
    ...(omitted ?? {}),
  };
};

const omittedCalls = (value: unknown): { omittedCalls: FabricOmittedCalls } | undefined => {
  if (!isRecord(value)) return undefined;
  const { count, done, failed, internal } = value;
  if (typeof count !== "number" || !Number.isInteger(count) || count <= 0) return undefined;
  const finished = typeof done === "number" && Number.isInteger(done) ? Math.min(Math.max(0, done), count) : 0;
  const failures = typeof failed === "number" && Number.isInteger(failed) ? Math.min(Math.max(0, failed), finished) : 0;
  const plumbing = typeof internal === "number" && Number.isInteger(internal)
    ? Math.min(Math.max(0, internal), finished - failures) : 0;
  return { omittedCalls: { count, done: finished, ...(failures > 0 ? { failed: failures } : {}), ...(plumbing > 0 ? { internal: plumbing } : {}) } };
};

/** Byte budget for the call audits in one fabric_exec progress update. */
export const FABRIC_PARTIAL_AUDITS_MAX_BYTES = 128 * 1024;
/** Complete onUpdate envelope, including the second copy of progress in content. */
export const FABRIC_PARTIAL_UPDATE_MAX_BYTES = 256 * 1024;
// The expanded live card shows the first 30 calls; the collapsed one shows
// running calls first. Keep those, plus the newest, and count the rest.
const PARTIAL_HEAD_AUDITS = 30;
const PARTIAL_TAIL_AUDITS = 30;
const PARTIAL_PHASES = 64;
const PARTIAL_PROGRESS_CHARS = 8_000;
const SLIM_ARG_KEYS = 8;
const SLIM_TEXT_CHARS = 240;

export interface FabricPartialExecutionDetails {
  progress?: string;
  deadlineAt?: number;
  phases: string[];
  audits: FabricLegacyRenderAudit[];
  omittedCalls?: FabricOmittedCalls;
}

const clipText = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max)}…`;

// A call row without its payloads: enough for the title and the status glyph.
const slimAudit = (audit: FabricLegacyRenderAudit): FabricLegacyRenderAudit => {
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(audit.args ?? {}).slice(0, SLIM_ARG_KEYS)) {
    if (typeof value === "string") args[key] = clipText(value, SLIM_TEXT_CHARS);
    else if (typeof value === "number" || typeof value === "boolean" || value === null) args[key] = value;
  }
  return {
    ref: audit.ref,
    ...(audit.nestedToolCallId !== undefined ? { nestedToolCallId: audit.nestedToolCallId } : {}),
    ...(audit.tool !== undefined ? { tool: audit.tool } : {}),
    ...(audit.provider !== undefined ? { provider: audit.provider } : {}),
    ...(audit.success !== undefined ? { success: audit.success } : {}),
    ...(audit.error !== undefined ? { error: clipText(audit.error, SLIM_TEXT_CHARS) } : {}),
    ...(Object.keys(args).length > 0 ? { args } : {}),
    ...(audit.startedAt !== undefined ? { startedAt: audit.startedAt } : {}),
    ...(audit.endedAt !== undefined ? { endedAt: audit.endedAt } : {}),
  };
};

/**
 * Builds the details of one fabric_exec progress update. Each update replaces
 * the previous one, so it must stand alone, yet its size must not grow with
 * the number of nested calls: hundreds of calls with full arguments and
 * results once made a single update line megabytes long. The final result is
 * built separately and keeps every audit.
 */
export const createFabricPartialExecutionDetails = (input: {
  audits: readonly FabricPersistableAuditInput[];
  phases: readonly string[];
  progress?: string | undefined;
  deadlineAt?: number | undefined;
}): FabricPartialExecutionDetails => {
  const total = input.audits.length;
  const running: number[] = [];
  for (let index = 0; index < total; index++) {
    if (input.audits[index]!.success === undefined) running.push(index);
  }
  // Priority order: running calls, then the newest, then the first ones.
  const candidates = new Set<number>(running.slice(-PARTIAL_TAIL_AUDITS).reverse());
  for (let index = total - 1; index >= Math.max(0, total - PARTIAL_TAIL_AUDITS); index--) candidates.add(index);
  for (let index = 0; index < Math.min(total, PARTIAL_HEAD_AUDITS); index++) candidates.add(index);
  const kept = new Map<number, FabricLegacyRenderAudit>();
  let used = 0;
  for (const index of candidates) {
    const full = persistableAudit(input.audits[index]!);
    const fullBytes = serializedBytes(full);
    if (used + fullBytes <= FABRIC_PARTIAL_AUDITS_MAX_BYTES) {
      kept.set(index, full);
      used += fullBytes;
      continue;
    }
    const slim = slimAudit(full);
    const slimBytes = serializedBytes(slim);
    if (used + slimBytes <= FABRIC_PARTIAL_AUDITS_MAX_BYTES) {
      kept.set(index, slim);
      used += slimBytes;
    }
  }
  const audits = [...kept.keys()].sort((left, right) => left - right).map((index) => kept.get(index)!);
  let omittedDone = 0;
  let omittedFailed = 0;
  let omittedInternal = 0;
  for (let index = 0; index < total; index++) {
    if (!kept.has(index)) {
      if (input.audits[index]!.success !== undefined) omittedDone++;
      if (input.audits[index]!.success === false) omittedFailed++;
      if (isRoutineInternalCall(input.audits[index]!)) omittedInternal++;
    }
  }
  const omitted = total - audits.length;
  const progress = input.progress === undefined || input.progress.length <= PARTIAL_PROGRESS_CHARS
    ? input.progress
    : `…${input.progress.slice(-PARTIAL_PROGRESS_CHARS)}`;
  const details: FabricPartialExecutionDetails = {
    ...(progress !== undefined ? { progress } : {}),
    ...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
    phases: [],
    audits,
    ...(omitted > 0 ? { omittedCalls: { count: omitted, done: omittedDone, ...(omittedFailed > 0 ? { failed: omittedFailed } : {}), ...(omittedInternal > 0 ? { internal: omittedInternal } : {}) } } : {}),
  };
  // Audits take at most 128 KiB, and each copy of the 8,001-code-unit
  // progress string takes at most six bytes per code unit in JSON. This
  // leaves room below 256 KiB even before admitting any phase names.
  // Measure the actual envelope: UTF-8 and JSON escaping are not char counts.
  let bytes = serializedBytes({ content: [{ type: "text", text: progress ?? "" }], details });
  for (let index = input.phases.length - 1; index >= Math.max(0, input.phases.length - PARTIAL_PHASES); index--) {
    const phase = clipText(input.phases[index]!, SLIM_TEXT_CHARS);
    const extra = serializedBytes(phase) + (details.phases.length > 0 ? 1 : 0);
    if (bytes + extra > FABRIC_PARTIAL_UPDATE_MAX_BYTES) break;
    details.phases.unshift(phase);
    bytes += extra;
  }
  return details;
};
