import { describe, expect, it } from "vitest";
import { checkBlocks } from "../plugin/shared/bm-format";
import { parseAnswers, parseQuestions } from "../plugin/shared/bm-questions";
import { toChatCards } from "../plugin/client/chat-card-parse";
import { cardFrameOf } from "../plugin/client/chat-card-frame";
import {
  AGENT_TOOLS,
  BOUND_REPORT_TOOL,
  QUESTIONS_FACE,
  TELL_WORKER_FACE,
  MESSAGE_ACTS,
  MISSION_LINK_FACES,
  MISSION_TOOL_FACES,
  NO_TURN_ACTS,
  actHeaderOf,
  boundToolFacesFor,
  refIdsOf,
  questionsRules,
  MANAGER_SERVER_TOOLS,
  WORKER_SERVER_TOOLS,
  WORKSPACE_ID_SOURCE,
  schemaIssues,
  serverToolsFor,
  toolFacesFor,
  toolNamed,
  toolsFor,
  type ToolResult,
} from "../plugin/shared/bm-tools";
import { WORKSPACE_ID_PATTERN } from "../plugin/server/trace-store";
import { parseReports, parseReviews } from "../plugin/shared/bm-report";
import { DECISION_CLASSES } from "../plugin/shared/decisions";

/**
 * The agents' block-building tools (design delta 20260924b-agent-tools, AT-1).
 * The bar is the plugin's own check: every block a tool returns passes
 * `checkBlocks` untouched, and every bad input is refused with a line per field.
 */

const REQ = "req-20260924T065116Z";
const run = (name: string, input: unknown): ToolResult => toolNamed(name)!.run(input);
const text = (result: ToolResult): string => {
  if (!result.ok) throw new Error(result.issues.join("\n"));
  return result.text;
};
const clean = (block: string) => expect(checkBlocks(block).flatMap((checked) => checked.issues)).toEqual([]);

