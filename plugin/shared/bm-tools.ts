/**
 * The agents' tools that build `BM-*` blocks (design delta 20260924b-agent-tools,
 * ADR-010): `bm_report` for a Worker, `bm_review` for a Reviewer and
 * `bm_answers` for a Manager. The Orchestrator and its tools are retired
 * (ADR-053): `server/agent-tools.ts` refuses their names.
 *
 * The Manager's `bm_decisions` (autonomy design §A.9) reads the decision store,
 * so it is a server-run face (`MANAGER_SERVER_TOOLS`, run by
 * `server/decision-tools.ts`); it only reads. `bm_reply` (change-014, Ask
 * back) appends the asker's reply to a decision's thread, so the Worker's
 * face is server-run too (`WORKER_SERVER_TOOLS`), run by
 * `server/decision-ask.ts`.
 * `toolFacesFor` is what an
 * endpoint lists and the creation hook pre-approves.
 *
 * A block tool has no side effect. It checks its input, builds the block the role
 * files show, and returns it for the agent to send verbatim; or it returns one
 * line per problem, so the agent can fix and call again in the same turn.
 *
 * The field rules live here and nowhere else in the agents' instructions:
 * - the tool's JSON Schema — what the model sees — checks the input's shape;
 * - a few rules the schema cannot say (`rules`);
 * - the built text goes through `checkBlocks`, the check every hand-written
 *   block gets, and must come back as exactly the blocks built — so a tool can
 *   never return a block the plugin, a card or Work's timeline would misread.
 * Values are made safe for the block before that: one line per field, no `;`
 * inside a `;`-separated item, no stray recommendation marker in an option.
 *
 * Pure and environment-neutral: no Node API, no React, and no tool schema or
 * check built with Zod (the daemon's copy of Zod is the host's, not ours).
 */
import {
  REPORT_PHASES,
  WAITING_FOR_PREFIX,
  WAITING_ON_OWNER_PREFIX,
  WAITING_ON_PROJECT_PREFIX,
  WAITING_ON_REQUESTS_PREFIX,
  WAITING_ON_REVIEW_PREFIX,
  WAKE_ON_ANY_TEXT,
  checkBlocks,
  issueText,
  type BlockKind,
} from "./bm-format";
import { MAX_OPTIONS, MAX_SUBJECT_CHARS } from "./bm-questions";
import {
  DECISION_CLASSES,
  DECISION_STATUSES,
  EFFECTS,
  MAX_DECISION_LABEL_CHARS,
  MAX_DECISION_TEXT_CHARS,
  LEGACY_REVIEW_BUDGET_SUBJECT,
  SUBJECT_PATTERN,
  type DecisionClass,
} from "./decisions";
import { REVIEW_CAP_SUBJECT } from "./question-subjects";
import { REPORT_CI_STATES, type ReportCiState } from "./contracts/persisted";
import { MAX_THREAD_TEXT_CHARS } from "./decision-threads";

export type ToolRole = "worker" | "reviewer" | "manager";

type JsonType = "object" | "string" | "array" | "boolean" | "integer" | "number" | "null";

export interface JsonSchema {
  /** One type, or several (`["integer", "null"]`). */
  type?: JsonType | readonly JsonType[];
  description?: string;
  enum?: readonly (string | number | null)[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
}

export type ToolResult = { ok: true; text: string } | { ok: false; issues: string[] };

/** What `tools/list` shows of a tool, and what the creation hook pre-approves. */
export interface ToolFace {
  name: string;
  role: ToolRole;
  description: string;
  inputSchema: JsonSchema;
}

export interface AgentTool extends ToolFace {
  run(input: unknown): ToolResult;
}

const REQUEST_ID: JsonSchema = { type: "string", pattern: "^req-\\d{8}T\\d{6}Z$" };
const BATCH_ID: JsonSchema = { type: "string", pattern: "^b\\d+$" };
const TEXT: JsonSchema = { type: "string", minLength: 1 };
const PROSE: JsonSchema = { type: "string", minLength: 1, maxLength: 4000 };
const TIERS = ["Small", "Medium", "Large"] as const;
const QUESTION_ID: JsonSchema = { type: "string", pattern: "^Q[1-9]\\d{0,2}$", description: "Q1, Q2, … across the whole request." };
/** What the question reader takes for a recommendation, anywhere in an option. */
const RECOMMENDED_MARK = /[([]\s*recommended\s*[)\]]/i;

// ---------------------------------------------------------------------------
// The one JSON Schema check the tools need: the subset they use, nothing more.
// ---------------------------------------------------------------------------

function typeOf(value: unknown): string {
  return Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
}

function isType(type: JsonType, value: unknown): boolean {
  return type === "integer" ? Number.isInteger(value) : typeOf(value) === type;
}

function typeName(type: JsonType): string {
  return type === "null" ? "null" : `${type === "array" || type === "object" || type === "integer" ? "an" : "a"} ${type}`;
}

/** Problems of `value` against `schema`, one line each, named by path. */
export function schemaIssues(schema: JsonSchema, value: unknown, path = "input"): string[] {
  if (schema.type !== undefined) {
    const types: readonly JsonType[] = typeof schema.type === "string" ? [schema.type] : schema.type;
    if (!types.some((type) => isType(type, value))) return [`${path}: must be ${types.map(typeName).join(" or ")}`];
  }
  const out: string[] = [];
  if (schema.enum !== undefined && !schema.enum.includes(value as string | number | null)) out.push(`${path}: must be one of ${schema.enum.map(String).join(", ")}`);
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) out.push(`${path}: must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) out.push(`${path}: must be at most ${schema.maximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.trim().length < schema.minLength) out.push(`${path}: must not be empty`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${path}: must be at most ${schema.maxLength} characters`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) out.push(`${path}: must match ${schema.pattern}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${path}: needs at least ${schema.minItems} item(s)`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push(`${path}: takes at most ${schema.maxItems} items`);
    if (schema.items !== undefined) value.forEach((item, index) => out.push(...schemaIssues(schema.items!, item, `${path}[${index}]`)));
  }
  if (schema.type === "object" && typeOf(value) === "object") {
    const record = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) if (record[key] === undefined) out.push(`${path}.${key}: is required`);
    for (const [key, item] of Object.entries(record)) {
      if (!Object.hasOwn(properties, key)) {
        if (schema.additionalProperties === false) out.push(`${path}.${key}: is not a field of this tool`);
        continue;
      }
      out.push(...schemaIssues(properties[key]!, item, `${path}.${key}`));
    }
  }
  return out;
}

/** The input path of a block field the format check names: `Q3` is a question, `finding 2` a finding. */
function inputPath(field: string): string {
  if (/^Q\d+$/.test(field)) return `questions (${field})`;
  const finding = /^finding (\d+)$/.exec(field);
  return finding === null ? field : `findings[${Number(finding[1]) - 1}]`;
}

/** Paths of the string values that read as the template's own placeholders: `<…>`, or `a | b`. */
function placeholderPaths(value: unknown, path = "input"): string[] {
  if (typeof value === "string") return /^\s*<[^>]*>\s*$/.test(value) || /\S\s*\|\s*\S/.test(value) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((entry, index) => placeholderPaths(entry, `${path}[${index}]`));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([key, entry]) => placeholderPaths(entry, `${path}.${key}`));
  return [];
}

/**
 * `value` without its `null` (or `undefined`) fields: a model often sends
 * `null` for a field it leaves out, and a caller in code writes `undefined`.
 */
export function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item != null).map(([key, item]) => [key, withoutNulls(item)]));
}

// ---------------------------------------------------------------------------
// Making values safe for a block.
// ---------------------------------------------------------------------------

/**
 * Every field is one line: a newline inside a value would end it. The
 * suggestion marker is the Manager's count of suggestions, so outside the
 * suggestions it is written plainly.
 */
function line(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, " ").replace(SUGGESTION_MARK, "suggestion:").trim();
}

/**
 * One item of a `;`-separated list: no `;` of its own, and parentheses only in
 * pairs — the reader splits on `;` outside parentheses, so either would cut the
 * item in two or swallow the next one.
 */
function item(text: string): string {
  const flat = line(text).replace(/;/g, ",");
  let depth = 0;
  for (const character of flat) {
    depth += character === "(" ? 1 : character === ")" ? -1 : 0;
    if (depth < 0) break;
  }
  return depth === 0 ? flat : flat.replace(/[()]/g, "");
}

/**
 * A list field: one line per entry, `none` when empty. A value that merely
 * starts with the word "none" would read as empty, so that word is quoted.
 */
function list(items: readonly string[] | undefined, separator = ", "): string {
  // Duplicates go, as the readers drop them: a bead closed twice is closed once.
  const kept = [...new Set((items ?? []).map(line))];
  return kept.length === 0 ? "none" : kept.join(separator).replace(/^none\b/i, (word) => `"${word}"`);
}

/** What a model writes for "nothing waits". */
const NOTHING = /^(?:none|nothing|n\/a|-+)\.?$/i;
const SUGGESTION_MARK = /suggestion \(not done\):/gi;

/**
 * A prose value that may run over several lines: every line after the first is
 * indented. Code fences and quote marks go, because the block reader takes
 * them for its own structure.
 */
function prose(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .filter((part) => !/^\s*(?:```|~~~)/.test(part))
    .map((part) => part.replace(/^\s*(?:>\s*)+/, "").trim())
    .filter((part) => part !== "")
    // A line that is a block marker would start a block of its own.
    .map((part) => (/^(?:[-*]\s+)?\**BM-[A-Z]+\b/.test(part) ? `\`${part}\`` : part));
  return lines.map((part, index) => (index === 0 ? part : `  ${part}`)).join("\n");
}

// ---------------------------------------------------------------------------
// One way to run every tool.
// ---------------------------------------------------------------------------

interface BlockToolSpec<T> {
  name: string;
  role: ToolRole;
  description: string;
  inputSchema: JsonSchema;
  /** Rules the schema cannot say; one line per problem. */
  rules?: (input: T) => string[];
  build: (input: T) => string;
  /** The blocks `build` writes for this input, in order. */
  kinds: (input: T) => BlockKind[];
  /** What the description ends with; how to send the block (`SEND`) by default, nothing for a bound tool, which delivers it itself. */
  suffix?: string;
  /** Retired fields an older agent may still send: accepted and dropped before any check, and never shown in the schema. */
  ignored?: readonly string[];
}

/** `value` without its top-level `keys`, when it is an object. Pure. */
function withoutKeys(value: unknown, keys: readonly string[] | undefined): unknown {
  if (keys === undefined || keys.length === 0 || typeOf(value) !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !keys.includes(key)));
}

const SEND = "Arguments are JSON: leave out a field you have nothing for. Returns the block; send it verbatim, as the whole block, in the message you were going to send. On error, fix the listed fields and call again.";

