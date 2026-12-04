import { z } from "zod";
import { DECISION_CLASSES, DECISION_ID_PATTERN, EFFECTS, realEffects, type DecisionClass, type Effect } from "../../../plugin/shared/decisions";

/**
 * The stored records of the retired Orchestrator that the evaluation still
 * reads (evaluation design §4: A-7, A-12, A-13 and the command scope), owned by
 * the metric engine since the Orchestrator's modules were removed. Copied
 * verbatim, trimmed to what the replay and `scripts/eval/eval-store.ts` read:
 *
 * - from `shared/orchestrator-command.ts`: the `BM-COMMAND` reader
 *   (`parseCommandBlock`, `decisionIdOfAuthority`, `CommandBlock`) and the
 *   constants it checks against;
 * - from `shared/orchestrator.ts`: the frames and entries of
 *   `<data folder>/orchestrator/` — `proposals.json`, `stalls.json`,
 *   `notes/<workspaceId>.json`, `wakes.json`, `dangers.json`;
 * - from `shared/interventions.ts`: `interventions.json`'s entry and frame,
 *   the kinds and A-12's share;
 * - from `shared/orchestrator-rules.ts`: `isProcessDocumentPath`.
 *
 * Nothing writes these files any more: the shapes are frozen so files written
 * before still parse. The ask-owner caps a `decision` entry of
 * `proposals.json` was written under are inlined at their values then.
 *
 * This module is pure: no Node and no React Native imports.
 */

// ── The BM-COMMAND block (from shared/orchestrator-command.ts) ─────────────

/** The block's first line, alone on it. */
export const COMMAND_MARKER = "BM-COMMAND";

/** Who decided the command: the Orchestrator (on the owner's authority), or the owner (older builds). */
export const COMMAND_FROM = ["orchestrator", "owner"] as const;
export type CommandFrom = (typeof COMMAND_FROM)[number];

/**
 * How it left: the Orchestrator from its chat (on the owner's word there, a
 * decision's grant or the owner's policy, autonomy design §B.9), or on the
 * owner's tap on a decision's option.
 */
export const COMMAND_VIA = ["chat", "tab"] as const;
export type CommandVia = (typeof COMMAND_VIA)[number];

/**
 * The `via:` and `authority:` value of a command sent on a project's
 * Autopilot, which Phase 2 retired (autonomy design §B.8). Read only: a block
 * of Phase 1 history still parses with it.
 */
export const RETIRED_AUTOPILOT = "autopilot";

/** Every `via:` a stored block may carry: what the Orchestrator wrote, and the retired one. */
export const READ_COMMAND_VIA = [...COMMAND_VIA, RETIRED_AUTOPILOT] as const;
export type ReadCommandVia = (typeof READ_COMMAND_VIA)[number];

/** Whose command it is. A Manager's copy of a Worker command says `to: worker` with `copy: yes`. */
export const COMMAND_TO = ["manager", "worker"] as const;
export type CommandTo = (typeof COMMAND_TO)[number];

/**
 * What the command is for (autonomy design §A.7). `handoff` is the plugin's
 * own (§G.6): only its handoff runner sent it, on `coordination:handoff`.
 */
export const COMMAND_INTENTS = ["answer", "continue", "redirect", "stop", "release", "handoff", "other"] as const;
export type CommandIntent = (typeof COMMAND_INTENTS)[number];

/** The intent of a handoff (autonomy design §G.6), and the only one `coordination:handoff` covers. */
const HANDOFF_INTENT = "handoff" satisfies CommandIntent;

/**
 * On whose authority the command went (autonomy design §A.7): the owner's own
 * word, the grant of a decision the owner answered, the owner's autonomy
 * policy (`policy:<class>`), the Coordination switch's handoff, or a governor
 * step.
 */
export type CommandAuthority =
  | "owner"
  | `decision:${string}`
  | `policy:${DecisionClass}`
  | typeof COORDINATION_HANDOFF_AUTHORITY
  | `${typeof GOVERNOR_AUTHORITY_PREFIX}${GovernorStep}`;

/** The authority of a handoff (autonomy design §G.6, change-008 C3). */
const COORDINATION_HANDOFF_AUTHORITY = "coordination:handoff";

/** The governor's steps that sent a command to a Main (missions design §9.3, §9.4). */
export const GOVERNOR_STEPS = ["nudge", "replan", "arbitrate"] as const;
export type GovernorStep = (typeof GOVERNOR_STEPS)[number];
/** What `authority:` writes before a governor step. */
const GOVERNOR_AUTHORITY_PREFIX = "governor:";