describe("bm_report", () => {
  const base = { requestId: REQ, tier: { level: "Medium" }, buildAndTests: "npm test: pass" };

  it("builds a clean report at every phase, with or without the optional fields", () => {
    for (const phase of ["received", "beads-done", "finished"]) clean(text(run("bm_report", { ...base, phase })));
    const full = text(
      run("bm_report", {
        ...base,
        phase: "finished",
        tier: { level: "Large", changedFrom: "Medium", reason: "it touches auth", note: "user-visible" },
        filesChanged: ["src/a.ts", "docs/b.md"],
        beadsCreated: ["bm-uepx.1"],
        beadsClosed: ["bm-uepx.1", "bm-uepx.2"],
        reviewFindingsOpen: [{ batchId: "b2", finding: "a flaky test (tracked; see Q3)" }],
        skillsUsed: ["feature-workflow", "implementing-beads"],
        decided: [{ choice: "kept the old label", why: "no one reads the new one yet" }],
        suggestions: ["rename the helper"],
      }),
    );
    clean(full);
    expect(full).toContain("tier: Large (changed: from Medium, it touches auth) — user-visible");
    expect(full).toContain("reviewFindingsOpen: b2: a flaky test (tracked, see Q3)");
    expect(full).toContain("decided: kept the old label — no one reads the new one yet");
    expect(full).toContain("blockers: none. Suggestion (not done): rename the helper");
    const [report] = parseReports(full, { agentId: "w", at: "" });
    expect(report).toMatchObject({ requestId: REQ, phase: "finished", beadsClosed: ["bm-uepx.1", "bm-uepx.2"] });
  });

  it("writes the git fields last, read back by the parser; a report without them keeps its shape (delivery line design §4.4)", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const mr = "https://gitlab.example.com/group/fe/-/merge_requests/7";
    const built = text(run("bm_report", { ...base, phase: "finished", filesChanged: ["src/a.ts"], integration: { branch: "m/ABC/fe", commit: sha.toUpperCase(), pushed: true, mr, ci: "success" } }));
    clean(built);
    expect(built.split("\n").slice(-5)).toEqual(["branch: m/ABC/fe", `commit: ${sha}`, "pushed: yes", `mr: ${mr}`, "ci: success"]);
    expect(parseReports(built, { agentId: "w", at: "" })[0]).toMatchObject({ phase: "finished", integration: { branch: "m/ABC/fe", commit: sha, pushed: true, mr, ci: "success" }, unparsedFields: [] });
    // mr and ci only when known; the bound tool writes the same lines.
    const local = text(BOUND_REPORT_TOOL.run({ ...base, phase: "finished", integration: { branch: "m/ABC/fe", commit: "abc1234", pushed: false } }));
    clean(local);
    expect(local.split("\n").slice(-3)).toEqual(["branch: m/ABC/fe", "commit: abc1234", "pushed: no"]);
    expect(parseReports(local, { agentId: "w", at: "" })[0]?.integration).toEqual({ branch: "m/ABC/fe", commit: "abc1234", pushed: false });
    const plain = text(run("bm_report", { ...base, phase: "finished" }));
    expect(plain).not.toMatch(/^(?:branch|commit|pushed|mr|ci):/m);
    expect(parseReports(plain, { agentId: "w", at: "" })[0]).not.toHaveProperty("integration");
    // The schema: a sha of 7-40 hex digits, a URL, a known CI state, the three required fields.
    const issues = (integration: unknown) => {
      const result = run("bm_report", { ...base, phase: "finished", integration });
      return result.ok ? [] : result.issues;
    };
    expect(issues({ branch: "m/ABC/fe", commit: "abc12", pushed: true })[0]).toMatch(/^input\.integration\.commit: must match/);
    expect(issues({ branch: "m/ABC/fe", commit: "g".repeat(7), pushed: true })[0]).toMatch(/^input\.integration\.commit: must match/);
    expect(issues({ branch: "m/ABC/fe", commit: "abc1234", pushed: true, mr: "gitlab mr 7" })[0]).toMatch(/^input\.integration\.mr: must match/);
    expect(issues({ branch: "m/ABC/fe", commit: "abc1234", pushed: true, ci: "green" })[0]).toMatch(/^input\.integration\.ci: must be one of none, pending, success, failure, not-run/);
    expect(issues({ branch: "m/ABC/fe", commit: "abc1234" })[0]).toMatch(/^input\.integration\.pushed: /);
    expect(issues({ branch: "m/ABC/fe", commit: "abc1234", pushed: true, ci: "none" })).toEqual([]);
  });

  // ADR-053 decision 6: Worker handoff is removed, so nothing asks for a handoff note any more. The field leaves the
  // schema an agent reads; an older Worker that still sends one is accepted, and the note dropped.
  it("shows no handoffNote field, and accepts and drops an older Worker's note (ADR-053 decision 6)", () => {
    for (const tool of [toolNamed("bm_report")!, BOUND_REPORT_TOOL]) {
      expect(JSON.stringify(tool.inputSchema), tool.name).not.toMatch(/handoff/i);
      expect(tool.description, tool.name).not.toMatch(/handoff/i);
    }
    const plain = text(run("bm_report", { ...base, phase: "beads-done" }));
    for (const note of ["Tried the ISO parser;\nnext: bm-d2 formats the PDF.", "n".repeat(1_501)]) {
      const built = text(run("bm_report", { ...base, phase: "beads-done", handoffNote: note }));
      expect(built).toBe(plain);
      expect(parseReports(built, { agentId: "w", at: "" })[0]).not.toHaveProperty("handoffNote");
      expect(BOUND_REPORT_TOOL.run({ ...base, phase: "beads-done", handoffNote: note })).toEqual(BOUND_REPORT_TOOL.run({ ...base, phase: "beads-done" }));
    }
    // Only that retired field is dropped: any other unknown field is still refused.
    expect(run("bm_report", { ...base, phase: "beads-done", handoffNotes: "x" })).toEqual({ ok: false, issues: ["input.handoffNotes: is not a field of this tool"] });
  });

  it("writes none for what is empty, and keeps every field on one line", () => {
    const built = text(run("bm_report", { ...base, phase: "received", buildAndTests: "not\nrun", filesChanged: [] }));
    expect(built).toContain("filesChanged: none");
    expect(built).toContain("buildAndTests: not run");
    expect(built).toContain("decided: none");
    expect(built).toContain("blockers: none");
    expect(built.split("\n")).toHaveLength(14);
  });

  it("asks when blocked: the questions line, the BM-QUESTIONS block, letters and one recommendation", () => {
    const built = text(
      run("bm_report", {
        ...base,
        phase: "blocked",
        suggestions: ["cache it"],
        questions: [
          { id: "Q6", text: "Storage — where?", options: [{ text: "Postgres: ready today.", recommended: true }, { text: "a file: simplest." }] },
          { id: "Q7", text: "Cookie — rename?", options: [{ text: "keep it", recommended: true }, { text: "rename it" }, { text: "ask later" }] },
        ],
      }),
    );
    clean(built);
    expect(built).toContain("blockers: 2 questions: Q6, Q7 — see BM-QUESTIONS. Suggestion (not done): cache it");
    expect(built).toContain("- a: Postgres: ready today. (recommended)\n- b: a file: simplest.");
    expect(parseQuestions(built)?.questions.map((question) => question.id)).toEqual(["Q6", "Q7"]);
  });

  it("refuses what the plugin would reject, one line per field, instead of building it", () => {
    const bad = run("bm_report", { ...base, phase: "done", tier: { level: "Huge" }, beadsCreated: ["not a bead"], extra: 1 });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.issues).toEqual(
      expect.arrayContaining([
        "input.phase: must be one of received, beads-done, blocked, finished, stopped",
        "input.tier.level: must be one of Small, Medium, Large",
        "input.extra: is not a field of this tool",
      ]),
    );
    // The schema names the input field of a bad bead id.
    const beads = run("bm_report", { ...base, phase: "received", beadsCreated: ["not a bead"] });
    expect(!beads.ok && beads.issues.join("\n")).toMatch(/input\.beadsCreated\[0\]: must match/);
    expect(run("bm_report", { ...base, phase: "blocked" })).toEqual({ ok: false, issues: ["input.questions: a blocked report needs its questions"] });
    const twoRecommended = run("bm_report", {
      ...base,
      phase: "blocked",
      questions: [{ id: "Q1", text: "x", options: [{ text: "a", recommended: true }, { text: "b", recommended: true }] }],
    });
    expect(!twoRecommended.ok && twoRecommended.issues.join("\n")).toMatch(/exactly one option ending in \(recommended\)/);
    expect(run("bm_report", { ...base, phase: "received", tier: { level: "Small", changedFrom: "Large" } })).toEqual({
      ok: false,
      issues: ["input.tier.reason: is required with changedFrom"],
    });
    expect(run("bm_report", null)).toEqual({ ok: false, issues: ["input: must be an object"] });
  });

  describe("subject, supersedes and effects (autonomy design §A.5)", () => {
    const blocked = (question: Record<string, unknown>) => run("bm_report", { ...base, phase: "blocked", questions: [question] });
    const ask = (over: Record<string, unknown> = {}, options: Array<Record<string, unknown>> = [{ text: "yes", recommended: true }, { text: "no" }]) =>
      blocked({ id: "Q4", text: "Push?", options, ...over });

    it("writes the tags in the documented order, and the reader takes them back", () => {
      const built = text(
        ask({ text: "Push both backends to origin/dev?", subject: "push-backends", supersedes: "Q2" }, [
          { text: "Push contract only", recommended: true, effects: ["push"] },
          { text: "Push both, manifest by hand", effects: ["push", "commit", "push"] },
          { text: "Hold" },
        ]),
      );
      clean(built);
      expect(built).toContain(
        [
          "Q4: Push both backends to origin/dev? [subject: push-backends] [supersedes: Q2]",
          "- a: Push contract only (recommended) [effects: push]",
          "- b: Push both, manifest by hand [effects: push, commit]",
          "- c: Hold",
        ].join("\n"),
      );
      const [question] = parseQuestions(built)!.questions;
      expect(question).toEqual({
        id: "Q4",
        text: "Push both backends to origin/dev?",
        subject: "push-backends",
        supersedes: "Q2",
        options: [
          { key: "a", text: "Push contract only", recommended: true, effects: ["push"] },
          { key: "b", text: "Push both, manifest by hand", recommended: false, effects: ["push", "commit"] },
          { key: "c", text: "Hold", recommended: false },
        ],
      });
      // The card in the Manager's chat: the question's decision card (cards v2).
      expect(toChatCards({ type: "user_message", text: built }, "complete")).toMatchObject([
        { type: "decision", decision: { id: `q:${REQ}:Q4`, question: "Push both backends to origin/dev?" }, formatIssues: [] },
      ]);
    });

    it("writes no tag for a field left out, null or an empty effects list", () => {
      const built = text(ask({ subject: null, supersedes: null }, [{ text: "yes", recommended: true, effects: [] }, { text: "no", effects: null }]));
      expect(built).toContain("Q4: Push?\n- a: yes (recommended)\n- b: no");
      expect(built).not.toContain("[");
    });

    it("refuses a bad subject, supersedes or effect with the field it is about", () => {
      const issues = (result: ToolResult) => (result.ok ? [] : result.issues).join("\n");
      expect(issues(ask({ subject: "Push Backends" }))).toMatch(/^input\.questions\[0\]\.subject: must match/);
      expect(issues(ask({ subject: "x".repeat(61) }))).toBe("input.questions[0].subject: must be at most 60 characters");
      expect(issues(ask({ subject: "" }))).toMatch(/^input\.questions\[0\]\.subject: must match/);
      expect(issues(ask({ supersedes: "2" }))).toMatch(/^input\.questions\[0\]\.supersedes: must match/);
      expect(issues(ask({ supersedes: "Q4" }))).toBe("input.questions[0].supersedes: must be an earlier question of this request than Q4");
      expect(issues(ask({ supersedes: "Q9" }))).toBe("input.questions[0].supersedes: must be an earlier question of this request than Q4");
      expect(issues(ask({}, [{ text: "yes", recommended: true, effects: ["teleport"] }, { text: "no" }]))).toMatch(
        /^input\.questions\[0\]\.options\[0\]\.effects\[0\]: must be one of none, commit, push/,
      );
      expect(issues(ask({}, [{ text: "yes", recommended: true }, { text: "no", effects: "push" }]))).toBe("input.questions[0].options[1].effects: must be an array");
      expect(issues(ask({}, [{ text: "yes", recommended: true, effects: ["none", "push"] }, { text: "no" }]))).toBe(
        'input.questions[0].options[0].effects: "none" stands alone; leave it out when the option has effects',
      );
      expect(ask({}, [{ text: "yes", recommended: true, effects: ["none"] }, { text: "no" }]).ok).toBe(true);
    });

    it("accepts each of the nine classes, writes it after the other tags, and the reader takes it back (autonomy design §B.9)", () => {
      for (const proposed of DECISION_CLASSES) {
        const built = text(ask({ subject: "push-backends", supersedes: "Q2", class: proposed }));
        clean(built);
        expect(built).toContain(`Q4: Push? [subject: push-backends] [supersedes: Q2] [class: ${proposed}]\n- a: yes (recommended)`);
        expect(parseQuestions(built)!.questions[0]).toMatchObject({ subject: "push-backends", supersedes: "Q2", class: proposed });
      }
      const alone = text(ask({ class: "scope" }));
      expect(alone).toContain("Q4: Push? [class: scope]\n");
      expect(parseQuestions(alone)!.questions[0]!.class).toBe("scope");
      // Left out: no tag, and the question reads without a class.
      expect(parseQuestions(text(ask()))!.questions[0]).not.toHaveProperty("class");
    });

    it("refuses a class that is not one of the nine", () => {
      const refused = ask({ class: "urgent" });
      expect(refused.ok).toBe(false);
      expect(!refused.ok && refused.issues).toEqual([`input.questions[0].class: must be one of ${DECISION_CLASSES.join(", ")}`]);
      expect(ask({ class: "Release" }).ok).toBe(false);
      // A class written into the text is text, never the tag.
      const built = text(ask({ text: "Push? [class: security]" }));
      expect(built).toContain("Q4: Push? (class: security)\n");
      expect(parseQuestions(built)!.questions[0]).not.toHaveProperty("class");
    });

    it("writes a bracketed name: value of the text in parentheses, so it never reads as a tag", () => {
      const built = text(ask({ text: "Push? [subject: fake]" }, [{ text: "yes [effects: deploy]", recommended: true }, { text: "no [see docs]" }]));
      clean(built);
      expect(built).toContain("Q4: Push? (subject: fake)\n- a: yes (effects: deploy) (recommended)\n- b: no [see docs]");
      const [question] = parseQuestions(built)!.questions;
      expect(question).not.toHaveProperty("subject");
      expect(question!.options[0]).not.toHaveProperty("effects");
    });
  });
});