function tool<T>(spec: BlockToolSpec<T>): AgentTool {
  return {
    name: spec.name,
    role: spec.role,
    description: [spec.description, spec.suffix ?? SEND].filter((part) => part !== "").join(" "),
    inputSchema: spec.inputSchema,
    run(raw) {
      const input = withoutKeys(withoutNulls(raw), spec.ignored);
      const shape = schemaIssues(spec.inputSchema, input);
      if (shape.length > 0) return { ok: false, issues: shape };
      const broken = spec.rules?.(input as T) ?? [];
      if (broken.length > 0) return { ok: false, issues: broken };
      const text = spec.build(input as T);
      const checked = checkBlocks(text);
      // Named by the input field, as every other refusal is: "BM-REPORT tier: …" → "input.tier: …".
      const issues = checked.flatMap((block) => block.issues.map((issue) => (issue.field === null ? issueText(issue) : `input.${inputPath(issue.field)}: ${issue.message}`)));
      if (issues.length > 0) return { ok: false, issues };
      // A block the checker skipped (a value that looks like a format example) is not a block the plugin reads.
      const expected = spec.kinds(input as T);
      if (checked.map((block) => block.kind).join(",") !== expected.join(",")) {
        const paths = placeholderPaths(input);
        return { ok: false, issues: (paths.length > 0 ? paths : ["input"]).map((path) => `${path}: reads as a template placeholder ("<…>" or "a | b"); write it plainly`) };
      }
      return { ok: true, text };
    },
  };
}

// ---------------------------------------------------------------------------
// bm_report — BM-REPORT, and BM-QUESTIONS when blocked (worker.md).
// ---------------------------------------------------------------------------

interface ReportInput {
  requestId: string;
  phase: "received" | "beads-done" | "blocked" | "finished" | "stopped";
  tier: { level: (typeof TIERS)[number]; changedFrom?: (typeof TIERS)[number]; reason?: string; note?: string };
  filesChanged?: string[];
  beadsCreated?: string[];
  beadsUpdated?: string[];
  beadsClosed?: string[];
  beadsReady?: string[];
  reviewFindingsOpen?: Array<{ batchId: string; finding: string }>;
  buildAndTests: string;
  skillsUsed?: string[];
  decided?: Array<{ choice: string; why: string }>;
  blockers?: string;
  suggestions?: string[];
  questions?: Array<{
    id: string;
    text: string;
    subject?: string;
    supersedes?: string;
    class?: DecisionClass;
    options: Array<{ text: string; recommended?: boolean; effects?: Array<(typeof EFFECTS)[number]> }>;
  }>;
  /** A bound Worker's blocked report (design §16.6): the open questions (`q:` ids) it waits on. */
  waitingOn?: string[];
  /** A bound Worker's blocked report: the other request or Worker it waits for. */
  waitingFor?: string;
  /** A bound Worker's blocked report: the live peer links its request asked and waits on (design §7.17.3). */
  waitingOnPeers?: string[];
  /** A bound Worker's blocked report: the other requests it waits on, by id (delivery line design §6.2). */
  waitingOnRequests?: string[];
  /** A bound Worker's blocked report: its batches whose verdict it waits on (delivery line design §6.2). */
  waitingOnBatches?: string[];
  /** A bound Worker's blocked report: met when every item it waits on is settled (`all`, the default) or at the first (`any`). */
  wakeOn?: "all" | "any";
  /** What the project whose link the request answers needs to know; it goes in the `peer-reply`, never in the block. */
  forPeer?: string;
  /** A bound Worker's `finished` after a `BM-ROLLOVER` (delivery line design §2.6): the work its continuation takes. */
  remaining?: string[];
  /** The mission branch's commit of the work (delivery line design §4.4), as the Worker read it with git and glab. */
  integration?: { branch: string; commit: string; pushed: boolean; mr?: string; ci?: ReportCiState };
  /** A bound Worker's `finished` of a step (ADR-045 decision 3): what the next step's Worker needs; it goes in that brief, never in the block. */
  forNextStep?: { summary: string; contract?: string; remaining?: string };
  /** A bound Worker's `received` (ADR-045 decision 7): the goal it understood and how it will be judged. */
  goal?: string;
  acceptance?: string[];
  /** A bound Worker's `finished` (ADR-045 decision 6): what was run for real and what it showed, or why it could not be run. */
  runtimeProof?: { kind: "ran" | "could-not-run"; what: string; showed?: string };
}

/** Empty is `[]` or left out; the word `none` for an array is refused by the schema check (live run, 2026-09-24). */
const BEAD_IDS: JsonSchema = {
  type: "array",
  items: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9]*-[A-Za-z0-9][A-Za-z0-9.-]*$" },
};

/** A decision's class as its asker proposes it (autonomy design §B.1): `bm_report`'s questions. */
const CLASS_FIELD: JsonSchema = {
  type: "string",
  enum: DECISION_CLASSES,
  description: "What is decided, riskiest first; the riskier one when unsure.",
};

/**
 * `bm_report` fields of an older build, accepted and dropped so an older
 * Worker's call never fails: `handoffNote`, which only a `BM-HANDOFF` asked
 * for (Worker handoff is removed, ADR-053 decision 6).
 */
const RETIRED_REPORT_FIELDS = ["handoffNote"] as const;

const REPORT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requestId", "phase", "tier", "buildAndTests"],
  properties: {
    requestId: REQUEST_ID,
    phase: {
      type: "string",
      enum: REPORT_PHASES,
      description: "received first; finished when the request is done; stopped when your run was stopped before that (never finished then).",
    },
    tier: {
      type: "object",
      additionalProperties: false,
      required: ["level"],
      description: "The size of the change; changedFrom with reason only when it changed since your last report.",
      properties: {
        level: { type: "string", enum: TIERS },
        changedFrom: { type: "string", enum: TIERS },
        reason: TEXT,
        note: TEXT,
      },
    },
    filesChanged: { type: "array", items: TEXT },
    beadsCreated: BEAD_IDS,
    beadsUpdated: BEAD_IDS,
    beadsClosed: BEAD_IDS,
    beadsReady: BEAD_IDS,
    reviewFindingsOpen: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["batchId", "finding"], properties: { batchId: BATCH_ID, finding: TEXT } },
    },
    buildAndTests: {
      ...TEXT,
      description:
        "Each check exactly as you ran it, in backticks, with pass/fail (`npm test` pass; `npm run lint` pass), or \"not run\"; backticks only around commands. paseo-bm confirms a check only from an unpiped run after your last edit; name a reused result's source rather than rerun it.",
    },
    skillsUsed: {
      type: "array",
      items: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
      description: "Skills you loaded, not ones you plan to.",
    },
    decided: {
      type: "array",
      description: "Choices the owner may want to overturn.",
      items: { type: "object", additionalProperties: false, required: ["choice", "why"], properties: { choice: TEXT, why: TEXT } },
    },
    blockers: { ...TEXT, description: "What waits for the owner; omit when nothing does." },
    suggestions: { type: "array", items: TEXT, description: "What you noticed but did not do." },
    integration: {
      type: "object",
      additionalProperties: false,
      required: ["branch", "commit", "pushed"],
      description: "On a mission branch (your Runtime facts' Integration: line): the commit of your work.",
      properties: {
        branch: { type: "string", pattern: "^[^\\s]+$", maxLength: 200 },
        commit: { type: "string", pattern: "^[0-9a-fA-F]{7,40}$" },
        pushed: { type: "boolean" },
        mr: { type: "string", pattern: "^https?://[^\\s]+$", maxLength: 500, description: "The merge request's URL, once one exists." },
        ci: { type: "string", enum: REPORT_CI_STATES, description: "Ignored while paseo-bm does not use CI (the default): never read, wait for or poll a pipeline for it. With CI on: the merge request's pipeline state." },
      },
    },
    questions: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      description: "When blocked, and only then. The tool letters the options.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "text", "options"],
        properties: {
          id: QUESTION_ID,
          text: { ...TEXT, description: "The topic, then the question." },
          subject: {
            type: "string",
            pattern: "^[a-z0-9-]+$",
            maxLength: MAX_SUBJECT_CHARS,
            description: "A slug naming what is decided (push-backends); the same when you ask it again.",
          },
          supersedes: { ...QUESTION_ID, description: "The earlier question this one asks again." },
          class: CLASS_FIELD,
          options: {
            type: "array",
            minItems: 2,
            maxItems: MAX_OPTIONS,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["text"],
              properties: {
                text: { ...TEXT, description: "The option and what it costs." },
                recommended: { type: "boolean", description: "True on exactly one option." },
                effects: {
                  type: "array",
                  maxItems: EFFECTS.length,
                  items: { type: "string", enum: EFFECTS },
                  description: "What choosing it lets you do beyond the workspace or the undoable; [\"none\"] for nothing of the kind; left out when unsure.",
                },
              },
            },
          },
        },
      },
    },
  },
};

/** Words inside or after the tier's parentheses: paired parentheses, starting with a word. */
function tierWords(text: string): string {
  return item(text).replace(/^[\s,;:.—–-]+/, "").replace(/[()]/g, (mark) => (mark === "(" ? "[" : "]"));
}

function tierText(tier: ReportInput["tier"]): string {
  const changed = tier.changedFrom === undefined ? "no" : `from ${tier.changedFrom}, ${tierWords(tier.reason ?? "")}`;
  const note = tier.note === undefined ? "" : tierWords(tier.note);
  return `${tier.level} (changed: ${changed})${note === "" ? "" : ` — ${note}`}`;
}

/**
 * What `blockers` holds and what it only suggests. A Worker used to the text
 * template writes its suggestions into `blockers` ("none. Suggestion (not
 * done): …"): they are moved to the suggestions, so they are counted once.
 */
function splitBlockers(blockers: string | undefined): { waits: string | null; suggested: string[] } {
  if (blockers === undefined) return { waits: null, suggested: [] };
  const [head = "", ...rest] = blockers.replace(/\s*\r?\n\s*/g, " ").split(SUGGESTION_MARK);
  const waits = head.replace(/[\s.;,]+$/, "").trim();
  return { waits: waits === "" || NOTHING.test(waits) ? null : line(waits), suggested: rest.map((part) => part.replace(/^[\s.;,]+|[\s.;,]+$/g, "")).filter((part) => part !== "") };
}

/** `Qn` of a `q:<requestId>:<Qn>` decision id. */
function questionNumberOf(decisionId: string): string {
  return decisionId.slice(decisionId.lastIndexOf(":") + 1);
}

