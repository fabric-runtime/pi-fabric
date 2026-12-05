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
const LIST_OPENER = /(?:^|\r?\n)[ \t]*<available_skills>(?=[ \t]*(?:\r?\n|$|<skill[\s>]))/;
const normalizeLoader = (catalog: string, loadInstruction: string): string => {
  const rest = catalog.slice(SKILL_SECTION_HEADING.length);
  const opener = rest.search(LIST_OPENER);
  // Without an opener there is no list to protect, but no proof of one either:
  // leave the text as it is.
  if (opener < 0) return catalog;
  const parts = rest.slice(0, opener).split(/(\r?\n)/);
  const eol = parts[1] ?? rest.match(/\r?\n/)?.[0] ?? "\n";
  let prologue = parts[0]!;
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
  const start = systemPrompt.indexOf(SKILL_SECTION_HEADING);
  const end = start < 0 ? -1 : systemPrompt.indexOf("</available_skills>", start);
  if (start >= 0 && end >= 0 && skills.length === 0) {
    // No skill metadata arrived, but an earlier handler forced a prompt that
    // already renders a catalog; a later handler may clear the structured
    // list it rendered from. A missing list carries no evidence that the
    // catalog is stale, so keep it and adapt only its loader line. A
    // nonempty list, even one with only manual skills, stays authoritative.
    const catalog = normalizeLoader(systemPrompt.slice(start, end), loadInstruction);
    return systemPrompt.slice(0, start) + catalog + systemPrompt.slice(end);
  }
  if (start >= 0 && end >= 0) {
    return systemPrompt.slice(0, start) + section.trimStart() +
      systemPrompt.slice(end + "</available_skills>".length);
  }
  if (!section) return systemPrompt;

  const cwdIndex = systemPrompt.lastIndexOf(CWD_MARKER);
  if (cwdIndex < 0) return `${systemPrompt}${section}`;
  return `${systemPrompt.slice(0, cwdIndex)}${section}${systemPrompt.slice(cwdIndex)}`;
};