describe("the bound tools (design §16.6)", () => {
  const base = { requestId: REQ, tier: { level: "Medium" }, buildAndTests: "npm test: pass" };
  const bound = (input: unknown) => BOUND_REPORT_TOOL.run(input);

  it("bm_report builds a stopped report, bound or not", () => {
    clean(text(run("bm_report", { ...base, phase: "stopped" })));
    clean(text(bound({ ...base, phase: "stopped" })));
    expect(text(bound({ ...base, phase: "stopped" }))).toContain("phase: stopped");
  });

  it("a bound blocked report names what it waits on in blockers, with no BM-QUESTIONS", () => {
    const block = text(bound({ ...base, phase: "blocked", waitingOn: [`q:${REQ}:Q3`, `q:${REQ}:Q1`, `q:${REQ}:Q3`] }));
    clean(block);
    expect(block).toContain("blockers: waiting on the owner: Q1, Q3");
    expect(block).not.toContain("BM-QUESTIONS");
    const both = text(bound({ ...base, phase: "blocked", waitingOn: [`q:${REQ}:Q1`], waitingFor: "request req-20260924T000000Z\n(its schema)", blockers: "the CI is red" }));
    clean(both);
    expect(both).toContain("blockers: waiting on the owner: Q1. waiting for: request req-20260924T000000Z (its schema). the CI is red");
  });

  it("a bound bm_report refuses questions, a blocked report that waits on nothing, waits outside blocked and another request's question", () => {
    const issues = (input: unknown) => {
      const result = bound(input);
      return result.ok ? [] : result.issues;
    };
    expect(issues({ ...base, phase: "blocked", questions: [] })).toEqual(["input.questions: is not a field of this tool"]);
    expect(issues({ ...base, phase: "blocked" })[0]).toMatch(/^input\.waitingOn: a blocked report names what it waits on/);
    expect(issues({ ...base, phase: "finished", waitingOn: [`q:${REQ}:Q1`] })).toEqual(["input.waitingOn: only a blocked report waits; leave it out"]);
    expect(issues({ ...base, phase: "blocked", waitingOn: ["q:req-20260924T000000Z:Q1"] })).toEqual([`input.waitingOn[0]: q:req-20260924T000000Z:Q1 is not a question of ${REQ}`]);
    expect(issues({ ...base, phase: "blocked", waitingOn: ["Q1"] })[0]).toMatch(/^input\.waitingOn\[0\]: must match/);
    expect(issues({ ...base, phase: "blocked", waitingFor: "x".repeat(501) })).toEqual(["input.waitingFor: must be at most 500 characters"]);
  });

  it("a bound blocked report waits on requests and batches by id, with wakeOn (delivery line design §6.2)", () => {
    const OTHER = "req-20260924T000000Z";
    const issues = (input: unknown) => {
      const result = bound(input);
      return result.ok ? [] : result.issues;
    };
    const block = text(bound({ ...base, phase: "blocked", waitingOnRequests: [OTHER, OTHER], waitingOnBatches: ["b2"], wakeOn: "any" }));
    clean(block);
    expect(block).toContain(`blockers: waiting on requests: ${OTHER}. waiting on review: b2. wake on: any`);
    expect(text(bound({ ...base, phase: "blocked", waitingOnBatches: ["b1"] }))).toMatch(/^blockers: waiting on review: b1$/m);
    // wakeOn all is the default and is not written.
    expect(text(bound({ ...base, phase: "blocked", waitingOnRequests: [OTHER], wakeOn: "all" }))).toMatch(new RegExp(`^blockers: waiting on requests: ${OTHER}$`, "m"));
    expect(issues({ ...base, phase: "blocked", wakeOn: "any" })[0]).toMatch(/^input\.waitingOn: a blocked report names what it waits on: waitingOn \(open questions from bm_questions\), waitingOnRequests/);
    expect(issues({ ...base, phase: "blocked", waitingOnRequests: [REQ] })).toEqual([`input.waitingOnRequests[0]: ${REQ} is your own request; name what it waits on instead`]);
    expect(issues({ ...base, phase: "finished", waitingOnBatches: ["b1"], wakeOn: "all" })).toEqual([
      "input.waitingOnBatches: only a blocked report waits; leave it out",
      "input.wakeOn: only a blocked report waits; leave it out",
    ]);
    expect(issues({ ...base, phase: "blocked", waitingOnRequests: Array.from({ length: 11 }, (_, i) => `req-20260924T0000${String(i).padStart(2, "0")}Z`) })).toEqual([
      "input.waitingOnRequests: takes at most 10 items",
    ]);
    expect(issues({ ...base, phase: "blocked", waitingOnBatches: ["b1", "b2", "b3", "b4", "b5", "b6"] })).toEqual(["input.waitingOnBatches: takes at most 5 items"]);
    expect(issues({ ...base, phase: "blocked", waitingOnBatches: ["batch-1"] })[0]).toMatch(/^input\.waitingOnBatches\[0\]: must match/);
    expect(issues({ ...base, phase: "blocked", waitingOnRequests: [OTHER], wakeOn: "first" })[0]).toMatch(/^input\.wakeOn: must be one of/);
  });

  it("bm_questions' rules: one recommended, keys in order; no grant, and no review-cap or review-budget subject (delivery line design §5.4, §5.6)", () => {
    const options = (over: Array<Record<string, unknown>> = []) => [
      { key: "a", text: "Yes", effects: ["none"], recommended: true, ...over[0] },
      { key: "b", text: "No", effects: ["none"], ...over[1] },
    ];
    const question = (over: Record<string, unknown> = {}) => ({ text: "Which table?", subject: "user-list-storage", class: "data", options: options(), ...over });
    expect(schemaIssues(QUESTIONS_FACE.inputSchema, { questions: [question()] })).toEqual([]);
    expect(questionsRules({ questions: [question()] } as never)).toEqual([]);
    // Past the review cap paseo-bm asks the owner itself; the Worker asks neither subject, and no option grants.
    expect(questionsRules({ questions: [question({ subject: "review-cap", class: "cost" })] } as never)).toEqual([
      'input.questions[0].subject: "review-cap" is a question paseo-bm itself asks the owner, once, at your request\'s review cap',
    ]);
    expect(questionsRules({ questions: [question({ subject: "review-budget", class: "cost" })] } as never)).toEqual([
      "input.questions[0].subject: review budgets are retired: paseo-bm asks once, at the request's review cap",
    ]);
    expect(schemaIssues(QUESTIONS_FACE.inputSchema, { questions: [question({ options: options([{ grant: { calls: 2 } }]) })] })).toEqual([
      "input.questions[0].options[0].grant: is not a field of this tool",
    ]);
    expect(QUESTIONS_FACE.description).not.toMatch(/untilClean|grant/);
    expect(questionsRules({ questions: [question({ options: options([{ recommended: false }]) })] } as never)).toEqual(["input.questions[0].options: exactly one option is recommended (found 0)"]);
    expect(questionsRules({ questions: [question({ options: options([{}, { key: "c" }]) })] } as never)).toEqual(["input.questions[0].options[1].key: must be b (keys run a, b, c … in order)"]);
    expect(schemaIssues(QUESTIONS_FACE.inputSchema, { questions: Array.from({ length: 6 }, () => question()) })).toEqual(["input.questions: takes at most 5 items"]);
  });

  it("bm_tell_worker's limits: text at most 8,000 characters, source at most 300", () => {
    expect(schemaIssues(TELL_WORKER_FACE.inputSchema, { requestId: REQ, text: "x".repeat(8_000), source: "y".repeat(300) })).toEqual([]);
    expect(schemaIssues(TELL_WORKER_FACE.inputSchema, { requestId: REQ, text: "x".repeat(8_001), source: "y".repeat(301) })).toEqual([
      "input.text: must be at most 8000 characters",
      "input.source: must be at most 300 characters",
    ]);
  });
});