/**
 * What a bound Worker's blocked report waits on (design §16.6, §16.11), as
 * its `blockers` line opens: `waiting on the owner: Q2, Q3`, then `waiting
 * on requests: req-…, …` and `waiting on review: b2, …` (delivery line design
 * §6.2), then `waiting for: <the other request or Worker>`, then `waiting on
 * project: <title> (<linkId>), …` (`titleOf` names a link's project), and
 * `wake on: any` when the first settled item is enough; null when it names none.
 */
function waitingText(
  input: Pick<ReportInput, "waitingOn" | "waitingFor" | "waitingOnPeers" | "waitingOnRequests" | "waitingOnBatches" | "wakeOn">,
  titleOf: (linkId: string) => string,
): string | null {
  const numbers = [...new Set((input.waitingOn ?? []).map(questionNumberOf))].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const ids = (values: readonly string[] | undefined) => [...new Set(values ?? [])].join(", ");
  const parts = [
    numbers.length === 0 ? null : `${WAITING_ON_OWNER_PREFIX} ${numbers.join(", ")}`,
    (input.waitingOnRequests ?? []).length === 0 ? null : `${WAITING_ON_REQUESTS_PREFIX} ${ids(input.waitingOnRequests)}`,
    (input.waitingOnBatches ?? []).length === 0 ? null : `${WAITING_ON_REVIEW_PREFIX} ${ids(input.waitingOnBatches)}`,
    input.waitingFor === undefined || line(input.waitingFor) === "" ? null : `${WAITING_FOR_PREFIX} ${line(input.waitingFor)}`,
    (input.waitingOnPeers ?? []).length === 0 ? null : `${WAITING_ON_PROJECT_PREFIX} ${input.waitingOnPeers!.map((id) => `${line(titleOf(id))} (${id})`).join(", ")}`,
  ].filter((part): part is string => part !== null);
  if (parts.length === 0) return null;
  return [...parts, ...(input.wakeOn === "any" ? [WAKE_ON_ANY_TEXT] : [])].join(". ");
}

function blockersText(input: ReportInput, titleOf: (linkId: string) => string): string {
  const ids = (input.questions ?? []).map((question) => question.id);
  const waiting = input.phase === "blocked" ? waitingText(input, titleOf) : null;
  const asked =
    waiting !== null ? waiting : input.phase === "blocked" ? `${ids.length} ${ids.length === 1 ? "question" : "questions"}: ${ids.join(", ")} — see BM-QUESTIONS` : null;
  const { waits: own, suggested: fromBlockers } = splitBlockers(input.blockers);
  const suggested = [...fromBlockers, ...(input.suggestions ?? [])]
    .map((entry) => item(entry.replace(/^\s*suggestion \(not done\):\s*/i, "")))
    .filter((entry) => entry !== "")
    .map((entry) => `Suggestion (not done): ${entry}`);
  // "none" first when nothing waits: that is how the card and Work's request tell "done" from "waiting".
  const head = [asked, own].filter((part) => part !== null).join(". ") || "none";
  return suggested.length === 0 ? head : `${head}. ${suggested.join("; ")}`;
}

/**
 * A question or option on one line, with any `[name: value]` of its own
 * written in parentheses: the questions reader takes a bracketed tag at the
 * end of the line for the block's own `subject`, `supersedes`, `class` or
 * `effects`.
 */
function tagFree(text: string): string {
  return line(text).replace(/\[(\s*[a-z][a-z-]*\s*:[^\][]*)\]/gi, "($1)");
}

function buildReport(input: ReportInput, titleOf: (linkId: string) => string = (linkId) => linkId): string {
  const lines = [
    "BM-REPORT",
    `requestId: ${input.requestId}`,
    `phase: ${input.phase}`,
    `tier: ${tierText(input.tier)}`,
    `filesChanged: ${list(input.filesChanged)}`,
    `beadsCreated: ${list(input.beadsCreated)}`,
    `beadsUpdated: ${list(input.beadsUpdated)}`,
    `beadsClosed: ${list(input.beadsClosed)}`,
    `beadsReady: ${list(input.beadsReady)}`,
    `reviewFindingsOpen: ${list((input.reviewFindingsOpen ?? []).map((open) => `${open.batchId}: ${item(open.finding)}`), "; ")}`,
    `buildAndTests: ${line(input.buildAndTests)}`,
    `skillsUsed: ${list(input.skillsUsed)}`,
    `decided: ${list((input.decided ?? []).map((entry) => `${item(entry.choice)} — ${item(entry.why)}`), "; ")}`,
    `blockers: ${blockersText(input, titleOf)}`,
    ...((input.remaining ?? []).length === 0 ? [] : [`remaining: ${list(input.remaining!.map(item), "; ")}`]),
    ...(input.goal === undefined ? [] : [`goal: ${line(input.goal)}`]),
    ...((input.acceptance ?? []).length === 0 ? [] : [`acceptance: ${list(input.acceptance!.map(item), "; ")}`]),
    ...(input.runtimeProof === undefined ? [] : [runtimeProofLine(input.runtimeProof)]),
    ...integrationLines(input.integration),
  ];
  if (input.phase !== "blocked" || input.questions === undefined) return lines.join("\n");
  const asked = ["BM-QUESTIONS", `requestId: ${input.requestId}`];
  // Tags in the documented order (autonomy design §A.5, §B.9): subject, supersedes, class; "(recommended)" before effects.
  for (const question of input.questions ?? []) {
    const subject = question.subject === undefined ? "" : ` [subject: ${question.subject}]`;
    const supersedes = question.supersedes === undefined ? "" : ` [supersedes: ${question.supersedes}]`;
    const proposed = question.class === undefined ? "" : ` [class: ${question.class}]`;
    asked.push(`${question.id}: ${tagFree(question.text)}${subject}${supersedes}${proposed}`);
    question.options.forEach((option, index) => {
      const effects = [...new Set(option.effects ?? [])];
      const tag = effects.length === 0 ? "" : ` [effects: ${effects.join(", ")}]`;
      asked.push(`- ${String.fromCharCode(97 + index)}: ${tagFree(option.text)}${option.recommended === true ? " (recommended)" : ""}${tag}`);
    });
  }
  return `${lines.join("\n")}\n\n${asked.join("\n")}`;
}

/** The report's one line of runtime proof (ADR-045 decision 6). `shared/bm-report.ts` reads it back. */
function runtimeProofLine(proof: NonNullable<ReportInput["runtimeProof"]>): string {
  return `runtimeProof: ${proof.kind === "ran" ? "ran" : "could not run"} — ${line(proof.what)}${proof.showed === undefined ? "" : `; showed: ${line(proof.showed)}`}`;
}

/** The report's git lines (delivery line design §4.4): `branch:`, `commit:`, `pushed:`, then `mr:` and `ci:` when known. */
function integrationLines(integration: ReportInput["integration"]): string[] {
  if (integration === undefined) return [];
  return [
    `branch: ${integration.branch}`,
    `commit: ${integration.commit.toLowerCase()}`,
    `pushed: ${integration.pushed ? "yes" : "no"}`,
    ...(integration.mr === undefined ? [] : [`mr: ${integration.mr}`]),
    ...(integration.ci === undefined ? [] : [`ci: ${integration.ci}`]),
  ];
}

function tierRules(input: Pick<ReportInput, "tier">): string[] {
  const out: string[] = [];
  const { tier } = input;
  if (tier.changedFrom !== undefined && tier.reason === undefined) out.push("input.tier.reason: is required with changedFrom");
  if (tier.changedFrom === undefined && tier.reason !== undefined) out.push("input.tier.reason: only with changedFrom; put other words in note");
  if (tier.changedFrom !== undefined && tier.changedFrom === tier.level) out.push("input.tier.changedFrom: equals level; leave it out when the tier did not change");
  return out;
}

