import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { WORKER_CLOSING } from "../plugin/server/fallback-handover";
import { toolsNotice } from "../plugin/server/tools-check";
import { MANAGER_INSTRUCTIONS } from "../plugin/server/manager-instructions";
import { WORKER_INSTRUCTIONS } from "../plugin/server/worker-instructions";
import { REVIEWER_INSTRUCTIONS } from "../plugin/server/reviewer-instructions";
import { BOUND_REPORT_TOOL, CONTRACT_REF_SOURCE, MESSAGE_ACTS, NO_TURN_ACTS, QUESTIONS_FACE, questionsRules, schemaIssues, toolFacesFor, toolNamed, type QuestionsInput } from "../plugin/shared/bm-tools";
import { parseQuestions } from "../plugin/shared/bm-questions";
import { DECISION_CLASSES, EFFECTS, checkedClass } from "../plugin/shared/decisions";
import {
  HAND_PATH_HEADING,
  MANAGER_HAND_PATH,
  PASEO_SEND_TOOL,
  REVIEWER_HAND_PATH,
  WORKER_HAND_PATH,
  runtimeFactsText,
} from "../plugin/server/role-instructions";
import { BUILDER_SEND_LINES } from "../plugin/server/agent-tools";
import { boundaryVerdictOfCommand } from "../plugin/shared/effectful-actions";
import { rolloverNoticeOf } from "../plugin/server/rollover";
import { integrationFactLine } from "../plugin/server/integration-grant";
import { CONVERGENCE_STOP_TAIL, reviewCapRefusalOf } from "../plugin/server/review-tools";
import { NO_VERDICT_SENTENCE, updatesNoticeOf } from "../plugin/shared/notices";
import { WAIT_FACTS_LINE } from "../plugin/server/wake-gate";
import { askMainText } from "../plugin/server/peer-tools";
import { PEER_RULES } from "../plugin/server/peer-links";
import { overlapSignalOf } from "../plugin/server/lane-overlap";
import { ownerOnlyRefusalText } from "../plugin/shared/decisions";

/**
 * What the three role files must carry — the contract of the rewrite from zero
 * (autonomy design §A.11, PRD REQ-117, bead bm-autonomy-phase1a-odkl.12).
 *
 * Two layers, as before the rewrite (design delta 20260917b-simplify-roles §4.6):
 *
 * 1. VERBATIM — only what something outside the file reads: the fallback
 *    `BM-REPORT`, `BM-QUESTIONS` and `BM-REVIEW` blocks, the stop line, label
 *    and provider names, the budget numbers.
 * 2. BY INTENT — one assertion per duty, matched on a few interchangeable
 *    phrasings over the whole file: rewording stays green, deleting goes red.
 *
 * And one layer the rewrite adds: the RETIRED mechanisms (answer letters,
 * relays, `BM-ANSWERED`, `BM-STALL`, `BM-EVENT`, proposals, the gate folklore)
 * must not come back. Every old rule's destination is recorded in
 * docs/archive/operations/paseo-bm-roles-rewrite-20260929.md.
 *
 * What the plugin already tells the agent — a tool's description, an event
 * line, a notice, a Runtime fact — the role file only points at (bead
 * bm-consolidation-81y2.24): the duty is then pinned on the plugin's text,
 * here or in "plugin messages carry their own instructions", not on the role's.
 *
 * ADR-027 step 5 (design §16.12): the role files teach the bound tools; the
 * hand-written path — templates, creation recipes, sending — is pinned on the
 * `### Without paseo-bm's tools` part an unbound agent's Runtime facts carry
 * (`*_HAND_PATH` in role-instructions.ts).
 *
 * ADR-052 (lean roles): a role keeps who the agent is, its goal, its limits
 * and its judgement calls; procedure a tool enforces or explains on refusal,
 * a notice or a brief carries, or a field describes left the role. Each such
 * pin follows its rule to the tool, refusal, notice or brief that carries it
 * (`face`, `fieldOf` below); a pin whose rule was dropped is deleted with a
 * comment naming why.
 */
