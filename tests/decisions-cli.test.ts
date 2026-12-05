import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDecisionsCli } from "../src/cli/decisions.js";
import { MeshStore } from "../src/mesh/store.js";
import { DecisionStore } from "../src/decisions/store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const fixture = async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-decisions-cli-"));
  roots.push(root);
  const store = new DecisionStore(new MeshStore(root, 64 * 1024, 500), {
    id: "session:main", name: "main", kind: "main", sessionId: "main",
  });
  return { root, store };
};

const run = async (argv: string[], env: NodeJS.ProcessEnv = {}) => {
  let stdout = "";
  let stderr = "";
  const code = await runDecisionsCli(argv, {
    stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
    stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
    env,
  });
  return { code, stdout, stderr };
};

describe("pi-fabric decisions CLI", () => {
  it("lists open decisions and answers one with via cli and the OS user", async () => {
    const { root, store } = await fixture();
    const approval = await store.raise({
      kind: "approval",
      title: "demo.write requests write access",
      options: [{ id: "approve", label: "Approve once" }, { id: "deny", label: "Deny" }],
    });
    const listed = await run(["list", "--root", root]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain(approval.id);
    expect(listed.stdout).toContain("approve=Approve once");

    const json = await run(["list", "--json"], { PI_FABRIC_MESH_ROOT: root });
    expect(JSON.parse(json.stdout)).toEqual([expect.objectContaining({ id: approval.id, status: "open" })]);

    const answered = await run(["answer", "--root", root, approval.id, "--option", "approve", "--json"]);
    expect(answered.code).toBe(0);
    expect(JSON.parse(answered.stdout)).toMatchObject({
      status: "answered",
      answer: { optionId: "approve", via: "cli", answeredBy: os.userInfo().username },
    });
    expect((await run(["list", "--root", root])).stdout).toBe("No decisions\n");
    expect((await run(["list", "--root", root, "--status", "answered"])).stdout).toContain(approval.id);
  });

  it("answers text decisions and fails on non-open or invalid answers", async () => {
    const { root, store } = await fixture();
    const question = await store.raise({ title: "Why?" });
    expect((await run(["answer", "--root", root, question.id, "--option", "x"])).code).toBe(1);
    expect((await run(["answer", "--root", root, question.id, "--text", "because"])).code).toBe(0);
    const again = await run(["answer", "--root", root, question.id, "--text", "twice"]);
    expect(again.code).toBe(1);
    expect(again.stderr).toMatch(/answered, not open/);
  });

  it("returns usage errors for malformed invocations", async () => {
    const { root } = await fixture();
    expect((await run([])).code).toBe(2);
    expect((await run(["list"])).code).toBe(2);
    expect((await run(["list", "--root", root, "--status", "bogus"])).code).toBe(2);
    expect((await run(["answer", "--root", root, "dec_abcdefgh12"])).code).toBe(2);
    expect((await run(["frobnicate", "--root", root])).code).toBe(2);
    expect((await run(["list", "--root", root, "--nope", "x"])).code).toBe(2);
    const missing = await run(["list", "--root", path.join(root, "missing")]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/No Fabric mesh root/);
  });
});

describe("pi-fabric decisions CLI attribution labels", () => {
  it("records --answered-by and --answerer on an answer and a cancel", async () => {
    const { root, store } = await fixture();
    const question = await store.raise({ kind: "question", title: "Ship it?", input: "confirm" });
    const answered = await run([
      "answer", "--root", root, question.id, "--option", "yes", "--answered-by", "gui:operator", "--answerer", "person", "--json",
    ]);
    expect(answered.code).toBe(0);
    expect(JSON.parse(answered.stdout).answer).toMatchObject({
      optionId: "yes", via: "cli", answeredBy: "gui:operator", answererKind: "person",
    });

    const other = await store.raise({ kind: "question", title: "Drop it?", input: "confirm" });
    const cancelled = await run(["cancel", "--root", root, other.id, "--answered-by", "gui:operator", "--json"]);
    expect(cancelled.code).toBe(0);
    const record = JSON.parse(cancelled.stdout);
    expect(record.status).toBe("cancelled");
    expect(record.answer).toMatchObject({ via: "cli", answeredBy: "gui:operator" });
    expect(record.answer.answererKind).toBeUndefined();

    const third = await store.raise({ kind: "question", title: "Park it?", input: "confirm", holder: "root" });
    const byAgent = await run(["cancel", "--root", root, third.id, "--answerer", "agent", "--json"]);
    expect(byAgent.code).toBe(0);
    expect(JSON.parse(byAgent.stdout).answer).toMatchObject({ answererKind: "agent", answeredBy: os.userInfo().username });
  });

  it("lets an agent answer a decision the user does not hold", async () => {
    const { root, store } = await fixture();
    const rootHeld = await store.raise({ kind: "question", title: "Ship it?", input: "confirm", holder: "root" });
    const answered = await run(["answer", "--root", root, rootHeld.id, "--option", "yes", "--answerer", "agent", "--json"]);
    expect(answered.code).toBe(0);
    expect(JSON.parse(answered.stdout)).toMatchObject({ status: "answered", answer: { answererKind: "agent" } });
  });

  it("keeps the OS user and no answerer kind when the labels are omitted", async () => {
    const { root, store } = await fixture();
    const question = await store.raise({ kind: "question", title: "Ship it?", input: "confirm" });
    const answered = await run(["answer", "--root", root, question.id, "--option", "yes", "--json"]);
    const answer = JSON.parse(answered.stdout).answer;
    expect(answer).toMatchObject({ answeredBy: os.userInfo().username, via: "cli" });
    expect(answer.answererKind).toBeUndefined();
  });

  it("refuses an agent answer or cancel on a user-held decision and leaves it open", async () => {
    const { root, store } = await fixture();
    const held = await store.raise({ kind: "question", title: "Ship it?", input: "confirm", holder: "user" });
    const answer = await run(["answer", "--root", root, held.id, "--option", "yes", "--answerer", "agent"]);
    expect(answer.code).toBe(1);
    expect(answer.stderr).toContain("held by the user; an agent cannot answer it");
    const cancel = await run(["cancel", "--root", root, held.id, "--answerer", "agent"]);
    expect(cancel.code).toBe(1);
    expect(cancel.stderr).toContain("an agent cannot cancel it");
    expect((await store.get(held.id))?.status).toBe("open");
  });

  it("rejects malformed labels and labels on list as usage errors", async () => {
    const { root, store } = await fixture();
    const question = await store.raise({ kind: "question", title: "Ship it?", input: "confirm" });
    for (const [argv, diagnostic] of [
      [["answer", "--root", root, question.id, "--option", "yes", "--answered-by", ""], "--answered-by must match"],
      [["answer", "--root", root, question.id, "--option", "yes", "--answered-by", "-leading-dash"], "--answered-by must match"],
      [["answer", "--root", root, question.id, "--option", "yes", "--answered-by", "a".repeat(129)], "--answered-by must match"],
      [["answer", "--root", root, question.id, "--option", "yes", "--answered-by", "operator name"], "--answered-by must match"],
      [["answer", "--root", root, question.id, "--option", "yes", "--answered-by", "x\nforged"], "--answered-by must match"],
      [["answer", "--root", root, question.id, "--option", "yes", "--answerer", "operator"], "--answerer must be person or agent"],
      [["cancel", "--root", root, question.id, "--answerer", "root"], "--answerer must be person or agent"],
      [["list", "--root", root, "--answered-by", "operator"], "list takes no --answered-by or --answerer"],
      [["list", "--root", root, "--answerer", "person"], "list takes no --answered-by or --answerer"],
      [["answer", "--root", root, question.id, "--option", "yes", "--answerer", "operator", "--answerer", "person"], "--answerer may be given once"],
      [["answer", "--root", root, question.id, "--option", "yes", "--answered-by", "bad name", "--answered-by", "operator"], "--answered-by may be given once"],
      [["cancel", "--root", root, question.id, "--answerer", "person", "--answerer", "person"], "--answerer may be given once"],
      [["answer", "--root", root, question.id, "--option", "yes", "--answered-by"], "Missing value for --answered-by"],
      [["answer", "--root", root, question.id, "--option", "yes", "--answerer=agent"], "Unknown option: --answerer=agent"],
    ] as const) {
      const result = await run([...argv]);
      expect(result.code, diagnostic).toBe(2);
      expect(result.stderr).toContain(diagnostic);
    }
    expect((await store.get(question.id))?.status).toBe("open");
  });

  it("refuses --answerer agent after a root-held decision escalates to user", async () => {
    const { root, store } = await fixture();
    const now = Date.now();
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const escalating = await store.raise({
        kind: "question",
        title: "Escalate me?",
        input: "confirm",
        holder: "root",
        onExpire: "escalate",
        escalation: { hopTimeoutMs: 1_000, chain: ["root", "user"] },
        deadline: now + 50,
      });
      dateSpy.mockReturnValue(now + 100);
      const denied = await run(["answer", "--root", root, escalating.id, "--option", "yes", "--answerer", "agent"]);
      expect(denied.code).toBe(1);
      expect(denied.stderr).toContain("held by the user; an agent cannot answer it");
      expect((await store.get(escalating.id))?.holder).toBe("user");
    } finally {
      dateSpy.mockRestore();
    }
  });
});