function reportRules(input: ReportInput): string[] {
  const out = tierRules(input);
  if (input.phase === "blocked" && (input.questions ?? []).length === 0) out.push("input.questions: a blocked report needs its questions");
  if (input.phase !== "blocked" && input.questions !== undefined) out.push("input.questions: only a blocked report asks; put anything else in blockers");
  (input.questions ?? []).forEach((question, q) => {
    const number = (id: string) => Number.parseInt(id.slice(1), 10);
    if (question.supersedes !== undefined && number(question.supersedes) >= number(question.id)) {
      out.push(`input.questions[${q}].supersedes: must be an earlier question of this request than ${question.id}`);
    }
    question.options.forEach((option, o) => {
      if (RECOMMENDED_MARK.test(option.text)) out.push(`input.questions[${q}].options[${o}].text: leave out "(recommended)"; set recommended: true instead`);
      if ((option.effects ?? []).includes("none") && new Set(option.effects).size > 1) {
        out.push(`input.questions[${q}].options[${o}].effects: "none" stands alone; leave it out when the option has effects`);
      }
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// bm_review — BM-REVIEW (reviewer.md). The verdict follows from the findings.
// ---------------------------------------------------------------------------

interface ReviewInput {
  requestId: string;
  batchId: string;
  reviewKind: "first" | "re-review";
  checked: string;
  findings?: Array<{ severity: "blocking" | "non-blocking"; location: string; reason: string; suggestedFix: string }>;
  notChecked: string;
}

const REVIEW_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requestId", "batchId", "reviewKind", "checked", "notChecked"],
  properties: {
    requestId: REQUEST_ID,
    batchId: BATCH_ID,
    reviewKind: { type: "string", enum: ["first", "re-review"] },
    checked: { ...PROSE, description: "What you read and ran: paths, bead ids, test results, abuse cases tried." },
    findings: {
      type: "array",
      description: "The verdict follows: changes-required when one is blocking, else pass.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "location", "reason", "suggestedFix"],
        properties: {
          severity: { type: "string", enum: ["blocking", "non-blocking"] },
          location: { ...TEXT, description: "file:line, a bead id, or a document heading." },
          reason: { ...TEXT, description: "Why it is a problem, in one sentence." },
          suggestedFix: { ...TEXT, description: "What to change, in one sentence." },
        },
      },
    },
    notChecked: { ...PROSE, description: "What in the scope you could not check, and why; \"none\" if nothing." },
  },
};

function buildReview(input: ReviewInput): string {
  const findings = input.findings ?? [];
  const lines = [
    "BM-REVIEW",
    `requestId: ${input.requestId}`,
    `batchId: ${input.batchId}`,
    `reviewKind: ${input.reviewKind}`,
    `verdict: ${findings.some((finding) => finding.severity === "blocking") ? "changes-required" : "pass"}`,
    `checked: ${prose(input.checked)}`,
    findings.length === 0 ? "findings: none" : "findings:",
  ];
  for (const finding of findings) {
    lines.push(`- severity: ${finding.severity}`, `  location: ${line(finding.location)}`, `  reason: ${line(finding.reason)}`, `  suggestedFix: ${line(finding.suggestedFix)}`);
  }
  lines.push(`notChecked: ${prose(input.notChecked)}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// bm_answers — BM-ANSWERS (manager.md).
// ---------------------------------------------------------------------------

interface AnswersInput {
  requestId: string;
  answers: Array<{ id: string; option?: string; optionText?: string; other?: string }>;
}

const ANSWERS_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requestId", "answers"],
  properties: {
    requestId: REQUEST_ID,
    answers: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        description: "option with optionText (as the Worker wrote it), or other: the owner's words, or a fact you verified with its source.",
        properties: { id: QUESTION_ID, option: { type: "string", pattern: "^[a-z]$" }, optionText: TEXT, other: TEXT },
      },
    },
  },
};

function answersRules(input: AnswersInput): string[] {
  return input.answers.flatMap((answer, index) => {
    const path = `input.answers[${index}]`;
    if (answer.other !== undefined) return answer.option === undefined && answer.optionText === undefined ? [] : [`${path}: give option with optionText, or other, not both`];
    if (answer.option === undefined) return [`${path}: needs option with optionText, or other`];
    return answer.optionText === undefined ? [`${path}.optionText: is required with option`] : [];
  });
}

function buildAnswers(input: AnswersInput): string {
  const lines = ["BM-ANSWERS", `requestId: ${input.requestId}`];
  for (const answer of input.answers) {
    lines.push(answer.other !== undefined ? `${answer.id}: other — ${line(answer.other)}` : `${answer.id}: ${answer.option} — ${line(answer.optionText ?? "")}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Bounds the Main's server-run tools share.
// ---------------------------------------------------------------------------

/** What `bm_repo` can run (design §6B.4); each is a fixed read-only git command. */
export const REPO_ACTIONS = ["status", "diff-stat", "log", "show"] as const;
/** The Main's `bm_repo` (missions design §4): the same, plus `read`, a window of one file's lines. */
export const MAIN_REPO_ACTIONS = [...REPO_ACTIONS, "read"] as const;
export type MainRepoAction = (typeof MAIN_REPO_ACTIONS)[number];
/** How many decisions `bm_decisions` returns (autonomy design §A.9): newest asked first. */
export const DECISIONS_TOOL_LIMIT = { min: 1, max: 50, default: 20 } as const;
/** `bm_decisions`' status filter: one status, or `unsettled` for `open` and `needs-confirmation` together. */
export const DECISIONS_TOOL_STATUSES = [...DECISION_STATUSES, "unsettled"] as const;
export type DecisionsToolStatus = (typeof DECISIONS_TOOL_STATUSES)[number];

const ID: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };

/**
 * The same rules as `WORKSPACE_ID_PATTERN` of `server/trace-store.ts`, which
 * this module cannot import: a workspace id the stores would refuse is refused
 * here first, by its path.
 */
export const WORKSPACE_ID_SOURCE = "^[A-Za-z0-9._-]{1,128}$";
const WORKSPACE_ID: JsonSchema = { type: "string", pattern: WORKSPACE_ID_SOURCE, description: "The workspace id of the repo." };

/**
 * `bm_reply` (change-014 outcome 3, Ask back): the asker's answer to the
 * owner's question about its open decision, which a `BM-ASK` notice brought.
 * It appends to the decision's thread (`server/decision-ask.ts`), so it runs
 * on the plugin server; one face per asker role, each taking only its own
 * kind of decision id.
 */
function replyFace(role: ToolRole, idPattern: string, what: string): ToolFace {
  return {
    name: "bm_reply",
    role,
    description: `Reply to the owner's question about ${what}, once per BM-ASK notice: the owner reads it on the decision's card. It answers nothing: the decision stays open until the owner chooses; never answer it yourself or ask it again. At most ${MAX_THREAD_TEXT_CHARS.toLocaleString("en-US")} characters, masked.`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["decisionId", "text"],
      properties: {
        decisionId: { type: "string", pattern: idPattern, description: "The BM-ASK notice's decisionId." },
        text: { type: "string", minLength: 1, maxLength: MAX_THREAD_TEXT_CHARS, description: "A few lines." },
      },
    },
  };
}

/** The Worker's server-run tool: `bm_reply` for its own questions (`q:`). */
export const WORKER_SERVER_TOOLS: readonly ToolFace[] = [replyFace("worker", "^q:\\S+:Q\\d{1,3}$", "one of your open questions (q:…)")];

/**
 * The Manager's server-run tool (autonomy design §A.9): `bm_decisions` of one
 * request, read-only — the Manager's tools stay side-effect free (ADR-010).
 */
export const MANAGER_SERVER_TOOLS: readonly ToolFace[] = [
  {
    name: "bm_decisions",
    role: "manager",
    description:
      "The owner's decisions of one request, newest asked first, redacted: the Worker's questions, each with its status, class, options, answer and delivery. Read-only: a Main answers delegated ones with bm_answer_worker or bm_answer_fallback.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["requestId"],
      properties: {
        requestId: ID,
        status: { type: "string", enum: DECISIONS_TOOL_STATUSES, description: "unsettled: open or needs-confirmation." },
      },
    },
  },
];

/** `bm_create_worker`'s bounds (design §16.6). */
export const CREATE_WORKER_LIMITS = { request: 20_000, contextItems: 20, fact: 500, source: 200 } as const;

// ---------------------------------------------------------------------------
// The bound agents' delivering tools (design §16.6, ADR-027 decision 4).
// ---------------------------------------------------------------------------

/** The bounds of the bound delivering tools (design §16.6). */
export const DELIVERING_LIMITS = { waitingFor: 500, waitingOn: 10, waitingOnPeers: 10, waitingOnRequests: 10, waitingOnBatches: 5, forPeer: 4_000, questions: 5, tellText: 8_000, tellSource: 300, remaining: 30, forNextStep: 2_000, runtimeProof: 500, goal: 1_000, acceptance: 12, acceptanceItem: 300 } as const;
/** A peer link id: `peer-` + 12 hex digits. */
export const PEER_LINK_ID_SOURCE = "^peer-[0-9a-f]{12}$";
/** An open peer link a Manager gives the request (design §7.17.3). */
const PEER_LINK: JsonSchema = {
  type: "string",
  pattern: PEER_LINK_ID_SOURCE,
  description: "An open peer link (from a BM-DELIVERY peer) this request answers, with forPeer.",
};
/** A `q:` decision id: `q:<requestId>:<Qn>`. */
export const QUESTION_DECISION_ID_SOURCE = "^q:req-\\d{8}T\\d{6}Z:Q[1-9]\\d{0,2}$";

/**
 * What a message on a link does (delivery line design §9.1): `ack` and
 * `close` start no turn; `agree` names a contract, `supersede` the record it
 * replaces.
 */
export const MESSAGE_ACTS = ["ask", "answer", "agree", "ack", "close", "supersede"] as const;
export type MessageAct = (typeof MESSAGE_ACTS)[number];
/** The acts that start no turn (delivery line design §9.1). */
export const NO_TURN_ACTS: readonly MessageAct[] = ["ack", "close"];
/** The most ids of each kind a message's `refs` names (delivery line design §9.1). */
export const MAX_MESSAGE_REFS = 10;
/** A contract at a version: `C2@v3`. */
export const CONTRACT_REF_SOURCE = "^C\\d{1,4}@v[1-9]\\d{0,3}$";

/** What a message names by id (delivery line design §9.1). */
export interface MessageRefs {
  contracts?: string[];
  records?: string[];
  decisions?: string[];
}

const refList = (pattern: string, description: string): JsonSchema => ({ type: "array", minItems: 1, maxItems: MAX_MESSAGE_REFS, items: { type: "string", pattern }, description });

/** A message's `refs` (delivery line design §9.1); paseo-bm checks that every id exists. */
const MESSAGE_REFS: JsonSchema = {
  type: "object",
  additionalProperties: false,
  description: "What the message is about, by id.",
  properties: {
    contracts: refList(CONTRACT_REF_SOURCE, "Contracts at a version."),
    records: refList("^out-[0-9a-f]{12}$", "As a delivery's first line names them."),
    decisions: refList("^\\S{1,260}$", "q:… or m:…."),
  },
};

/** A message's `act` (delivery line design §9.1). */
const MESSAGE_ACT: JsonSchema = {
  type: "string",
  enum: MESSAGE_ACTS,
  description: "Default: ask when asking, answer when answering. agree: to refs.contracts; ack (needs no answer) and close (closes the link) wake no one; supersede: replaces refs.records.",
};

/** Every id `refs` names, in order: contracts, records, decisions. Pure. */
export function refIdsOf(refs: MessageRefs | undefined): string[] {
  return refs === undefined ? [] : [...(refs.contracts ?? []), ...(refs.records ?? []), ...(refs.decisions ?? [])];
}

/** The header line a typed message's delivery gains (delivery line design §9.1): `act: agree · refs: C2@v3`. Pure. */
export function actHeaderOf(act: MessageAct | null, refs: MessageRefs | undefined): string | null {
  const ids = refIdsOf(refs);
  const parts = [...(act === null ? [] : [`act: ${act}`]), ...(ids.length === 0 ? [] : [`refs: ${ids.join(", ")}`])];
  return parts.length === 0 ? null : parts.join(" · ");
}

/** `bm_report`'s fields without `questions`: a bound Worker asks with `bm_questions`. */
const BOUND_REPORT_PROPERTIES: Record<string, JsonSchema> = Object.fromEntries(Object.entries(REPORT_SCHEMA.properties!).filter(([key]) => key !== "questions"));

const BOUND_REPORT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requestId", "phase", "tier", "buildAndTests"],
  properties: {
    ...BOUND_REPORT_PROPERTIES,
    requestId: REQUEST_ID,
    blockers: { ...TEXT, description: "Anything else holding the work up." },
    waitingOn: {
      type: "array",
      minItems: 1,
      maxItems: DELIVERING_LIMITS.waitingOn,
      items: { type: "string", pattern: QUESTION_DECISION_ID_SOURCE },
      description: "Blocked: the open questions you wait on, by the decisionId bm_questions returned; the only way to wait on the owner.",
    },
    waitingFor: {
      type: "string",
      minLength: 1,
      maxLength: DELIVERING_LIMITS.waitingFor,
      description: "Blocked: the other request or Worker you wait for, and why, in one line.",
    },
    waitingOnPeers: {
      type: "array",
      minItems: 1,
      maxItems: DELIVERING_LIMITS.waitingOnPeers,
      items: { type: "string", pattern: PEER_LINK_ID_SOURCE },
      description: "Blocked, with nothing else to do: the live links you asked and wait on.",
    },
    waitingOnRequests: {
      type: "array",
      minItems: 1,
      maxItems: DELIVERING_LIMITS.waitingOnRequests,
      items: REQUEST_ID,
      description: "Blocked: the other requests you wait on.",
    },
    waitingOnBatches: {
      type: "array",
      minItems: 1,
      maxItems: DELIVERING_LIMITS.waitingOnBatches,
      items: BATCH_ID,
      description: "Blocked: your batches whose verdict you wait on.",
    },
    wakeOn: {
      type: "string",
      enum: ["all", "any"],
      description: "Blocked: wake when all are settled (default) or any.",
    },
    forPeer: {
      type: "string",
      minLength: 1,
      maxLength: DELIVERING_LIMITS.forPeer,
      description: "Finished, when your first prompt has a peer: line: what that project needs to know.",
    },
    remaining: {
      type: "array",
      minItems: 1,
      maxItems: DELIVERING_LIMITS.remaining,
      items: TEXT,
      description: "Finished after a BM-ROLLOVER: the work left, one item each.",
    },
    forNextStep: {
      type: "object",
      additionalProperties: false,
      required: ["summary"],
      description: "Finished, when your step has a next one: what its Worker needs.",
      properties: {
        summary: { type: "string", minLength: 1, maxLength: DELIVERING_LIMITS.forNextStep, description: "What this step did, and where." },
        contract: { type: "string", minLength: 1, maxLength: DELIVERING_LIMITS.forNextStep, description: "What the next step builds on." },
        remaining: { type: "string", minLength: 1, maxLength: DELIVERING_LIMITS.forNextStep, description: "What this step left." },
      },
    },
    goal: {
      type: "string",
      minLength: 1,
      maxLength: DELIVERING_LIMITS.goal,
      description: "Received (Medium or Large, outside a step): the goal as you understood it, in the owner's terms.",
    },
    acceptance: {
      type: "array",
      minItems: 1,
      maxItems: DELIVERING_LIMITS.acceptance,
      items: { type: "string", minLength: 1, maxLength: DELIVERING_LIMITS.acceptanceItem },
      description: "With goal: how the owner will know it is done, one item each.",
    },
    runtimeProof: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "what"],
      description: "Finished (Medium or Large, code changed): what you ran for real, as a user would, of what needs no login.",
      properties: {
        kind: { type: "string", enum: ["ran", "could-not-run"], description: "could-not-run is accepted and flagged." },
        what: { type: "string", minLength: 1, maxLength: DELIVERING_LIMITS.runtimeProof, description: "What you ran, or why it could not run." },
        showed: { type: "string", minLength: 1, maxLength: DELIVERING_LIMITS.runtimeProof },
      },
    },
  },
};