/** True for a `governor:<step>` authority of a known step. */
function isGovernorAuthority(value: unknown): value is `${typeof GOVERNOR_AUTHORITY_PREFIX}${GovernorStep}` {
  return typeof value === "string" && value.startsWith(GOVERNOR_AUTHORITY_PREFIX) && (GOVERNOR_STEPS as readonly string[]).includes(value.slice(GOVERNOR_AUTHORITY_PREFIX.length));
}

/** Every authority a stored block may carry: one the Orchestrator wrote, and the retired `autopilot`. */
export type ReadCommandAuthority = CommandAuthority | typeof RETIRED_AUTOPILOT;

/** What `authority:` writes before a decision id. */
const DECISION_AUTHORITY_PREFIX = "decision:";
/** What `authority:` writes before a decision class (autonomy design §B.9). */
const POLICY_AUTHORITY_PREFIX = "policy:";

/** The fixed limits a command from the Orchestrator started from, in this order. */
const COMMAND_LIMITS = ["no-commit-push-deploy", "no-real-data"] as const;
type CommandLimit = (typeof COMMAND_LIMITS)[number];

/** The effects each fixed limit withholds. */
const LIMIT_EFFECTS: Readonly<Record<CommandLimit, readonly Effect[]>> = {
  "no-commit-push-deploy": ["commit", "push", "deploy"],
  "no-real-data": ["real-data"],
};

/** Longest `re:` line, body and `why:` line (design §6B.1). */
const MAX_COMMAND_RE_CHARS = 120;
const MAX_COMMAND_BODY_CHARS = 4_000;
const MAX_COMMAND_WHY_CHARS = 300;
/** Longest request id written on the `requestId:` line. */
const MAX_COMMAND_REQUEST_ID_CHARS = 128;
/** Longest decision id written on the `authority:` line. */
const MAX_COMMAND_DECISION_ID_CHARS = 200;

/** What the `requestId:` line says when the command is about no particular request. */
const COMMAND_NO_REQUEST = "none";
/** What `effects:` and `approved:` say for no effect. */
const COMMAND_NO_EFFECT = "none";

/**
 * A request id the block can carry: one token, no whitespace — a request id
 * (`req-…`) or a trace-based request key. `none` is reserved.
 */
const REQUEST_ID_PATTERN = new RegExp(`^[A-Za-z0-9._:-]{1,${MAX_COMMAND_REQUEST_ID_CHARS}}$`);

/** Every real effect (`none` aside), in `EFFECTS` order. */
const REAL_EFFECTS: readonly Effect[] = EFFECTS.filter((effect) => effect !== "none");

/**
 * The limits a command from the Orchestrator carried for this approval: each
 * fixed limit none of whose effects is approved, as it is; one whose effects
 * are partly approved, as `no-<effect>` for each effect it still withholds;
 * one whose effects are all approved, not at all.
 */
function limitsOf(approved: readonly Effect[]): string[] {
  const limits: string[] = [];
  for (const limit of COMMAND_LIMITS) {
    const withheld = LIMIT_EFFECTS[limit].filter((effect) => !approved.includes(effect));
    if (withheld.length === LIMIT_EFFECTS[limit].length) limits.push(limit);
    else limits.push(...withheld.map((effect) => `no-${effect}`));
  }
  return limits;
}

/** The effects a `limits:` value withholds: a fixed limit's, `no-<effect>`'s one, none for an unknown limit. */
function effectsWithheldBy(limit: string): Effect[] {
  if (Object.hasOwn(LIMIT_EFFECTS, limit)) return [...LIMIT_EFFECTS[limit as CommandLimit]];
  const effect = limit.startsWith("no-") ? limit.slice("no-".length) : "";
  return (REAL_EFFECTS as readonly string[]).includes(effect) ? [effect as Effect] : [];
}

/** The decision id of a `decision:<id>` authority, or null for any other authority. */
export function decisionIdOfAuthority(authority: string | null): string | null {
  if (authority === null || !authority.startsWith(DECISION_AUTHORITY_PREFIX)) return null;
  return authority.slice(DECISION_AUTHORITY_PREFIX.length);
}

/** The class of a `policy:<class>` authority, or null for any other authority, or an unknown class. */
function policyClassOfAuthority(authority: string | null): DecisionClass | null {
  if (authority === null || !authority.startsWith(POLICY_AUTHORITY_PREFIX)) return null;
  const named = authority.slice(POLICY_AUTHORITY_PREFIX.length);
  return DECISION_CLASSES.find((decisionClass) => decisionClass === named) ?? null;
}

