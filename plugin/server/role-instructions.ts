/**
 * The instructions a paseo-bm agent is created with: its role file
 * (`BASE_INSTRUCTIONS`, embedded by the build from `roles/*.md`), then the
 * Runtime facts — a Worker's review budget among them — the plugin resolves
 * when the agent is created (`runtimeFactsOf`). Both the `agent.create` hook and
 * `manager.ensure` build them here, so they write the same text. It also
 * hands out the data folder as `dataHomeOf`, which most server modules import
 * from here: rpc-kit's `dataHome` (code review 2026-09-30 §3.2).
 *
 * Nothing the owner writes is appended any more: the per-role additional
 * instructions are retired and their file is never read (autonomy design
 * §B.8). The owner's precedents are retired too (ADR-053 decision 3), so no
 * `## Owner precedents` part follows the facts. The cleanup button still
 * deletes a file an earlier build left (`setup-machine.ts`).
 */
import { MANAGER_INSTRUCTIONS } from "./manager-instructions";
import { REVIEWER_INSTRUCTIONS } from "./reviewer-instructions";
import { WORKER_INSTRUCTIONS } from "./worker-instructions";
import {
  TIMED_OUT,
  capabilityOf,
  chooseModeId,
  lastModesOf,
  modesFor,
  profileModeOf,
  runPostureOf,
  withTimeout,
  type ProviderMode,
} from "./role-mode";
import type { AnswerSwitch } from "../shared/autonomy";
import { placementOfWorkspace, repoKeyOf } from "./placements";
import { dataHome } from "./rpc-kit";
import { readCoordinationSettings } from "./coordination-rpc";
import { DEFAULT_COORDINATION_SETTINGS } from "../shared/coordination";
import { REVIEW_MILESTONES_MAX, reviewCapOf } from "../shared/review-cap";
import { skillsStatus, type SkillsStatus } from "./setup-skills";

export type Role = "manager" | "worker" | "reviewer";

export const BASE_INSTRUCTIONS: Readonly<Record<Role, string>> = {
  manager: MANAGER_INSTRUCTIONS,
  worker: WORKER_INSTRUCTIONS,
  reviewer: REVIEWER_INSTRUCTIONS,
};

/**
 * Facts the plugin resolves when it builds a role's instructions (delta
 * 20260917c §4.6, owner decision Q22, errata 2026-09-18). Each is the mode an
 * agent must pass when it creates its child, because Paseo refuses that
 * creation without one before any hook runs (K10): the Manager passes the
 * Worker mode, and the Worker — refused as `bypassPermissions` too — passes
 * the Reviewer mode.
 */
export interface RuntimeFacts {
  workerModeId?: string | null;
  reviewerModeId?: string | null;
  /** The Worker's provider has no modes at all (Pi): the Manager must pass none (delta 20260921 §4.2.3). */
  workerModeNone?: boolean;
  /** The Reviewer's provider has no modes at all (Pi): the Worker must pass none. */
  reviewerModeNone?: boolean;
  /**
   * Required skills the Worker's own agent cannot load, checked by the plugin
   * (PRD delta 20260924-worker-autonomy REQ-035a): `[]` all present,
   * absent when it could not be checked (no line at all).
   */
  workerSkillsMissing?: string[];
  /**
   * The owner's review settings a new Worker is given (delivery line design
   * §5.2, §5.3, §5.6), read when it is created: the re-reviews per batch and
   * the calls per milestone batch the request's cap is made of. Absent: no line.
   */
  reviewCap?: ReviewCapFacts;
  /**
   * The Worker's placement (delivery line design §3.4): its branch, the
   * integration branch and whether the integration grant covers push and
   * merge request. Absent: no placement, no line.
   */
  integration?: IntegrationFacts;
  /**
   * The agent is bound (design §16.5): the plugin created it with its own
   * tool token and the creation hook kept that URL. Its Runtime facts then
   * carry neither the `### Without paseo-bm's tools` part nor the child mode
   * line, both of which serve only creating and sending by hand (§16.12).
   * Absent: unbound.
   */
  bound?: boolean;
  /**
   * The agent is a Main (missions design §3.5): created in the Missions home.
   * Its facts then name its mission and the mission's switch (ADR-053
   * decision 3). Absent: a per-workspace Manager.
   */
  main?: MainFacts;
}