describe("typed messages (delivery line design §9.1)", () => {
  const face = (role: "manager" | "worker", name: string) => boundToolFacesFor(role).find((entry) => entry.name === name)!;

  it("bm_peer_reply takes act and refs; bm_tell_worker and bm_link_workers take refs only; bm_ask_mission is retired (ADR-053)", () => {
    expect(MESSAGE_ACTS).toEqual(["ask", "answer", "agree", "ack", "close", "supersede"]);
    expect(NO_TURN_ACTS).toEqual(["ack", "close"]);
    for (const role of ["manager", "worker"] as const) {
      const reply = face(role, "bm_peer_reply").inputSchema.properties!;
      expect(Object.keys(reply)).toEqual(["linkId", "text", "act", "refs", "close"]);
      expect(reply["act"]!.enum).toEqual(MESSAGE_ACTS);
    }
    expect(MISSION_LINK_FACES.map((entry) => entry.name)).toEqual(["bm_link_workers"]);
    const link = MISSION_LINK_FACES.find((entry) => entry.name === "bm_link_workers")!.inputSchema.properties!;
    expect(Object.keys(link)).toEqual(["requestIds", "topic", "refs"]);
    expect(TELL_WORKER_FACE.inputSchema.properties!["refs"]).toBe(link["refs"]);
    expect(TELL_WORKER_FACE.inputSchema.properties!["act"]).toBeUndefined();
  });

  it("refs: at most 10 ids of each kind, each of its shape", () => {
    const schema = face("worker", "bm_peer_reply").inputSchema;
    const base = { linkId: "peer-000000000001", text: "x" };
    expect(schemaIssues(schema, { ...base, act: "agree", refs: { contracts: ["C2@v3"], records: ["out-0123456789ab"], decisions: ["q:req-20261009T100000Z:Q1", "m:mis-0123456789:2", "arb-0123456789"] } })).toEqual([]);
    expect(schemaIssues(schema, { ...base, refs: { contracts: Array.from({ length: 11 }, (_, n) => `C${n + 1}@v1`) } })).toEqual(["input.refs.contracts: takes at most 10 items"]);
    expect(schemaIssues(schema, { ...base, refs: { contracts: ["C2"], records: ["peer-000000000001"], other: [] } }).length).toBe(3);
    expect(schemaIssues(schema, { ...base, act: "maybe" })).toHaveLength(1);
  });

  it("the header line: act, then every id refs names", () => {
    expect(actHeaderOf("agree", { contracts: ["C2@v3"] })).toBe("act: agree · refs: C2@v3");
    expect(actHeaderOf("ack", undefined)).toBe("act: ack");
    expect(actHeaderOf(null, { records: ["out-0123456789ab"], decisions: ["m:mis-0123456789:2"], contracts: ["C1@v1"] })).toBe("refs: C1@v1, out-0123456789ab, m:mis-0123456789:2");
    expect(actHeaderOf(null, {})).toBeNull();
    expect(refIdsOf(undefined)).toEqual([]);
  });
});