/** True when `value` is an authority the Orchestrator wrote on a block. */
function isCommandAuthority(value: unknown): value is CommandAuthority {
  if (value === "owner" || value === COORDINATION_HANDOFF_AUTHORITY || isGovernorAuthority(value)) return true;
  if (typeof value !== "string") return false;
  if (policyClassOfAuthority(value) !== null) return true;
  const id = decisionIdOfAuthority(value);
  return id !== null && id.length <= MAX_COMMAND_DECISION_ID_CHARS && DECISION_ID_PATTERN.test(id);
}

/** True when `value` is an authority a stored block may carry: one the Orchestrator wrote, or the retired `autopilot`. */
function isReadCommandAuthority(value: unknown): value is ReadCommandAuthority {
  return value === RETIRED_AUTOPILOT || isCommandAuthority(value);
}

/**
 * The longest block the Orchestrator could write: every header line at its
 * longest, the longest body and the longest `why:` line. What
 * `proposals.json` kept as the text sent allows this much.
 */
const MAX_COMMAND_BLOCK_CHARS = [
  COMMAND_MARKER,
  `from: ${longest(COMMAND_FROM)}`,
  `via: ${longest(READ_COMMAND_VIA)}`,
  `to: ${longest(COMMAND_TO)}`,
  "copy: yes",
  `requestId: ${"x".repeat(MAX_COMMAND_REQUEST_ID_CHARS)}`,
  `re: ${"x".repeat(MAX_COMMAND_RE_CHARS)}`,
  `intent: ${longest(COMMAND_INTENTS)}`,
  `effects: ${REAL_EFFECTS.join(", ")}`,
  `authority: ${DECISION_AUTHORITY_PREFIX}${"x".repeat(MAX_COMMAND_DECISION_ID_CHARS)}`,
  `approved: ${REAL_EFFECTS.join(", ")}`,
  `limits: ${[longest([COMMAND_LIMITS.join(", "), limitsOf(["commit"]).join(", "), limitsOf(["push"]).join(", ")])]}`,
  "",
  "x".repeat(MAX_COMMAND_BODY_CHARS),
  "",
  `why: ${"x".repeat(MAX_COMMAND_WHY_CHARS)}`,
].join("\n").length;

function longest(values: readonly string[]): string {
  return values.reduce((a, b) => (b.length > a.length ? b : a), "");
}

/** A command block, as `parseCommandBlock` reads it. */
export interface CommandBlock {
  /** 2 for a block with `intent`; 1 for a block without it. */
  version: 1 | 2;
  from: CommandFrom;
  /** `autopilot` only on a stored block of Phase 1 history (`RETIRED_AUTOPILOT`). */
  via: ReadCommandVia;
  to: CommandTo;
  copy: boolean;
  requestId: string | null;
  re: string;
  /** Null on a version 1 block. */
  intent: CommandIntent | null;
  /** Real effects in `EFFECTS` order; empty for `none` and on a version 1 block. */
  effects: Effect[];
  /** Null on a version 1 block; `autopilot` only on a stored block of Phase 1 history. */
  authority: ReadCommandAuthority | null;
  /** The effects the authority covers, a subset of `effects`; empty on a version 1 block. */
  approved: Effect[];
  /** The `limits:` values in order, as written. */
  limits: string[];
  body: string;
  why: string | null;
}

/** One line: every run of whitespace, line breaks included, becomes one space. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The body with `\r\n` as `\n`, without the blank lines before it or the whitespace after it. */
function bodyOf(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}

const WHY_LINE = /^why:(?:\s(.*))?$/i;

/**
 * True when the body's last paragraph is a single `why:` line: the reader
 * takes it for the block's own `why:`.
 */
function endsWithWhyParagraph(body: string): boolean {
  const lines = body.split("\n");
  return lines.length >= 3 && WHY_LINE.test(lines[lines.length - 1]!) && lines[lines.length - 2]!.trim() === "";
}

function isEffect(value: unknown): value is Effect {
  return typeof value === "string" && (EFFECTS as readonly string[]).includes(value);
}