/** A Main's Runtime facts (missions design §3.5). */
export interface MainFacts {
  /** Its mission; null for an unassigned Main (§3.3). */
  mission: { missionId: string; code: string; name: string } | null;
  /** The mission's switch: who answers its Workers' questions (ADR-053 decision 3); absent for an unassigned Main. */
  answers?: AnswerSwitch;
}

/** What each position of the switch leaves the Main, in one line. Agent-facing, so English. */
export const MAIN_ANSWERS_LINES: Readonly<Record<AnswerSwitch, string>> = {
  owner: "Workers' questions: the owner answers them all (switch: owner).",
  technical:
    "Workers' questions: you answer scope inside the mission's goal, preference and reversible-technical, only with an option without effects; the owner answers the rest (switch: technical).",
  effects:
    "Workers' questions: you answer technical ones and those of security, data, release, cost, dependency and environment, only with an option without effects; an option with an effect is the owner's (switch: effects).",
};

/** The `Mission` facts lines of a Main (§3.5). Agent-facing, so English. Pure. */
export function mainFactsLines(main: MainFacts): string[] {
  if (main.mission === null) {
    return [
      "Mission: none yet — you are an unassigned Main. Ask the owner, in one short message, the mission's name, a short code (2 to 8 capital letters or digits, a letter first), its goal and the repositories it works in; then record them with `bm_mission_start`.",
    ];
  }
  const { code, name, missionId } = main.mission;
  const lines = [`Mission: \`${code}\` ${name} (${missionId}). Read it whole with \`bm_mission\`.`];
  if (main.answers !== undefined) lines.push(MAIN_ANSWERS_LINES[main.answers]);
  return lines;
}

/**
 * The part of an unbound agent's Runtime facts that holds the hand-written
 * path (design §16.12, ADR-027 decision 9): only what differs from the role
 * file for an agent without the delivering tools. Agent-facing, so English.
 * No line of it starts with `## `, and none holds ` mode: `, so the readers
 * of the facts section still find what they read.
 */
export const HAND_PATH_HEADING = "### Without paseo-bm's tools";

/**
 * Paseo's send tool, named so no provider can take another messaging tool for
 * it (acceptance finding F2: an unbound Claude Worker used Claude Code's own
 * `SendMessage`, which reaches no Paseo agent).
 */
export const PASEO_SEND_TOOL = "Paseo's `send_agent_prompt` tool (the paseo MCP server's; not Claude Code's SendMessage or any other messaging tool)";

/**
 * The send step a builder-only answer ends with (design §16.5), the one place
 * these lines are written: `agent-tools.ts` serves them after the block, and
 * the hand paths below use the same words. Since ADR-027's amendment of
 * 2026-10-03 no block is sent by hand: the plugin delivers what the agent
 * writes in its reply — an unbound Worker's report (`unbound-relay.ts`), an
 * unbound Reviewer's final review (`no-verdict.ts`), an unbound Manager's
 * answers (the materialiser).
 */
export const BUILDER_SEND_LINES: { readonly [tool: string]: string | undefined; readonly bm_report: string; readonly bm_review: string; readonly bm_answers: string } = {
  bm_report: "Nothing is delivered yet: write this block in your reply, exactly as it is; the plugin delivers it to the agent that created you. Never send it yourself.",
  bm_review: "Make this block your final answer, exactly as it is.",
  bm_answers: "Put this block in your reply to the owner; the plugin delivers it. Send the Worker nothing.",
};

const HAND_PATH_LEAD = "You were created without paseo-bm's delivering tools, so this part replaces what your role file says about them.";

