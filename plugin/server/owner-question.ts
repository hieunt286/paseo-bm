/**
 * The Main asks the owner with a stored decision (mission runtime design
 * §4.6, ADR-033 decision 3, REQ-205): `bm_owner_question`.
 *
 * - **Ask** `{ question, options[2–5] (one recommended), class, subject?,
 *   ownerOnly? }`: an `m:` decision on the Main's mission (`m:<missionId>:<n>`),
 *   asked by the plugin on the Main's behalf (`askedBy.agentId` the Main),
 *   options `a`, `b`, … with no action — the owner's Inbox card. A journal
 *   `decision` line names it.
 * - **One card per question** (delivery line design §7.2): an ask that repeats
 *   an unsettled `q:` of the mission's roster — named by `about.decisionId`,
 *   or of the same request (`about.requestId`, else the roster's only active
 *   one) with an equal subject or the same text (`sameQuestionText`) — is
 *   refused before anything is stored; the Main's recommended option (matched
 *   by exact label, else by key) is written as that `q:`'s `prediction.main`
 *   instead (`withMainPrediction`), at every level.
 * - **Answered** `{ answered: m:…, option | words }`: the owner's answer typed
 *   in the Main's chat, proposed for the current turn and settled at its end
 *   (`settleOwnerQuestionAnswers`, from the materialiser) only when the turn
 *   holds an owner-typed message — as `bm_answers` does for Worker questions.
 *
 * - **Another mission's work** `{ question, otherMission: { mission, repo? } }`
 *   (ADR-053 decision 5; links run only inside a mission): the `m:` card
 *   `otherMissionCardOf` builds — what the Main needs from that open mission
 *   about one of its repos outside the caller's mission (`repo`, needed when
 *   there are several), with three options paseo-bm carries out on the
 *   owner's tap: send the ask to that mission's Main as the owner's request,
 *   add the repo to this mission, not now. The same ask to the same mission
 *   while its card is open is refused.
 *
 * An answer on the card goes through `decisions.answer` → `applyMissionDecision`,
 * which journals it and tells the Main. Never throws.
 */
import type { ToolCaller } from "./agent-bindings";
import { OWNER_QUESTION_FACE, schemaIssues } from "../shared/bm-tools";
import { MAX_ANSWER_REASON_CHARS, MAX_DECISION_TEXT_CHARS, UNSETTLED_STATUSES, answerDecision, decisionKindOf, type Decision, type DecisionClass, type DecisionOption } from "../shared/decisions";
import type { ServerToolAnswer, ServerTools } from "./decision-tools";
import { createMissionDecisionStore, isMainQuestion, missionOfDecisionId } from "./mission-decisions";
import { createMissionStore, journalQuietly, type Mission } from "./mission-store";
import { MISSION_NOT_BOUND_MESSAGE, NOT_A_MAIN_MESSAGE, applyMissionDecision, missionOfMain, otherMissionCardOf, otherMissionQuestionOf, withMainPrediction } from "./mission-tools";
import { createMissionRoster } from "./mission-roster";
import { repoKeyOf } from "./placements";
import { createDecisionStore } from "./decision-store";
import { sameQuestionText } from "./decision-materialiser";
import { redactText } from "./collector";
import { errorText } from "./rpc-kit";
import { actingTools, answered, boundAs, fixThese, refused, withoutNulls } from "./tool-kit";

const NOTHING = "Nothing was recorded.";
const OPTION_KEYS = ["a", "b", "c", "d", "e"] as const;

interface OwnerQuestionInput {
  question?: string;
  options?: Array<{ label: string; recommended?: boolean }>;
  class?: DecisionClass;
  subject?: string;
  ownerOnly?: boolean;
  about?: { requestId?: string; decisionId?: string };
  otherMission?: { mission: string; repo?: string };
  answered?: string;
  option?: string;
  words?: string;
}

/** The owner's answers a Main proposed in a turn, held until that turn ends. */
interface ProposedOwnerAnswer {
  decisionId: string;
  optionKey: string | null;
  words: string | null;
}
const proposals = new Map<string, { startedAt: string; list: ProposedOwnerAnswer[] }>();

