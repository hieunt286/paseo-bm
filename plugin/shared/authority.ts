/**
 * The authority resolver (ADR-053 decision 3; mission runtime design §4.1):
 * one pure function names who decides a decision — the mission's Main or the
 * owner. It is the only place these rules live; `bm_answer_worker`,
 * `bm_answer_fallback`, the mission state and the owner's views ask it.
 *
 * Rules, the first that holds:
 * 1. Always the owner's: an `ownerOnly` fact; an `m:` decision (the Main's
 *    own question or a mission card); an `o:`, `r:` or `h:` decision (`r:`
 *    is the owner's correction of an answer); an option carrying a prepared
 *    change of the owner's settings or the mission.
 * 2. `f:` of a mission request → its Main (ADR-040); outside a mission → the
 *    owner.
 * 3. `q:` of a mission request whose class the mission's switch gives the
 *    Main (`mainAnswersClass`: `technical` → scope, preference,
 *    reversible-technical; `effects` → also security, data, release, cost,
 *    dependency, environment) → the Main, when one of its options settles it
 *    without effect; a question whose every option carries an effect (a push
 *    or a merge request included) is the owner's (`mission-effects`).
 * 4. Anything else → the owner.
 *
 * The Main's answer grants nothing (`answerDecision`: no grant for `by:
 * main`), so wherever it is named it may choose only an option without
 * effect (`withoutEffects`, delivery line design §7.1); an effect is left to
 * the owner's answer, a push or merge request to the integration card. The
 * repo policy (cells, levels, shadow), the challenger and precedents are not
 * consulted. The owner may answer any open decision at any time; a decider
 * other than the owner never hides the owner's card.
 *
 * This module is `shared/`: no Node and no React Native imports.
 */
import { mainAnswersClass, type AnswerSwitch } from "./autonomy";
import { carriesPreparedChange, decisionClassOf, decisionKindOf, type Decision, type DecisionOption } from "./decisions";

/** `code` and `orchestrator` are no rule's any more (ADR-053); kept so stored mission states still parse. */
export const DECIDERS = ["code", "main", "orchestrator", "owner"] as const;
export type Decider = (typeof DECIDERS)[number];

/** What the resolver reads besides the decision. Every function is pure for the call. */
export interface AuthorityFacts {
  /** The mission of a request, or null. */
  missionOf(requestId: string | null): string | null;
  /** The mission's switch: who answers its Workers' questions (ADR-053 decision 3). */
  answersOf(missionId: string): AnswerSwitch;
}

export type AuthorityRule = "owner-only" | "owner-kind" | "prepared-change" | "mission-effects" | "mission-switch" | "mission-fallback" | "owner";

export interface DeciderOf {
  decider: Decider;
  rule: AuthorityRule;
  /** No rule recommends since ADR-053 (no shadow cell): always false; kept for the readers' shapes. */
  recommend: boolean;
  /** Why, in one line, for the owner's views and refusals. */
  why: string;
  /** Rules 2 and 3: the Main may choose only an option with no effect (its answer grants none). */
  withoutEffects?: true;
}

/** The decision fields the resolver reads. */
export type AuthorityDecision = Pick<Decision, "id" | "workspaceId" | "requestId" | "options" | "class" | "subject" | "ownerOnly">;

/** True for an `m:` mission decision id (kept here so `shared/` needs no server module). */
export function isMissionDecisionIdShape(id: string): boolean {
  return /^m:mis-[0-9a-f]{10}:[1-9]\d{0,5}$/.test(id);
}

const owner = (rule: AuthorityRule, why: string): DeciderOf => ({ decider: "owner", rule, recommend: false, why });

/**
 * Whether choosing `option` leaves no effect to hold (delivery line design
 * §7.1): it declares none, and a command it carries approves none. Pure.
 */
export function settlesWithoutEffect(option: Pick<DecisionOption, "effects" | "action">): boolean {
  return heldEffectsOf(option).length === 0;
}

/** The effects choosing `option` leaves to hold: those it declares and those a command it carries approves, `none` left out. Pure. */
export function heldEffectsOf(option: Pick<DecisionOption, "effects" | "action">): string[] {
  const approved = option.action?.kind === "command" ? option.action.effects : [];
  return [...new Set([...option.effects, ...approved])].filter((effect) => effect !== "none");
}

/** Who decides `decision` (ADR-053 decision 3; see the module comment). Pure. */
export function deciderOf(decision: AuthorityDecision, facts: AuthorityFacts): DeciderOf {
  if (decision.ownerOnly === true) return owner("owner-only", "a fact only the owner knows");
  if (isMissionDecisionIdShape(decision.id)) return owner("owner-kind", "a mission card or the Main's question: the owner's");
  const kind = decisionKindOf(decision.id);
  if (kind !== "question" && kind !== "fallback") return owner("owner-kind", "the owner's by its kind");
  if (carriesPreparedChange(decision)) return owner("prepared-change", "an option changes settings or the mission: the owner's");
  const missionId = facts.missionOf(decision.requestId);
  if (kind === "fallback") {
    if (missionId === null) return owner("owner", "a fallback incident outside a mission is the owner's");
    return { decider: "main", rule: "mission-fallback", recommend: false, withoutEffects: true, why: "the mission's Main resolves its request's fallback" };
  }
  // A Worker's question (q:).
  if (missionId === null) return owner("owner", "a question outside a mission is the owner's");
  const decisionClass = decisionClassOf(decision);
  const answers = facts.answersOf(missionId);
  if (!mainAnswersClass(answers, decisionClass)) return owner("owner", `the mission's switch (${answers}) leaves ${decisionClass} questions to the owner`);
  // Delivery line design §7.1: the Main's answer grants nothing, so it settles only an option with no effect.
  if (!decision.options.some(settlesWithoutEffect)) {
    return owner("mission-effects", `every option of this ${decisionClass} question carries an effect only the owner's answer covers`);
  }
  return { decider: "main", rule: "mission-switch", recommend: false, withoutEffects: true, why: `the mission's switch (${answers}) has its Main answer ${decisionClass} questions with an option without effect` };
}