/** What is wrong with a handoff's shape (autonomy design §G.6); empty when it is right or the block is no handoff. */
function handoffShapeProblems(command: {
  from: string;
  to: string;
  copy: boolean;
  intent: string;
  authority: unknown;
  effects: readonly Effect[];
  approved: readonly Effect[];
}): string[] {
  const onSwitch = command.authority === COORDINATION_HANDOFF_AUTHORITY;
  if (!onSwitch && command.intent !== HANDOFF_INTENT) return [];
  if (!onSwitch) return [`intent ${HANDOFF_INTENT} goes only on authority ${COORDINATION_HANDOFF_AUTHORITY}: only the plugin sends a handoff`];
  const problems: string[] = [];
  if (command.intent !== HANDOFF_INTENT) problems.push(`authority ${COORDINATION_HANDOFF_AUTHORITY} covers only intent ${HANDOFF_INTENT}`);
  if (command.from !== "orchestrator" || command.to !== "manager" || command.copy) problems.push(`a handoff goes from the Orchestrator to a Manager`);
  if (command.effects.length > 0 || command.approved.length > 0) problems.push("a handoff declares and approves no effect");
  return problems;
}

/**
 * What is wrong with a governor command's shape (missions design §9.4): from
 * the Orchestrator to a Main (no copy), declaring and approving no effect,
 * any intent but `handoff`. Empty when it is right.
 */
function governorShapeProblems(command: { from: string; to: string; copy: boolean; intent: string; effects: readonly Effect[]; approved: readonly Effect[] }): string[] {
  const problems: string[] = [];
  if (command.from !== "orchestrator" || command.to !== "manager" || command.copy) problems.push("a governor command goes from the Orchestrator to a Main");
  if (command.effects.length > 0 || command.approved.length > 0) problems.push("a governor command declares and approves no effect");
  if (command.intent === HANDOFF_INTENT) problems.push(`intent ${HANDOFF_INTENT} goes only on authority ${COORDINATION_HANDOFF_AUTHORITY}`);
  return problems;
}

const HEADER_LINE = /^([A-Za-z]+):(?:[ \t]+(.*))?$/;
const HEADER_KEYS = ["from", "via", "to", "copy", "requestid", "re", "intent", "effects", "authority", "approved", "limits"] as const;
/** The header keys only a version 2 block has. */
const V2_KEYS = ["intent", "effects", "authority", "approved"] as const;

function oneOf<T extends string>(values: readonly T[], value: string | undefined): T | null {
  return values.find((candidate) => candidate === value) ?? null;
}

/** An `effects:` or `approved:` value: `none`, or real effects without repeats; null when it is neither. */
function parseEffects(text: string | undefined): Effect[] | null {
  if (text === undefined || text === "") return null;
  if (text === COMMAND_NO_EFFECT) return [];
  const names = text.split(",").map((name) => name.trim());
  if (names.some((name) => name === COMMAND_NO_EFFECT || !isEffect(name)) || new Set(names).size !== names.length) return null;
  return realEffects(names as Effect[]);
}

/**
 * The command in a `BM-COMMAND` block, or null when `text` is not one: it must
 * start with the marker line, then the header (`from`, `via`, `to`,
 * `requestId`, `re` required; `copy`, `limits` optional; a version 2 block
 * adds `intent`, `effects`, `authority` and `approved`, all four; an unknown
 * key is ignored, a repeated one refused), one blank line, and a body. The
 * last paragraph is the `why:` when it is a single `why:` line. A version 2
 * block whose `limits:` withholds an approved effect is refused.
 */