export interface OwnerQuestionDeps {
  home: () => string;
  log: (message: string) => void;
  now?: () => Date;
  /** The start of a Main's current turn, to tie a proposed answer to it; null when unknown. */
  turnStartOf?: (agentId: string) => string | null;
}

/**
 * The unsettled Worker's question of the mission's roster the ask repeats
 * (delivery line design §7.2), or null: `about.decisionId` when it is one;
 * else, in the request named (`about.requestId`, the request of
 * `about.decisionId`, or the roster's only active one), a `q:` of an equal
 * subject or the same text. Reasons for an `about` that names nothing of the
 * mission. Throws when a store cannot be read.
 */
function repeatedQuestionOf(home: string, mission: Mission, input: OwnerQuestionInput, log: (message: string) => void): { repeated: Decision | null } | { reasons: string[] } {
  const roster = createMissionRoster(home).list(mission.missionId);
  const about = input.about ?? {};
  const named = about.decisionId === undefined ? null : about.decisionId.slice(2, about.decisionId.lastIndexOf(":"));
  const reasons: string[] = [];
  if (about.requestId !== undefined && !roster.some((entry) => entry.requestId === about.requestId)) reasons.push(`about.requestId: ${about.requestId} is not a request of mission ${mission.code} (bm_mission lists them)`);
  if (named !== null && !roster.some((entry) => entry.requestId === named)) reasons.push(`about.decisionId: ${about.decisionId} is not a question of mission ${mission.code}'s requests`);
  if (about.requestId !== undefined && named !== null && named !== about.requestId) reasons.push(`about: ${about.decisionId} is not a question of ${about.requestId}`);
  if (reasons.length > 0) return { reasons };
  const active = roster.filter((entry) => entry.state === "active");
  const requestId = about.requestId ?? named ?? (active.length === 1 ? active[0]!.requestId : null);
  const entry = roster.find((candidate) => candidate.requestId === requestId);
  if (entry === undefined) return { repeated: null };
  const open = createDecisionStore(home, { log })
    .list({ workspaceId: entry.workspaceId, requestId: entry.requestId, statuses: UNSETTLED_STATUSES })
    .filter((decision) => decisionKindOf(decision.id) === "question");
  const explicit = open.find((decision) => decision.id === about.decisionId);
  if (explicit !== undefined) return { repeated: explicit };
  const repeated = open.find((decision) => (input.subject !== undefined && decision.subject === input.subject) || sameQuestionText(decision.question, input.question!));
  return { repeated: repeated ?? null };
}