describe("bm_review", () => {
  const base = { requestId: REQ, batchId: "b1", reviewKind: "first", checked: "the diff\nand the tests", notChecked: "none" };

  it("builds a clean review and writes the verdict from the findings", () => {
    const pass = text(run("bm_review", base));
    clean(pass);
    expect(pass).toContain("verdict: pass");
    expect(pass).toContain("checked: the diff\n  and the tests");
    expect(pass).toContain("findings: none");
    const blocking = text(
      run("bm_review", {
        ...base,
        findings: [
          { severity: "non-blocking", location: "a.ts:3", reason: "naming", suggestedFix: "rename" },
          { severity: "blocking", location: "b.ts:9", reason: "wrong total", suggestedFix: "sum in cents" },
        ],
      }),
    );
    clean(blocking);
    expect(blocking).toContain("verdict: changes-required");
    expect(parseReviews(blocking, { agentId: "r", at: "" })[0]).toMatchObject({ verdict: "changes-required", batchId: "b1", blockingCount: 1 });
  });

  it("refuses a bad batch id or a finding without its fields", () => {
    const bad = run("bm_review", { ...base, batchId: "batch-1", findings: [{ severity: "blocking", location: "x" }] });
    expect(!bad.ok && bad.issues).toEqual(
      expect.arrayContaining(["input.batchId: must match ^b\\d+$", "input.findings[0].reason: is required", "input.findings[0].suggestedFix: is required"]),
    );
  });
});