function boundReportRules(input: ReportInput): string[] {
  const out = tierRules(input);
  const waits =
    (input.waitingOn?.length ?? 0) > 0 ||
    input.waitingFor !== undefined ||
    (input.waitingOnPeers?.length ?? 0) > 0 ||
    (input.waitingOnRequests?.length ?? 0) > 0 ||
    (input.waitingOnBatches?.length ?? 0) > 0;
  if (input.phase === "blocked" && !waits) {
    out.push(
      "input.waitingOn: a blocked report names what it waits on: waitingOn (open questions from bm_questions), waitingOnRequests (other requests, by id), waitingOnBatches (your batches under review), waitingFor (another request or Worker) or waitingOnPeers (links you asked)",
    );
  }
  for (const field of ["waitingOn", "waitingFor", "waitingOnPeers", "waitingOnRequests", "waitingOnBatches", "wakeOn"] as const) {
    if (input.phase !== "blocked" && input[field] !== undefined) out.push(`input.${field}: only a blocked report waits; leave it out`);
  }
  if (input.phase !== "finished" && input.remaining !== undefined) out.push("input.remaining: only a finished report lists what remains; leave it out");
  if (input.phase !== "finished" && input.forNextStep !== undefined) out.push("input.forNextStep: only a finished report says what the next step needs; leave it out");
  if (input.phase !== "finished" && input.runtimeProof !== undefined) out.push("input.runtimeProof: only a finished report carries a runtime proof; leave it out");
  for (const field of ["goal", "acceptance"] as const) {
    if (input.phase !== "received" && input[field] !== undefined) out.push(`input.${field}: only a received report restates the goal; leave it out`);
  }
  (input.waitingOn ?? []).forEach((id, index) => {
    if (!id.startsWith(`q:${input.requestId}:`)) out.push(`input.waitingOn[${index}]: ${id} is not a question of ${input.requestId}`);
  });
  (input.waitingOnRequests ?? []).forEach((id, index) => {
    if (id === input.requestId) out.push(`input.waitingOnRequests[${index}]: ${id} is your own request; name what it waits on instead`);
  });
  return out;
}

/**
 * `bm_report` for a bound Worker: built and checked as the builder's, then
 * stored and delivered by the plugin. `titleOf` names the project of each
 * `waitingOnPeers` link in the `blockers` line (the link id alone by default).
 */
export function boundReportTool(titleOf?: (linkId: string) => string): AgentTool {
  return tool<ReportInput>({
    name: "bm_report",
    role: "worker",
    description:
      "Report to your Manager: paseo-bm builds your BM-REPORT and delivers it. Ask the owner with bm_questions.",
    inputSchema: BOUND_REPORT_SCHEMA,
    rules: boundReportRules,
    build: (input) => buildReport(input, titleOf),
    kinds: () => ["BM-REPORT"],
    suffix: "",
    ignored: RETIRED_REPORT_FIELDS,
  });
}
export const BOUND_REPORT_TOOL: AgentTool = boundReportTool();

/** The builder `bm_review` (an unbound Reviewer's): it returns the block to send. */
const REVIEW_BUILDER: AgentTool = tool<ReviewInput>({
  name: "bm_review",
  role: "reviewer",
  description: "Build your BM-REVIEW.",
  inputSchema: REVIEW_SCHEMA,
  rules: (input) =>
    (["checked", "notChecked"] as const).filter((key) => prose(input[key]) === "").map((key) => `input.${key}: has no text once code fences and quote marks are removed`),
  build: buildReview,
  kinds: () => ["BM-REVIEW"],
});

/** The builder `bm_answers` (an unbound Manager's): it returns the block to put in its reply. */
const ANSWERS_BUILDER: AgentTool = tool<AnswersInput>({
  name: "bm_answers",
  role: "manager",
  description: "Build the BM-ANSWERS block for the owner's answers given in your chat: put it in your reply to the owner, and the plugin delivers it to the Worker (never send it yourself).",
  inputSchema: ANSWERS_SCHEMA,
  rules: answersRules,
  build: buildAnswers,
  kinds: () => ["BM-ANSWERS"],
});

/** `bm_review` for a bound Reviewer: the builder's checks, then delivered to its Worker. */
export const BOUND_REVIEW_TOOL: AgentTool = {
  ...REVIEW_BUILDER,
  description: "Send your verdict: paseo-bm builds your BM-REVIEW and delivers it to the Worker that created you. Then end your turn in one line; do not repeat the review.",
};

/** `bm_answers` for a bound Manager: the owner's answers in its chat, proposed for this turn. */
export const BOUND_ANSWERS_TOOL: AgentTool = {
  ...ANSWERS_BUILDER,
  description: "Record the owner's answers, typed in your chat this turn, to a Worker's open questions: settled when your turn ends, only if it holds the owner's own message, then delivered to the Worker. Never relay an answer as text.",
};

/** What `bm_questions` takes (design §16.6). */
export interface QuestionsInput {
  questions: Array<{
    text: string;
    subject: string;
    class: DecisionClass;
    supersedes?: string;
    /** A fact only the owner knows (missions design §5). */
    ownerOnly?: boolean;
    options: Array<{
      key: string;
      text: string;
      effects: Array<(typeof EFFECTS)[number]>;
      recommended?: boolean;
    }>;
  }>;
}

export const QUESTIONS_FACE: ToolFace = {
  name: "bm_questions",
  role: "worker",
  description: "Ask the owner: each question opens as a decision whose answer is delivered to you, from your Main or the owner by the mission's switch. Then report blocked with waitingOn naming the open ones, unless other work can go on.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["questions"],
    properties: {
      questions: {
        type: "array",
        minItems: 1,
        maxItems: DELIVERING_LIMITS.questions,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["text", "subject", "class", "options"],
          properties: {
            text: { type: "string", minLength: 1, maxLength: MAX_DECISION_TEXT_CHARS, description: "The topic, then the question." },
            subject: { type: "string", pattern: SUBJECT_PATTERN.source, description: "A slug naming what is decided (push-backends); the same when you ask it again." },
            class: CLASS_FIELD,
            supersedes: { ...QUESTION_ID, description: "The earlier question this one asks again." },
            ownerOnly: { type: "boolean", description: "Only the owner knows it: a login, an account id, a port of their machine, a personal choice." },
            options: {
              type: "array",
              minItems: 2,
              maxItems: MAX_OPTIONS,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["key", "text", "effects"],
                properties: {
                  key: { type: "string", pattern: "^[a-h]$" },
                  text: { type: "string", minLength: 1, maxLength: MAX_DECISION_LABEL_CHARS, description: "The option and what it costs." },
                  effects: {
                    type: "array",
                    minItems: 1,
                    maxItems: EFFECTS.length,
                    items: { type: "string", enum: EFFECTS },
                    description: 'What choosing it lets you do beyond the workspace or the undoable; ["none"] for nothing of the kind.',
                  },
                  recommended: { type: "boolean", description: "True on exactly one option per question." },
                },
              },
            },
          },
        },
      },
    },
  },
};

/** What the schema cannot say about `bm_questions` (design §16.6); one line per problem. Pure. */
export function questionsRules(input: QuestionsInput): string[] {
  const out: string[] = [];
  input.questions.forEach((question, q) => {
    const path = `input.questions[${q}]`;
    const recommended = question.options.filter((option) => option.recommended === true).length;
    if (recommended !== 1) out.push(`${path}.options: exactly one option is recommended (found ${recommended})`);
    // Delivery line design §5.4, §5.6: past the review cap paseo-bm asks the owner itself; review budgets are retired.
    if (question.subject === REVIEW_CAP_SUBJECT) out.push(`${path}.subject: "${REVIEW_CAP_SUBJECT}" is a question paseo-bm itself asks the owner, once, at your request's review cap`);
    if (question.subject === LEGACY_REVIEW_BUDGET_SUBJECT) out.push(`${path}.subject: review budgets are retired: paseo-bm asks once, at the request's review cap`);
    question.options.forEach((option, o) => {
      const at = `${path}.options[${o}]`;
      const expected = String.fromCharCode(97 + o);
      if (option.key !== expected) out.push(`${at}.key: must be ${expected} (keys run a, b, c … in order)`);
      if (RECOMMENDED_MARK.test(option.text)) out.push(`${at}.text: leave out "(recommended)"; set recommended: true instead`);
      if (option.effects.includes("none") && new Set(option.effects).size > 1) out.push(`${at}.effects: "none" stands alone; leave it out when the option has effects`);
    });
  });
  return out;
}