/** The bound Manager's `bm_owner_question` (see the module comment). */
export function createOwnerQuestionTools(deps: OwnerQuestionDeps): ServerTools {
  const now = deps.now ?? (() => new Date());
  const run = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const main = boundAs(caller, "manager");
    if (main === null) return refused(MISSION_NOT_BOUND_MESSAGE);
    const input = withoutNulls(raw ?? {}) as OwnerQuestionInput;
    const issues = schemaIssues(OWNER_QUESTION_FACE.inputSchema, input);
    if (issues.length > 0) return fixThese("bm_owner_question", issues);
    const home = deps.home();
    const mission = missionOfMain(home, main);
    if (mission === null) return refused(NOT_A_MAIN_MESSAGE);
    const store = createMissionDecisionStore(home);

    if (input.answered !== undefined) {
      const reasons: string[] = [];
      if (input.question !== undefined || input.options !== undefined) reasons.push("answered: record an answer or ask a question, not both");
      if ((input.option === undefined) === (input.words === undefined)) reasons.push("answered: give the option the owner chose or their words, exactly one");
      const decision = store.get(input.answered);
      if (decision === null || missionOfDecisionId(input.answered) !== mission.missionId || !isMainQuestion(decision)) reasons.push(`answered: ${input.answered} is not a question of yours on mission ${mission.code}`);
      else if (decision.status !== "open") reasons.push(`answered: ${input.answered} is ${decision.status} already`);
      else if (input.option !== undefined && !decision.options.some((option) => option.key === input.option)) reasons.push(`option: ${input.answered} has no option ${input.option}`);
      if (reasons.length > 0) return fixThese("bm_owner_question", reasons);
      const startedAt = (deps.turnStartOf ?? (() => null))(main.agentId!);
      if (startedAt === null) return refused(`paseo-bm cannot tie this answer to your current turn; tell the owner to answer on the card. ${NOTHING}`);
      const held = proposals.get(main.agentId!);
      const list = (held?.startedAt === startedAt ? held.list : []).filter((entry) => entry.decisionId !== input.answered);
      proposals.set(main.agentId!, { startedAt, list: [...list, { decisionId: input.answered, optionKey: input.option ?? null, words: input.words ?? null }] });
      return answered({ proposed: input.answered });
    }

    // ADR-053 decision 5: another mission's work goes through the owner.
    if (input.otherMission !== undefined) return askOtherMission(home, mission, main.agentId!, input, now().toISOString(), deps.log);

    const reasons: string[] = [];
    if (input.question === undefined) reasons.push("question: required to ask");
    if (input.options === undefined) reasons.push("options: required to ask");
    if (input.class === undefined) reasons.push("class: required to ask");
    if (input.options !== undefined && input.options.filter((option) => option.recommended === true).length !== 1) reasons.push("options: exactly one must be recommended");
    if (reasons.length > 0) return fixThese("bm_owner_question", reasons);
    const at = now().toISOString();

    // Delivery line design §7.2: one card per question.
    let repeat: ReturnType<typeof repeatedQuestionOf>;
    try {
      repeat = repeatedQuestionOf(home, mission, input, deps.log);
    } catch (error) {
      return refused(`paseo-bm could not read your mission's questions (${errorText(error)}); try again in a moment. ${NOTHING}`);
    }
    if ("reasons" in repeat) return fixThese("bm_owner_question", repeat.reasons);
    if (repeat.repeated !== null) return attachRecommendation(home, repeat.repeated, input, at, deps.log);

    const options: DecisionOption[] = input.options!.map((option, index) => ({
      key: OPTION_KEYS[index]!,
      label: redactText(option.label).trim(),
      recommended: option.recommended === true,
      effects: [],
    }));
    const decision: Decision = {
      id: store.nextId(mission.missionId),
      workspaceId: mission.missionId,
      requestId: null,
      askedBy: { role: "plugin", agentId: main.agentId },
      askedAt: at,
      round: null,
      question: redactText(input.question!).trim(),
      subject: input.subject ?? null,
      class: input.class!,
      options,
      status: "open",
      settledAt: null,
      needsConfirmation: null,
      answer: null,
      grant: null,
      delivery: null,
      supersedes: null,
      supersededBy: null,
      ...(input.ownerOnly === true ? { ownerOnly: true } : {}),
    };
    try {
      store.open(decision);
    } catch (error) {
      return refused(`The question could not be stored: ${errorText(error)}. ${NOTHING}`);
    }
    const first = decision.question.split("\n")[0]!.replace(/\s+/g, " ");
    journalQuietly(createMissionStore(home), mission.missionId, { kind: "decision", by: "main", text: `The Main asked the owner (${decision.id}): ${first.length <= 200 ? first : `${first.slice(0, 199)}…`}`, ref: decision.id }, deps.log);
    return answered({ decisionId: decision.id });
  };
  return actingTools([OWNER_QUESTION_FACE], { bm_owner_question: run }, NOTHING);
}

/**
 * `bm_owner_question` with `otherMission` (ADR-053 decision 5): the owner's
 * card for another mission's work (`otherMissionCardOf`), or why not — no
 * ask, fields paseo-bm builds itself, an unknown, closed or own mission, a
 * repo of the caller's mission or of none of that mission's, several repos
 * and none named, the same ask already on an open card. Never throws.
 */