/** The Worker's hand path: asking, the Reviewer, the re-review, the budget and reporting without the tools. */
export const WORKER_HAND_PATH = [
  HAND_PATH_HEADING,
  "",
  `${HAND_PATH_LEAD} \`bm_questions\`, \`bm_create_reviewer\` and \`bm_rereview\` are not yours, and your \`bm_report\` only BUILDS a block: write each block in your reply, exactly as built, and the plugin delivers it to the agent that created you. Never send a block yourself.`,
  "",
  "**Asking.** Ask with `blocked` through `bm_report`'s `questions`, then end the turn: number them `Q1`, `Q2`, … across the request and give each a `class` (riskiest first: security, data, release, cost, dependency, environment, scope, preference, reversible-technical; the riskier when unsure). Without `bm_report`, write the block yourself:",
  "",
  "```",
  "BM-QUESTIONS",
  "requestId: req-20260917T010956Z",
  'Q1: Storage — the request says "save the user list" but not where. [subject: user-list-storage] [class: data]',
  "- a: the existing Postgres `users` table: no migration, ready today. (recommended) [effects: none]",
  "- b: a new table: needs a migration, which makes this request Large. [effects: migration]",
  "```",
  "",
  "Waiting on another request or Worker goes on the report's `blockers` line.",
  "",
  `**Reviewing.** Create the Reviewer with Paseo's \`create_agent\`: profile \`bm-reviewer\`, provider \`bm-reviewer/<model of the profile>\`, labels \`bm.role\` = \`reviewer\`, \`bm.requestId\` = the request's \`req-…\`, \`bm.batchId\` = the batch id, \`bm.version\` = yours if readable; \`settings.modeId\` exactly as your \`## Runtime facts\` say (missing: report \`blocked\` with Paseo's refusal). Its first prompt names the \`requestId\`, the \`batchId\`, the stages, what to review from the commit it starts at and, for an implementation, the checks you ran with their results; never its criteria or format. A later implementation batch sends only what changed since the last completed review and the open blocking findings. For the re-review, ask the same Reviewer with ${PASEO_SEND_TOOL}, sending only the previous blocking findings and the diff of your fixes, never the whole change again. Count your review calls yourself: one past your review cap (your \`## Runtime facts\`) that the owner did not ask for is a \`blocked\` report and a question.`,
  "",
  "**Reporting.** Build each report with `bm_report`. Only without it, write the block yourself (`none` for empty fields; a `blocked` one is followed by its `BM-QUESTIONS`):",
  "",
  "```",
  "BM-REPORT",
  "requestId: <requestId>",
  "phase: received | beads-done | blocked | finished | stopped",
  "tier: Small | Medium | Large (changed: no | from <old tier>, reason)",
  "filesChanged: <paths>",
  "beadsCreated: <ids>",
  "beadsUpdated: <ids>",
  "beadsClosed: <ids>",
  "beadsReady: <ids>",
  "reviewFindingsOpen: <batchId: finding; ...>",
  "buildAndTests: <each check you ran, in backticks, pass/fail; or not run>",
  "skillsUsed: <skill names, comma-separated>",
  "decided: <choice> — <why>; <choice> — <why>",
  "blockers: <what you wait for; the owner only through BM-QUESTIONS>",
  "```",
  "",
  "A review the request needs or the owner asked for ends before `finished`: report `finished` only after its verdict reaches you.",
].join("\n");

/**
 * The Manager's hand path: creating and telling a Worker, the owner's answers.
 * Worker handoff is removed (ADR-053 decision 6), so it teaches none.
 */
export const MANAGER_HAND_PATH = [
  HAND_PATH_HEADING,
  "",
  `${HAND_PATH_LEAD} \`bm_create_worker\` and \`bm_tell_worker\` are not yours; \`bm_answers\`, if you have it, only builds a block.`,
  "",
  '**Creating the Worker.** Create a `requestId` = `req-` + current UTC time as `YYYYMMDDTHHMMSSZ`, then **one** Worker in this workspace with `create_agent`, right the first time: call `list_profiles` **once**; `provider` = `bm-worker/<model of the profile>`; labels `bm.role` = `worker`, `bm.requestId` = the `requestId` (the Dashboard groups by it), `bm.version` = yours if readable; `settings.modeId` exactly as your `## Runtime facts` say. The `initialPrompt`, in order: the owner\'s request **verbatim** in a quoted block — all of their words for this change, every sentence (a size, a question to ask or a review included), never cut or reworded; the `requestId`; the repository path and `.beads/`; "Do only what the request asks. Anything extra is a suggestion for the owner, not work."; then **Context**, each fact with its source. A failed creation: cancel a broken agent it left.',
  "",
  `**Telling a Worker.** Send the owner's words or a fact with ${PASEO_SEND_TOOL}: \`Continue <requestId>.\`, then the words or the fact and its source. **Never send to a Worker that is \`running\`:** it would lose that turn's work. Hold the owner's words, say so, and send them at its turn end.`,
  "",
  `**Answers.** Write one \`BM-ANSWERS\` block per request with \`bm_answers\`, or without it by hand: \`BM-ANSWERS\`, \`requestId: <requestId>\`, then per answer \`Q6: a — <the option as the Worker wrote it>\` or \`Q7: other — <the owner's own words>\`. ${BUILDER_SEND_LINES.bm_answers}`,
  "",
  "**Following.** Paseo wakes you at each turn end of a Worker you created. A turn end with no new report: an error or a waiting permission, tell the owner; otherwise one status line.",
].join("\n");