/** `bm_tell_worker`'s face (design §16.6): the owner's words and facts to a request's Worker. */
export const TELL_WORKER_FACE: ToolFace = {
  name: "bm_tell_worker",
  role: "manager",
  description:
    "Give a request's Worker words about its own work: the owner's correction, a stop, an answer or a fact; never new work (it gets its own Worker). Delivered at its next idle moment, or held while it waits on items by id. A finished or stopped request goes on as its continuation: a new request and Worker.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["requestId", "text"],
    properties: {
      requestId: REQUEST_ID,
      text: { type: "string", minLength: 1, maxLength: DELIVERING_LIMITS.tellText, description: "The owner's words, verbatim, or the fact." },
      source: { type: "string", minLength: 1, maxLength: DELIVERING_LIMITS.tellSource, description: "Where it comes from." },
      peerLink: PEER_LINK,
      now: { type: "boolean", description: 'With about "current": the owner\'s own words from this turn that correct or stop this work, steered into the running turn at once. Never for your own facts.' },
      about: {
        type: "string",
        enum: ["current", "new"],
        description: 'Required while the request is at work. "current": about its own work; "new": anything else (refused: it gets its own Worker).',
      },
      refs: MESSAGE_REFS,
    },
  },
};

/** The bounds of `bm_create_reviewer` and `bm_rereview` (design §16.6). */
export const REVIEW_TOOL_LIMITS = { scope: 4_000, checks: 8_000, fixed: 4_000, stages: 3 } as const;
/** The stages a Reviewer can be asked to review (design §16.6). */
export const REVIEW_STAGES = ["implementation", "plan", "beads", "documents"] as const;
export type ReviewStage = (typeof REVIEW_STAGES)[number];
/** The milestones a review batch belongs to (delivery line design §5.1). */
export const REVIEW_MILESTONES = ["plan", "wave", "finished"] as const;
export type ReviewMilestone = (typeof REVIEW_MILESTONES)[number];

/** A commit, as a batch's or a re-review's `since` names it: one word, no spaces. */
const COMMIT: JsonSchema = { type: "string", minLength: 1, maxLength: 100, pattern: "^\\S+$" };

/** What `bm_create_reviewer` takes (design §16.6; delivery line design §5.1). */
export interface CreateReviewerInput {
  batchId: string;
  stages: ReviewStage[];
  scope: string;
  checks?: string;
  milestone?: ReviewMilestone;
  since?: string;
}

/**
 * The batch's milestone (delivery line design §5.1): the one given, else
 * `plan` when the stages include `plan` or `beads`, else `finished`. Pure.
 */
export function reviewMilestoneOf(input: Pick<CreateReviewerInput, "stages" | "milestone">): ReviewMilestone {
  if (input.milestone !== undefined) return input.milestone;
  return input.stages.includes("plan") || input.stages.includes("beads") ? "plan" : "finished";
}

/** `bm_create_reviewer`'s face (design §16.6): a bound Worker creates the Reviewer of one batch, within its request's review cap. */
export const CREATE_REVIEWER_FACE: ToolFace = {
  name: "bm_create_reviewer",
  role: "worker",
  description:
    "Create the Reviewer of one new milestone batch of your request. Its verdict reaches you as a delivery; you do not wait on it.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["batchId", "stages", "scope"],
    properties: {
      batchId: { ...BATCH_ID, description: "The next batch: b1, b2, … in order." },
      stages: {
        type: "array",
        minItems: 1,
        maxItems: REVIEW_TOOL_LIMITS.stages,
        items: { type: "string", enum: REVIEW_STAGES },
      },
      scope: { type: "string", minLength: 1, maxLength: REVIEW_TOOL_LIMITS.scope, description: "First implementation review: the full requested scope. Later: only new changes and affected behaviour; paseo-bm adds the delta and open findings." },
      checks: {
        type: "string",
        minLength: 1,
        maxLength: REVIEW_TOOL_LIMITS.checks,
        description: "With implementation: the affected checks and results, with still-valid earlier evidence and its source; explain any broader check.",
      },
      milestone: {
        type: "string",
        enum: REVIEW_MILESTONES,
        description: "plan (Large only, once), wave (after a planned wave) or finished (before finishing). Default: plan when the stages include plan or beads, else finished.",
      },
      since: { ...COMMIT, description: "The request's base for the first implementation review." },
    },
  },
};

/** What the schema cannot say about `bm_create_reviewer` (design §16.6); one line per problem. Pure. */
export function createReviewerRules(input: CreateReviewerInput): string[] {
  const out: string[] = [];
  if (new Set(input.stages).size !== input.stages.length) out.push("input.stages: name each stage once");
  if (input.stages.includes("implementation") && (input.checks === undefined || input.checks.trim() === "")) {
    out.push("input.checks: an implementation review needs the checks you ran and their result");
  }
  return out;
}

/** `bm_rereview`'s face (design §16.6; delivery line design §5.2, §17.2): a fresh Reviewer on the fix diff while the batch converges, within the review cap. */
export const REREVIEW_FACE: ToolFace = {
  name: "bm_rereview",
  role: "worker",
  description:
    "Ask for the re-review of a batch whose latest verdict is changes-required: a fresh Reviewer checks your fixes' diff against its blocking findings.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["batchId", "fixed"],
    properties: {
      batchId: BATCH_ID,
      fixed: { type: "string", minLength: 1, maxLength: REVIEW_TOOL_LIMITS.fixed, description: "How each blocking finding was fixed, the changed paths, and the affected checks' results." },
      since: { ...COMMIT, description: "Not needed: paseo-bm finds the diff." },
    },
  },
};

/** One fact passed on, with where it comes from (`bm_create_worker`, `bm_ask_project`). */
const CONTEXT_ITEM: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["fact", "source"],
  properties: {
    fact: { type: "string", minLength: 1, maxLength: CREATE_WORKER_LIMITS.fact },
    source: { type: "string", minLength: 1, maxLength: CREATE_WORKER_LIMITS.source, description: "Where it comes from." },
  },
};

/** The bounds of the peer tools (design §7.17.3). */
export const PEER_TOOL_LIMITS = { project: 4_096, request: 20_000, text: 8_000 } as const;

const PROJECT: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: PEER_TOOL_LIMITS.project,
  description: "Another project's workspace id or absolute folder (bm_peers lists them).",
};

/**
 * A Worker's ask about another repo (design §7.17.3; missions design §5), for
 * its own request: an `ask-main` link to its own Main. Links run only inside
 * a mission (ADR-053 decision 5): outside one the call is refused. A Main
 * lists none (owner, 2026-10-10): it gives the work a Worker in a repo of its
 * mission, or asks the owner for another mission's work
 * (`bm_owner_question` `otherMission`).
 */
const ASK_PROJECT_FACE: ToolFace = {
  name: "bm_ask_project",
  role: "worker",
  description: "In a mission: ask your Main for work or a fact in another repo, as a peer link paseo-bm delivers to it; never message agents yourself. The reply comes as a BM-DELIVERY peer-message or peer-reply.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["project", "request"],
    properties: {
      project: PROJECT,
      request: { type: "string", minLength: 1, maxLength: PEER_TOOL_LIMITS.request, description: "The ask in full: what is needed, why, and the contract you expect back." },
      kind: { type: "string", enum: ["work", "question"], description: "work (default), or question: what reading answers." },
      context: { type: "array", maxItems: CREATE_WORKER_LIMITS.contextItems, items: CONTEXT_ITEM, description: "Facts it needs." },
    },
  },
};

/**
 * The peer tools of a bound Manager or Worker (design §7.17.3; ADR-053
 * decision 5): links run inside a mission, through paseo-bm, never with a raw
 * agent message. Only a Worker lists `bm_ask_project`.
 */