function askOtherMission(home: string, mission: Mission, mainId: string, input: OwnerQuestionInput, at: string, log: (message: string) => void): ServerToolAnswer {
  const reasons: string[] = [];
  if (input.question === undefined) reasons.push("question: required with otherMission: the ask in full");
  for (const field of ["options", "class", "ownerOnly", "about"] as const) {
    if (input[field] !== undefined) reasons.push(`${field}: leave it out with otherMission; paseo-bm builds the card's options`);
  }
  if (reasons.length > 0) return fixThese("bm_owner_question", reasons);
  const { mission: code, repo: named } = input.otherMission!;
  const missions = createMissionStore(home);
  const entry = missions.byCode(code);
  const target = entry === null ? null : missions.get(entry.missionId);
  if (target === null) return fixThese("bm_owner_question", [`otherMission.mission: unknown mission ${code} (bm_peers lists the missions)`]);
  if (target.missionId === mission.missionId) return fixThese("bm_owner_question", [`otherMission.mission: ${code} is your own mission; give the work a Worker with bm_create_worker`]);
  if (target.state !== "open") return fixThese("bm_owner_question", [`otherMission.mission: mission ${code} is closed`]);
  const own = new Set(mission.charter.repos.map((repo) => repoKeyOf(home, repo)));
  const outside = target.charter.repos.filter((repo) => !own.has(repoKeyOf(home, repo)));
  let repo: string;
  if (named !== undefined) {
    const key = repoKeyOf(home, named);
    if (own.has(key)) return fixThese("bm_owner_question", [`otherMission.repo: ${named} is a repo of your mission; give the work a Worker with bm_create_worker`]);
    const found = target.charter.repos.find((candidate) => repoKeyOf(home, candidate) === key);
    if (found === undefined) return fixThese("bm_owner_question", [`otherMission.repo: ${named} is not a repo of mission ${code} (${target.charter.repos.join(", ") || "none"})`]);
    repo = found;
  } else if (outside.length === 1) {
    repo = outside[0]!;
  } else if (outside.length === 0) {
    return fixThese("bm_owner_question", [`otherMission: mission ${code} works in no repo outside your mission; give the work a Worker with bm_create_worker`]);
  } else {
    return fixThese("bm_owner_question", [`otherMission.repo: mission ${code} works in ${outside.join(", ")}; name the one the ask is about`]);
  }
  const text = redactText(input.question!).trim();
  // The card shows the ask whole, never cut: the owner approves exactly what `send` delivers.
  const room = MAX_DECISION_TEXT_CHARS - otherMissionQuestionOf(mission, target, repo, "").length;
  const shown = otherMissionQuestionOf(mission, target, repo, text).length;
  if (shown > MAX_DECISION_TEXT_CHARS) {
    return fixThese("bm_owner_question", [`question: the owner's card shows your ask whole in at most ${MAX_DECISION_TEXT_CHARS} characters with its header and quote marks; this one needs ${shown}. Shorten the ask by ${shown - MAX_DECISION_TEXT_CHARS} characters (about ${room} fit)`]);
  }
  const store = createMissionDecisionStore(home);
  // One card per ask: the same ask to the same mission while its card is open.
  const same = store
    .list(mission.missionId, UNSETTLED_STATUSES)
    .find((decision) => decision.options.some((option) => option.action?.kind === "mission-ask" && option.action.to === target.missionId && sameQuestionText(option.action.text, text)));
  if (same !== undefined) return refused(`Refused: your card ${same.id} already asks the owner this. ${NOTHING}`);
  const decision = otherMissionCardOf(mission, target, repo, text, { id: store.nextId(mission.missionId), mainId, at, subject: input.subject ?? null });
  try {
    store.open(decision);
  } catch (error) {
    return refused(`The question could not be stored: ${errorText(error)}. ${NOTHING}`);
  }
  const first = text.split("\n")[0]!.replace(/\s+/g, " ");
  journalQuietly(missions, mission.missionId, { kind: "decision", by: "main", text: `The Main asked the owner (${decision.id}) for mission ${target.code}'s work: ${first.length <= 200 ? first : `${first.slice(0, 199)}…`}`, ref: decision.id }, log);
  return answered({ decisionId: decision.id, mission: target.code, repo });
}