/** The Reviewer's hand path: the `BM-REVIEW` block and `BM-FORMAT`. */
export const REVIEWER_HAND_PATH = [
  HAND_PATH_HEADING,
  "",
  `${HAND_PATH_LEAD} \`bm_review\`, if you have it, returns your answer as a block. ${BUILDER_SEND_LINES.bm_review} Only without that tool, answer exactly this block (\`none\` for empty fields, \`findings: none\` for none; \`checked\` and \`notChecked\` may run over several lines, each line after the first indented):`,
  "",
  "```",
  "BM-REVIEW",
  "requestId: <requestId>",
  "batchId: <batchId>",
  "reviewKind: first | re-review",
  "verdict: pass | changes-required",
  "checked: <what you read and ran: document paths, bead ids, diff paths, test results, abuse cases tried>",
  "findings:",
  "- severity: blocking | non-blocking",
  "  location: <file:line, a bead id, or a document heading>",
  "  reason: <why this is a problem>",
  "  suggestedFix: <what should change>",
  "notChecked: <anything in the scope you could not check, and why>",
  "```",
  "",
  "A message that starts with `BM-FORMAT` is the plugin's: answer with the whole corrected `BM-REVIEW` block only; do not review again.",
].join("\n");

/** The hand path of a role (§16.12). */
export function handPathOf(role: Role): string {
  return role === "worker" ? WORKER_HAND_PATH : role === "manager" ? MANAGER_HAND_PATH : REVIEWER_HAND_PATH;
}

/** The owner's review settings a Worker's review cap line is built from (`review.maxRereviews`, `review.callsPerBatch`). */
export interface ReviewCapFacts {
  maxRereviews: number;
  callsPerBatch: number;
}

/**
 * The Worker's review cap line (delivery line design §5.6), at the defaults
 * `Review: up to 3 re-reviews per batch while blocking findings fall; cap per
 * request: Small 3, Medium 6, Large 12 calls.`: each tier's cap at its most
 * milestone batches (`reviewCapOf` at `REVIEW_MILESTONES_MAX`).
 */
export function reviewCapLine(review: ReviewCapFacts): string {
  const cap = (tier: keyof typeof REVIEW_MILESTONES_MAX) => reviewCapOf(tier, REVIEW_MILESTONES_MAX[tier], review);
  return `Review: up to ${review.maxRereviews} re-reviews per batch while blocking findings fall; cap per request: Small ${cap("Small")}, Medium ${cap("Medium")}, Large ${cap("Large")} calls.`;
}

/** A Worker's placement as its Runtime facts state it (delivery line design §3.4). */
export interface IntegrationFacts {
  branch: string;
  target: string;
  push: boolean;
}

/** `Integration: m/ABC/fe → develop; commit: yes; push/MR: yes|no.` (§3.4). */
export function integrationLine(facts: IntegrationFacts): string {
  return `Integration: ${facts.branch} → ${facts.target}; commit: yes; push/MR: ${facts.push ? "yes" : "no"}.`;
}

/** The integration facts of a Worker created in `workspaceId`: its placement's, else none. Never throws. */
export function integrationFactsOf(home: string | null, workspaceId: string): IntegrationFacts | null {
  const placement = placementOfWorkspace(home, workspaceId);
  if (placement === null) return null;
  // The same rule as integration-grant.ts `grantHolds`, so the line and the BM-SETTINGS refresh agree.
  const grant = placement.integration;
  const push = grant !== null && grant.state === "granted" && grant.scope.remote === "origin" && grant.scope.branch === placement.branch && grant.scope.target === placement.target;
  return { branch: placement.branch, target: placement.target, push };
}

