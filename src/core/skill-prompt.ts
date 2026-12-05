import type { Skill } from "@earendil-works/pi-coding-agent";
import { formatSkillsForPrompt } from "./skill-block.js";

const SKILL_SECTION_HEADING =
  "The following skills provide specialized instructions for specific tasks.";
const PI_SKILL_LOAD_INSTRUCTION =
  "Use the read tool to load a skill's file when the task matches its description.";
const FABRIC_SKILL_LOAD_INSTRUCTION =
  "Use `pi.read` inside `fabric_exec` to load a skill's file when the task matches its description.";
const CWD_MARKER = "\nCurrent working directory:";
// A whole line holding a loader sentence Pi or Fabric renders: read, bash,
// indirect, pi.read or a host reader.
const GENERATED_LOADER_LINE =
  /^(?:Use the read tool|Use bash|Use `[^`\n]+` inside `fabric_exec`) to load a skill's file when the task matches its description\.$|^Load a skill's file when the task matches its description\.$/;

// Drops every generated loader line from a catalog's prologue and puts back
// at most one, right after the heading; the skill list itself is untouched.
// The catalog starts with the heading. The prologue runs from the heading to
// the opening tag, which starts a line or directly follows the heading and is
// followed only by the end of the line or the first <skill> entry; a prose mention
// of the tag does not end it. Separators keep LF or CRLF, and nothing from the
// opening tag onward is touched.
const CLOSING_TAG = "</available_skills>";
const LIST_OPENER = /(?:^|\r?\n)[ \t]*<available_skills>(?=[ \t]*(?:\r?\n|$|<skill[\s>]))/;
const CATALOG_OPENER_TAG = /<available_skills>(?=[ \t]*(?:\r?\n|$|<skill[\s>]))/g;

interface CatalogSpan {
  start: number;
  end: number;
}

const isRealCatalogOpener = (text: string, openerIndex: number): boolean => {
  if (openerIndex >= SKILL_SECTION_HEADING.length && text.startsWith(SKILL_SECTION_HEADING, openerIndex - SKILL_SECTION_HEADING.length)) {
    return true;
  }
  const lineStart = text.lastIndexOf("\n", openerIndex - 1) + 1;
  return /^[ \t]*$/.test(text.slice(lineStart, openerIndex));
};

const findCatalogSpans = (text: string): CatalogSpan[] => {
  const spans: CatalogSpan[] = [];
  let floor = 0;
  CATALOG_OPENER_TAG.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CATALOG_OPENER_TAG.exec(text)) !== null) {
    const openerIndex = match.index;
    if (openerIndex < floor || !isRealCatalogOpener(text, openerIndex)) continue;
    const start = text.lastIndexOf(SKILL_SECTION_HEADING, openerIndex);
    if (start < floor) continue;
    const end = text.indexOf(CLOSING_TAG, openerIndex + "<available_skills>".length);
    if (end < 0) break;
    spans.push({ start, end });
    floor = end + CLOSING_TAG.length;
    CATALOG_OPENER_TAG.lastIndex = floor;
  }
  return spans;
};

const normalizeLoader = (catalog: string, loadInstruction: string): string => {
  const rest = catalog.slice(SKILL_SECTION_HEADING.length);
  const opener = rest.search(LIST_OPENER);
  // Without an opener there is no list to protect, but no proof of one either:
  // leave the text as it is.
  if (opener < 0) return catalog;
  const parts = rest.slice(0, opener).split(/(\r?\n)/);
  const eol = parts[1] ?? rest.match(/\r?\n/)?.[0] ?? "\n";
  let prologue = GENERATED_LOADER_LINE.test(parts[0]!.trim()) ? "" : parts[0]!;
  if (loadInstruction) prologue += `${eol}${loadInstruction}`;
  for (let index = 1; index < parts.length; index += 2) {
    if (!GENERATED_LOADER_LINE.test(parts[index + 1]!.trim())) prologue += parts[index]! + parts[index + 1]!;
  }
  const tail = rest.slice(opener);
  const joined = loadInstruction && !/^\r?\n/.test(tail) ? eol : "";
  return SKILL_SECTION_HEADING + prologue + joined + tail;
};

export const restoreSkillsForFullCodePrompt = (
  systemPrompt: string,
  skills: readonly Skill[],
  fullCodeMode = true,
  skillReader: string | null | undefined = undefined,
): string => {
  let loadInstruction = fullCodeMode ? FABRIC_SKILL_LOAD_INSTRUCTION : PI_SKILL_LOAD_INSTRUCTION;
  if (typeof skillReader === "string") {
    loadInstruction = `Use \`${skillReader}\` inside \`fabric_exec\` to load a skill's file when the task matches its description.`;
  } else if (skillReader === null) {
    loadInstruction = "";
  }
  const section = formatSkillsForPrompt([...skills]).replace(PI_SKILL_LOAD_INSTRUCTION, loadInstruction);
  // Replace the catalog, not just its loader sentence: a previous catalog may
  // advertise skills for a different kernel, including in native-tool mode.
  const spans = findCatalogSpans(systemPrompt);
  if (spans.length > 0 && skills.length === 0) {
    // No skill metadata arrived, but an earlier handler forced a prompt that
    // already renders a catalog; a later handler may clear the structured
    // list it rendered from. A missing list carries no evidence that the
    // catalog is stale, so keep it and adapt only its loader line. A
    // nonempty list, even one with only manual skills, stays authoritative.
    let rebuilt = "";
    let cursor = 0;
    for (const span of spans) {
      rebuilt += systemPrompt.slice(cursor, span.start);
      rebuilt += normalizeLoader(systemPrompt.slice(span.start, span.end), loadInstruction);
      cursor = span.end;
    }
    return rebuilt + systemPrompt.slice(cursor);
  }
  if (spans.length > 0) {
    const first = spans[0]!;
    return systemPrompt.slice(0, first.start) + section.trimStart() +
      systemPrompt.slice(first.end + CLOSING_TAG.length);
  }
  if (!section) return systemPrompt;

  const cwdIndex = systemPrompt.lastIndexOf(CWD_MARKER);
  if (cwdIndex < 0) return `${systemPrompt}${section}`;
  return `${systemPrompt.slice(0, cwdIndex)}${section}${systemPrompt.slice(cwdIndex)}`;
};