/**
 * The refusal of an ask that repeats the Worker's question `repeated`
 * (delivery line design §7.2), the Main's recommendation written on it as
 * `prediction.main` when its recommended option matches one of the question's
 * — by exact label, else by key — and none is recorded yet. Never throws.
 */
function attachRecommendation(home: string, repeated: Decision, input: OwnerQuestionInput, at: string, log: (message: string) => void): ServerToolAnswer {
  const index = input.options!.findIndex((option) => option.recommended === true);
  const label = redactText(input.options![index]!.label).replace(/\s+/g, " ").trim();
  const reason = label.length <= MAX_ANSWER_REASON_CHARS ? label : `${label.slice(0, MAX_ANSWER_REASON_CHARS - 1)}…`;
  const matched = repeated.options.find((option) => option.label.trim() === label) ?? repeated.options.find((option) => option.key === OPTION_KEYS[index]);
  const head = `Refused: the Worker's question ${repeated.id} already asks the owner this.`;
  if (matched === undefined) return refused(`${head} Your recommendation (${reason}) names none of its options, so nothing is attached; give it in your reply to the owner. Nothing new was stored.`);
  const earlier = repeated.prediction?.main ?? null;
  if (earlier !== null) return refused(`${head} Your earlier recommendation (${earlier.optionKey} — ${earlier.reason}) stays attached to it. Nothing new was stored.`);
  try {
    const mutation = createDecisionStore(home, { log }).transition(
      repeated.id,
      (current) =>
        UNSETTLED_STATUSES.includes(current.status) && (current.prediction?.main ?? null) === null
          ? { ok: true, decision: withMainPrediction(current, { optionKey: matched.key, reason, at }) }
          : { ok: false, refusal: "invalid-answer", message: `${current.id} is ${current.status} or holds a recommendation already` },
      repeated.workspaceId,
    );
    if (mutation.status !== "updated") return refused(`${head} Your recommendation could not be attached. Nothing new was stored.`);
  } catch (error) {
    return refused(`${head} Your recommendation could not be attached (${errorText(error)}). Nothing new was stored.`);
  }
  return refused(`${head} Your recommendation (${matched.key} — ${reason}) is attached to it. Nothing new was stored.`);
}

/**
 * At a Main's turn end (the materialiser): the owner's answers it proposed in
 * that turn, settled `by: owner`, `via: chat-manager` only when the turn holds
 * an owner-typed message (`ownerTyped`), then journaled (§4.6); dropped with a
 * log line otherwise. Returns the decisions settled. Never throws.
 */
export async function settleOwnerQuestionAnswers(
  agentId: string,
  startedAt: string | null,
  ownerTyped: boolean,
  deps: { home: string; log: (message: string) => void; now?: () => Date },
): Promise<Decision[]> {
  const held = proposals.get(agentId);
  proposals.delete(agentId);
  if (held === undefined || held.list.length === 0) return [];
  if (held.startedAt !== startedAt) return [];
  if (!ownerTyped) {
    deps.log(`[paseo-bm] the Main ${agentId} recorded answers to its own questions (${held.list.map((entry) => entry.decisionId).join(", ")}) in a turn without the owner's words; nothing was settled.`);
    return [];
  }
  const settled: Decision[] = [];
  const at = (deps.now ?? (() => new Date()))();
  const store = createMissionDecisionStore(deps.home);
  for (const entry of held.list) {
    try {
      const mutation = store.transition(entry.decisionId, (current) => answerDecision(current, { via: "chat-manager", optionKey: entry.optionKey, words: entry.words, at: at.toISOString() }));
      if (mutation.status !== "updated") continue;
      settled.push(mutation.decision);
      // Journaled; the Main recorded it itself, so it is not told again.
      await applyMissionDecision(mutation.decision, { home: deps.home, now: at, log: deps.log, quiet: true });
    } catch (error) {
      deps.log(`[paseo-bm] the owner's answer to ${entry.decisionId} could not be settled: ${errorText(error)}`);
    }
  }
  return settled;
}