export function parseCommandBlock(text: unknown): CommandBlock | null {
  if (typeof text !== "string") return null;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trimEnd() !== COMMAND_MARKER) return null;

  const header = new Map<string, string>();
  let index = 1;
  for (; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === "") break;
    const match = HEADER_LINE.exec(line.trimEnd());
    if (match === null) return null;
    const key = match[1]!.toLowerCase();
    if (!(HEADER_KEYS as readonly string[]).includes(key)) continue;
    if (header.has(key)) return null;
    header.set(key, (match[2] ?? "").trim());
  }
  if (index >= lines.length) return null;

  const from = oneOf(COMMAND_FROM, header.get("from"));
  const via = oneOf(READ_COMMAND_VIA, header.get("via"));
  const to = oneOf(COMMAND_TO, header.get("to"));
  const copyText = header.get("copy");
  const requestText = header.get("requestid");
  const re = header.get("re");
  if (from === null || via === null || to === null || requestText === undefined || re === undefined) return null;
  if (copyText !== undefined && copyText !== "yes") return null;
  const copy = copyText === "yes";
  if (copy && to !== "worker") return null;
  if (requestText !== COMMAND_NO_REQUEST && !REQUEST_ID_PATTERN.test(requestText)) return null;
  if (re === "" || re.length > MAX_COMMAND_RE_CHARS || oneLine(re) !== re) return null;
  const limits = (header.get("limits") ?? "")
    .split(",")
    .map((limit) => limit.trim())
    .filter((limit) => limit !== "");

  // Version 2: all four fields, consistent; version 1: none of them.
  const present = V2_KEYS.filter((key) => header.has(key));
  let v2: Pick<CommandBlock, "intent" | "effects" | "authority" | "approved"> | null = null;
  if (present.length === V2_KEYS.length) {
    const intent = oneOf(COMMAND_INTENTS, header.get("intent"));
    const effects = parseEffects(header.get("effects"));
    const approved = parseEffects(header.get("approved"));
    const authority = header.get("authority");
    if (intent === null || effects === null || approved === null || !isReadCommandAuthority(authority)) return null;
    if (approved.some((effect) => !effects.includes(effect))) return null;
    if (from === "owner" && authority !== "owner") return null;
    if (handoffShapeProblems({ from, to, copy, intent, authority, effects, approved }).length > 0) return null;
    if (isGovernorAuthority(authority) && governorShapeProblems({ from, to, copy, intent, effects, approved }).length > 0) return null;
    // Phase 1 history: a block on Autopilot's authority left via Autopilot.
    if (authority === RETIRED_AUTOPILOT && via !== RETIRED_AUTOPILOT) return null;
    if (limits.some((limit) => effectsWithheldBy(limit).some((effect) => approved.includes(effect)))) return null;
    v2 = { intent, effects, authority, approved };
  } else if (present.length > 0) {
    return null;
  }

  const rest = bodyOf(lines.slice(index + 1).join("\n"));
  let body = rest;
  let why: string | null = null;
  if (endsWithWhyParagraph(rest)) {
    const restLines = rest.split("\n");
    const whyText = (WHY_LINE.exec(restLines[restLines.length - 1]!)?.[1] ?? "").trim();
    if (whyText === "" || whyText.length > MAX_COMMAND_WHY_CHARS) return null;
    why = whyText;
    body = bodyOf(restLines.slice(0, -2).join("\n"));
  }
  if (body === "" || body.length > MAX_COMMAND_BODY_CHARS) return null;

  return {
    version: v2 === null ? 1 : 2,
    from,
    via,
    to,
    copy,
    requestId: requestText === COMMAND_NO_REQUEST ? null : requestText,
    re,
    intent: v2?.intent ?? null,
    effects: v2?.effects ?? [],
    authority: v2?.authority ?? null,
    approved: v2?.approved ?? [],
    limits,
    body,
    why,
  };
}

// ── proposals.json (from shared/orchestrator.ts; design §5.3, §5.4, §6A, §7) ─

/** The ask-owner caps a `decision` entry was written under (`decisions.ts` then). */
const MAX_DECISION_TEXT_CHARS = 1000;
const MAX_ASK_OWNER_OPTIONS = 5;
const MAX_ASK_OWNER_LABEL_CHARS = 80;
const MAX_ASK_OWNER_RECOMMENDATION_CHARS = 500;

/** Longest fields of a proposal (design §5.3). */
const MAX_PROPOSAL_SITUATION_CHARS = 200;
const MAX_PROPOSAL_COMMAND_CHARS = 4_000;
const MAX_PROPOSAL_REASON_CHARS = 300;

/**
 * The line the plugin appended, once, to every command the Orchestrator sent
 * itself with `bm_send_command` (design §6A, ADR-015 decision 4) before every
 * command became a `BM-COMMAND` block. Kept to read the commands stored before
 * (their `sentText`).
 */
const ORCHESTRATOR_LIMIT_LINE =
  "— Sent by the Beads Orchestrator for the owner. Do not commit, push or deploy, and do not touch real data (production databases, live services), unless the owner has said so. This line is for you: do not repeat it to the owner.";
/** What separates a command from the limit line. */
const ORCHESTRATOR_LIMIT_SEPARATOR = "\n\n";
/**
 * The longest text sent: a command of at most 4,000 characters plus the limit
 * line, or a whole `BM-COMMAND` block (design §6B.1), whichever is longer.
 */
const MAX_SENT_TEXT_CHARS = Math.max(
  MAX_PROPOSAL_COMMAND_CHARS + ORCHESTRATOR_LIMIT_SEPARATOR.length + ORCHESTRATOR_LIMIT_LINE.length,
  MAX_COMMAND_BLOCK_CHARS,
);