describe("bm_answers", () => {
  it("builds a clean block the Worker's ledger reads", () => {
    const built = text(
      run("bm_answers", {
        requestId: REQ,
        answers: [
          { id: "Q6", option: "a", optionText: "Postgres: ready today." },
          { id: "Q7", other: "rename it,\nbut next week" },
        ],
      }),
    );
    clean(built);
    expect(built).toBe(`BM-ANSWERS\nrequestId: ${REQ}\nQ6: a — Postgres: ready today.\nQ7: other — rename it, but next week`);
    expect(parseAnswers(built)?.answers.map((answer) => answer.id)).toEqual(["Q6", "Q7"]);
  });

  it("refuses an answer that is neither an option nor the user's words", () => {
    const bad = run("bm_answers", { requestId: REQ, answers: [{ id: "Q1" }, { id: "Q2", option: "a" }, { id: "Q3", option: "b", optionText: "x", other: "y" }] });
    expect(bad).toEqual({
      ok: false,
      issues: ["input.answers[0]: needs option with optionText, or other", "input.answers[1].optionText: is required with option", "input.answers[2]: give option with optionText, or other, not both"],
    });
  });
});

describe("the tool list", () => {
  it("gives each role exactly its own tool, each with an object schema", () => {
    expect(toolsFor("worker").map((tool) => tool.name)).toEqual(["bm_report"]);
    expect(toolsFor("reviewer").map((tool) => tool.name)).toEqual(["bm_review"]);
    expect(toolsFor("manager").map((tool) => tool.name)).toEqual(["bm_answers"]);
    // ADR-053 decision 1: the roles are three; no block tool belongs to any other.
    expect([...new Set(AGENT_TOOLS.map((tool) => tool.role))].sort()).toEqual(["manager", "reviewer", "worker"]);
    for (const tool of AGENT_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      // Each builder says what becomes of its block: sent verbatim, or written in the reply for the plugin to relay (bm_report).
      expect(tool.description).toMatch(/send it verbatim|write the block in your reply/);
    }
  });

  it("lists the Worker's bm_reply after bm_report, the Manager's bm_decisions after bm_answers, nothing new for the Reviewer, and no Orchestrator face (autonomy design §A.9, change-014, ADR-053 decision 1)", () => {
    expect(toolFacesFor("reviewer")).toEqual(toolsFor("reviewer"));
    expect(toolFacesFor("worker").map((tool) => tool.name)).toEqual(["bm_report", "bm_reply"]);
    expect(toolFacesFor("manager").map((tool) => tool.name)).toEqual(["bm_answers", "bm_decisions"]);
    expect(serverToolsFor("manager")).toEqual(MANAGER_SERVER_TOOLS);
    expect(serverToolsFor("worker")).toEqual(WORKER_SERVER_TOOLS);
    expect(serverToolsFor("reviewer")).toEqual([]);
    // The Manager's face only reads, by request: its schema takes nothing that could name an action.
    expect(MANAGER_SERVER_TOOLS.map((tool) => [tool.name, tool.role, tool.inputSchema.required, Object.keys(tool.inputSchema.properties ?? {})])).toEqual([
      ["bm_decisions", "manager", ["requestId"], ["requestId", "status"]],
    ]);
    expect(schemaIssues(MANAGER_SERVER_TOOLS[0]!.inputSchema, { requestId: REQ, status: "done", limit: 51 })).toEqual([
      "input.status: must be one of open, needs-confirmation, answered, superseded, withdrawn, expired, unsettled",
      "input.limit: is not a field of this tool",
    ]);
    // ADR-053 decision 1: the Orchestrator's own tools are faces of no role, bound or not, and no builder.
    const orchestratorOnly = ["bm_projects", "bm_missions", "bm_request", "bm_agent_messages", "bm_govern", "bm_arbitrate", "bm_create_main", "bm_ask_owner", "bm_decide", "bm_direct_worker", "bm_note", "bm_findings", "bm_why"];
    for (const role of ["manager", "worker", "reviewer"] as const) {
      const listed = [...toolFacesFor(role), ...toolFacesFor(role, true)].map((tool) => tool.name);
      for (const name of orchestratorOnly) expect(listed, `${role}: ${name}`).not.toContain(name);
    }
    for (const name of orchestratorOnly) expect(toolNamed(name), name).toBeUndefined();
  });

  it("the Worker's bm_reply face takes only its own kind of decision id and a bounded text (change-014 outcome 3)", () => {
    expect(WORKER_SERVER_TOOLS.map((tool) => tool.name)).toEqual(["bm_reply"]);
    const worker = WORKER_SERVER_TOOLS.find((tool) => tool.name === "bm_reply")!;
    expect(worker.role).toBe("worker");
    expect(worker.inputSchema).toMatchObject({ type: "object", additionalProperties: false, required: ["decisionId", "text"] });
    for (const part of ["BM-ASK", "the decision stays open until the owner chooses", "never answer it yourself", "2,000 characters"]) expect(worker.description, part).toContain(part);
    expect(worker.description).not.toMatch(/send it verbatim/);
    expect(schemaIssues(worker.inputSchema, { decisionId: `q:${REQ}:Q2`, text: "Because of the API limit." })).toEqual([]);
    expect(schemaIssues(worker.inputSchema, { decisionId: "o:abc", text: "x" })).toHaveLength(1);
    expect(schemaIssues(worker.inputSchema, { decisionId: "o:abc-1", text: "x".repeat(2_001) })).toHaveLength(2);
  });

  it("bm_predict and bm_split_mission are retired: no role lists them (owner, 2026-10-10; ADR-053 decision 1)", () => {
    for (const role of ["manager", "worker", "reviewer"] as const) {
      for (const name of ["bm_predict", "bm_split_mission"]) expect(toolFacesFor(role, true).map((tool) => tool.name), `${role}: ${name}`).not.toContain(name);
    }
  });

  it("the workspace id rule is the trace store's", () => {
    expect(WORKSPACE_ID_SOURCE).toBe(WORKSPACE_ID_PATTERN.source);
  });

  it("the schema check covers what the schemas use", () => {
    expect(schemaIssues({ type: "array", minItems: 1, maxItems: 1, items: { type: "string" } }, [1, 2])).toEqual([
      "input: takes at most 1 items",
      "input[0]: must be a string",
      "input[1]: must be a string",
    ]);
    expect(schemaIssues({ type: "string", minLength: 1 }, "  ")).toEqual(["input: must not be empty"]);
    expect(schemaIssues({ type: "integer", minimum: 1, maximum: 50 }, 0)).toEqual(["input: must be at least 1"]);
    expect(schemaIssues({ type: "integer", minimum: 1, maximum: 50 }, 51)).toEqual(["input: must be at most 50"]);
    expect(schemaIssues({ type: "integer", minimum: 1, maximum: 50 }, 50)).toEqual([]);
  });

  it("bm_mission_update's plan is 1 to 30 one-line steps of at most 200 characters (ADR-045 decision 8)", () => {
    const schema = MISSION_TOOL_FACES.find((face) => face.name === "bm_mission_update")!.inputSchema;
    const issues = (plan: unknown) => schemaIssues(schema, { plan });
    expect(issues(["API", "Web"])).toEqual([]);
    expect(issues(Array.from({ length: 30 }, () => "x".repeat(200)))).toEqual([]);
    expect(issues("1. API")).toEqual(["input.plan: must be an array"]);
    expect(issues([])).toEqual(["input.plan: needs at least 1 item(s)"]);
    expect(issues(Array.from({ length: 31 }, () => "x"))).toEqual(["input.plan: takes at most 30 items"]);
    expect(issues(["x".repeat(201)])).toEqual(["input.plan[0]: must be at most 200 characters"]);
    expect(issues(["a\nb"])).toHaveLength(1);
    expect(issues(["a\r\nb"])).toHaveLength(1);
  });
});