/** The Manager's `Worker skills` line (design delta 20260924-instruction-quality §3). */
export function workerSkillsLine(missing: readonly string[]): string {
  return missing.length === 0
    ? "Worker skills: all present."
    : `Worker skills: missing ${missing.map((name) => `\`${name}\``).join(", ")} — tell the user once, when you confirm the Worker, that it works with lower quality, and point to Beads Manager → Settings → Tools & skills.`;
}

/**
 * Reviewer mode the Worker is told when no mode list could ever be read (owner
 * decision Q9 a). Only for a `bm-reviewer` whose base provider is one of
 * `REVIEWER_FALLBACK_PROVIDERS`, or cannot be read at all: another provider
 * does not list `auto`, and Paseo would refuse the creation on it (delta
 * 20260921 §4.2.2, F4).
 */
export const REVIEWER_FALLBACK_MODE = "auto";

/** Base providers known to list `auto` (proposal §1.1). */
export const REVIEWER_FALLBACK_PROVIDERS: readonly string[] = ["claude", "codex"];

/** Agent-facing, so English. `roles/manager.md` and `roles/worker.md` point at this heading. */
export const RUNTIME_FACTS_HEADING = "## Runtime facts";

/**
 * The Runtime facts section for a role — its fact lines, then, for an unbound
 * Manager, Worker or Reviewer, the `### Without paseo-bm's tools` part
 * (design §16.12), or "" when there is nothing to state.
 */
export function runtimeFactsText(role: Role, facts: RuntimeFacts = {}): string {
  const trimmed = (value: string | null | undefined) => (typeof value === "string" ? value.trim() : "");
  const child = role === "manager" ? "Worker" : role === "worker" ? "Reviewer" : null;
  const bound = facts.bound === true;
  // Missions design §3.5: a Main's mission comes first.
  const lines: string[] = role === "manager" && facts.main !== undefined ? mainFactsLines(facts.main) : [];
  const none = role === "manager" ? facts.workerModeNone === true : facts.reviewerModeNone === true;
  const mode = role === "manager" ? trimmed(facts.workerModeId) : trimmed(facts.reviewerModeId);
  // §16.12: the child mode is for creating the child by hand; a bound agent's tools create it with its mode (§16.6).
  if (child !== null && !bound && none) lines.push(`${child} mode: none — do not pass \`settings.modeId\` when you create a ${child}; Paseo sets it.`);
  else if (child !== null && !bound && mode !== "") lines.push(`${child} mode: \`${mode}\` — pass it as \`settings.modeId\` when you create a ${child}.`);
  if (role === "manager" && facts.workerSkillsMissing !== undefined) lines.push(workerSkillsLine(facts.workerSkillsMissing));
  if (role === "worker" && facts.reviewCap !== undefined) lines.push(reviewCapLine(facts.reviewCap));
  if (role === "worker" && facts.integration !== undefined) lines.push(integrationLine(facts.integration));
  // ADR-027 decision 9: the hand-written path, for an unbound agent only.
  const handPath = bound ? null : handPathOf(role);
  const body = [lines.join("\n"), handPath ?? ""].filter((part) => part !== "").join("\n\n");
  return body === "" ? "" : `${RUNTIME_FACTS_HEADING}\n\n${body}`;
}

/**
 * Base instructions, then the Runtime facts. With no facts this is the base
 * and the hand path of an unbound agent (§16.12).
 */
export function fullInstructions(role: Role, facts: RuntimeFacts = {}): string {
  const base = BASE_INSTRUCTIONS[role];
  const factsText = runtimeFactsText(role, facts);
  if (factsText === "") return base;
  return `${base.trimEnd()}\n\n${factsText}\n`;
}

/**
 * What only an agent's creation reads (the `agent.create` hook,
 * `manager.ensure`): its project, and for a new Worker the owner's review
 * settings (delivery line design §5.6; `readCoordinationSettings` by default,
 * the defaults when unreadable).
 */
export interface CreationLookup {
  /** The agent's workspace when the caller knows it (`manager.ensure`); otherwise it is resolved from `cwd`. */
  workspaceId?: string;
  /** The workspace whose folder is `cwd`, or null when none can be told. */
  workspaceOf?: (cwd: string) => Promise<string | null>;
  reviewCap?: () => ReviewCapFacts;
  /** The repo key of a workspace (delivery line design §3.1); the data folder's placements by default. */
  repoKeyOf?: (workspaceId: string) => string;
  /** The creation hook kept the agent's bound tool URL (design §16.5): the facts say it is bound. */
  bound?: boolean;
  /** A workspace's integration facts (delivery line design §3.4); its placement's in the data folder by default. */
  integrationOf?: (workspaceId: string) => IntegrationFacts | null;
}