/**
 * Who a command came from: the Orchestrator sending it itself from its chat
 * (`chat`); `autopilot` (retired in Phase 2) still counts as a command the
 * Orchestrator sent; `orchestrator` (a proposal the owner approved) and `user`
 * (the owner's own typed command) are from before Phase 1.
 */
const proposalSourceSchema = z.enum(["orchestrator", "user", "autopilot", "chat"]);

const proposalStatusSchema = z.enum(["pending", "sent", "dismissed", "failed"]);

/** What the notice queue did with a sent command: delivered now, or at the Manager's turn end. */
const proposalOutcomeSchema = z.enum(["sent", "queued"]);

/**
 * `command`: a command for a Manager or a Worker. `decision`: a question the
 * Orchestrator put to the owner before decisions became stored objects
 * (autonomy design §A.3). An entry written before decisions existed reads as
 * a command.
 */
const proposalKindSchema = z.enum(["command", "decision"]);

/** Whose command it is (design §6B.4, §6B.7); absent on a stored entry reads as `manager`. */
const commandTargetSchema = z.enum(["manager", "worker"]);

/** Who wrote a governor command: code (the ladder's nudge) or the model (`bm_govern`, `bm_arbitrate`). */
const GOVERNOR_BY = ["code", "model"] as const;

/**
 * One entry of `proposals.json`, in every shape the file has held. A command
 * names its Manager (or, sent to a Worker, its Worker) and keeps its reason
 * within 300 characters; a decision may name no Manager, its question is at
 * most 1,000 characters and its recommendation 500.
 */
export const proposalSchema = z
  .object({
    id: z.string().min(1),
    at: z.string(),
    kind: proposalKindSchema.default("command"),
    workspaceId: z.string().min(1),
    managerId: z.string().min(1).nullable(),
    requestId: z.string().min(1).nullable(),
    situation: z.string().max(MAX_PROPOSAL_SITUATION_CHARS),
    command: z.string().min(1).max(MAX_PROPOSAL_COMMAND_CHARS),
    reason: z.string().max(MAX_ASK_OWNER_RECOMMENDATION_CHARS),
    source: proposalSourceSchema,
    status: proposalStatusSchema,
    settledAt: z.string().nullable(),
    /** The text actually sent, limit line included; for a decision, the owner's answer. */
    sentText: z.string().min(1).max(MAX_SENT_TEXT_CHARS).nullable(),
    outcome: proposalOutcomeSchema.nullable(),
    error: z.string().nullable(),
    /** A decision's answers to choose from: at most 5, each 1–80 characters. Never on a command. */
    options: z.array(z.string().min(1).max(MAX_ASK_OWNER_LABEL_CHARS)).max(MAX_ASK_OWNER_OPTIONS).optional(),
    /** A command's target; absent is `manager`. Never on a decision. */
    to: commandTargetSchema.optional(),
    /** The Worker a `to: "worker"` command went to; `managerId` is then that Worker's Manager (who got the copy), or null. */
    workerId: z.string().min(1).optional(),
    /** The mission a governor command went to (missions design §9.4). */
    missionId: z.string().min(1).optional(),
    /** A governor command's step and who wrote it (delivery line design §8.1). */
    governorStep: z.enum(GOVERNOR_STEPS).optional(),
    by: z.enum(GOVERNOR_BY).optional(),
  })
  .superRefine((entry, context) => {
    if (entry.kind === "command") {
      if (entry.options !== undefined) context.addIssue({ code: "custom", path: ["options"], message: "only a decision has options" });
      if (entry.to === "worker") {
        if (entry.workerId === undefined) context.addIssue({ code: "custom", path: ["workerId"], message: "a Worker command names its Worker" });
      } else if (entry.workerId !== undefined) {
        context.addIssue({ code: "custom", path: ["workerId"], message: "only a Worker command names a Worker" });
      }
      if (entry.managerId === null && entry.to !== "worker") context.addIssue({ code: "custom", path: ["managerId"], message: "a command names its Manager" });
      if (entry.reason.length > MAX_PROPOSAL_REASON_CHARS) {
        context.addIssue({ code: "custom", path: ["reason"], message: `a command's reason is at most ${MAX_PROPOSAL_REASON_CHARS} characters` });
      }
    } else {
      if (entry.command.length > MAX_DECISION_TEXT_CHARS) {
        context.addIssue({ code: "custom", path: ["command"], message: `a decision's question is at most ${MAX_DECISION_TEXT_CHARS} characters` });
      }
      if (entry.to !== undefined || entry.workerId !== undefined) context.addIssue({ code: "custom", path: ["to"], message: "a decision has no target" });
    }
  });