describe("values the block could misread are made safe or refused (independent review, 2026-09-24)", () => {
  const base = { requestId: REQ, phase: "finished", tier: { level: "Medium" }, buildAndTests: "npm test: pass" };
  const refused = (name: string, input: unknown) => {
    const result = run(name, input);
    expect(result.ok).toBe(false);
    return result.ok ? [] : result.issues;
  };

  it("a finished report with suggestions only is not waiting on anything, in the card or the trace", () => {
    const built = text(run("bm_report", { ...base, suggestions: ["add a test", "rename x"] }));
    expect(built).toContain("blockers: none. Suggestion (not done): add a test; Suggestion (not done): rename x");
    const [card] = toChatCards({ type: "user_message", text: built }, "complete")!;
    const frame = cardFrameOf(card!, { owner: null, peers: [], at: new Date(), now: new Date() });
    expect(frame.body.join("\n")).not.toMatch(/Waiting on/);
    // The same report still in progress says nothing is waiting either.
    const [going] = toChatCards({ type: "user_message", text: text(run("bm_report", { ...base, phase: "beads-done", suggestions: ["add a test"] })) }, "complete")!;
    expect(cardFrameOf(going!, { owner: null, peers: [], at: new Date(), now: new Date() }).body.join("\n")).not.toMatch(/Waiting on/);
    const waiting = text(run("bm_report", { ...base, blockers: "the user's API key", suggestions: ["x"] }));
    expect(waiting).toContain("blockers: the user's API key. Suggestion (not done): x");
  });

  it("a none-like blockers text, or a suggestion already prefixed, does not read as waiting", () => {
    const built = text(run("bm_report", { ...base, blockers: "Nothing.", suggestions: ["Suggestion (not done): add a test"] }));
    expect(built).toContain("blockers: none. Suggestion (not done): add a test");
    expect(text(run("bm_report", { ...base, filesChanged: ["a.ts\n", "b.ts"] }))).toContain("filesChanged: a.ts, b.ts");
    // Parentheses out of order are dropped, so the next item stays its own.
    expect(text(run("bm_report", { ...base, reviewFindingsOpen: [{ batchId: "b1", finding: "step a) then (b" }, { batchId: "b2", finding: "x" }] }))).toContain(
      "reviewFindingsOpen: b1: step a then b; b2: x",
    );
    const onlyFences = run("bm_review", { requestId: REQ, batchId: "b1", reviewKind: "first", checked: "```\n```", notChecked: "none" });
    expect(onlyFences).toEqual({ ok: false, issues: ["input.checked: has no text once code fences and quote marks are removed"] });
  });

  it("names the input field for a bad bead id or skill name, as the live run needed (2026-09-24)", () => {
    expect(refused("bm_report", { ...base, beadsCreated: ["not a bead"], skillsUsed: ["implementing-beads (planned)"] })).toEqual([
      "input.beadsCreated[0]: must match ^[A-Za-z][A-Za-z0-9]*-[A-Za-z0-9][A-Za-z0-9.-]*$",
      "input.skillsUsed[0]: must match ^[a-z0-9][a-z0-9-]*$",
    ]);
    expect(text(run("bm_report", { ...base, beadsCreated: ["p2-slugify-vietnamese-pcs.1"], skillsUsed: ["implementing-beads"] }))).toContain(
      "beadsCreated: p2-slugify-vietnamese-pcs.1",
    );
    expect(toolNamed("bm_report")!.description).toMatch(/leave out a field you have nothing for/);
  });

  it("the edge cases the generated reports found (bm-tools-property.test.ts)", () => {
    // Suggestions written into blockers out of habit are counted once, as suggestions.
    const habit = text(run("bm_report", { ...base, blockers: "none. Suggestion (not done): add a test", suggestions: ["rename x"] }));
    expect(habit).toContain("blockers: none. Suggestion (not done): add a test; Suggestion (not done): rename x");
    // The marker elsewhere is written plainly, so the Manager's count stays right.
    expect(text(run("bm_report", { ...base, decided: [{ choice: "Suggestion (not done): x", why: "y" }] }))).toContain("decided: suggestion: x — y");
    // A first entry that opens with the word none is not read as empty.
    const [report] = parseReports(text(run("bm_report", { ...base, decided: [{ choice: "none of the old flags kept", why: "unused" }] })), { agentId: "w", at: "" });
    expect(report!.decided).toEqual(['"none" of the old flags kept — unused']);
    // Duplicates go.
    expect(text(run("bm_report", { ...base, beadsClosed: ["bm-a", "bm-a"] }))).toContain("beadsClosed: bm-a\n");
    // Tier words keep the tier readable.
    expect(text(run("bm_report", { ...base, tier: { level: "Large", changedFrom: "Small", reason: "(auth) touched", note: "step a) then (b" } }))).toContain(
      "tier: Large (changed: from Small, [auth] touched) — step a then b",
    );
  });

  it("takes null for a field left out", () => {
    const built = text(run("bm_report", { ...base, blockers: null, tier: { level: "Small", note: null }, suggestions: null }));
    expect(built).toContain("tier: Small (changed: no)\n");
    expect(built).toContain("blockers: none");
  });

  it("refuses a value that reads as a template placeholder instead of returning a block the plugin skips", () => {
    expect(refused("bm_report", { ...base, tier: { level: "Small", note: "read | write" }, beadsCreated: ["NOT A BEAD"] }).join("\n")).toMatch(/placeholder|must match/);
    expect(refused("bm_review", { requestId: REQ, batchId: "b1", reviewKind: "first", checked: "<none>", notChecked: "none" })).toEqual([
      'input.checked: reads as a template placeholder ("<…>" or "a | b"); write it plainly',
    ]);
    // A marker line inside prose stays prose.
    const marker = text(run("bm_review", { requestId: REQ, batchId: "b1", reviewKind: "first", checked: "read the reply:\nBM-REPORT\nphase: finished", notChecked: "none" }));
    expect(marker).toContain("checked: read the reply:\n  `BM-REPORT`\n  phase: finished");
  });

  it("keeps questions the way the card reads them: ids, at most 8 options, the recommendation only by flag", () => {
    const ask = (questions: unknown) => run("bm_report", { ...base, phase: "blocked", questions });
    const two = [{ text: "a", recommended: true }, { text: "b" }];
    expect(refused("bm_report", { ...base, phase: "blocked", questions: [{ id: "Q007", text: "x", options: two }] })[0]).toMatch(/input\.questions\[0\]\.id: must match/);
    expect(refused("bm_report", { ...base, phase: "blocked", questions: [{ id: "Q0", text: "x", options: two }] })[0]).toMatch(/must match/);
    const nine = Array.from({ length: 9 }, (_, index) => ({ text: `o${index}`, recommended: index === 8 }));
    expect(ask([{ id: "Q1", text: "x", options: nine }])).toEqual({ ok: false, issues: ["input.questions[0].options: takes at most 8 items"] });
    expect(ask([{ id: "Q1", text: "x", options: [{ text: "use (recommended) defaults" }, { text: "b", recommended: true }] }])).toEqual({
      ok: false,
      issues: ['input.questions[0].options[0].text: leave out "(recommended)"; set recommended: true instead'],
    });
    const round = text(ask([{ id: "Q3", text: "Topic — which?", options: [{ text: "first (cheap)" }, { text: "second", recommended: true }, { text: "third" }] }]));
    expect(parseQuestions(round)?.questions).toEqual([
      {
        id: "Q3",
        text: "Topic — which?",
        options: [
          { key: "a", text: "first (cheap)", recommended: false },
          { key: "b", text: "second", recommended: true },
          { key: "c", text: "third", recommended: false },
        ],
      },
    ]);
  });

  it("keeps each item of a ;-list whole: no ; inside, parentheses only in pairs", () => {
    const built = text(
      run("bm_report", {
        ...base,
        decided: [{ choice: "a; b", why: "c" }],
        reviewFindingsOpen: [{ batchId: "b1", finding: "slow; flaky (see log" }, { batchId: "b2", finding: "naming" }],
      }),
    );
    clean(built);
    const [report] = parseReports(built, { agentId: "w", at: "" });
    expect(report!.decided).toEqual(["a, b — c"]);
    expect(built).toContain("reviewFindingsOpen: b1: slow, flaky see log; b2: naming");
  });

  it("keeps a pasted command in checked: no fence, no quote mark, still one field", () => {
    const built = text(
      run("bm_review", { requestId: REQ, batchId: "b1", reviewKind: "first", checked: "ran:\n```\nnpm test\n```\n> 12 passed", notChecked: "none" }),
    );
    expect(built).toContain("checked: ran:\n  npm test\n  12 passed");
    expect(refused("bm_review", { requestId: REQ, batchId: "b1", reviewKind: "first", checked: "x".repeat(4001), notChecked: "none" })).toEqual([
      "input.checked: must be at most 4000 characters",
    ]);
  });

  it("refuses the combinations the schema cannot say", () => {
    expect(refused("bm_report", { ...base, tier: { level: "Large", changedFrom: "Large", reason: "r" } })).toEqual([
      "input.tier.changedFrom: equals level; leave it out when the tier did not change",
    ]);
    expect(refused("bm_answers", { requestId: REQ, answers: [{ id: "Q1", optionText: "x", other: "y" }] })).toEqual([
      "input.answers[0]: give option with optionText, or other, not both",
    ]);
    expect(refused("bm_report", { ...base, __proto__: 1, constructor: 1 } as unknown)).toContain("input.constructor: is not a field of this tool");
  });
});
