import fs from "node:fs/promises";
import path from "node:path";
import { closeScratch, createScratch } from "./storage/scratch.js";
import { safeSliceEnd, safeSliceStart } from "./util.js";

export const MAX_FAILURE_MODEL_OUTPUT_CHARS = 20_000;
const FORMAT_SUFFIX_RESERVE_CHARS = 256;
const SUFFIX_SEPARATOR = "\n\n";

export const modelOutputBudget = (
  configuredMaxChars: number,
  success: boolean,
): number => success
  ? configuredMaxChars
  : Math.min(configuredMaxChars, MAX_FAILURE_MODEL_OUTPUT_CHARS);

/** Reserve room for the truncation marker so hoisted sections fit without a second middle cut. */
export const outputFormatBudget = (maxChars: number, reservedChars = 0): number => {
  const available = maxChars - reservedChars - FORMAT_SUFFIX_RESERVE_CHARS;
  if (available > 0) return available;
  return Math.max(0, maxChars - FORMAT_SUFFIX_RESERVE_CHARS);
};

export interface BoundedModelOutput {
  text: string;
  artifactPath?: string;
  originalChars: number;
  omittedChars: number;
}

type ArtifactWriter = (content: string) => Promise<string>;

const writeOutputArtifact: ArtifactWriter = async (content) => {
  const directory = createScratch("output");
  try {
    const artifactPath = path.resolve(directory, "output.txt");
    await fs.writeFile(artifactPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    closeScratch(directory);
    return artifactPath;
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
};

interface FittedBody {
  text: string;
  keptChars: number;
}

const fitBody = (visible: string, bodyBudget: number): FittedBody | undefined => {
  if (!Number.isFinite(bodyBudget) || visible.length === 0) return undefined;
  const limit = Math.floor(bodyBudget);
  if (limit <= 0) return undefined;
  if (visible.length <= limit) {
    return { text: visible, keptChars: visible.length };
  }
  let omitted = visible.length - limit;
  let marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  for (let pass = 0; pass < 3; pass++) {
    const nextOmitted = visible.length - Math.max(0, limit - marker.length);
    if (nextOmitted === omitted) break;
    omitted = nextOmitted;
    marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  }
  const available = limit - marker.length;
  if (available <= 0) return undefined;
  let headEnd = safeSliceEnd(visible, Math.ceil(available / 2));
  let tailStart = safeSliceStart(visible, visible.length - Math.floor(available / 2));
  if (headEnd > tailStart) tailStart = headEnd;
  let kept = headEnd + (visible.length - tailStart);
  omitted = visible.length - kept;
  marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  while (kept + marker.length > limit) {
    if (headEnd > 0) headEnd = safeSliceEnd(visible, headEnd - 1);
    else if (tailStart < visible.length) tailStart = safeSliceStart(visible, tailStart + 1);
    else return undefined;
    kept = headEnd + (visible.length - tailStart);
    omitted = visible.length - kept;
    marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  }
  if (kept <= 0) return undefined;
  return {
    text: `${visible.slice(0, headEnd)}${marker}${visible.slice(tailStart)}`,
    keptChars: kept,
  };
};

const formatTruncationMarker = (
  shownChars: number,
  originalChars: number,
  omittedChars: number,
  artifactPath: string | undefined,
  compact: boolean,
): string => {
  if (artifactPath) {
    return compact
      ? `[OUTPUT TRUNCATED: ${shownChars}/${originalChars} chars (${omittedChars} omitted); saved to: ${artifactPath}]`
      : `[OUTPUT TRUNCATED: ${shownChars} chars shown, ${omittedChars} omitted. Full output (${originalChars} chars) saved to: ${artifactPath}]`;
  }
  return compact
    ? `[OUTPUT TRUNCATED: ${shownChars}/${originalChars} chars (${omittedChars} omitted); spill failed]`
    : `[OUTPUT TRUNCATED: ${shownChars} of ${originalChars} chars shown, ${omittedChars} omitted. Spill to disk failed; full output could not be saved.]`;
};

export const boundModelOutput = async (
  visible: string,
  maxChars: number,
  fullOutput = visible,
  writeArtifact: ArtifactWriter = writeOutputArtifact,
): Promise<BoundedModelOutput> => {
  const limit = Math.max(1, Number.isFinite(maxChars) ? Math.floor(maxChars) : 1);
  if (visible.length <= limit && fullOutput.length <= limit) {
    return { text: visible, originalChars: fullOutput.length, omittedChars: 0 };
  }

  let artifactPath: string | undefined;
  try {
    const saved = await writeArtifact(fullOutput);
    if (saved) artifactPath = saved;
  } catch {
    artifactPath = undefined;
  }

  const originalChars = fullOutput.length;
  // Reserve the widest possible marker (shown and omitted bounded by originalChars)
  // so body + separator + marker is guaranteed to fit without oscillating on digit counts.
  const maxMarkerLength = formatTruncationMarker(
    originalChars,
    originalChars,
    originalChars,
    artifactPath,
    false,
  ).length;
  const bodyBudget = limit - SUFFIX_SEPARATOR.length - maxMarkerLength;
  let fitted = fitBody(visible, bodyBudget);
  if (fitted) {
    let shownChars = Math.min(originalChars, fitted.keptChars);
    let omittedChars = Math.max(0, originalChars - shownChars);
    let marker = formatTruncationMarker(shownChars, originalChars, omittedChars, artifactPath, false);
    const tightBudget = limit - SUFFIX_SEPARATOR.length - marker.length;
    if (tightBudget > bodyBudget) {
      const tighter = fitBody(visible, tightBudget);
      if (tighter) {
        const tighterShown = Math.min(originalChars, tighter.keptChars);
        const tighterOmitted = Math.max(0, originalChars - tighterShown);
        const tighterMarker = formatTruncationMarker(
          tighterShown,
          originalChars,
          tighterOmitted,
          artifactPath,
          false,
        );
        if (tighter.text.length + SUFFIX_SEPARATOR.length + tighterMarker.length <= limit) {
          fitted = tighter;
          shownChars = tighterShown;
          omittedChars = tighterOmitted;
          marker = tighterMarker;
        }
      }
    }
    return {
      text: `${fitted.text}${SUFFIX_SEPARATOR}${marker}`,
      ...(artifactPath ? { artifactPath } : {}),
      originalChars,
      omittedChars,
    };
  }

  // Tight budget: preserve the full loud truncation marker (and spill path)
  // rather than cutting into the path or dropping the notice.
  const fullMarker = formatTruncationMarker(0, originalChars, originalChars, artifactPath, false);
  let text: string;
  if (fullMarker.length <= limit) {
    text = fullMarker;
  } else {
    const compactMarker = formatTruncationMarker(0, originalChars, originalChars, artifactPath, true);
    if (compactMarker.length <= limit) {
      text = compactMarker;
    } else {
      text = artifactPath
        ? compactMarker.slice(safeSliceStart(compactMarker, compactMarker.length - limit))
        : compactMarker.slice(0, safeSliceEnd(compactMarker, limit));
    }
  }
  return {
    text,
    ...(artifactPath ? { artifactPath } : {}),
    originalChars,
    omittedChars: originalChars,
  };
};