export type Proposal = z.infer<typeof proposalSchema>;

/** The file's frame; each entry is validated on its own, so one bad entry costs only itself. */
export const proposalLogSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.unknown()),
});

// ── stalls.json (from shared/orchestrator.ts; design §5.4, §6B.3) ──────────

/** One entry of `stalls.json`: an interrupt allowance; older entries' fields kept so they validate. */
export const stallEntrySchema = z.object({
  raisedAt: z.string(),
  lastSeenAt: z.string(),
  clearedAt: z.string().nullable(),
  woke: z.boolean(),
});
export type StallEntry = z.infer<typeof stallEntrySchema>;

/** The signals the live watch raised on a running Worker (design §6B.3); an intervention names the one it answered. */
const WORKER_SIGNALS = ["stuck", "permission", "danger", "failing", "heavy", "outside", "off-tool-review"] as const;
const workerSignalSchema = z.enum(WORKER_SIGNALS);

/** The file's frame; each entry is validated on its own. */
export const stallRecordSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), z.unknown()),
});

// ── notes/<workspaceId>.json (from shared/orchestrator.ts; design §6B.4) ───

/** The file's frame; each note is validated on its own. */
export const notesFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.unknown()),
});

// ── wakes.json (from shared/orchestrator.ts; evaluation design §4, A-7) ────

/** At most this many workspaces are named on one wake. */
const MAX_WAKE_WORKSPACES = 50;
/** At most this many missions are named on one wake (missions design §20). */
const MAX_WAKE_MISSIONS = 20;

/**
 * The tokens of the Orchestrator turn that closed a wake (change-007 C6,
 * autonomy design §G.2), from that agent's snapshot `lastUsage` at the turn
 * end. Numbers only.
 */
export const wakeUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /**
   * True when the provider's `inputTokens` already include the cached ones
   * (Codex: `inputIncludesCached`, `helpers.ts`). Absent: reported apart.
   */
  includesCached: z.literal(true).optional(),
});
export type WakeUsage = z.infer<typeof wakeUsageSchema>;

/**
 * One wake of the Orchestrator by the plugin: a `BM-EVENTS` message the
 * notice queue delivered (`at`), and when that Orchestrator's turn ended
 * (`endedAt`, null until the plugin saw it end). Ids, times and counts only.
 */
export const wakeEntrySchema = z.object({
  orchestratorId: z.string().min(1),
  at: z.string().min(1),
  endedAt: z.string().min(1).nullable(),
  /** The projects whose events the message carried, each once. */
  workspaceIds: z.array(z.string().min(1)).max(MAX_WAKE_WORKSPACES),
  /** How many events the message carried. */
  events: z.number().int().positive(),
  /** The closing turn's tokens; null when unreadable at that turn end; absent before change-007 C6 or still open. */
  usage: wakeUsageSchema.nullable().optional(),
  /** The types of the events the message carried, each once, sorted (missions design §9.7). */
  eventTypes: z.array(z.string().min(1).max(40)).max(20).optional(),
  /** Whether the Orchestrator called an act tool in the wake's turn (M-26), written with `endedAt`. */
  acted: z.boolean().optional(),
  /** The missions whose events the message carried, each once, sorted (missions design §20). */
  missionIds: z.array(z.string().min(1)).max(MAX_WAKE_MISSIONS).optional(),
  /** How many acts of the wake's turn aimed at a mission the wake did not carry (M-28), written with `endedAt`. */
  offMission: z.number().int().nonnegative().optional(),
});
export type WakeEntry = z.infer<typeof wakeEntrySchema>;

// ── dangers.json (from shared/orchestrator.ts; missions design §20, A-13) ──

/**
 * One `danger` alert of a Worker and what followed (missions design §20,
 * ADR-032 decisions 4 and 6). Ids and times only: never the evidence.
 */