/** A creation's project: its workspace (the placement) and the repo key the owner's settings follow (delivery line design §3.1). */
export interface CreationProject {
  workspaceId: string | null;
  repoKey: string | null;
}

/** The project of a creation no lookup can tell. */
export const UNKNOWN_CREATION_PROJECT: CreationProject = { workspaceId: null, repoKey: null };

/**
 * The project of a creation: the caller's workspace, else the one whose
 * folder is `cwd` (within the lookup budget), and its repo key (delivery line
 * design §3.1); nulls when none can be told. Never throws.
 */
export async function creationProjectOf(
  cwd: string | undefined,
  lookup: CreationLookup,
  log: (message: string) => void = (message) => console.warn(message),
): Promise<CreationProject> {
  try {
    let workspaceId = lookup.workspaceId ?? null;
    if (workspaceId === null && cwd !== undefined && lookup.workspaceOf !== undefined) {
      const workspaceOf = lookup.workspaceOf;
      const found = await withTimeout(Promise.resolve().then(() => workspaceOf(cwd))).catch(() => null);
      workspaceId = found === TIMED_OUT ? null : found;
    }
    const repoKey = workspaceId === null ? null : (lookup.repoKeyOf ?? ((id: string) => repoKeyOf(dataHome({}), id)))(workspaceId);
    return { workspaceId, repoKey };
  } catch (error) {
    log(`[paseo-bm] reading the project of a new agent failed: ${error instanceof Error ? error.message : String(error)}`);
    return UNKNOWN_CREATION_PROJECT;
  }
}

/**
 * The Runtime facts that apply to a role now. For the Manager: the Worker mode
 * the hook's own rule picks from `listModes("bm-worker")`; for the Worker: the
 * Reviewer mode it picks from `listModes("bm-reviewer")`. So what the creator
 * passes and what the hook would choose are the same value. `{}` when it cannot
 * be read — the failure is logged, and the creation attempt then fails loudly
 * with Paseo's list of modes rather than silently. With `creation` — the
 * creation's lookup — the Worker also gets the owner's review cap and its
 * integration line.
 */
export async function runtimeFactsOf(
  role: Role,
  paseo: unknown,
  cwd?: string,
  log: (message: string) => void = (message) => console.warn(message),
  skills: () => SkillsStatus = () => skillsStatus(),
  creation?: CreationLookup,
): Promise<RuntimeFacts> {
  // The project, once: the integration line follows it (delivery line design §3.4).
  const project = creation === undefined || role !== "worker" ? UNKNOWN_CREATION_PROJECT : await creationProjectOf(cwd, creation, log);
  // In parallel: each lookup has its own timeout, and a slow one must not add to the other.
  const [modes, skillFacts] = await Promise.all([
    modeFactsOf(role, paseo, cwd, log),
    role === "manager" ? workerSkillFacts(paseo, skills, log) : Promise.resolve({}),
  ]);
  const budgetFacts = role === "worker" && creation !== undefined ? reviewCapFactsOf(creation, log) : {};
  // Delivery line design §3.4: a Worker in a mission's placement is told its integration.
  const integration = role === "worker" && project.workspaceId !== null ? (creation?.integrationOf ?? ((id: string) => integrationFactsOf(dataHome({}), id)))(project.workspaceId) : null;
  const integrationFacts: RuntimeFacts = integration === null ? {} : { integration };
  // Design §16.5: the hook says whether it kept a bound tool URL; §16.12 (step 5) reads it.
  const boundFacts: RuntimeFacts = creation?.bound === true ? { bound: true } : {};
  return { ...modes, ...skillFacts, ...budgetFacts, ...integrationFacts, ...boundFacts };
}

/** The owner's review settings in `settings`, as the review cap line reads them. */
function reviewCapFactsIn(settings: { review: ReviewCapFacts }): ReviewCapFacts {
  return { maxRereviews: settings.review.maxRereviews, callsPerBatch: settings.review.callsPerBatch };
}