/** A bound role's tool face by name. */
const face = (role: "manager" | "worker" | "reviewer", name: string) => {
  const found = toolFacesFor(role, true).find((candidate) => candidate.name === name);
  expect(found, `${role} ${name}`).toBeDefined();
  return found!;
};
type FieldSchema = { description?: string; required?: string[]; items?: FieldSchema; properties?: Record<string, FieldSchema> };
/** The description of a field of a bound role's tool, `a.b` for a nested one (`questions.subject`, `options.effects`). */
const fieldOf = (role: "manager" | "worker" | "reviewer", name: string, path: string): FieldSchema => {
  let schema = face(role, name).inputSchema as FieldSchema;
  for (const part of path.split(".")) {
    const next: FieldSchema | undefined = schema.properties?.[part] ?? schema.items?.properties?.[part];
    expect(next, `${name}.${path}`).toBeDefined();
    schema = next!;
  }
  return schema;
};
const describedAs = (role: "manager" | "worker" | "reviewer", name: string, path: string) => fieldOf(role, name, path).description ?? "";
const read = (file: string) => readFileSync(fileURLToPath(new URL(`../plugin/roles/${file}`, import.meta.url)), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ");

const manager = read("manager.md");
const worker = read("worker.md");
const reviewer = read("reviewer.md");
const M = flat(manager);
const W = flat(worker);
const R = flat(reviewer);

const FILES = [
  ["manager.md", manager],
  ["worker.md", worker],
  ["reviewer.md", reviewer],
] as const;

/** The file pins this exactly, because something else parses it. */
function verbatim(text: string, ...phrases: string[]): void {
  for (const phrase of phrases) expect(text, phrase).toContain(phrase);
}

/**
 * The duty's key phrases — tool names, labels, the words that carry it — in
 * this order and close together (at most 200 characters apart): rewording
 * between them stays green, dropping the duty goes red.
 */
function keys(text: string, name: string, ...phrases: string[]): void {
  const escape = (phrase: string) => phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  expect(new RegExp(phrases.map(escape).join("[\\s\\S]{0,200}?")).test(text), `rule missing: ${name}`).toBe(true);
}

/** The lines of the `## RULES` block, up to the next `## ` heading. */
function rulesBlock(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.indexOf("## RULES");
  expect(start, "## RULES").toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  return lines.slice(start, end === -1 ? undefined : end);
}

/** The fenced block that starts with `marker`, without its fences. */
function fenced(text: string, marker: string): string {
  const start = text.indexOf("```\n" + marker);
  expect(start, marker).toBeGreaterThanOrEqual(0);
  const body = start + 4;
  return text.slice(body, text.indexOf("\n```", body));
}

const MH = flat(MANAGER_HAND_PATH);
const WH = flat(WORKER_HAND_PATH);
const RH = flat(REVIEWER_HAND_PATH);

const MR = flat(rulesBlock(manager).join("\n"));
const WR = flat(rulesBlock(worker).join("\n"));
const RR = flat(rulesBlock(reviewer).join("\n"));

describe("budgets (design §A.11)", () => {
  // Rewritten from zero on 2026-09-29: 201 / 400 / 167 / 181 lines before. ADR-027 step 5 (design §16.12): the
  // hand path moved to an unbound agent's Runtime facts, 120 / 250 / 119 lines before; §A.11's budgets stay the ceilings.
  // Peer links (design §7.17.9, bead bm-peer-links-j8r3.12): Manager 80 → 90, Worker 170 → 180.
  // Missions (missions design §11, bead bm-missions-9qc3.16): the Manager's file is the Main's, 90 → 100.
  it.each([
    ["manager.md", manager, 100],
    ["worker.md", worker, 180],
    ["reviewer.md", reviewer, 95],
  ])("%s stays within %i lines", (_name, text, limit) => {
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n").length - 1).toBeLessThanOrEqual(limit);
  });

  // Owner, 2026-09-17: limits about CLASSES of action, not a ban per incident.
  // A new limit has to replace one of these, or change this number on purpose.
  it.each([
    ["manager.md", manager, 5, 20],
    ["worker.md", worker, 5, 28],
    ["reviewer.md", reviewer, 4, 14],
  ])("%s opens with a RULES block of exactly %i limits in at most %i lines", (name, text, limits, lines) => {
    const headings = text.split("\n").filter((line) => line.startsWith("## "));
    expect(headings[0], name).toBe("## RULES");
    const block = rulesBlock(text);
    expect(block.filter((line) => /^\d+\. \*\*/.test(line)).length, `${name}: numbered limits`).toBe(limits);
    expect(block.length, `${name}: RULES block length`).toBeLessThanOrEqual(lines);
    expect(block.filter((line) => /^[-*] /.test(line)).length, `${name}: stray bullets`).toBe(0);
    expect(block.join("\n")).toMatch(/about CLASSES of action rather than lists of commands/);
  });

  it.each(FILES)("%s has no placeholder left", (_name, text) => {
    expect(text).not.toMatch(/TODO|TBD|\[fill/i);
  });

  it.each(FILES)("%s is embedded byte for byte (run `npm run build` after editing the markdown)", (name, text) => {
    const embedded = { "manager.md": MANAGER_INSTRUCTIONS, "worker.md": WORKER_INSTRUCTIONS, "reviewer.md": REVIEWER_INSTRUCTIONS }[name];
    expect(embedded).toBe(text);
  });
});

describe("retired mechanisms stay retired (ADR-017, design §A.14)", () => {
  // ADR-053 decision 1: the Orchestrator, its commands and events, the mission split and the ask of another mission are
  // retired; the role files are three and none names them (the Orchestrator's own pins left with orchestrator.md).
  it("no file names the retired Orchestrator, its commands or events, a mission split or a mission ask (ADR-053 decision 1)", () => {
    for (const [name, text] of FILES) {
      expect(flat(text), name).not.toMatch(/Orchestrator|governor|BM-COMMAND|BM-EVENTS|`BM-ANSWER`|bm_split_mission|bm_ask_mission|bm_govern|bm_ask_owner/);
    }
  });

  it("the Manager never sends answers or questions to a Worker, and a Worker never expects a Manager's facts", () => {
    keys(M, "the plugin delivers the answers", "plugin delivers each answer");
    keys(M, "the owner's typed answers go to bm_answers in this turn", "`bm_answers`", "**in this turn**");
    keys(MH, "an unbound Manager's BM-ANSWERS goes in its reply, not to the Worker", "in your reply", "plugin delivers it", "Send the Worker nothing");
    expect(W).not.toMatch(/Manager verified|your Manager/);
  });

  it("no file teaches review budgets, untilClean or a single re-review (delivery line design §5.6)", () => {
    for (const [name, text] of FILES) {
      expect(flat(text), name).not.toMatch(/review budget|untilClean|review\.\*Budget|review\.(small|medium|large)Budget|one re-review/i);
    }
  });

  it("no file teaches mode selection or a self-reported guardrail", () => {
    for (const [name, text] of FILES) {
      expect(text, name).not.toMatch(/set_agent_mode|bypassPermissions|guardrail/);
    }
  });
});

describe("manager.md — the project's context keeper (REQ-117 c–e)", () => {
  it("M1 — changes nothing: every change is a Worker's, reading is its own", () => {
    keys(MR, "changes nothing", "YOU CHANGE NOTHING");
    keys(MR, "no files, beads, code, builds or tests", "write files", "beads", "code", "a build or a test");
    keys(MR, "reading is its own", "Reading is yours");
  });

  it("M2 — the owner decides the work: no own requirement, no approving a plan, no answering in the owner's place", () => {
    keys(MR, "no requirement of its own", "no requirement", "of your own");
    keys(MR, "never approves or rejects a plan or technical choice", "never approve", "plan or technical choice");
    keys(MR, "never answers a Worker's question for the owner", "never answer a Worker's question", "owner's");
    keys(MR, "misalignment goes to the owner", "against the owner's goals", "raise with the owner");
  });

  it("M3, M4, M5 — says only what it saw; cancels a run only for a named reason; no secrets", () => {
    keys(MR, "never more than it sees", "NEVER SAY MORE THAN YOU CAN SEE");
    keys(MR, "says when it does not know", "you do not know");
    // Acceptance finding F3: a Manager told the owner a review was clean with no verdict yet.
    keys(MR, "a review passed only when its delivery says so", "review passed", "only when its delivery says so");
    keys(MR, "agents belong to the owner", "AGENTS BELONG TO THE OWNER");
    keys(MR, "cancel is the one change, for named reasons", "only cancel a run", "`cancel_agent`", "stuck or off course", "asks to stop", "broken creation");
    keys(MR, "no secrets, including the environment", "NEVER READ OR PRINT SECRETS", "the environment");
    // Only an unbound Manager ever needed its own id, for the brief; the plugin now relays the Worker's reports.
    expect(manager).not.toContain("$PASEO_AGENT_ID");
  });

  it("M5 names agent records and paseo-bm tool tokens as secrets (owner decision after spike S4, design §16.13)", () => {
    for (const [name, block] of [["manager.md", MR], ["worker.md", WR], ["reviewer.md", RR]] as const) {
      expect(block, name).toContain("agent records under `$PASEO_HOME/agents/`");
      expect(block, name).toContain("paseo-bm tool tokens");
    }
  });

  it("answers what reading answers, and delegates every change at once", () => {
    keys(M, "answers by reading", "Answer what reading answers");
    keys(M, "reads the state with the status tools and bm_decisions", "`get_agent_status`", "`get_agent_activity`", "`bm_decisions`");
    keys(M, "a build or a test is a change", "a build, a test", "is a change");
    keys(M, "delegates now", "delegate now");
    keys(M, "words about a request's own work through bm_tell_worker", "own work", "`bm_tell_worker`");
    keys(M, "new work through bm_create_worker", "is new work", "`bm_create_worker`");
    keys(M, "the Worker sizes it and asks what it needs", "the Worker sizes it");
    // ADR-027 amended: the Manager does not pull a question of its own ahead of the Worker.
    expect(M).not.toMatch(/short question first/);
  });

  it("keeps /bm-worker-new; only an unbound Manager is told never to send into a running turn (ADR-027 decision 8)", () => {
    verbatim(manager, "`BM-NEW-REQUEST`", "`/bm-worker-new`");
    keys(M, "a new request is a new Worker even while others run", "NEW Worker", "while others run");
    // bm_tell_worker delivers at the Worker's next idle moment, so the bound text says nothing about it.
    expect(M).not.toMatch(/Never send to a Worker that is `running`|turn end with no new report/);
    keys(MH, "never sends to a running Worker, and holds the words for its turn end", "Never send to a Worker that is `running`", "turn end");
    keys(MH, "a turn end with no new report", "no new report", "tell the owner", "one status line");
  });

  it("keeps the project's context: goals, related requests and earlier decisions (REQ-117 c)", () => {
    keys(M, "the owner's goals", "**the owner's goals**");
    keys(M, "the related requests, found by label", "**the related requests**", "`bm.requestId`");
    keys(M, "the owner's earlier decisions", "**the owner's earlier decisions**", "`bm_decisions`");
  });

  it("creates the Worker through bm_create_worker and briefs it with that context; the recipe is the unbound Manager's", () => {
    // Acceptance finding F5 and ADR-027 amended (no `size`): the request is all the owner's words, a size included.
    keys(M, "the request verbatim to bm_create_worker, a size included", "`bm_create_worker`", "**verbatim**", "a size", "never a paraphrase");
    expect(M).not.toMatch(/a size only if/);
    // ADR-053 decision 3: the owner's precedents are retired, so the brief's Context names none, and no role reads them.
    keys(M, "a Context of what bears on it", "**Context**", "bears on it");
    for (const [name, text] of FILES) expect(text, name).not.toMatch(/precedent/i);
    keys(M, "context is facts, not how to do the work", "facts, never how to do the work");
    keys(M, "a collision is named in the brief", "another Worker writes the same files", "one fact names it");
    // Delivery line design §4.1 (bead bm-delivery-line-p8-1u4q.9): the tree is a placement's, not a repo's.
    // ADR-038: Workers of one lane share its tree; the brief names a shared file.
    keys(M, "a lane's Workers share its tree; one fact names a shared file", "another Worker writes the same files", "a lane's Workers share its tree", "one fact names it");
    expect(M).not.toMatch(/one repo's Workers share/);
    // Design §16.12: the creation recipe leaves the role file; a bound Manager's text never teaches it.
    expect(M).not.toMatch(/list_profiles|YYYYMMDDTHHMMSSZ|initialPrompt|settings\.modeId/);
    // ADR-045 decision 9: `create_agent` appears once, as the limit in rule 4, and the unbound Manager's facts keep the recipe.
    expect(M.match(/create_agent/g)).toHaveLength(1);
    keys(MR, "a bound Main makes a Worker by hand only when the owner asks", "make a Worker by hand (`create_agent`) only when the owner asks for one");
    verbatim(MH, "`create_agent`");
    verbatim(MANAGER_HAND_PATH, "`req-` + current UTC time as `YYYYMMDDTHHMMSSZ`", "`provider` = `bm-worker/<model of the profile>`", "`bm.role` = `worker`", "`bm.requestId` = the `requestId`", "`bm.version`");
    verbatim(MH, "call `list_profiles` **once**");
    // Re-run finding H1 (bead bm-w6bh): an unbound Manager quoted only the first sentence and dropped the asked review.
    keys(MH, "the request verbatim, every sentence, never cut", "**verbatim**", "every sentence", "a review included", "never cut");
    keys(MH, "nothing extra", "Do only what the request asks", "suggestion for the owner, not work");
    keys(MH, "then the Context", "then **Context**", "its source");
  });

  it("checks plan and result against the owner's goals and raises a misalignment as a question (REQ-117 d)", () => {
    // ADR-045 decision 7: the restated goal is compared once, at a Medium or Large received outside a step. ADR-053
    // decision 7: a received wakes no Main; it arrives as a note with the next wake, its goal and acceptance whole.
    keys(M, "a Medium or Large received outside a step is compared when its note arrives, at that note only", "A Medium or Large `received` outside a step", "as a note with your next wake", "compare its `goal` and `acceptance` with the owner's words", "at that note only");
    keys(M, "at finished, what it did against the owner's goals", "at `finished`, what it did with the owner's goals");
    // ADR-052: "beads-done, a Small received and a step's arrive as a noted: line" left the Main's file, covered by the
    // rule that stays ("at that report only"); the `noted:` line explains itself. The Worker's restated goal is the
    // goal field's and the refusal of a Medium or Large received without it (bm-deliver-tools.test.ts).
    expect(describedAs("worker", "bm_report", "goal")).toContain("Received (Medium or Large, outside a step): the goal as you understood it");
    // Mission runtime design §4.6 (REQ-205): a misalignment is a stored question, never only prose in the reply.
    keys(M, "asked as a stored question, with options and a recommendation", "ask it with `bm_owner_question`", "options", "your recommendation", "name it in one line");
    keys(M, "the owner's answer goes through bm_tell_worker", "Their answer goes to the Worker with `bm_tell_worker`");
    keys(M, "technical choices are not alignment questions", "How the Worker builds is never this question");
  });

  it("reads what waits with bm_decisions and writes the owner's typed answers with bm_answers (REQ-117 e)", () => {
    keys(M, "decision cards everywhere", "decision cards", "Inbox");
    keys(M, "bm_decisions by requestId", "`bm_decisions` with the `requestId`");
    // Re-run finding H3 (bead bm-w6bh): the Manager called a question unanswered after the owner answered it in the Inbox.
    keys(MR, "a question waits only if bm_decisions, read in this turn, shows it open", "question waits only if `bm_decisions`", "in this turn", "`open`");
    keys(M, "blocked is one line, never a repeated card", "At `blocked`", "one line", "never repeat a card");
    keys(M, "never picks an option for the owner", "never pick for them");
    keys(M, "an unclear answer is asked in the reply", "ask which one in your reply");
    // Acceptance finding F4: the plugin denies AskUserQuestion with the channel (question-box.ts); the role file says nothing of it.
    expect(M).not.toMatch(/AskUserQuestion/);
    // The hand format is the unbound Manager's (design §16.12).
    expect(M).not.toMatch(/`Q6: a —|`Q7: other —/);
    verbatim(MH, "`Q6: a — <the option as the Worker wrote it>`", "`Q7: other — <the owner's own words>`");
  });

  it("follows a request from what it sees, and wakes a Worker only on a fact it saw", () => {
    keys(M, "never asks a Worker for progress", "read the Worker's activity rather than ask it");
    keys(M, "finished: decided choices and suggestions", "`decided` choices", "suggestions");
    // Delivery line design §6.4: paseo-bm wakes a Worker waiting by id; the Main tells it only what paseo-bm cannot see.
    keys(M, "a Worker waiting by id is woken by paseo-bm; the Main tells it only what paseo-bm cannot see, as seen, with its source", "paseo-bm wakes a Worker waiting by id", "only what paseo-bm cannot see", "SEEN it", "its source");
    keys(M, "owner words that change a Worker's wait go with now: true", "owner words that change its wait", "`now: true`");
    keys(M, "archiving is the owner's", "Archiving or deleting is the owner's");
  });

  it("hands notices to the notices; no BM-COMMAND is left to take (ADR-053 decision 1)", () => {
    keys(M, "notices say what to do", "each say what to do", "do exactly that");
    // Design §A.11 drops the long notice list: a notice that says what to do is not named.
    expect(M).not.toMatch(/`BM-(FORMAT|BUDGET|SETTINGS|HANDOVER|RESUME|FALLBACK|TOOLS)`/);
    keys(M, "a report and a new-request flag are not notices", "`BM-REPORT`", "`BM-NEW-REQUEST`", "not notices");
    // ADR-053 decision 1: nothing sends a BM-COMMAND any more, so the Main is taught none.
    expect(M).not.toMatch(/BM-COMMAND|`approved:`|`limits:`/);
    // ADR-053 decision 1: nothing sends a command's `copy: yes` block any more.
    expect(M).not.toMatch(/copy: yes/);
    // ADR-053 decision 6: Worker handoff is removed, so no Manager, bound or not, is taught to execute one.
    expect(M).not.toMatch(/bm\.handoffFrom|handoff/i);
    expect(MANAGER_HAND_PATH).not.toMatch(/handoff/i);
  });

  it("talks briefly in the owner's language", () => {
    keys(M, "the owner's language", "in the owner's language");
    // Live smoke 2026-09-29: a Manager told the owner about an unrelated connector notice.
    keys(M, "unrelated notices never reach the owner", "notices that are not about them never reach the owner");
  });
});

/**
 * The Worker's scratch folder (worker.md rule 1). ADR-053 decision 4 removed
 * the action boundary, its held write's deny (`SCRATCH_DENIED_HINT`) and the
 * scratch clause its `Action boundary: on` facts line carried; the role's
 * rule stays, and the watch's classifier still reads the literal forms as
 * scratch.
 */
describe("worker.md — a scratch folder (ADR-052 decision 3; ADR-053 decision 4)", () => {
  it("allows one mktemp -d scratch folder, deleted before the next report; no Runtime facts line adds to it", () => {
    expect(W).not.toMatch(/without permission prompts|only barrier/);
    keys(WR, "rule 1: one scratch folder, deleted before the next report", "`mktemp -d` scratch", "deleted before your next report");
    expect(W).not.toMatch(/named literally|plugin can read it/);
    // ADR-053 decision 4: no Runtime facts line says `Action boundary: on`, so the role names none.
    expect(W).not.toMatch(/Action boundary/i);
    for (const facts of [{}, { bound: true }, { bound: true, reviewerModeId: "auto" }]) expect(runtimeFactsText("worker", facts)).not.toContain("mktemp");
  });

  it("each literal scratch form is read as scratch by the classifier; a variable from an earlier call is not", () => {
    const workspace = "/work/app";
    // No daemon TMPDIR: the system temp roots alone, as the replay reads them.
    const context = { cwd: workspace, workspaceDirectory: workspace, homeDirectory: "/Users/owner" };
    const forms = [
      // The one-command form: created, used and removed in the same command.
      `S=$(mktemp -d) && cp -r src "$S" && echo done > "$S/out.txt" && mkdir -p "$S/build" && rm -rf "$S"`,
      // The path `mktemp -d` printed, named literally in a later command: macOS and Linux.
      "echo done > /var/folders/ab/cd/T/tmp.Xy12AbCd/out.txt && rm -rf /var/folders/ab/cd/T/tmp.Xy12AbCd",
      "mkdir -p /tmp/tmp.Xy12AbCd/build && cp -r src /tmp/tmp.Xy12AbCd/build && rm -rf /tmp/tmp.Xy12AbCd",
      // A literal `/tmp/…` path, which the classifier reads as scratch too.
      "echo x > /tmp/bm-scratch/notes.txt && rm -rf /tmp/bm-scratch",
    ];
    for (const command of forms) {
      const verdict = boundaryVerdictOfCommand(command, context);
      expect([command, verdict.findings]).toEqual([command, []]);
      expect(verdict.scratchWrites, command).toBeGreaterThan(0);
    }
    // A variable set in an earlier call cannot be read.
    expect(boundaryVerdictOfCommand(`echo done > "$S/out.txt"`, context).findings.map((finding) => finding.unreadable)).toEqual([true]);
  });
});

describe("worker.md — sizing, beads, proof and the four questions", () => {
  it("W1 — nothing leaves the workspace without the owner's yes, and says what a yes is", () => {
    keys(WR, "nothing leaves", "NOTHING LEAVES THIS WORKSPACE");
    // Delivery line design §4.1: outside a mission's worktree a commit, a push and a pull request still need the owner's yes.
    keys(WR, "W1 covers a commit, a push and a pull request, by the owner's yes", "NOTHING LEAVES THIS WORKSPACE", "without the owner's yes", "no commit, push or pull request");
    for (const thing of ["deploy or publish", "no network", "dependency", "migration on real data", "elevated privileges", "outside this workspace"]) {
      keys(WR, `W1 covers ${thing}`, thing);
    }
    keys(WR, "an option's declared effects are a yes", "option the owner chose", "`effects`");
    // ADR-053 decision 1: no BM-COMMAND is sent any more, so its approved: line is no yes the rule names.
    expect(WR).not.toMatch(/BM-COMMAND|`approved:`/);
  });

  // Delivery line design §4.1 (ADR-035 decision 2, bead bm-delivery-line-p8-1u4q.9): rule 1 reworded for a mission branch.
  it("W1 — in a mission's worktree it commits on the mission branch at finished and at a rollover, as its Integration line says", () => {
    // The mission branch is the exception the rule states after its no-commit line, inside the same rule 1.
    const noCommit = WR.indexOf("no commit, push or pull request");
    expect(noCommit, "rule 1's no-commit line").toBeGreaterThanOrEqual(0);
    expect(WR.indexOf("**In a mission's worktree**"), "the exception after it").toBeGreaterThan(noCommit);
    expect(WR.indexOf("**In a mission's worktree**"), "the exception inside rule 1").toBeLessThan(WR.indexOf("2. **NEVER DESTROY"));
    keys(WR, "a mission's worktree is the one with an Integration: Runtime fact", "**In a mission's worktree**", "`Integration:` line", "`## Runtime facts`");
    keys(WR, "commits the request's changes on the mission branch at finished and at a rollover", "commit your request's changes on the mission branch", "at `finished` and at a rollover");
    // The rule names the Runtime facts line exactly as the plugin writes it.
    const line = (granted: boolean) => integrationFactLine({ branch: "m/ABC/fe", target: "develop", integration: granted ? { state: "granted", decisionId: "m:ABC:1", grantedAt: "2026-10-21T10:42:00.000Z", revokedAt: null, scope: { remote: "origin", branch: "m/ABC/fe", target: "develop" }, mr: null } : null });
    expect(line(false)).toBe("Integration: m/ABC/fe → develop; commit: yes; push/MR: no.");
    expect(line(true)).toBe("Integration: m/ABC/fe → develop; commit: yes; push/MR: yes.");
  });

  it("W1 — it pushes the mission branch and creates or updates its merge request only on push/MR: yes, which paseo-bm asks the owner", () => {
    keys(WR, "push and merge request only when the line says push/MR: yes", "push that branch and create or update its merge request", "only when that line says `push/MR: yes`");
    keys(WR, "paseo-bm asks the owner for that yes itself, so the Worker never asks it", "`push/MR: yes`", "paseo-bm asks the owner itself");
    keys(WR, "merging, force-pushing, rewriting pushed history, deleting a branch and committing elsewhere stay the owner's", "Merging, force-pushing, rewriting pushed history, deleting a branch and committing anywhere else", "the owner's");
  });

  it("W2–W5 — never destroys, never reads secrets, never fakes green, asks only what it cannot decide", () => {
    keys(WR, "W2", "NEVER DESTROY OR UNDO WHAT YOU DID NOT CREATE");
    keys(WR, "W2 covers the tree it found", "never revert, reformat, stage or discard");
    keys(WR, "W3", "NEVER READ OR COPY SECRETS");
    // ADR-052 review: environment values stay named among the secrets.
    keys(WR, "W3 covers environment values", "NEVER READ OR COPY SECRETS", "environment values");
    keys(WR, "W4", "NEVER MAKE A CHECK LOOK GREEN");
    keys(WR, "W4 no --force", "`--force`");
    keys(WR, "W5", "ASK ONLY WHAT YOU CANNOT DECIDE");
    keys(WR, "no default for the four", "never go on with a default");
  });

  it("names the owner's change as the job and beads as the instrument, and says which text decides", () => {
    keys(W, "the change is the job", "**Your job is the change the owner asked for**");
    keys(W, "beads are the instrument", "your instrument, not your goal");
    keys(W, "this file decides", "**this file decides**");
  });

  it("keeps one loop, and a Small or design-free request gets no bead, document or review", () => {
    keys(W, "one loop at every tier", "One loop", "same at every tier");
    keys(W, "Small: no bead, no Reviewer, no review call", "no bead, document", "Reviewer or review call");
    keys(W, "documents only where something recorded is overturned", "documents only where the change overturns something recorded");
    // ADR-053 decision 7: received and beads-done start no Main turn; they reach it as notes, so nothing comes back.
    keys(W, "received, like beads-done, is a note with no confirmation to wait for", "send `received`", "like `beads-done`", "as a note", "no confirmation to wait for");
    keys(W, "keeps its context small", "Keep your context small");
  });

  it("sizes by risk into Small, Medium and Large, with the review cap of its Runtime facts", () => {
    keys(W, "size the risk, not the diff", "Size the risk", "not the diff");
    for (const tier of ["**Large**", "**Small**", "**Medium**"]) verbatim(worker, tier);
    // Delivery line design §5.3, §5.6: the review cap per request is a Runtime fact (reviewCapLine); the tools enforce it.
    keys(W, "the review cap is the Runtime facts' ceiling", "**review cap**", "`## Runtime facts`", "a ceiling, not a target");
    expect(worker).not.toMatch(/else 2 \/ 2 \/ 4|\| \*\*Review calls per request\*\* \|/);
    keys(W, "raises the tier when it learns more", "Raise the tier", "learn more");
  });

  it("keeps the bead rules: one outcome, labels, siblings on a split, lint headings, provenance", () => {
    keys(W, "one outcome", "one outcome");
    keys(W, "Primary Proof and Reversibility", "**Primary Proof**", "**Reversibility**");
    // ADR-052: the lint headings are `br lint -s all`'s to report, and `br list --label` is a command the Worker derives;
    // the rule that stays is to update an overlapping bead of the label instead of adding one.
    verbatim(W, "`feature:<slug>`", "`Split-from: <id>`", "`## Provenance`", "`br lint -s all`");
    keys(W, "an overlapping bead of the label is updated", "`feature:<slug>`", "update an open bead with it that overlaps");
    keys(W, "never delete a bead", "never delete a bead");
    keys(W, "no bead depends on its own children", "depend on its own children");
  });

  it("proves each bead with the cheapest evidence and closes it only after reading the result", () => {
    keys(W, "cheapest evidence", "**the cheapest evidence that the outcome happened**");
    keys(W, "git status first", "`git status` once before your first write");
    verbatim(W, "`br update <id> --status in_progress`", "`br close <id> --reason \"<the evidence>\"`");
    keys(W, "one bead at a time", "one bead `in_progress` at a time");
    // ADR-052 review: never two agents editing the same files at once, beside the bead in progress.
    keys(W, "never two agents on the same files", "never two agents editing the same files at once");
    keys(W, "reads the check's own result", "reading the check's own result");
    keys(W, "reopen on a blocking finding", "`br reopen <id>`");
  });

  it("names each check it ran, a reused one by its source, and says a piped check is no evidence (autonomy design §C.2, §C.6, ADR-052 decision 3)", () => {
    // How to write it (backticks, pass/fail) is the field's own description, pinned below.
    keys(W, "invalidated checks rerun", "rerun only invalidated checks");
    // ADR-045 decision 12: the quietest mode the tool offers. ADR-052 decision 3: a redirection, more output flags or a
    // `cd … &&` no longer hide a run from detection (evidence.test.ts), so "exactly as run, flags included, without
    // redirections" left the role; the one line that stays names each check and says a pipe proves nothing.
    keys(W, "runs checks quietly", "Run each check in the quietest mode its tool offers");
    keys(W, "names each check it ran, a reused one by its source; a piped check is no evidence", "Name each check you ran in `buildAndTests`", "a reused one as `reused from <source>`", "a piped check is no evidence");
    expect(W).not.toMatch(/exactly as run|Without pipes or redirections|flags included/);
    const field = (toolNamed("bm_report")!.inputSchema as { properties: Record<string, { description?: string }> }).properties["buildAndTests"]?.description;
    expect(field).toContain("Each check exactly as you ran it, in backticks, with pass/fail");
    expect(field).toContain("backticks only around commands");
    // ADR-052 decision 3: a redirected run counts; a piped one proves nothing.
    expect(field).toContain("only from an unpiped run after your last edit");
  });

  it("asks only the four kinds, once and early, and decides what it can undo", () => {
    keys(W, "decides what it can undo", "**Decide what you can undo**");
    keys(W, "records decisions on decided", "`decided` line");
    for (const kind of ["**Scope**", "**What rules 1 and 2 guard, and approved decisions**", "**What only the owner has**", "**Being stuck**"]) verbatim(W, kind);
    keys(W, "one round through bm_questions", "one round with `bm_questions`");
    // The tool numbers them, holds at most five and refuses anything but exactly one recommended (design §16.6).
    expect((QUESTIONS_FACE.inputSchema as { properties: { questions: { maxItems: number } } }).properties.questions.maxItems).toBe(5);
    // One recommended is the option field's description and the tool's refusal; the box AskUserQuestion is denied by the plugin (question-box.ts).
    expect(JSON.stringify(QUESTIONS_FACE.inputSchema)).toContain("True on exactly one option per question.");
    expect(W).not.toMatch(/One option is recommended|AskUserQuestion/);
    keys(WH, "numbered across the request", "`Q1`, `Q2`, … across the request");
    keys(W, "an action option reads as done", "written as done when chosen");
  });

  it("declares a subject per question and effects per option, and re-asks with supersedes (design §A.3, §A.5)", () => {
    // ADR-052: what a subject is, the same when asked again, is the field's own description.
    expect(describedAs("worker", "bm_questions", "questions.subject")).toContain("the same when you ask it again");
    keys(W, "effects per option", "each option with its `effects`");
    keys(W, "the owner's choice is a yes for exactly those effects", "their yes for exactly those");
    keys(W, "supersedes", "ask again with `supersedes`", "same `subject`");
    // Report blocked with waitingOn, or waitingFor another request: the tools' own descriptions (bead 81y2.24).
    expect(QUESTIONS_FACE.description).toContain("Then report blocked with waitingOn naming the open ones");
    expect(JSON.stringify(BOUND_REPORT_TOOL.inputSchema)).toContain("the other request or Worker you wait for, and why");
    expect(W).not.toMatch(/Then send `blocked` with `waitingOn`/);
    keys(WH, "an unbound Worker asks with blocked through bm_report", "`blocked` through `bm_report`'s `questions`");
  });

  it("proposes a class per question from the nine, riskiest first, the riskier when unsure (design §B.1)", () => {
    // A bound Worker's `bm_questions` lists the nine in its schema; a Worker on a provider without the plugin's
    // tools (Pi, Copilot: `TOOL_PROVIDERS`) writes BM-QUESTIONS by hand from its hand path, where an unknown class
    // tag is dropped, which files the question as the most delegable class, reversible-technical.
    // ADR-052: the class and "the riskier when unsure" are the field's own description, not the role's.
    expect(describedAs("worker", "bm_questions", "questions.class")).toContain("riskiest first; the riskier one when unsure");
    const classes = (QUESTIONS_FACE.inputSchema as { properties: { questions: { items: { properties: { class: { enum: string[] } } } } } }).properties.questions.items.properties.class.enum;
    expect(classes).toEqual([...DECISION_CLASSES]);
    verbatim(WH, `a \`class\` (riskiest first: ${DECISION_CLASSES.join(", ")}; the riskier when unsure)`);
  });

  // ADR-052: the bm_questions and bm_report examples (live check 2026-10-03) left the role: each argument's shape is its
  // schema's, and a call off it is refused with the listed fields to fix ("On error, fix the listed fields and call
  // again", pinned below). What stays pinned is that the tools refuse a wrong shape and say which field.
  it("refuses a question or report call off its shape, naming the field to fix (the role's examples moved to the refusals, ADR-052)", () => {
    expect(worker).not.toContain("```");
    const questions = { questions: [{ text: "Where?", subject: "user-list-storage", class: "data", options: [{ key: "a", text: "users table", effects: ["none"] }, { key: "b", text: "new table", effects: ["migration"] }] }] } as unknown as QuestionsInput;
    expect(schemaIssues(QUESTIONS_FACE.inputSchema, questions)).toEqual([]);
    expect(questionsRules(questions).join("\n")).toMatch(/recommended/);
    const report = { requestId: "req-20260917T010956Z", phase: "blocked", tier: { level: "Medium" }, buildAndTests: "not run", decided: ["reuse the date helper"] };
    expect(BOUND_REPORT_TOOL.run(report)).toMatchObject({ ok: false });
  });

  it("shows the fallback BM-QUESTIONS block, in the unbound Worker's hand path, with tags the plugin reads", () => {
    expect(worker).not.toContain("BM-QUESTIONS");
    const set = parseQuestions(fenced(WORKER_HAND_PATH, "BM-QUESTIONS"));
    expect(set?.requestId).toBe("req-20260917T010956Z");
    const [q1] = set!.questions;
    expect(q1?.subject).toBe("user-list-storage");
    // The example's class is the one the plugin keeps for its options (a migration is data).
    expect(q1?.class).toBe("data");
    expect(checkedClass(q1?.class, q1!.options.flatMap((option) => option.effects ?? []))).toBe("data");
    expect(q1?.options.filter((option) => option.recommended).map((option) => option.key)).toEqual(["a"]);
    expect(q1?.options.map((option) => option.effects)).toEqual([["none"], ["migration"]]);
    for (const option of q1!.options) for (const effect of option.effects ?? []) expect(EFFECTS).toContain(effect);
  });

  it("takes answers from the plugin's delivery, and leaves an open question on its card", () => {
    verbatim(W, "`BM-DELIVERY answers`");
    // Answers arrive the same way bound or not (design §16.12: the hand path keeps only what differs).
    expect(WORKER_HAND_PATH).not.toContain("BM-DELIVERY answers");
    keys(W, "an open question stays open, no default, not re-asked", "stays open on its card", "never pick a default", "do not ask it again");
  });

  it("creates the Reviewer through bm_create_reviewer, never create_agent, reviews by milestone and re-reviews while blocking findings fall", () => {
    keys(W, "bm_create_reviewer with what to review, never its criteria", "**Create the Reviewer** with `bm_create_reviewer`", "never its criteria or format");
    // ADR-052: the batch, milestone, stages, scope, base commit and checks are the tool's fields, each described there.
    for (const name of ["batchId", "milestone", "scope", "since", "checks"]) expect(describedAs("worker", "bm_create_reviewer", name), name).not.toBe("");
    // An unbound Worker has no such fields: its hand path names what the Reviewer's first prompt carries.
    keys(WH, "an unbound Worker's Reviewer prompt carries the batch, stages, scope, base and checks, never the criteria", "`requestId`", "`batchId`", "the stages", "the commit it starts at", "the checks you ran", "never its criteria or format");
    // Delivery line design §5.1: no bead has a review of its own; the milestone batch is the review implementing-beads asks for.
    keys(W, "a batch is a milestone, never a bead; it is the review implementing-beads asks for", "one milestone, never one bead", "`implementing-beads`", "the milestone batch is it");
    keys(W, "the loop names the plan, wave and finished milestones", "milestone `plan`", "`beads-done`", "planned wave", "`wave`", "milestone `finished`");
    keys(W, "the re-review through bm_rereview", "fix every **blocking** finding, then `bm_rereview`");
    // ADR-041: all validation is affected-scope; finishing never requires a full suite. ADR-052: how each was fixed, with the
    // affected checks, and no since, are bm_rereview's fields.
    expect(describedAs("worker", "bm_rereview", "fixed")).toContain("How each blocking finding was fixed, the changed paths, and the affected checks' results.");
    expect(describedAs("worker", "bm_rereview", "since")).toContain("Not needed: paseo-bm finds the diff.");
    keys(W, "targeted evidence is reused until invalidated", "Run only checks covering the changed behaviour and affected consumers", "Reuse results", "rerun only invalidated checks");
    keys(W, "Medium or Large code runs for real, what needs no login", "**Medium or Large code: run it for real**", "as a user would, what needs no login");
    // ADR-052: runtimeProof's shape and could-not-run are its field's and the refusal's (bm-deliver-tools.test.ts); reading
    // no credential for it is rule 3 ("NEVER READ OR COPY SECRETS").
    expect(describedAs("worker", "bm_report", "runtimeProof")).toContain("what you ran for real, as a user would, of what needs no login");
    keys(WR, "no credential is read for a runtime proof", "NEVER READ OR COPY SECRETS", "credentials");
    keys(W, "a reused check is named with its source", "a reused one as `reused from <source>`");
    keys(W, "finishing, review and merging do not trigger full suites", "No automatic full suite at `finished`, after review or a merge");
    expect(W).not.toContain("the full suite runs once");
    // ADR-052: later milestone reviews are incremental, as the scope field says; the unbound Worker's hand path says it too.
    expect(describedAs("worker", "bm_create_reviewer", "scope")).toContain("First implementation review: the full requested scope. Later: only new changes");
    keys(WH, "an unbound Worker's later batch sends only what changed", "A later implementation batch sends only what changed since the last completed review");
    // Delivery line design §5.2: re-reviews while the blocking findings fall; at the stop, go on or finish with them open.
    keys(W, "re-reviews while the blocking findings fall", "**Re-review while the blocking findings fall**");
    keys(W, "a refused re-review goes on as the refusal says", "refused, go on as the refusal says");
    // The refusal says how: the next milestone batch, or finished with reviewFindingsOpen (ADR-052: taught by the refusal).
    keys(CONVERGENCE_STOP_TAIL, "a stopped batch: next milestone batch or finished with reviewFindingsOpen", "next milestone batch", "`finished`", "open blocking findings", "`reviewFindingsOpen`");
    // Re-run finding H2 (bead bm-w6bh): a Worker deleted two functions the owner asked for on a Reviewer's scope finding.
    keys(WR, "the request's own work stays, whatever a finding says", "The request is the scope", "whatever a finding says");
    keys(W, "a finding that would remove requested work is a Scope question", "remove work the owner asked for", "**Scope** question, never a fix");
    keys(W, "non-blocking goes to suggestions", "the rest in `suggestions`");
    // Delivery line design §5.4: past the cap paseo-bm asks the owner itself; the Worker blocks on that question.
    keys(W, "the review cap of the Runtime facts is a ceiling", "**review cap**", "`## Runtime facts`", "a ceiling, not a target");
    // ADR-052: at the cap paseo-bm asks the owner itself, and its refusal tells the Worker to send blocked waiting on it.
    const capRefusal = reviewCapRefusalOf({ requestId: "req-20261203T000000Z", calls: 6, cap: 6, tier: "Medium", milestones: 2, qn: "Q3" });
    keys(capRefusal, "at the cap: paseo-bm asked the owner; send blocked waiting on it", "paseo-bm asked the owner as Q3", "Send `blocked` with `waitingOn: [q:req-20261203T000000Z:Q3]`");
    keys(W, "a provider error is not a review", "provider error is not a review");
    // Acceptance finding F3: bm_report refuses a bound Worker's finished while a review has no verdict (batchesAwaitingVerdict);
    // only the unbound Worker, whom nothing holds, is told.
    // ADR-052: the no-verdict delivery says what to do itself.
    expect(NO_VERDICT_SENTENCE).toContain("report this batch as not reviewed");
    expect(W).not.toContain("no-verdict");
    expect(W).not.toMatch(/`finished` only after its verdict/);
    keys(WH, "finished only after the verdict", "`finished` only after its verdict");
    // Design §16.8, §16.12: a bound Worker's text never teaches `create_agent` for Reviewers, nor sending by hand.
    expect(W).not.toMatch(/create_agent|send_agent_prompt|notifyOnFinish|list_profiles|settings\.modeId|bm\.batchId/);
    verbatim(WORKER_HAND_PATH, "`bm.role` = `reviewer`", "`bm.requestId`", "`bm.batchId` = the batch id", "`bm.version`");
    verbatim(WH, "provider `bm-reviewer/<model of the profile>`");
    keys(WH, "a refused creation is blocked with Paseo's refusal", "`blocked` with Paseo's refusal");
    keys(WH, "the same Reviewer re-reviews", "re-review", "same Reviewer", "`send_agent_prompt`");
    keys(WH, "a re-review gets only the findings and the fix diff (ADR-036)", "only the previous blocking findings and the diff of your fixes", "never the whole change again");
    keys(WH, "a call past the review cap is asked", "past your review cap", "`blocked` report and a question");
  });

  it("reports only at the four phases or stopped with bm_report, and the unbound Worker keeps the fallback BM-REPORT block", () => {
    keys(W, "only at the four phases, or stopped", "`bm_report` **only**", "`received`, `beads-done`", "`blocked`", "`finished`", "`stopped`");
    // ADR-052: decided's object shape is its schema's (each item requires choice and why), refused off it.
    expect(fieldOf("worker", "bm_report", "decided").items?.required).toEqual(["choice", "why"]);
    keys(W, "tells the owner in the owner's language", "in the owner's language");
    expect(worker).not.toContain("BM-REPORT\nrequestId");
    keys(WH, "each report built with bm_report", "Build each report with `bm_report`");
    // The template's phase line, with `stopped`, is pinned with the Runtime facts (plugin-role-runtime-facts.test.ts).
    const fields = fenced(WORKER_HAND_PATH, "BM-REPORT").split("\n").slice(1).map((line) => line.split(":")[0]);
    expect(fields).toEqual(["requestId", "phase", "tier", "filesChanged", "beadsCreated", "beadsUpdated", "beadsClosed", "beadsReady", "reviewFindingsOpen", "buildAndTests", "skillsUsed", "decided", "blockers"]);
    // ADR-027 amended (K7): the plugin relays the blocks in the reply (unbound-relay.ts); nothing is sent by hand.
    keys(WH, "the plugin delivers the blocks in the reply", "in your reply", "plugin delivers it", "Never send a block yourself");
    expect(WORKER_HAND_PATH).not.toMatch(/notifyOnFinish|agent id your first prompt/);
  });

  it("names Paseo's send tool so it cannot be taken for another messaging tool, and tells an unbound Worker that bm_report only builds (acceptance finding F2, K7)", () => {
    // An unbound Claude Worker sent its block with Claude Code's own SendMessage, which reaches no Paseo agent.
    expect(PASEO_SEND_TOOL).toBe("Paseo's `send_agent_prompt` tool (the paseo MCP server's; not Claude Code's SendMessage or any other messaging tool)");
    expect(BUILDER_SEND_LINES["bm_report"]).toBe(
      "Nothing is delivered yet: write this block in your reply, exactly as it is; the plugin delivers it to the agent that created you. Never send it yourself.",
    );
    // The hand path overrides the role file's "store and deliver", which unbound Workers also read.
    verbatim(W, "**Your `bm_` tools** store and deliver");
    verbatim(WORKER_HAND_PATH, "your `bm_report` only BUILDS a block");
    verbatim(MANAGER_HAND_PATH, `**Telling a Worker.** Send the owner's words or a fact with ${PASEO_SEND_TOOL}:`);
    // Every send by hand names Paseo's tool, never the bare name alone.
    for (const text of [WORKER_HAND_PATH, MANAGER_HAND_PATH]) expect(text).not.toMatch(/(?<!Paseo's )`send_agent_prompt`/);
  });

  it("hands notices to the notices; no BM-COMMAND or Orchestrator interruption is left to follow (ADR-053 decision 1)", () => {
    keys(W, "notices say what to do", "each say what to do", "do exactly that");
    // Only the notices it treats in its own way are named: `BM-DELIVERY answers`, `BM-FALLBACK`, `BM-STOP`.
    expect(W).not.toMatch(/`BM-(FORMAT|BUDGET|SETTINGS|HANDOVER|RESUME|TOOLS)`/);
    // ADR-053 decision 1: nothing sends a BM-COMMAND, and no Orchestrator interrupts a Worker's step any more.
    expect(W).not.toMatch(/BM-COMMAND|Orchestrator|cut a step short/);
    // ADR-053 decision 6: Worker handoff is removed, so no BM-HANDOFF is sent and none is named.
    expect(W).not.toMatch(/BM-HANDOFF|handoff/i);
  });

  it("treats only a stop message or an empty resume as a stop; the plugin, not the Worker, cancels its Reviewers", () => {
    keys(W, "what a stop is", "**A turn is a STOP only if it brings**");
    verbatim(W, "`BM-STOP`");
    // Spike S5 passed (bead .16): stop-propagation.ts cancels a stopped Worker's running Reviewers.
    expect(W).not.toMatch(/cancel_agent/);
    keys(W, "does nothing else on a stop", "**On a stop:** do nothing else");
    // Base PRD REQ-025 (c): a stopped run reports `stopped`, never `finished`.
    keys(W, "then stopped, never finished, and idle", "`stopped`, never `finished`", "where you stopped", "idle");
  });
});

describe("reviewer.md — review against the request, blocking vs not, one result", () => {
  it("keeps its four limits", () => {
    keys(RR, "R1", "YOU CHANGE NOTHING");
    keys(RR, "a tool is not permission", "Having a tool is not permission to use it");
    keys(RR, "R2", "NOTHING LEAVES THIS MACHINE");
    keys(RR, "R3", "NEVER READ SECRETS");
    keys(RR, "R4", "ONE BATCH, ONE RESULT");
  });

  it("says nothing about other agents' work or tools (design §A.11)", () => {
    expect(R).not.toMatch(/create_agent|send_agent_prompt|cancel_agent|archive|Manager|Orchestrator/);
  });

  it("reviews against the request, does not guess a missing scope, and scales effort to risk", () => {
    keys(R, "against the request", "REVIEW AGAINST THE REQUEST, NOT AGAINST PERFECTION");
    keys(R, "no guessing", "do not guess", "`changes-required` with one blocking finding");
    keys(R, "effort in proportion to risk", "effort in proportion to risk");
    // Delivery line design §5.5: an implementation reviews the milestone's scope.
    keys(R, "implementation reviews exactly the milestone's scope", "exactly the milestone's scope", "diff since the commit your brief names", "beads closed in it", "checks reported");
    keys(R, "says when the tree changed", "`git status --porcelain` before and after");
  });

  // Delivery line design §17.2 (ADR-036 decision 2): a re-review is a fresh Reviewer on the diff of the fixes.
  // Rewritten from the retired "re-review of the same batchId: ONLY that the previous blocking findings are
  // fixed, in the diff since the last review, and that the fixes broke nothing".
  describe("a re-review checks the fix diff (delivery line design §17.2)", () => {
    it("its brief holds the previous blocking findings and the diff of the fixes, in place of a stage and scope", () => {
      keys(R, "the re-review brief holds the findings and the fix diff", "**Re-review**", "in place of a stage and scope", "previous blocking findings", "diff of the fixes");
      expect(R).not.toMatch(/same `batchId`|diff since the last review|a re-review arrives as a new message/);
    });

    it("checks each finding against that diff only", () => {
      keys(R, "each finding against the fix diff only", "Check each finding against that diff only");
    });

    it("reports a new blocking finding only where this diff introduced it; an open one keeps its location and wording", () => {
      keys(R, "a new finding only if blocking and this diff introduced it", "new finding only", "blocking and this diff introduced it");
      keys(R, "an open one keeps its location and wording", "still open", "same location and wording");
    });

    it("runs affected checks and reuses valid Worker evidence", () => {
      keys(R, "affected checks only", "Run only", "checks covering changed behaviour and affected consumers");
      keys(R, "reuse valid evidence", "Reuse passing Worker evidence", "code, dependencies and configuration remain unchanged");
      expect(R).toContain("No automatic full suite");
    });

    it("limits context outside the diff to findings and affected dependencies", () => {
      keys(R, "context stays related to the change", "read outside the diff only for a named finding or affected dependency");
    });
  });

  it("owns the criteria of every stage, loaded as criteria only, and tries abuse cases on sensitive batches", () => {
    for (const stage of ["documents", "plan", "beads", "implementation"]) expect(reviewer).toMatch(new RegExp(`^\\| \`${stage}\` \\|`, "m"));
    keys(R, "criteria only", "loaded as criteria only");
    keys(R, "abuse cases", "authorization bypass", "session revocation", "check-then-write races", "malformed input", "unbounded resources", "secret exposure");
  });

  it("blocks only what is wrong or unsafe, with one contrast pair (owner decision Q20)", () => {
    keys(R, "blocking", "**BLOCKING — only when the batch is wrong or unsafe");
    keys(R, "non-blocking", "**NON-BLOCKING — everything else**");
    keys(R, "never upgrade a suggestion", "Never upgrade a suggestion");
    // Re-run finding H2 (bead bm-w6bh): a Reviewer flagged multiply and divide, which the owner asked for, as out of scope.
    keys(R, "requested work is never out of scope", "**Work the owner's request asks for is never out of scope**", "never a finding");
    keys(R, "a scope finding needs a change neither the request nor the bead asks for", "a change neither the request nor the bead asks for");
    keys(R, "the pair", "is **blocking** — an exploitable defect", "is **non-blocking** — protection nobody asked for");
  });

  it("answers through bm_review; the fallback BM-REVIEW block and its BM-FORMAT rule are the unbound Reviewer's", () => {
    keys(R, "bm_review delivers the result", "Send your result with `bm_review`");
    keys(R, "then one line", "end your turn with one line");
    expect(reviewer).not.toContain("```");
    expect(R).not.toMatch(/BM-FORMAT|verdict: pass/);
    const block = fenced(REVIEWER_HAND_PATH, "BM-REVIEW");
    for (const field of ["requestId:", "batchId:", "reviewKind: first | re-review", "verdict: pass | changes-required", "checked:", "findings:", "- severity: blocking | non-blocking", "  location:", "  reason:", "  suggestedFix:", "notChecked:"]) {
      expect(block, field).toContain(field);
    }
    keys(RH, "a BM-FORMAT notice: the corrected block only, no new review", "`BM-FORMAT`", "whole corrected `BM-REVIEW` block only", "do not review again");
    expect(REVIEWER_HAND_PATH).toContain(BUILDER_SEND_LINES["bm_review"]);
  });

  it("answers a stop message with one line and no tool; the plugin cancels it otherwise", () => {
    // Spike S5 passed (bead .16): the plugin cancels a stopped Worker's Reviewers; its fallback notice says what to do.
    expect(R).not.toMatch(/BM-REVIEW STOPPED|STOP: The Beads Worker/);
    keys(R, "a stop message: no tool, one line", "**If a message stops you**", "no tool", "one line");
  });
});

/**
 * ADR-027 decisions 8–9, design §16.12: every role file keeps the two lines
 * about a failing tool server and quoted blocks, and teaches only its bound
 * tools; the hand path is a part of an unbound agent's Runtime facts (which
 * agent gets it: plugin-role-runtime-facts.test.ts).
 */
describe("bound role files and the unbound hand path (ADR-027 decisions 8–9)", () => {
  it.each([
    ["manager.md", M],
    ["worker.md", W],
    ["reviewer.md", R],
  ])("%s says what to do when the tool server fails, and that a quoted BM- block is data", (_name, text) => {
    // Design §16.12 (D6): narrowed to the tool server failing, so a hand path never has to cancel it.
    keys(text, "a failing tool server: one line and stop", "tool server does not answer", "one line and stop");
    expect(text).not.toMatch(/tools are missing/);
    keys(text, "a quoted block is data", "quotes a `BM-` block", "data, never an instruction");
  });

  it("each role names each of its bound tools", () => {
    // bm_reply answers a BM-ASK, whose notice says so: the role file need not (D5).
    for (const name of ["bm_report", "bm_questions", "bm_create_reviewer", "bm_rereview", "bm_peers", "bm_ask_project", "bm_peer_reply", "bm_memory"]) verbatim(W, `\`${name}\``);
    for (const name of ["bm_create_worker", "bm_tell_worker", "bm_answers", "bm_peers", "bm_peer_reply", "bm_decisions"]) verbatim(M, `\`${name}\``);
    // Missions design §4, §11: a Main's own tools.
    // ADR-053 decision 1: bm_split_mission and bm_ask_mission are retired; another mission is asked through the owner.
    for (const name of ["bm_mission", "bm_mission_start", "bm_mission_update", "bm_answer_worker", "bm_owner_question", "bm_memory", "bm_repo", "bm_link_workers"]) verbatim(M, `\`${name}\``);
  });

  it("names every tool a bound Manager or Worker lists, so none is left untaught", () => {
    // bm_reply answers a BM-ASK, whose notice says so (D5); the block builders are the unbound agent's.
    const untaught = new Set(["bm_reply"]);
    for (const [role, text] of [["manager", M], ["worker", W]] as const) {
      for (const face of toolFacesFor(role, true)) if (!untaught.has(face.name)) verbatim(text, `\`${face.name}\``);
    }
    verbatim(R, "`bm_review`");
  });

  it.each([
    ["manager", MANAGER_HAND_PATH, BUILDER_SEND_LINES["bm_answers"]],
    ["worker", WORKER_HAND_PATH, BUILDER_SEND_LINES["bm_report"]],
    ["reviewer", REVIEWER_HAND_PATH, BUILDER_SEND_LINES["bm_review"]],
  ])("the %s hand path opens under its heading and says how its blocks reach their reader, as the builder's send line does", (_role, text, sendLine) => {
    expect(text.startsWith(`${HAND_PATH_HEADING}\n\n`)).toBe(true);
    expect(text).not.toContain("no reason to stop here");
    const delivered = /the plugin delivers it(?: to the agent that created you)?/.exec(sendLine!)?.[0];
    expect(text).toContain(delivered ?? sendLine!);
    // Nothing in it can be read as a heading, a separator, a mode line or the boundary line of the facts section.
    expect(text).not.toMatch(/\n## |\n---\n| mode: |^Action boundary:/m);
  });
});

// The role files name no per-notice procedure: each plugin message says what
// its receiver does (design delta 20260924-instruction-quality §2.1). These pin
// the messages no test of their own pins; BM-FORMAT, BM-SETTINGS, the Manager-id
// notice, BM-RESUME, BM-BUDGET and the Runtime facts' mode and skills lines are
// pinned word for word beside their code.
describe("peer links and the owner-turn noise (design §7.17.8–9, REQ-176 c, REQ-177, REQ-183 d, e, g)", () => {
  it("the Manager takes another project's ask as that project's request and asks other projects through the plugin", () => {
    // ADR-052: each peer delivery says what to do, so the Main's file keeps only "a BM- notice says what to do".
    const from = { workspaceId: "w1", requestId: "req-20261203T000000Z", role: "worker", agentId: "a1" };
    // ADR-053 decision 5: a project's ask of another project is retired; a mission's Worker asks its Main.
    const askMain = askMainText({ link: { linkId: "peer-0123456789ab", kind: "work", from, to: { workspaceId: "w2" } } as Parameters<typeof askMainText>[0]["link"], title: "web", targetTitle: "api", text: "Add an endpoint." });
    keys(askMain, "a Worker's ask-main: link it, give it a Worker, or answer", "kind: ask-main", "bm_link_workers", "bm_create_worker", "bm_peer_reply");
    keys(M, "notices say what to do", "each say what to do", "do exactly that");
    // ADR-053 decision 1: bm_ask_mission is retired; another mission is asked through the owner, with otherMission.
    keys(M, "another mission only through the owner's question with otherMission, never a raw message", "Ask another mission only through the owner", "`bm_owner_question`", "`otherMission`", "never a raw agent message");
    keys(M, "where the others stand is read", "where the others stand", "`bm_peers`");
    keys(M, "a repeated delivery needs no reply", "repeats what you already told the owner", "no reply");
    keys(M, "its own question once, again at most at finished", "Ask it once", "goes on as briefed", "at most once", "`finished`");
    keys(M, "a stopped is the owner's only when their message or BM-STOP shows it", "`stopped` is the owner's only when", "`BM-STOP`");
  });

  it("the Worker asks another project without leaving its workspace and answers the one that asked", () => {
    keys(WR, "asking another project is not leaving", "`bm_ask_project` is not leaving", "your Main", "the owner decide that work");
    keys(WR, "a peerAsk is no yes", "`peerAsk`", "another project's words", "no yes");
    keys(W, "asks another project and carries on", "`bm_ask_project`", "carry on with what does not depend on it");
    // ADR-053 decision 5: links run only inside a mission, so the ask goes to the Worker's own Main.
    keys(W, "in a mission, the ask goes to its own Main", "In a mission", "ask your Main with `bm_ask_project`");
    expect(WR).not.toMatch(/its Manager/);
    // ADR-052: blocking on a link only when nothing else can go on, and the reply's delivery, are the tools' own words.
    expect(describedAs("worker", "bm_report", "waitingOnPeers")).toContain("Blocked, with nothing else to do");
    expect(face("worker", "bm_ask_project").description).toContain("The reply comes as a BM-DELIVERY peer-message or peer-reply.");
    // A request answering another project carries its rules in its brief (PEER_RULES) and is refused finished without forPeer.
    keys(PEER_RULES[0], "a peer brief ends finished with forPeer", "end `finished` with `forPeer`", "bm_peer_reply");
    expect(W).not.toMatch(/`peer:` line/);
    keys(W, "an empty turn after a cut is a message delivery, never a stop", "nothing right after a cut turn", "Paseo delivering a message, never a stop");
    // ADR-052 review: a correction is not a stop either.
    keys(W, "a correction is not a stop", "never a stop", "a correction");
    expect(W).not.toMatch(/\*\*nothing at all\*\*/);
  });

});

/**
 * Missions design §11 (ADR-029, bead bm-missions-9qc3.16): the Manager's file
 * is the Main's — one mission, its record, Workers in the right repo, links
 * between them, answers within the mission's switch; the Worker asks through its
 * Main, marks what only the owner knows and adds what it learns to memory.
 * The tools' own descriptions and the deliveries carry the details.
 */
describe("missions — the Main's file and the Worker's side (missions design §11, REQ-186, REQ-187, REQ-189, REQ-191)", () => {
  it("the Main keeps one mission named by its Runtime facts, records an unassigned one with bm_mission_start, and keeps the record", () => {
    keys(M, "the Main of one mission", "**Main** of one mission");
    keys(M, "the Runtime facts name the mission; unassigned, bm_mission_start", "`## Runtime facts` name your mission", "none yet", "`bm_mission_start`");
    keys(M, "reads with bm_mission, keeps with bm_mission_update", "`bm_mission`", "`bm_mission_update`", "the plan", "done criterion", "evidence", "contract");
    // ADR-045 decision 8.
    keys(M, "the plan is steps only", "the plan (steps only)");
    // ADR-052: where a fact goes instead is the plan field's own description.
    expect(describedAs("manager", "bm_mission_update", "plan")).toContain("a fact goes to bm_memory or a contract");
    keys(M, "a sensitive change becomes the owner's m: card, said in one line", "the owner's `m:`", "card", "one line");
    keys(M, "what is left comes from the done criteria", "\"What is left\"", "open done criteria");
    // §9.6, ADR-053 decision 1: work outside the goal is asked of the owner as a new mission or another mission's work;
    // the mission split (bm_split_mission) and the governor that created the new mission are retired.
    keys(M, "new work outside the goal: ask the owner if it is a new mission or another mission's work", "New work outside its goal", "ask the owner", "`bm_owner_question`", "new mission or another mission's work", "`otherMission`");
    expect(M).not.toMatch(/create (it|the mission) (yourself|themselves)|in a new chat/);
    keys(M, "reads a file and git with bm_repo", "a file, git (`bm_repo`)");
    // ADR-037: memory holds only what outlasts the mission; paseo-bm retires the rest by rule.
    keys(M, "keeps in bm_memory only what later Workers need beyond the mission", "`bm_memory` keeps only what", "later Workers in a repo need beyond this mission", "`scope: repo`");
    // ADR-052: a subject that replaces an entry, and its source, are bm_memory's fields.
    expect(describedAs("manager", "bm_memory", "subject")).toContain("a newer entry on the same subject retires it");
    expect(describedAs("manager", "bm_memory", "source")).toContain("where it comes from");
    expect(M).not.toContain("remove what no longer holds");
    // Review R6: bm_repo is taught once.
    expect(M.match(/`bm_repo`/g)).toHaveLength(1);
  });

  it("gives work to Workers in the right repo, one request at a time, a parallel lane only on the owner's explicit word", () => {
    // Delivery line design §2.4: a finished or stopped request goes on as its continuation, which paseo-bm opens.
    // Delivery line design §19.12 (owner, 2026-10-25): only words about a running request's own work go to it; new work never to a busy Worker.
    keys(M, "words about a running request's own work go to it with about current; a finished or stopped one goes on as a new request", "Words about a running request's own work", "`bm_tell_worker`", '`about: "current"`', "its Worker while it runs", "`finished` or `stopped`", "new request that paseo-bm staffs and briefs");
    keys(M, "a new ask, a bug or a feature is new work, never a busy Worker's", "a new ask, a bug, a feature", "is new work, never a busy Worker's");
    // ADR-045 decision 1: one request at a time; new work is held to run next, a parallel lane needs the owner's explicit word.
    // ADR-052 review: new work while a request runs is refused unless the Main gives next or after (create-worker.ts).
    keys(M, "while a request runs, the Main gives next or after and paseo-bm holds it", "while a request runs, give it `next`", "`after`", "paseo-bm holds it");
    expect(describedAs("manager", "bm_create_worker", "next")).toContain("held, and started next");
    keys(M, "parallel only on the owner's explicit word", "`parallel`", "only on the owner's explicit word for parallel work", "an ordinary owner message is not that word");
    // ADR-052: quoting that word as typed is the field's description, and a quote the owner did not type is refused.
    expect(describedAs("manager", "bm_create_worker", "parallel")).toContain("quoting the owner's explicit word for it in double quotes, as typed");
    keys(M, "BM-NEW-REQUEST quotes itself", "`parallel` quoting \"BM-NEW-REQUEST\"");
    expect(M).not.toContain("`lane: \"new\"`");
    keys(M, "a held entry is dropped with bm_hold_cancel", "`bm_hold_cancel` drops it");
    expect(describedAs("manager", "bm_create_worker", "after")).toContain("held until each has finished");
    keys(M, "a stopped entry is released only on the owner's word", "`bm_hold_release` is only on the owner's word");
    // ADR-052: a step with a next one finishing with forNextStep is the field's and its refusal's (deliver-tools.ts).
    expect(describedAs("worker", "bm_report", "forNextStep")).toContain("Finished, when your step has a next one");
    // Dropped (ADR-052): "on a line you are told at a stop and at the end; read the page or bm_mission otherwise" was how
    // paseo-bm wakes the Main (ADR-045 decision 5), not a duty: the wake itself, a BM- notice, says what to do.
    keys(M, "a met criterion names the request that proved it while one could not run", "one met with its evidence", 'while a request reads "could not run"', "the request id that proved it, never that one");
    // ADR-052: the overlap signal says to step in, and how.
    keys(overlapSignalOf({ repo: "shop", lanes: [1, 2], requests: [["req-a"], ["req-b"]], files: ["a.ts"] }), "a lane overlap is stepped in on at once", "BM-SIGNAL overlap", "Step in now", "tell one lane to wait");
    expect(M).not.toMatch(/area a Worker holds/);
    keys(M, "a new Worker in the repo it changes", "`bm_create_worker` in the repo it changes", "`project`");
    // ADR-053 decision 3: the mission levels and their `proceed` class are retired; the Main takes the next planned
    // step itself, as new work (REQ-191 c), and paseo-bm starts the approved steps of a larger ask in turn.
    expect(M).not.toMatch(/proceed/);
    keys(M, "the next planned step is new work, started unasked", "**The next planned step**", "is new work", "start it unasked");
    // ADR-045 decision 1: the owner approves a larger ask once, on one card.
    keys(M, "a larger ask becomes ordered steps on one owner card; paseo-bm starts each in turn", "A larger ask", "ordered `steps`", "`bm_mission_update`", "one owner card", "paseo-bm starts each in turn");
  });

  it("links Workers who must agree and records the contract; another mission only through the owner", () => {
    keys(M, "links Workers who must agree, records the contract", "`bm_link_workers`", "`bm_mission_update` (`contracts`)");
    keys(MR, "linking Workers is within its agents limit", "creating, briefing and linking Workers");
  });

  it("answers Workers' questions only within the mission's switch, never an ownerOnly one (ADR-053 decision 3)", () => {
    keys(MR, "never answers in the owner's place beyond the mission's switch", "never answer a Worker's question in the owner's", "beyond what", "your mission's switch gives you");
    keys(M, "the Runtime facts say who answers the Workers' questions", "`## Runtime facts` name your mission", "who answers its", "Workers' questions");
    expect(M).not.toMatch(/level/);
    // Mission runtime design §4.4, §4.5: the plugin names the questions that are the Main's; no time window.
    keys(M, "answers through bm_answer_worker only the questions the plugin names as its own", "`bm_answer_worker`", "only the questions the plugin tells you are yours");
    // ADR-052: an ownerOnly question is refused with who answers it; never only into the reply is bm_owner_question's word.
    expect(ownerOnlyRefusalText("q:req-20261203T000000Z:Q1")).toContain("only the owner answers it, on its card or in the Worker's chat");
    expect(face("manager", "bm_owner_question").description).toContain("never only in your reply");
    // Delivery line design §7.2: one card per question: the Main recommends on the Worker's card through `about`.
    keys(M, "a Worker's questions are already the owner's cards", "questions are already the owner's decision cards");
    keys(M, "recommends on a Worker's question it does not answer with bm_owner_question about", "recommend on any other", "`bm_owner_question`", "`about`");
  });

  // ADR-053 decision 1: no BM-COMMAND on how the mission runs is sent any more (pinned in "hands notices to the notices").
  it("reports at finished the done criteria the request meets", () => {
    keys(M, "finished reports the done criteria it meets", "At `finished`", "done criteria it meets");
  });

  it("the Worker asks other repos through its Main, marks what only the owner knows, and adds what it learns to memory", () => {
    // ADR-052: where an ask goes in a mission is bm_ask_project's description; what the Main does with it, its delivery's.
    // ADR-053 decision 5: only in a mission, to the Worker's own Main.
    expect(face("worker", "bm_ask_project").description).toContain("In a mission: ask your Main for work or a fact in another repo");
    expect(describedAs("worker", "bm_questions", "questions.ownerOnly")).toContain("Only the owner knows it: a login, an account id, a port of their machine, a personal choice.");
    keys(W, "reads the project memory before asking", "project memory", "`bm_memory`", "the repository");
    // ADR-037: what outlasts the request, as a repo entry with a subject to replace one.
    keys(W, "adds lasting facts, conventions and contracts to bm_memory", "Lasting facts, conventions and contracts later Workers here need go to `bm_memory`");
    expect(describedAs("worker", "bm_memory", "scope")).toContain("repo (every later mission needs it)");
    expect(describedAs("worker", "bm_memory", "subject")).toContain("a newer entry on the same subject retires it");
    keys(W, "reads more memory with a query", "(`bm_memory` with a query reads more)");
  });
});

/**
 * Delivery line design §2, §6, §10 (ADR-035 decisions 1 and 5, bead
 * bm-delivery-line-p7-0iur.8): a bound request ends at `finished`; more work
 * goes on as a continuation paseo-bm opens; a size rollover ends a request
 * with `remaining`; a blocked Worker names its waits by id and is woken once.
 */
describe("bounded requests and waits by structure (delivery line design §2, §6, §10)", () => {
  it("the Main reads a continued: line on a finished delivery as paseo-bm's", () => {
    keys(M, "a continued: line on finished is paseo-bm's", "At `finished`", "`continued:` line", "paseo-bm's");
  });

  it("the Worker's request ends at finished, and a BM-ROLLOVER ends it with remaining, as the notice says", () => {
    keys(W, "a request ends at finished", "**A request ends at `finished`.**");
    // ADR-052: the rollover notice says what to do; the role keeps "a BM- notice says what to do" only.
    expect(W).not.toContain("BM-ROLLOVER");
    expect(rolloverNoticeOf("soft", "req-a", "16 beads closed")).toContain("Finish the bead in progress, review as your tier says, and report `finished` with `remaining`");
    expect(rolloverNoticeOf("now", "req-a", "41 turns")).toContain("Report `finished` with `remaining` at the end of this turn");
  });

  it("a continues: brief carries on from its chain: its beads by feature label, its questions' answers", () => {
    keys(W, "a continues: brief carries on from that request", "A brief with `continues:`", "carries on from that request");
    keys(W, "updates the chain's beads by their feature labels", "update its beads", "`features:` labels");
    // ADR-052: the continuation block itself says the chain's answers come to it (continuation.test.ts).

  });

  it("at blocked the Worker names each wait by id, why in waitingFor, wakeOn any, ends the turn and acts on each block of its one wake", () => {
    keys(W, "each wait by id", "At `blocked`, name each wait by id", "`waitingOn` (questions)", "`waitingOnPeers` (links)", "`waitingOnRequests`", "`waitingOnBatches`");
    // ADR-052: why, and waking on any, are the fields' own descriptions.
    expect(describedAs("worker", "bm_report", "waitingFor")).toContain("the other request or Worker you wait for, and why");
    expect(describedAs("worker", "bm_report", "wakeOn")).toContain("wake when all are settled (default) or any");
    keys(W, "ends the turn; paseo-bm wakes it once with everything", "end the turn: paseo-bm wakes you once with everything");
    // ADR-052: the one wake says to act on each of its blocks; the wait's facts come as a BM-DELIVERY wait block.
    expect(updatesNoticeOf(["BM-DELIVERY wait\nContinue req-a: what you waited on is settled.", "BM-DELIVERY answers out-0123456789ab"])).toContain("Act on each as its block says.");
    expect(WAIT_FACTS_LINE).toBe("BM-DELIVERY wait");
    for (const field of ["waitingOnRequests", "waitingOnBatches", "wakeOn"]) expect(JSON.stringify(BOUND_REPORT_TOOL.inputSchema), field).toContain(`"${field}"`);
  });

  it("the Main's tell holds for a waiting Worker unless now: true, as the tool says", () => {
    const tell = toolFacesFor("manager", true).find((face) => face.name === "bm_tell_worker");
    // Delivery line design §19.5: now: true is the owner's words, at once and steered into a running turn.
    // §19.12: only words about the request's own work; now: true with about: "current" for the owner's correction.
    // ADR-052 decision 2: each field says its own meaning; the answer's delivery says "held" or "steered".
    const tellFields = tell!.inputSchema.properties!;
    expect(tell?.description).toContain("never new work (it gets its own Worker)");
    expect(tell?.description).toContain("held while it waits on items by id");
    expect(tellFields["about"]!.description).toContain("Required while the request is at work.");
    expect(tellFields["now"]!.description).toContain('With about "current": the owner\'s own words from this turn that correct or stop this work, steered into the running turn at once');
    expect(tell?.description).toContain("A finished or stopped request goes on as its continuation");
  });
});

/**
 * Delivery line design §4.1, §4.4, §4.7, §10 (ADR-035 decisions 2 and 3, bead
 * bm-delivery-line-p8-1u4q.9): on a mission branch the Worker reports its
 * commit, pushes and keeps the merge request through glab, and updates the
 * branch by a merge, the beads file per line, before `br sync --rebuild`.
 */
describe("a branch per mission and integration (delivery line design §4, §10)", () => {
  const field = (name: string) => (BOUND_REPORT_TOOL.inputSchema as { properties: Record<string, { required?: string[]; properties?: Record<string, unknown> }> }).properties[name];

  it("reports each commit on a mission branch in bm_report's integration, the field the tool requires at finished", () => {
    // ADR-052: reporting the commit is the integration field's, and a finished without it is refused (bm-deliver-tools.test.ts).
    expect(describedAs("worker", "bm_report", "integration")).toContain("On a mission branch (your Runtime facts' Integration: line): the commit of your work.");
    expect(field("integration")?.required).toEqual(["branch", "commit", "pushed"]);
    expect(Object.keys(field("integration")?.properties ?? {})).toEqual(["branch", "commit", "pushed", "mr", "ci"]);
  });

  it("pushes to origin and keeps the merge request with glab mr create or update into the target", () => {
    keys(W, "the push goes to origin", "**On a mission branch**", "a push goes to `origin`");
    keys(W, "the merge request through glab mr create or glab mr update, from the branch into the target", "its merge request", "`glab mr create` or `glab mr update`", "from the branch into `<target>`");
  });

  // Delivery line design §17.1 (ADR-036 decision 1): CI is not used. Dropped (ADR-052): "glab mr view only when you need
  // its state", a per-incident patch the rule below and "Keep your context small" cover.
  it("after a push reports and ends its turn; never reading a pipeline is the ci field's word", () => {
    keys(W, "after a push: report and end the turn", "**After a push, report and end your turn.**");
    expect(W).not.toMatch(/glab mr view|pipeline/);
  });

  it("no role file mentions glab ci", () => {
    for (const [name, text] of FILES) expect(text, name).not.toMatch(/glab ci/);
  });

  it("the Main never asks a Worker for CI or a pipeline, nor makes CI a step of the work", () => {
    keys(M, "never asks for CI or a pipeline", "read the Worker's activity rather than ask it", "never for CI or a pipeline");
    keys(M, "never makes CI a step of the work", "nor make CI a step of the work", "paseo-bm uses none");
  });

  it("bm_report's ci field says it is ignored while paseo-bm does not use CI, and never to poll for it", () => {
    const ci = field("integration")?.properties?.["ci"] as { description?: string } | undefined;
    expect(ci?.description).toContain("Ignored while paseo-bm does not use CI");
    expect(ci?.description).toContain("never read, wait for or poll a pipeline");
    expect(ci?.description).not.toMatch(/glab ci/);
  });

  it("updates the branch before a push and when told it is behind or conflicting, by a merge of the target, never a rebase of pushed history", () => {
    keys(W, "when to update the branch", "**Update the branch**", "before a push", "when told it is behind or conflicting");
    keys(W, "by git merge origin/<target>, never a rebase of pushed history", "**Update the branch**", "`git merge origin/<target>`", "never rebase pushed history");
    keys(W, "conflicts are resolved within the request's scope", "`git merge origin/<target>`", "resolve within the request's scope");
  });

  it("resolves the beads file per line, keeps every id once, the integration branch's line for a shared id, sorted", () => {
    keys(W, "the beads file per line, never per hunk", "`.beads/issues.jsonl` per line", "never per hunk");
    keys(W, "every id once; the integration branch's line where both sides have it; sorted", "never per hunk", "every id once", "the integration branch's line where both sides have it", "sorted");
  });

  it("commits the merge, then br sync --rebuild, then re-applies its own bead changes with br, then runs the checks", () => {
    // The order is the proof of test/beads-merge.test.ts: rebuilding before the merge commit deletes beads for good.
    keys(W, "commit the merge → br sync --rebuild → re-apply with br → the checks", "commit the merge", "`br sync --rebuild`", "re-apply your own bead changes with `br`", "run the checks");
  });

  it("a conflict that needs another mission's choice is blocked with a question for the Main", () => {
    keys(W, "another mission's choice: blocked with a question for the Main", "A conflict needing another mission's choice", "`blocked` with a question for your Main");
  });
});

/**
 * Delivery line design §9.1, §9.2, §9.4, §10 (ADR-035 decision 8, bead
 * bm-delivery-line-p9-fnoe.4): the Main and the Worker write every message to
 * another agent for a newcomer, name what they mean in `refs`, and send what
 * needs no answer as `act: ack`; the Main's agreement step ends on `act:
 * agree` with the contract at its version. Each act a role file names is one
 * the tools take.
 */
describe("typed messages (delivery line design §9, §10)", () => {
  type Schema = { properties?: Record<string, { enum?: readonly string[]; type?: string; items?: Schema; properties?: Record<string, { enum?: readonly string[] }> }> };
  const propertiesOf = (role: "manager" | "worker", name: string) => {
    const face = toolFacesFor(role, true).find((candidate) => candidate.name === name);
    expect(face, `${role} ${name}`).toBeDefined();
    return (face!.inputSchema as Schema).properties ?? {};
  };
  const actsNamed = (text: string) => [...text.matchAll(/`act: ([a-z]+)`/g)].map((match) => match[1]!);

  // ADR-052: the design's line on writing for a reader ("in full sentences a newcomer to the work understands; name what
  // you mean by its id in refs; a message that needs no answer is act: ack: it wakes no one") left the two role files:
  // each part is the description of the field the agent fills while it writes the message.
  it.each([
    ["manager", "bm_peer_reply"],
    ["worker", "bm_peer_reply"],
  ] as const)("the %s's %s says, field by field, how to write for a reader", (role, name) => {
    if (name === "bm_peer_reply") expect(describedAs(role, name, "text")).toBe("In full sentences a newcomer to the work understands.");
    expect(describedAs(role, name, "refs")).toBe("What the message is about, by id.");
    expect(describedAs(role, name, "act")).toContain("ack (needs no answer) and close (closes the link) wake no one");
    for (const text of [M, W]) expect(text).not.toContain("full sentences a newcomer");
  });

  it("every act a role file names is an act the message tools take, and ack is one that starts no turn", () => {
    const named = [...actsNamed(M), ...actsNamed(W)];
    expect(new Set(named)).toEqual(new Set(["agree"]));
    for (const act of named) expect(MESSAGE_ACTS, act).toContain(act);
    expect(NO_TURN_ACTS).toContain("ack");
    for (const [role, name] of [["worker", "bm_peer_reply"], ["manager", "bm_peer_reply"]] as const) {
      const properties = propertiesOf(role, name);
      expect(properties["act"]?.enum, `${role} ${name} act`).toEqual(MESSAGE_ACTS);
      expect(properties["refs"]?.type, `${role} ${name} refs`).toBe("object");
    }
    // The tool's own word for ack is the role line's: it wakes no one.
    expect(toolFacesFor("worker", true).find((face) => face.name === "bm_peer_reply")?.inputSchema).toMatchObject({ properties: { act: { description: expect.stringContaining("ack (needs no answer) and close (closes the link) wake no one") } } });
  });

  it("the tools the Main tells and links through take refs, as its messages name ids in them", () => {
    for (const name of ["bm_tell_worker", "bm_link_workers"]) expect(propertiesOf("manager", name)["refs"]?.type, name).toBe("object");
  });

  it("the Main links Workers who must agree, records the contract, and tells each to answer on the link with act: agree and its Cn@vk", () => {
    keys(M, "link, record, then each agrees on the link at the contract's version", "Link Workers who must agree with `bm_link_workers`", "`bm_mission_update` (`contracts`)", "tell each to answer on the link with `act: agree`", "its `Cn@vk`");
    // Cn@vk is the shape refs.contracts takes; a contract the Main writes is proposed until both sides agree.
    expect(new RegExp(CONTRACT_REF_SOURCE).test("C2@v3")).toBe(true);
    const contracts = propertiesOf("manager", "bm_mission_update")["contracts"];
    expect(contracts?.items?.properties?.["status"]?.enum).toEqual(["proposed", "agreed", "superseded", "withdrawn"]);
  });
});

describe("plugin messages carry their own instructions", () => {
  it("each notice says what its receiver does", () => {
    for (const part of ["never revert it", "Continue the review cap from `reviewCalls`", "send `received` to `managerAgentId`"]) {
      expect(WORKER_CLOSING, part).toContain(part);
    }
    expect(toolsNotice("w", "pi")).toContain("Tell the user in one line; do not create another Worker");
  });

  it("the block tools say to fix the listed fields and call again", () => {
    for (const name of ["bm_report", "bm_review", "bm_answers"]) {
      expect(toolNamed(name)?.description, name).toContain("On error, fix the listed fields and call again.");
    }
  });
});