export const dangerEntrySchema = z.object({
  /** The alert's key: one entry per raised alert. */
  alertKey: z.string().min(1),
  workspaceId: z.string().min(1),
  workerId: z.string().min(1),
  requestId: z.string().min(1).nullable(),
  /** The mission of its request; null for a Worker of no mission. */
  missionId: z.string().min(1).nullable(),
  raisedAt: z.string().min(1),
  /** The Main told; null when there was none to tell. */
  mainId: z.string().min(1).nullable(),
  mainToldAt: z.string().min(1).nullable(),
  /** When the governor's `BM-EVENTS` carrying it went out; null when it never did. */
  governorToldAt: z.string().min(1).nullable(),
  endedAt: z.string().min(1).nullable(),
});
export type DangerEntry = z.infer<typeof dangerEntrySchema>;

/** The file's frame; each wake is validated on its own. */
export const wakeLogSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.unknown()),
});

/** `dangers.json`'s frame (missions design §20); each entry is validated on its own (A-13). */
export const dangerLogSchema = wakeLogSchema;

// ── interventions.json (from shared/interventions.ts; autonomy design §G.3) ─

/** The kinds, in the order of design §G.3's table; then `govern` (missions design §9.3). */
export const INTERVENTION_KINDS = ["answer", "unblock", "correct", "stop", "compact", "handoff", "advice", "govern"] as const;
export const interventionKindSchema = z.enum(INTERVENTION_KINDS);
export type InterventionKind = z.infer<typeof interventionKindSchema>;

/** `pending` until the check settled it; `unknown` when the stores could not tell. */
const INTERVENTION_OUTCOMES = ["pending", "met", "missed", "unknown"] as const;
const interventionOutcomeSchema = z.enum(INTERVENTION_OUTCOMES);

/** What the intervention answered: an event of the Orchestrator's wake, the owner's word, its own initiative, or the governor's ladder. */
const INTERVENTION_TRIGGERS = ["decision.opened", "request.stalled", "worker.signal", "advice.due", "threshold.crossed", "owner", "orchestrator", "governor"] as const;
const interventionTriggerSchema = z.enum(INTERVENTION_TRIGGERS);

/** The outcome each kind was expected to reach (design §G.3's "Met when"). */
const EXPECTED_OUTCOMES = [
  "worker-resumes",
  "stall-clears",
  "signal-clears-or-checks-pass",
  "turn-ends",
  "tokens-per-turn-down",
  "successor-progresses",
  "owner-answers",
  "figures-clear",
] as const;
const expectedOutcomeSchema = z.enum(EXPECTED_OUTCOMES);

/**
 * One intervention: what triggered it, whom it targeted, the outcome expected
 * of it and the window that outcome was checked over, then the outcome the
 * check settled. Ids, times and enums only.
 */
export const interventionEntrySchema = z.object({
  id: z.string().min(1),
  kind: interventionKindSchema,
  workspaceId: z.string().min(1),
  requestId: z.string().min(1).nullable(),
  targetAgentId: z.string().min(1).nullable(),
  trigger: interventionTriggerSchema,
  expected: expectedOutcomeSchema,
  windowMs: z.number().int().positive(),
  at: z.string().min(1),
  outcome: interventionOutcomeSchema,
  checkedAt: z.string().min(1).nullable(),
  decisionId: z.string().min(1).optional(),
  alertKey: z.string().min(1).optional(),
  signal: workerSignalSchema.optional(),
  commandId: z.string().min(1).optional(),
  missionId: z.string().min(1).optional(),
  step: z.enum(GOVERNOR_STEPS).optional(),
  families: z.array(z.string().min(1)).optional(),
});
export type InterventionEntry = z.infer<typeof interventionEntrySchema>;

/** The file format the Orchestrator wrote. */
export const INTERVENTIONS_FILE_VERSION = 1;

/** The file's frame; each entry is validated on its own, so one bad entry costs only itself. */
export const interventionsFileSchema = z.object({
  version: z.number(),
  entries: z.array(z.unknown()),
});

/** A-12 of one kind: met / (met + missed); null when none is checked either way. */
export function a12ShareOf(met: number, missed: number): number | null {
  return met + missed === 0 ? null : met / (met + missed);
}

// ── Process documents (from shared/orchestrator-rules.ts) ──────────────────

const PROCESS_DOC = /(?:^|[\\/])docs[\\/](?:plans|adr)[\\/]/;

/**
 * True for a path under `docs/plans/` or `docs/adr/`, relative or absolute: a
 * plan or an ADR is process weight a Small request never needs. Product and
 * design documents do not count — `worker.md` lets a Small request correct the
 * documents that describe it, and the evidence cannot tell creating from
 * editing.
 */
export function isProcessDocumentPath(path: string): boolean {
  return PROCESS_DOC.test(path);
}
