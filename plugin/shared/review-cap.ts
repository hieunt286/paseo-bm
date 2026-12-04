/**
 * A request's review cap (delivery line design §5.3) and the one rule that
 * reads it, `review.over-budget` (Orchestrator design §4.1, §4.2; REQ-072),
 * which the stall pass reads (autonomy design §A.8). The review tools, the
 * Manager's notice (`overrunOf`), the stall reason, the fallback handover and
 * the Settings screen use the same cap.
 *
 * `flagsOf` is pure and deterministic: the same `RuleInput` and `RuleFacts`
 * always give the same flags, at most one flag per rule. A rule that lacks the
 * data to decide returns `state: "unknown"` rather than staying silent
 * (REQ-072d); it never turns missing data into a pass.
 *
 * What the rule reads about one request (`RuleInput`) is built on the server
 * by `ruleInputOf` (`server/request-trace.ts`) from a reconstructed trace, with
 * no pricing, no live bead lookup and no live timeline read. It keeps the agent
 * that received each message.
 *
 * This module is `shared/`: it imports no server code. What only the server
 * knows comes in `RuleFacts` — the owner's review settings, for the cap.
 */
import type { Tier, TraceRecord } from "./contracts";
import { isPluginNotice } from "./notices";
import { byAt } from "./order";
import { plural } from "./text";

// ── What the rule reads ─────────────────────────────────────────────────────

/**
 * One message in an agent's timeline. For an inbound message `agentId` is the
 * agent that RECEIVED it; for a reply, the agent that wrote it.
 */
export interface RuleMessage {
  agentId: string;
  role: TraceRecord["role"];
  at: string;
  text: string;
  truncated: boolean;
  /**
   * `user` when typed in Paseo's app, `agent` when another agent sent it. Null
   * on records written before the field existed — never read that as `user`.
   */
  origin: "user" | "agent" | null;
}

export interface RuleInput {
  traceId: string;
  requestId: string | null;
  tier: Tier | null;
  /** Null when no Reviewer turn was recorded: unknown, not zero. */
  reviewCalls: number | null;
  /**
   * The request's review grants and its milestone batches, from the request
   * registry (`ruleReviewGrantOf`): `calls`, the sum of its `{ calls: n }`
   * grants; `milestones`, its batches (delivery line design §5.3). Absent:
   * none, and one batch.
   */
  reviewGrant?: RuleReviewGrant;
  /** Every inbound message of every agent of the request, oldest first. */
  inbound: RuleMessage[];
}

/**
 * A request's review grants and milestone batches, as the rule reads them
 * (`RuleInput.reviewGrant`). An older build's `{ untilClean }` grant no longer
 * exempts any call (delivery line design §5.6).
 */
export interface RuleReviewGrant {
  /** Σ of the `{ calls: n }` grants: added to the ceiling. */
  calls: number;
  /** The request's milestone batches, M of the review cap (`reviewCapOf`); absent: one. */
  milestones?: number;
}

// ── What the rule gives ─────────────────────────────────────────────────────

/** The longest excerpt a flag's evidence carries (design §4.1). */
export const EXCERPT_MAX_CHARS = 160;

export interface FlagEvidence {
  agentId: string;
  at: string | null;
  /** `sent`: a message the agent RECEIVED (the trace record's `sent`). */
  kind: "sent";
  /** At most `EXCERPT_MAX_CHARS` characters. */
  excerpt: string;
}

export interface Flag {
  /** The one rule left: the review over its budget. */
  rule: "review.over-budget";
  severity: "info" | "warning";
  state: "raised" | "unknown";
  /** One English sentence: what was seen. */
  observed: string;
  /** One English sentence: why it matters. */
  why: string;
  evidence: FlagEvidence[];
}

export interface RuleFacts {
  /** The owner's review settings (Settings → Coordination): `review.callsPerBatch`, 3 by default (delivery line design §5.3). */
  review: { readonly callsPerBatch: number };
}

/** One line, whitespace collapsed, cut to `EXCERPT_MAX_CHARS` characters with an ellipsis. */
export function excerptOf(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(line);
  return chars.length <= EXCERPT_MAX_CHARS ? line : `${chars.slice(0, EXCERPT_MAX_CHARS - 1).join("")}…`;
}