/** A new Worker's review cap (delivery line design §5.6): the owner's settings, else the defaults; never throws. */
function reviewCapFactsOf(lookup: CreationLookup, log: (message: string) => void): RuntimeFacts {
  try {
    return { reviewCap: (lookup.reviewCap ?? (() => reviewCapFactsIn(readCoordinationSettings({ log }))))() };
  } catch (error) {
    log(`[paseo-bm] reading the review cap for a new Worker failed: ${error instanceof Error ? error.message : String(error)}`);
    return { reviewCap: reviewCapFactsIn(DEFAULT_COORDINATION_SETTINGS) };
  }
}

/**
 * Which required skills the Worker's own agent lacks, from the provider the
 * `bm-worker` alias extends (PRD delta 20260924-worker-autonomy REQ-035a: the
 * plugin checks, the Manager only tells the user). `{}` — no line — when the
 * provider or the skill directories cannot be read. Never throws.
 */
async function workerSkillFacts(paseo: unknown, skills: () => SkillsStatus, log: (message: string) => void): Promise<RuntimeFacts> {
  try {
    const base = await baseProviderOf(paseo, "bm-worker");
    if (base !== "claude" && base !== "codex" && base !== "pi" && base !== "opencode") return {};
    const missing = skills().skills.filter((row) => row.required && row[base] !== "ok").map((row) => row.name);
    return { workerSkillsMissing: missing };
  } catch (error) {
    log(`[paseo-bm] checking the Worker's skills failed: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

/**
 * The mode facts of `runtimeFactsOf`, and of a `BM-SETTINGS` line
 * (`settings-notices.ts`). The Reviewer creates no agent, so it is told no
 * child mode.
 */
export async function modeFactsOf(
  role: Role,
  paseo: unknown,
  cwd: string | undefined,
  log: (message: string) => void,
): Promise<RuntimeFacts> {
  if (role === "reviewer") return {};
  try {
    if (role === "worker") {
      const profileModeId = await profileModeOf(paseo, "bm-reviewer");
      const modes = await modesFor(paseo, "bm-reviewer", undefined, cwd);
      // Delta 20260921 §4.2.2–§4.2.3: the value the hook's posture rule gives
      // the Reviewer on an untiered provider, or "none" for one without modes.
      const byCapability = childModeByCapability("reviewer", modes, profileModeId);
      if (byCapability !== undefined) {
        return byCapability === null ? { reviewerModeNone: true } : { reviewerModeId: byCapability };
      }
      if (modes === null) {
        const base = await baseProviderOf(paseo, "bm-reviewer");
        if (base !== null && !REVIEWER_FALLBACK_PROVIDERS.includes(base)) {
          // `auto` is Claude's and Codex's; told to a Worker whose Reviewer runs
          // elsewhere, it would only make Paseo refuse the creation (F4).
          const last = lastModesOf("bm-reviewer");
          const fromLast = last === null ? undefined : childModeByCapability("reviewer", last.modes, profileModeId);
          if (typeof fromLast === "string") {
            log(`[paseo-bm] could not read the modes of bm-reviewer; the Worker is told to pass the Reviewer mode "${fromLast}" (last list read at ${last!.at}).`);
            return { reviewerModeId: fromLast };
          }
          log(`[paseo-bm] could not read the modes of bm-reviewer (base provider ${base}); the Worker is told no Reviewer mode.`);
          return {};
        }
        // Unlike the Manager's case, the profile's own mode is NOT passed blind:
        // its tier is unknown, and a Reviewer must never run in a dangerous one.
        // The fallback is the last list read in this run, through the same
        // rule, else `auto` — the rule's first choice, listed by Claude and
        // Codex; a provider without it makes Paseo refuse the creation loudly
        // (delta 20260918g §4.9, owner decisions Q4 a and Q9 a).
        const last = lastModesOf("bm-reviewer");
        const fromLast = last === null ? undefined : chooseModeId("reviewer", last.modes, undefined, profileModeId);
        const reviewerModeId = fromLast ?? REVIEWER_FALLBACK_MODE;
        const source = fromLast === undefined ? "static fallback" : `last list read at ${last!.at}`;
        log(`[paseo-bm] could not read the modes of bm-reviewer; the Worker is told to pass the fallback Reviewer mode "${reviewerModeId}" (${source}).`);
        return { reviewerModeId };
      }
      const reviewerModeId = chooseModeId("reviewer", modes, undefined, profileModeId);
      return reviewerModeId === undefined ? {} : { reviewerModeId };
    }
    const profileModeId = await profileModeOf(paseo, "bm-worker");
    const modes = await modesFor(paseo, "bm-worker", undefined, cwd);
    const byCapability = childModeByCapability("worker", modes, profileModeId);
    if (byCapability !== undefined) {
      return byCapability === null ? { workerModeNone: true } : { workerModeId: byCapability };
    }
    if (modes === null) {
      // A mode the owner set by hand on the profile is still worth passing:
      // Paseo validates it and reports its own error if it is wrong.
      return profileModeId === null ? {} : { workerModeId: profileModeId };
    }
    const workerModeId = chooseModeId("worker", modes, undefined, profileModeId);
    return workerModeId === undefined ? {} : { workerModeId };
  } catch (error) {
    log(`[paseo-bm] reading the Runtime facts of ${role} failed: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

/**
 * The child mode on an `untiered` provider (the posture rule's mode: the
 * profile's if listed, else the first listed), `null` for a provider with no
 * modes, and `undefined` for `tiered` / `unknown`, whose rules stay as they were.
 */
function childModeByCapability(
  role: "worker" | "reviewer",
  modes: readonly ProviderMode[] | null,
  profileModeId: string | null,
): string | null | undefined {
  const capability = capabilityOf(modes);
  if (capability === "none") return null;
  if (capability !== "untiered") return undefined;
  return runPostureOf(role, "untiered", modes ?? [], null, profileModeId)?.modeId;
}

/** The `extends` of a paseo-bm provider alias, or `null` when it cannot be read. Never throws. */
export async function baseProviderOf(paseo: unknown, alias: string): Promise<string | null> {
  const get = (paseo as { config?: { get?: unknown } } | null | undefined)?.config?.get;
  if (typeof get !== "function") return null;
  try {
    const result = await withTimeout(
      get.call((paseo as { config: unknown }).config) as Promise<{ config?: { providers?: Record<string, { extends?: unknown } | undefined> } }>,
    );
    if (result === TIMED_OUT) return null;
    const base = result?.config?.providers?.[alias]?.extends;
    return typeof base === "string" && base.trim() !== "" ? base : null;
  } catch {
    return null;
  }
}

/**
 * The data folder, or null when it cannot be used: rpc-kit's `dataHome`, the
 * one lookup (code review 2026-09-30 §3.2), under the name the server modules
 * import. `home` in its argument stands in for the folder, so a caller's
 * `deps.home !== undefined ? deps.home : dataHomeOf()` can be `dataHomeOf(deps)`.
 *
 * Synchronous, and it asks Paseo nothing: from 0.4.0 the folder is found from
 * the environment, a pointer file and a default (`resolveDataHome`, design
 * §5.1), so there is no round trip to race against and no `install.json` to
 * confirm. Before that it read the path Paseo had registered, which is why
 * every caller used to wrap it in `withTimeout`.
 */
export { dataHome as dataHomeOf } from "./rpc-kit";

/**
 * Full instructions for a role as they apply now, falling back to the base:
 * what a Manager is created with (`manager.ensure`, a fallback Manager). With
 * `bound`, the text of a bound agent (design §16.12): no child mode line and
 * no hand-written path.
 */
export async function currentInstructions(
  role: Role,
  paseo: unknown,
  deps: { homedir?: () => string; cwd?: string; workspaceId?: string; bound?: boolean; main?: MainFacts } = {},
): Promise<string> {
  const home = deps.homedir === undefined ? {} : { homedir: deps.homedir };
  const facts = await runtimeFactsOf(role, paseo, deps.cwd, undefined, undefined, {
    ...(deps.workspaceId !== undefined ? { workspaceId: deps.workspaceId } : {}),
    reviewCap: () => reviewCapFactsIn(readCoordinationSettings(home)),
    repoKeyOf: (workspaceId) => repoKeyOf(dataHome(home), workspaceId),
    ...(deps.bound === true ? { bound: true } : {}),
  });
  // Missions design §3.5: a Main's mission facts.
  return fullInstructions(role, deps.main === undefined ? facts : { ...facts, main: deps.main });
}
