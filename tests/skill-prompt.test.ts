import { type Skill } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { restoreSkillsForFullCodePrompt } from "../src/core/skill-prompt.js";

const makeSkill = (
  input: Pick<Skill, "name" | "description" | "filePath"> & Partial<Skill>,
): Skill => ({
  baseDir: `/skills/${input.name}`,
  sourceInfo: {} as Skill["sourceInfo"],
  disableModelInvocation: false,
  ...input,
});

const skills: Skill[] = [
  makeSkill({
    name: "release-risk",
    description: "Review launch plans for operational risk.",
    filePath: "/skills/release-risk/SKILL.md",
  }),
  makeSkill({
    name: "manual-only",
    description: "Run only when explicitly invoked.",
    filePath: "/skills/manual-only/SKILL.md",
    disableModelInvocation: true,
  }),
];

const occurrences = (value: string, search: string): number =>
  value.split(search).length - 1;

describe("full code skill prompt", () => {
  it("supports a host reader or no loading instruction without changing ordinary defaults", () => {
    expect(restoreSkillsForFullCodePrompt("base", skills, true, "mcp.files.read")).toContain("Use `mcp.files.read` inside `fabric_exec`");
    const managed = restoreSkillsForFullCodePrompt("base", skills, true, null);
    expect(managed).toContain("<name>release-risk</name>");
    expect(managed).not.toMatch(/pi\.read|Use the read tool/);
  });
  it("restores Pi's skill catalog before the working directory", () => {
    const prompt = restoreSkillsForFullCodePrompt(
      "Core prompt\nCurrent working directory: /workspace",
      skills,
    );

    expect(prompt).toContain(
      "Use `pi.read` inside `fabric_exec` to load a skill's file when the task matches its description.",
    );
    expect(prompt).toContain("<name>release-risk</name>");
    expect(prompt).not.toContain("manual-only");
    expect(prompt.indexOf("<available_skills>")).toBeLessThan(
      prompt.indexOf("Current working directory:"),
    );
  });

  it("uses Pi's XML escaping for model-visible skill metadata", () => {
    const prompt = restoreSkillsForFullCodePrompt(
      "Core prompt",
      [makeSkill({
        name: "review",
        description: 'Review <plans> & "risks".',
        filePath: "/skills/a&b/SKILL.md",
      })],
    );

    expect(prompt).toContain("Review &lt;plans&gt; &amp; &quot;risks&quot;.");
    expect(prompt).toContain("/skills/a&amp;b/SKILL.md");
  });

  it("adapts an existing Pi skill section instead of duplicating it", () => {
    const original = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
      "Current working directory: /workspace",
    ].join("\n");

    const prompt = restoreSkillsForFullCodePrompt(original, skills);

    expect(occurrences(prompt, "<available_skills>")).toBe(1);
    expect(prompt).not.toContain("Use the read tool to load a skill");
    expect(prompt).toContain("Use `pi.read` inside `fabric_exec`");
  });

  it("leaves the prompt unchanged when every skill requires explicit invocation", () => {
    const prompt = "Core prompt\nCurrent working directory: /workspace";
    expect(
      restoreSkillsForFullCodePrompt(prompt, [skills[1]!]),
    ).toBe(prompt);
  });

  it("keeps a catalog another handler left in a forced prompt when no skills arrive", () => {
    // An earlier handler may force a whole prompt and a later one may clear
    // the structured list it has already rendered. An empty list then means
    // "no metadata", not "remove the catalog".
    const original = [
      "Core prompt",
      "<skills>",
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
      "</skills>",
      "Current working directory: /workspace",
    ].join("\n");

    const prompt = restoreSkillsForFullCodePrompt(original, []);

    expect(prompt).toContain("<name>release-risk</name>");
    expect(occurrences(prompt, "<available_skills>")).toBe(1);
    expect(prompt).not.toContain("Use the read tool to load a skill");
    expect(prompt).toContain("Use `pi.read` inside `fabric_exec`");
  });

  it("removes a rendered catalog when the authoritative list has only manual skills", () => {
    const original = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>manual-only</name></skill>",
      "</available_skills>",
      "Current working directory: /workspace",
    ].join("\n");

    const prompt = restoreSkillsForFullCodePrompt(original, [skills[1]!]);

    expect(prompt).not.toContain("<available_skills>");
    expect(prompt).not.toContain("manual-only");
  });

  it("normalizes any generated loader line in a preserved catalog", () => {
    const catalog = (loader: string) => [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      loader,
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ].join("\n");
    const fabricLoader = "Use `pi.read` inside `fabric_exec` to load a skill's file when the task matches its description.";

    const managed = restoreSkillsForFullCodePrompt(catalog(fabricLoader), [], true, null);
    expect(managed).toContain("<name>release-risk</name>");
    expect(managed).not.toMatch(/load a skill's file/);

    const hosted = restoreSkillsForFullCodePrompt(
      catalog("Use bash to load a skill's file when the task matches its description."), [], true, "mcp.files.read",
    );
    expect(hosted).toContain("Use `mcp.files.read` inside `fabric_exec`");
    expect(hosted).not.toContain("Use bash");

    const native = restoreSkillsForFullCodePrompt(
      catalog("Load a skill's file when the task matches its description."), [], false,
    );
    expect(native).toContain("Use the read tool to load a skill's file");
    expect(occurrences(native, "load a skill's file")).toBe(1);
  });

  it("rewrites only whole generated loader lines and leaves one", () => {
    // The earlier prefix pattern rewrote this sentence; a whole-line match must not.
    const custom = "Use care and then try to load a skill's file when the task matches its description.";
    const original = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      custom,
      "Use the read tool to load a skill's file when the task matches its description.",
      "Use `mcp.files.read` inside `fabric_exec` to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ].join("\n");

    const managed = restoreSkillsForFullCodePrompt(original, [], true, null);
    expect(managed).toContain(custom);
    expect(occurrences(managed, "load a skill's file")).toBe(1);

    const fabric = restoreSkillsForFullCodePrompt(original, [], true);
    expect(fabric).toContain(custom);
    expect(occurrences(fabric, "Use `pi.read` inside `fabric_exec`")).toBe(1);
    expect(occurrences(fabric, "load a skill's file")).toBe(2);
    expect(fabric).toContain("<name>release-risk</name>");
  });

  it("replaces a loader line padded with spaces and tabs without duplicating it", () => {
    const prologue = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
    ];
    const list = [
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ];
    const original = [
      ...prologue,
      " \tUse the read tool to load a skill's file when the task matches its description.\t ",
      ...list,
    ].join("\n");

    expect(restoreSkillsForFullCodePrompt(original, [])).toBe([
      ...prologue,
      "Use `pi.read` inside `fabric_exec` to load a skill's file when the task matches its description.",
      ...list,
    ].join("\n"));
  });

  it("normalizes CRLF loader lines and ignores a prose mention of the list tag", () => {
    const original = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      "Skills are listed in <available_skills> below.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "Use bash to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ].join("\r\n");

    const managed = restoreSkillsForFullCodePrompt(original, [], true, null);
    expect(occurrences(managed, "load a skill's file")).toBe(0);
    expect(managed).toContain("Skills are listed in <available_skills> below.\r\n");

    const fabric = restoreSkillsForFullCodePrompt(original, [], true);
    expect(occurrences(fabric, "load a skill's file")).toBe(1);
    expect(fabric).toContain("tasks.\r\nUse `pi.read` inside `fabric_exec` to load a skill's file when the task matches its description.\r\n");
    expect(fabric).toContain("<name>release-risk</name>");
  });

  it("leaves the skill list alone when the opening tag is inline or follows the heading", () => {
    const description = "Use bash to load a skill's file when the task matches its description.";
    for (const eol of ["\n", "\r\n"]) {
      const inline = [
        "Core prompt",
        "The following skills provide specialized instructions for specific tasks.",
        "Use the read tool to load a skill's file when the task matches its description.",
        `<available_skills><skill><name>matrix</name><description>`,
        description,
        "</description></skill></available_skills>",
      ].join(eol);
      const managed = restoreSkillsForFullCodePrompt(inline, [], true, null);
      expect(managed).toContain(`${eol}${description}${eol}`);
      expect(occurrences(managed, "load a skill's file")).toBe(1);

      const abutting = `Core prompt${eol}The following skills provide specialized instructions for specific tasks.<available_skills>${eol}  <skill><name>matrix</name></skill>${eol}</available_skills>`;
      const fabric = restoreSkillsForFullCodePrompt(abutting, [], true);
      expect(fabric).toContain(`tasks.${eol}Use \`pi.read\` inside \`fabric_exec\` to load a skill's file when the task matches its description.${eol}<available_skills>`);
    }
  });

  it("does not take a prose mention of the tag for the list opener", () => {
    const loader = "Use the read tool to load a skill's file when the task matches its description.";
    for (const eol of ["\n", "\r\n"]) {
      for (const mention of [" <available_skills> is the catalog tag.", `${eol}<available_skills> is the catalog tag.`, `${eol}<available_skills> <example> is the catalog tag.`]) {
        const prompt = [
          `Core prompt${eol}The following skills provide specialized instructions for specific tasks.${mention}`,
          loader,
          "<available_skills>",
          "  <skill><name>matrix</name></skill>",
          "</available_skills>",
        ].join(eol);
        const removed = restoreSkillsForFullCodePrompt(prompt, [], true, null);
        expect(removed).not.toContain(loader);
        expect(removed).toContain("is the catalog tag.");
        const replaced = restoreSkillsForFullCodePrompt(prompt, [], true);
        expect(occurrences(replaced, "load a skill's file")).toBe(1);
        expect(replaced).toContain("Use `pi.read` inside `fabric_exec`");
      }
    }
  });

  it("ignores prose </available_skills>, quoted headings in project_context, and deduplicates same-line loaders", () => {
    const withProseClose = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      "Skills appear inside <available_skills>...</available_skills> below.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ].join("\n");
    const preserved = restoreSkillsForFullCodePrompt(withProseClose, [], true);
    expect(preserved).toContain("Use `pi.read` inside `fabric_exec`");
    expect(preserved).not.toContain("Use the read tool to load a skill");
    expect(preserved).toContain("<name>release-risk</name>");

    const replaced = restoreSkillsForFullCodePrompt(withProseClose, skills, true);
    expect(occurrences(replaced, "</available_skills>")).toBe(1);
    expect(replaced).toContain("<name>release-risk</name>");

    const withQuotedHeading = [
      "<project_context>",
      'Docs quote: "The following skills provide specialized instructions for specific tasks."',
      "</project_context>",
      "<skills>",
      "The following skills provide specialized instructions for specific tasks. Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
      "</skills>",
    ].join("\n");
    const scoped = restoreSkillsForFullCodePrompt(withQuotedHeading, [], true);
    expect(scoped.indexOf("Use `pi.read`")).toBeGreaterThan(scoped.indexOf("</project_context>"));
    expect(scoped).not.toContain("Use the read tool to load a skill");
    expect(occurrences(scoped, "load a skill's file")).toBe(1);
    expect(scoped).toContain('Docs quote: "The following skills provide specialized instructions for specific tasks."');
  });

  it("appends the catalog when a custom prompt has no working-directory marker", () => {
    const prompt = restoreSkillsForFullCodePrompt("Custom prompt", skills);

    expect(prompt.startsWith("Custom prompt\n\nThe following skills")).toBe(true);
    expect(prompt).toContain("<available_skills>");
  });
});