function peerFaces(role: "manager" | "worker"): ToolFace[] {
  return [
    {
      name: "bm_peers",
      role,
      description:
        "The other projects and this project's peer links, newest first (a Main: also the other open missions, by the code bm_owner_question otherMission takes, and its mission's links). Read-only.",
      inputSchema: { type: "object", additionalProperties: false, properties: { project: { ...PROJECT, description: "Only the links with this project." } } },
    },
    ...(role === "worker" ? [ASK_PROJECT_FACE] : []),
    {
      name: "bm_peer_reply",
      role,
      description: "Write on a peer link you are a party to: paseo-bm delivers it to the other side at its next idle moment.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["linkId", "text"],
        properties: {
          linkId: { ...PEER_LINK, description: "The link." },
          text: { type: "string", minLength: 1, maxLength: PEER_TOOL_LIMITS.text, description: "In full sentences a newcomer to the work understands." },
          act: MESSAGE_ACT,
          refs: MESSAGE_REFS,
          close: { type: "boolean", description: "The same as act close." },
        },
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// The Main's mission tools (missions design §4; ADR-029), run by
// `server/mission-tools.ts`.
// ---------------------------------------------------------------------------

/** The bounds of the mission tools (missions design §2.1, §4). */
export const MISSION_TOOL_LIMITS = {
  name: 80,
  goal: 4_000,
  nonGoal: 300,
  nonGoals: 20,
  criterion: 500,
  evidence: 500,
  criteria: 20,
  planSteps: 30,
  planStep: 200,
  contractTitle: 200,
  contractText: 4_000,
  contractSource: 300,
  contracts: 10,
  repos: 20,
  repo: 4_096,
} as const;
/** A mission's short code: 2 to 8 capital letters or digits, a letter first. */
export const MISSION_CODE_SOURCE = "^[A-Z][A-Z0-9]{1,7}$";

const MISSION_REPO: JsonSchema = { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.repo, description: "A repository: its workspace id, or its absolute folder." };
const MISSION_REPOS: JsonSchema = { type: "array", minItems: 1, maxItems: MISSION_TOOL_LIMITS.repos, items: MISSION_REPO };
const BUDGET_VALUE: JsonSchema = { type: "integer", minimum: 0 };


/**
 * The bounds of `bm_mission_update.steps` (ADR-045 decision 1). A step's
 * request leaves room in `CREATE_WORKER_LIMITS.request` for its criteria, its
 * context for the four facts the next step is given at its start.
 */
export const LINE_STEP_LIMITS = { min: 2, max: 12, title: 70, request: 18_000, acceptance: 6, criterion: 200, context: 16 } as const;

/** `bm_mission`, `bm_mission_start`, `bm_mission_update`, `bm_answer_worker`, `bm_hold_cancel` and `bm_hold_release`: a bound Manager lists them; only a Main can use them. */
export const MISSION_TOOL_FACES: readonly ToolFace[] = [
  {
    name: "bm_mission",
    role: "manager",
    description:
      "Read your mission: charter, plan, contracts, held and active requests (Worker, phase, newest report, open questions), recent settled ones, open owner cards (m:), the switch (answers: who answers Workers' questions) and journal. Read-only.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        requestId: { ...ID, description: "One request of this mission, active or settled, in full." },
        journal: { type: "integer", minimum: 1, maximum: 50, description: "Journal lines to show (default 20)." },
      },
    },
  },
  {
    name: "bm_mission_start",
    role: "manager",
    description: "An unassigned Main's first act, in the turn of the owner's answer: record the mission they named, in their words. Recorded when the turn ends, only if it holds the owner's own message; you become its Main.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name", "code", "goal", "repos"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.name },
        code: { type: "string", pattern: MISSION_CODE_SOURCE, description: "The owner's short code." },
        goal: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.goal },
        repos: MISSION_REPOS,
      },
    },
  },
  {
    name: "bm_mission_update",
    role: "manager",
    description: "Change your mission. Written at once: plan, contracts, a new done criterion, a criterion's status open or met. Everything else, a repo added included, opens one owner card (m:), applied when the owner taps apply; transfer opens its own card.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.name },
        code: { type: "string", pattern: MISSION_CODE_SOURCE },
        goal: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.goal },
        nonGoals: {
          type: "array",
          maxItems: MISSION_TOOL_LIMITS.nonGoals,
          items: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.nonGoal },
          description: "The whole list.",
        },
        doneCriteria: {
          type: "array",
          minItems: 1,
          maxItems: MISSION_TOOL_LIMITS.criteria,
          description: "Without id: a new criterion (text). With id: its new text or its status.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string", pattern: "^D\\d{1,4}$" },
              text: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.criterion },
              status: { type: "string", enum: ["open", "met", "dropped"] },
              evidence: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.evidence, description: "For met: a request, report or commit that shows it." },
            },
          },
        },
        budget: {
          type: "object",
          additionalProperties: false,
          description: "The whole budget; a field left out has no limit, {} removes the budget.",
          properties: { requests: BUDGET_VALUE, workers: BUDGET_VALUE, reviewCalls: BUDGET_VALUE, days: BUDGET_VALUE },
        },
        plan: {
          type: "array",
          minItems: 1,
          maxItems: MISSION_TOOL_LIMITS.planSteps,
          description: "The whole plan, one line per step; a fact goes to bm_memory or a contract.",
          items: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.planStep, pattern: "^[^\\r\\n]*$" },
        },
        steps: {
          type: "array",
          minItems: LINE_STEP_LIMITS.min,
          maxItems: LINE_STEP_LIMITS.max,
          description: "A larger ask as ordered steps, each one Worker session: the owner approves them on one card, then paseo-bm runs them one at a time.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["title", "request", "acceptance"],
            properties: {
              title: { type: "string", minLength: 1, maxLength: LINE_STEP_LIMITS.title, pattern: "^[^\\r\\n]*$" },
              request: { type: "string", minLength: 1, maxLength: LINE_STEP_LIMITS.request, description: "What its Worker is to do." },
              acceptance: { type: "array", minItems: 1, maxItems: LINE_STEP_LIMITS.acceptance, items: { type: "string", minLength: 1, maxLength: LINE_STEP_LIMITS.criterion, pattern: "^[^\\r\\n]*$" }, description: "What shows it is done, one line each." },
              project: { type: "string", pattern: WORKSPACE_ID_SOURCE, description: "Its repo, when the mission has several." },
              context: { type: "array", maxItems: LINE_STEP_LIMITS.context, items: CONTEXT_ITEM },
            },
          },
        },
        contracts: {
          type: "array",
          minItems: 1,
          maxItems: MISSION_TOOL_LIMITS.contracts,
          description: "Without id: a new contract (title, providerRepo, text, source). With id: a new version (text, source) or only its status. A version stays proposed until both sides agree on a link (act agree) or you set agreed.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string", pattern: "^C\\d{1,4}$" },
              title: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.contractTitle },
              providerRepo: MISSION_REPO,
              consumerRepos: { type: "array", maxItems: MISSION_TOOL_LIMITS.repos, items: MISSION_REPO },
              text: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.contractText },
              source: { type: "string", minLength: 1, maxLength: MISSION_TOOL_LIMITS.contractSource, description: "Where it comes from." },
              status: { type: "string", enum: ["proposed", "agreed", "superseded", "withdrawn"], description: "Default proposed." },
            },
          },
        },
        repos: {
          type: "object",
          additionalProperties: false,
          properties: { add: MISSION_REPOS, remove: MISSION_REPOS },
        },
        confirmCharter: { type: "boolean", description: "Ask the owner to confirm the charter." },
        close: { type: "boolean", description: "Ask the owner to close the mission." },
        transfer: {
          type: "object",
          additionalProperties: false,
          required: ["to", "requestIds", "reason"],
          description: "Ask the owner to move requests, with their Workers, to another open mission.",
          properties: {
            to: { type: "string", pattern: "^[A-Z][A-Z0-9]{1,7}$", description: "The receiving mission's code." },
            requestIds: { type: "array", minItems: 1, maxItems: 50, items: REQUEST_ID },
            reason: { type: "string", minLength: 1, maxLength: 500, description: "Why, in one sentence the owner reads." },
          },
        },
      },
    },
  },
  {
    name: "bm_answer_worker",
    role: "manager",
    description: "As the Main, answer your Workers' open questions that the mission's switch gives you (paseo-bm tells you when one opens). Your answer reaches the Worker as yours and grants nothing, so choose only an option without effects; one with an effect is the owner's.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["requestId", "answers"],
      properties: {
        requestId: REQUEST_ID,
        answers: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["qn", "option", "why"],
            properties: {
              qn: QUESTION_ID,
              option: { type: "string", pattern: "^[a-h]$" },
              why: { type: "string", minLength: 1, maxLength: 300, description: "Why, in one line, from the mission's goal and plan." },
            },
          },
        },
      },
    },
  },
  {
    name: "bm_answer_fallback",
    role: "manager",
    description: "Resolve an open provider fallback (f:…) of your mission's request where paseo-bm names you the decider: choose now, normally switch, without asking the owner again; paseo-bm runs the switch or wait. Never create a replacement yourself; tell the owner if recovery failed.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["decisionId", "option", "why"],
      properties: {
        decisionId: { type: "string", pattern: "^f:fb-[0-9a-f]{12}$", description: "From the notice or bm_decisions." },
        option: { type: "string", enum: ["switch", "wait", "dismiss"] },
        why: { type: "string", minLength: 1, maxLength: 300, description: "Why, in one line." },
      },
    },
  },
  {
    name: "bm_hold_cancel",
    role: "manager",
    description: "Cancel a held request of your mission, or a started step paseo-bm told you has stopped: no Worker is created for it, and a started step's Worker is left alone.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["holdId", "why"],
      properties: {
        holdId: { type: "string", pattern: "^hold-\\d{8}T\\d{6,9}Z$", description: "As bm_mission lists it." },
        why: { type: "string", minLength: 1, maxLength: 300, description: "Why, in one line, for the journal." },
      },
    },
  },
  {
    name: "bm_hold_release",
    role: "manager",
    description: "Only on the owner's word: let a held request stopped while waiting (a failed finish gate, a stalled or Worker-less request it follows, the sequential slot) start anyway; the budget still holds.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["holdId", "why"],
      properties: {
        holdId: { type: "string", pattern: "^hold-\\d{8}T\\d{6,9}Z$", description: "As bm_mission lists it." },
        why: { type: "string", minLength: 1, maxLength: 300, description: "The owner's word and why it goes on, in one line." },
      },
    },
  },
];

/**
 * `bm_owner_question` (mission runtime design §4.6, ADR-033 decision 3), run
 * by `server/owner-question.ts`: the Main asks the owner with a stored
 * decision (an `m:` question in the Inbox), or records the owner's answer to
 * one typed in its chat. With `otherMission` (ADR-053 decision 5) it asks for
 * another mission's work: paseo-bm builds the card's three options and
 * carries out the one the owner chooses.
 */
export const OWNER_QUESTION_FACE: ToolFace = {
  name: "bm_owner_question",
  role: "manager",
  description: "Ask the owner what is theirs to decide, one question per call, as a stored decision they answer in the Inbox or here; never only in your reply. When the owner answers one here in words, record it in the same turn with answered; it settles at the turn's end only if the owner typed in it.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      question: { type: "string", minLength: 1, maxLength: MAX_DECISION_TEXT_CHARS, description: "To ask: the question, in the owner's language. With otherMission: the ask in full, what is needed and why." },
      otherMission: {
        type: "object",
        additionalProperties: false,
        required: ["mission"],
        description:
          "To ask for work or an answer from another mission: paseo-bm offers the owner to send your ask to that mission's Main, to add the repo to your mission, or not now, and carries out their choice. Give question only.",
        properties: {
          mission: { type: "string", pattern: MISSION_CODE_SOURCE, description: "Its code (bm_peers lists the missions)." },
          repo: { type: "string", pattern: WORKSPACE_ID_SOURCE, description: "Its repo the ask is about; needed when it has several outside your mission." },
        },
      },
      options: {
        type: "array",
        minItems: 2,
        maxItems: 5,
        description: "To ask: options you can carry out, exactly one recommended.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["label"],
          properties: { label: { type: "string", minLength: 1, maxLength: 200 }, recommended: { type: "boolean" } },
        },
      },
      class: { type: "string", enum: [...DECISION_CLASSES], description: "To ask." },
      subject: { type: "string", minLength: 1, maxLength: 60, description: "To ask: a short kebab-case subject." },
      ownerOnly: { type: "boolean", description: "To ask: a fact only the owner knows (a login, an id, a personal choice)." },
      about: {
        type: "object",
        additionalProperties: false,
        description: "To ask: the request, or the Worker's question (q:…), it is about.",
        properties: {
          requestId: REQUEST_ID,
          decisionId: { type: "string", pattern: QUESTION_DECISION_ID_SOURCE },
        },
      },
      answered: { type: "string", pattern: "^m:mis-[0-9a-f]{10}:[1-9][0-9]{0,5}$", description: "To record the owner's answer typed here: your question's m: id." },
      option: { type: "string", minLength: 1, maxLength: 20, description: "With answered: the option key the owner chose." },
      words: { type: "string", minLength: 1, maxLength: 2_000, description: "With answered: their words, when no option." },
    },
  },
};

// ---------------------------------------------------------------------------
// Project memory and the Main's bm_repo (missions design §2.5, §4, §5;
// ADR-029), run by `server/memory-tools.ts`.
// ---------------------------------------------------------------------------