function flag(
  rule: Flag["rule"],
  severity: Flag["severity"],
  state: Flag["state"],
  observed: string,
  why: string,
  evidence: FlagEvidence[],
): Flag {
  return {
    rule,
    severity,
    state,
    observed,
    why,
    // Oldest first, whatever order the rule found them in (a missing time first).
    evidence: [...evidence].sort(byAt).map((entry) => ({ ...entry, excerpt: excerptOf(entry.excerpt) })),
  };
}

// ── The review cap ──────────────────────────────────────────────────────────

/** Mmax: the milestone batches a request of each tier is paid for (delivery line design §5.3). */
export const REVIEW_MILESTONES_MAX: Readonly<Record<Tier, number>> = { Small: 1, Medium: 2, Large: 4 };

/**
 * A request's review cap (delivery line design §5.3): `callsPerBatch` ×
 * min(M, Mmax[tier]), where M is its milestone batches — the one being opened
 * included — and never fewer than one: a request that makes a review call has
 * a batch. At the defaults at most 3 / 6 / 12 calls, pooled across the
 * request's batches. The one function the review tools, this rule, the stall
 * reason, the Manager's notice (`overrunOf`) and the governor use; the owner's
 * granted calls (`grantedCallsOf`) are added to it by each.
 */
export function reviewCapOf(tier: Tier, milestones: number, settings: { readonly callsPerBatch: number }): number {
  return settings.callsPerBatch * Math.min(Math.max(1, milestones), REVIEW_MILESTONES_MAX[tier]);
}

/**
 * True when `calls` review calls are past `ceiling` (the cap plus the granted
 * calls). No call is exempt: an older build's `{ untilClean }` grant no longer
 * leaves any out (delivery line design §5.6). The one comparison the review
 * tools (of the calls after one more), this rule and the Manager's notice all
 * make.
 */
export function overReviewCap(calls: number, ceiling: number): boolean {
  return calls > ceiling;
}

// ── review.over-budget ──────────────────────────────────────────────────────

/** A message a Reviewer received that is not a review call (`reviewCallsOf` in `server/traces.ts`). */
const REVIEW_BLOCK = /^\s*>?\s*(?:[-*]\s*)?bm-review\b/im;

function overBudget(input: RuleInput, facts: RuleFacts): Flag | null {
  const calls = input.reviewCalls;
  if (calls === null) return null;
  const evidence: FlagEvidence[] = input.inbound
    .filter((message) => message.role === "reviewer" && !isPluginNotice(message.text) && !REVIEW_BLOCK.test(message.text))
    .map((message) => ({ agentId: message.agentId, at: message.at, kind: "sent", excerpt: message.text }));
  const why = "Review calls past the request's review cap cost time and tokens the size of the request does not justify.";
  // Design §16.8: the request's grants raise its ceiling; delivery line design §5.6: no call is exempt.
  const granted = input.reviewGrant?.calls ?? 0;
  const milestones = input.reviewGrant?.milestones ?? 1;
  if (input.tier === null) {
    // The smallest cap of any tier at these milestones: Small's.
    if (!overReviewCap(calls, reviewCapOf("Small", milestones, facts.review) + granted)) return null;
    return flag(
      "review.over-budget",
      "warning",
      "unknown",
      `The request made ${plural(calls, "review call")}, but no report gave its tier, so its review cap is not known.`,
      why,
      evidence,
    );
  }
  const cap = reviewCapOf(input.tier, milestones, facts.review);
  if (!overReviewCap(calls, cap + granted)) return null;
  const over = granted > 0 ? `over its review cap of ${cap} plus ${granted} granted` : `over its review cap of ${cap}`;
  return flag(
    "review.over-budget",
    "warning",
    "raised",
    `The ${input.tier} request made ${plural(calls, "review call")}, ${over}.`,
    why,
    evidence,
  );
}

/**
 * Every flag of one request: at most the one of `review.over-budget`. Pure:
 * reads only its two arguments and changes neither.
 */
export function flagsOf(input: RuleInput, facts: RuleFacts): Flag[] {
  return [overBudget(input, facts)].filter((entry): entry is Flag => entry !== null);
}