/** The bounds of `bm_memory` and the Main's `bm_repo` (missions design §2.5, §4); `text` and `source` are the memory store's. */
export const MEMORY_TOOL_LIMITS = { text: 1_000, source: 300, query: 200, why: 300, subject: 80, from: 1_000_000, lines: 2_000 } as const;
/** What a Main adds to a repo's memory; a Worker adds the last three (§5). */
export const MEMORY_ADD_KINDS = ["decision", "fact", "convention", "contract"] as const;
export const WORKER_MEMORY_KINDS = ["fact", "convention", "contract"] as const;

function memoryFace(role: "manager" | "worker"): ToolFace {
  const main = role === "manager";
  return {
    name: "bm_memory",
    role,
    description: main
      ? "Read or curate the project memory of a repo of your mission: what later Workers there must know. read gives an index of the live entries; add stores one; remove retires one."
      : "Read or add to your own repo's project memory: what later Workers here must know. read gives an index of the live entries; add stores one lasting entry.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: main ? ["project", "op"] : ["op"],
      properties: {
        project: {
          type: "string",
          pattern: WORKSPACE_ID_SOURCE,
          description: main ? "A repo of your mission (bm_mission lists them)." : "Left out: your own repo.",
        },
        op: { type: "string", enum: main ? ["read", "add", "remove"] : ["read", "add"] },
        query: { type: "string", minLength: 1, maxLength: MEMORY_TOOL_LIMITS.query, description: "read: the entries holding these words, in full." },
        retired: { type: "boolean", description: "read: also retired entries." },
        kind: { type: "string", enum: main ? MEMORY_ADD_KINDS : WORKER_MEMORY_KINDS, description: "add." },
        text: { type: "string", minLength: 1, maxLength: MEMORY_TOOL_LIMITS.text, description: "add: one self-contained statement." },
        source: { type: "string", minLength: 1, maxLength: MEMORY_TOOL_LIMITS.source, description: "add: where it comes from." },
        subject: { type: "string", minLength: 1, maxLength: MEMORY_TOOL_LIMITS.subject, description: "add: its topic; a newer entry on the same subject retires it." },
        scope: { type: "string", enum: ["repo", "mission"], description: "add: repo (every later mission needs it) or mission (only this one). Default: mission for a fact or decision, else repo." },
        id: { type: "string", pattern: "^mem-[0-9a-f]{10}$", description: main ? "read: that entry in full; remove: the entry to retire." : "read: that entry in full." },
        ...(main
          ? {
              supersedes: { type: "string", pattern: "^mem-[0-9a-f]{10}$", description: "add: an entry this one replaces." },
              why: { type: "string", minLength: 1, maxLength: MEMORY_TOOL_LIMITS.why, description: "remove: why it no longer holds, in one line." },
            }
          : {}),
      },
    },
  };
}

/** `bm_memory` for a Main and a Worker, and the Main's `bm_repo`: a bound Manager lists them; only a Main can use its two. */
export const MEMORY_TOOL_FACES: readonly ToolFace[] = [
  memoryFace("manager"),
  {
    name: "bm_repo",
    role: "manager",
    description:
      "Read-only git in a repo of your mission: status, the diff stat, the last 20 commits, one file (show), or a window of a file's lines (read). Redacted and capped.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId", "action"],
      properties: {
        workspaceId: { ...WORKSPACE_ID, description: "A repo of your mission (bm_mission lists them)." },
        action: { type: "string", enum: MAIN_REPO_ACTIONS, description: "show needs file; read needs path." },
        path: { type: "string", minLength: 1, maxLength: 500, description: "read: the file, relative to the repo's folder; otherwise a sub-folder to run in." },
        file: { type: "string", minLength: 1, maxLength: 500, description: "show: a file, or HEAD:<file> as committed." },
        from: { type: "integer", minimum: 1, maximum: MEMORY_TOOL_LIMITS.from, description: "read: the first line (default 1)." },
        lines: { type: "integer", minimum: 1, maximum: MEMORY_TOOL_LIMITS.lines, description: "read: how many (default 400)." },
      },
    },
  },
  memoryFace("worker"),
];

// ---------------------------------------------------------------------------
// The Main's link tool (missions design §2.6, §4, §5), run by
// `server/peer-tools.ts`. Links run only inside a mission (ADR-053 decision
// 5): `bm_ask_mission` is retired; another mission's work goes through the
// owner (`bm_owner_question` `otherMission`).
// ---------------------------------------------------------------------------

/** The bounds of the Main's link tool (missions design §4). */
export const MISSION_LINK_LIMITS = { topic: 2_000 } as const;

/** `bm_link_workers`: a bound Manager lists it; only a Main can use it. */
export const MISSION_LINK_FACES: readonly ToolFace[] = [
  {
    name: "bm_link_workers",
    role: "manager",
    description: "Link two live Workers of your mission that must agree on something: paseo-bm opens a peer link and tells each the other and the topic.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["requestIds", "topic"],
      properties: {
        requestIds: { type: "array", minItems: 2, maxItems: 2, items: REQUEST_ID, description: "The two requests whose Workers talk." },
        topic: { type: "string", minLength: 1, maxLength: MISSION_LINK_LIMITS.topic, description: "What they must agree on." },
        refs: MESSAGE_REFS,
      },
    },
  },
];

/**
 * The tools only a bound agent has (design §16.6,
 * ADR-027 ship point C), run on the plugin server: they create agents, or
 * store and deliver what the agent built. The bound versions of `bm_report`,
 * `bm_review` and `bm_answers` take the builders' place on a bound agent's
 * list. An unbound agent — and one bound before ship point C — never lists
 * them.
 */
export const BOUND_SERVER_TOOLS: readonly ToolFace[] = [
  {
    name: "bm_create_worker",
    role: "manager",
    description:
      "Create the Worker of one new request of the owner, briefed with the request verbatim and your context (a Main: in the repo project names). Every call is a new request.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["request", "context"],
      properties: {
        request: { type: "string", minLength: 1, maxLength: CREATE_WORKER_LIMITS.request, description: "The owner's request verbatim, every sentence (a size or review they asked for included)." },
        context: {
          type: "array",
          maxItems: CREATE_WORKER_LIMITS.contextItems,
          description: "Facts that bear on it, with sources; never how to do the work. [] when none.",
          items: CONTEXT_ITEM,
        },
        peerLink: { ...PEER_LINK, description: `${PEER_LINK.description} request is then your own words of what you hand over.` },
        // Missions design §4: a Main creates its Workers in the repos of its mission.
        project: {
          type: "string",
          pattern: WORKSPACE_ID_SOURCE,
          description: "A Main: the mission's repo it works in; required when there are several.",
        },
        planStep: { type: "string", minLength: 1, maxLength: 300, description: "A Main: where it sits in the plan, one line." },
        lane: {
          type: "string",
          enum: ["new"],
          description: "Replaced by parallel, still accepted: a lane of its own in the repo.",
        },
        next: {
          type: "boolean",
          description: "A Main: new work on no request's result while one runs: held, and started next.",
        },
        parallel: {
          type: "string",
          minLength: 1,
          maxLength: 300,
          description: "A Main: why this runs in a new lane beside the running request, quoting the owner's explicit word for it in double quotes, as typed.",
        },
        after: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "string", pattern: "^(req-\\d{8}T\\d{6}Z|hold-\\d{8}T\\d{6,9}Z)$" },
          description: "A Main: requests or held entries this work depends on: held until each has finished and passed its finish gate.",
        },
      },
    },
  },
  TELL_WORKER_FACE,
  BOUND_ANSWERS_TOOL,
  BOUND_REPORT_TOOL,
  QUESTIONS_FACE,
  CREATE_REVIEWER_FACE,
  REREVIEW_FACE,
  BOUND_REVIEW_TOOL,
  ...peerFaces("manager"),
  ...peerFaces("worker"),
  ...MISSION_TOOL_FACES,
  OWNER_QUESTION_FACE,
  ...MEMORY_TOOL_FACES,
  ...MISSION_LINK_FACES,
];

/** The faces only a creation-bound `role` lists (`BOUND_SERVER_TOOLS`), in the order its list shows them. */
export function boundToolFacesFor(role: ToolRole): ToolFace[] {
  return BOUND_SERVER_TOOLS.filter((candidate) => candidate.role === role);
}

// ---------------------------------------------------------------------------

export const AGENT_TOOLS: readonly AgentTool[] = [
  tool<ReportInput>({
    name: "bm_report",
    role: "worker",
    description: "Build your BM-REPORT (and its BM-QUESTIONS when blocked). It delivers nothing itself: write the block in your reply, as the last line of its answer says, and the plugin delivers it to the agent that created you (never send it yourself).",
    inputSchema: REPORT_SCHEMA,
    rules: reportRules,
    build: buildReport,
    kinds: (input) => (input.phase === "blocked" ? ["BM-REPORT", "BM-QUESTIONS"] : ["BM-REPORT"]),
    ignored: RETIRED_REPORT_FIELDS,
    suffix: "Arguments are JSON: leave out a field you have nothing for. Returns the block. On error, fix the listed fields and call again.",
  }),
  REVIEW_BUILDER,
  ANSWERS_BUILDER,
];

/** The tools that run here, in this module: the block tools. */
export function toolsFor(role: ToolRole): AgentTool[] {
  return AGENT_TOOLS.filter((candidate) => candidate.role === role);
}

/** The faces the plugin server runs for `role` (they read or write plugin data), in the order an endpoint lists them. */
export function serverToolsFor(role: ToolRole): ToolFace[] {
  return [...WORKER_SERVER_TOOLS, ...MANAGER_SERVER_TOOLS].filter((candidate) => candidate.role === role);
}

/**
 * Every tool an endpoint lists for `role`, and the creation hook pre-approves:
 * for a bound agent (`bound`, design §16.6) its
 * creating tools first; then the role's own tools, the Worker's server-run `bm_reply` and the Manager's server-run
 * `bm_decisions`.
 */
export function toolFacesFor(role: ToolRole, bound = false): ToolFace[] {
  const own = bound ? boundToolFacesFor(role) : [];
  // A bound tool of a builder's name (bm_report, bm_review, bm_answers) takes the builder's place.
  const taken = new Set(own.map((face) => face.name));
  return [
    ...own,
    ...[
      ...toolsFor(role),
      ...WORKER_SERVER_TOOLS.filter((candidate) => candidate.role === role),
      ...MANAGER_SERVER_TOOLS.filter((candidate) => candidate.role === role),
    ].filter((face) => !taken.has(face.name)),
  ];
}

export function toolNamed(name: string): AgentTool | undefined {
  return AGENT_TOOLS.find((candidate) => candidate.name === name);
}
