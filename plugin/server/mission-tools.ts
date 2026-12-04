/**
 * The Main's mission tools (missions design §4, §4.1; ADR-029; REQ-184,
 * REQ-191): the owner creates and names a mission, the Main keeps its charter.
 *
 * | Tool | Does |
 * |---|---|
 * | `bm_mission` | reads the caller's mission (delivery line design §18.3): charter, plan, contracts, roster (each active request's repo, Worker, phase, newest report and open questions; each settled one as one line, the newest `MISSION_SETTLED_SHOWN`, with `settledMore` when there are others), the open `m:` cards, the mission's switch (`answers`: who answers its Workers' questions, ADR-053), the newest `MISSION_JOURNAL_SHOWN` journal lines (input `journal` asks for up to 50); input `requestId` adds that request in full as `request`, settled or not |
 * | `bm_mission_start` | an unassigned Main in the Missions home proposes the mission the owner named (`proposed-mission-starts.ts`); `settleMissionStart` records it at the turn's end only when the turn holds the owner's own message (the decision materialiser), then binds, labels and titles the Main |
 * | `bm_mission_update` | writes the free changes at once (plan, contracts, new criteria, a criterion's status open or met), each with a journal line; everything else — a repo added included (ADR-053) — opens one `m:` decision whose "apply" option carries the change |
 * | `bm_answer_worker` | answers open `q:` questions of the mission's requests whose decider is the Main by the mission's switch (ADR-053, `deciderOf`): `by: main`, `via: main`, no grant on the decision, handed to `onSettled` (the Worker gets it cited as the Main's). Refused for a question someone else decides, an option that declares an effect (the Main's answer grants none), a settled one, a request of another mission |
 *
 * **The owner's card.** An `m:<missionId>:<n>` decision lives in the
 * mission's own store (`mission-decisions.ts`), asked by `plugin` with the
 * Main's id, with the mission id as its `workspaceId`. Its "apply" option
 * carries the prepared action `mission-change` (`shared/mission-change.ts`);
 * only `decisions.answer` answers it (`decision-rpc.ts`), which checks the
 * change again first (`missionAnswerRefusalsOf`, nothing written on a
 * refusal) and has it applied after the owner's answer is recorded
 * (`applyMissionDecision`), which tells the mission's current Main what the
 * owner decided (an outbox `message` in the Main's workspace). No agent tool,
 * policy or precedent reads that store, and `answerDecision` refuses any
 * answerer but the owner on it. The card for another mission's work
 * (`otherMissionCardOf`, ADR-053 decision 5) is answered the same way: its
 * `send` option carries `mission-ask`, its `add` option a `mission-change`.
 *
 * Common rules (§7.15): a refusal is one line per reason and changes nothing;
 * a pending binding is refused by the shared guard; the caller's mission
 * comes from its binding (or the mission whose Main it is, §2.3), never from
 * the input. Text is masked by the stores. Nothing here throws into the
 * endpoint.
 */
import { deciderOf, heldEffectsOf } from "../shared/authority";
import { authorityFactsOf } from "./authority-facts";
import { isAbsolute, resolve } from "node:path";
import type { ToolCaller } from "./agent-bindings";
import { createBindingStore } from "./agent-bindings";
import { MISSION_TOOL_FACES, schemaIssues, type ToolFace } from "../shared/bm-tools";
import {
  MAX_DECISION_TEXT_CHARS,
  UNSETTLED_STATUSES,
  answerDecision,
  decisionClassOf,
  notOpenRefusalOf,
  ownerOnlyRefusalText,
  questionDecisionId,
  type Decision,
  type TransitionResult,
} from "../shared/decisions";
import { redactText } from "./collector";
import type { OnDecisionsSettled } from "./decision-rpc";
import { isEmptyMissionChange, missionChangeLinesOf, type MissionAskAction, type MissionChange, type MissionChangeAction } from "../shared/mission-change";
import { createDecisionStore } from "./decision-store";
import { answerEffect, incidentActionEffect, missionCardEffect, nothingWasSentence, recommendationEffect } from "./effects";
import { decisionSummaryOf, type ServerToolAnswer, type ServerTools } from "./decision-tools";
import { createMissionAutonomyStore, startNewMissionSwitch } from "./mission-autonomy-store";
import { createMissionDecisionStore, isMainQuestion, missionOfDecisionId } from "./mission-decisions";
import { busyRequestsOf, createMissionRoster, requestIndexOf, stopActiveRequests, type RosterEntry } from "./mission-roster";
import { createRequestRegistry } from "./request-registry";
import { offerTransfer } from "./mission-ownership";
import { transferRefusalsOf } from "./mission-transfer";
import { contractStatusOf, createMissionStore, journalQuietly, metAtOf, type ContractStatus, type Mission, type MissionContract } from "./mission-store";
import { ensureMissionWorkspace, isMissionsHome, markMain, missionsHomeIdOf, syncMainTitle, type MissionsPaseo } from "./missions-home";
import type { NoticePaseo } from "./notice-queue";
import { createOutbox, newestReportRecordOf, reportPhaseOf, steerNotesInto, storeAndDeliver } from "./outbox";
import { setAgentLabel, type PaseoCliDeps } from "./paseo-cli";
import { directoryIn, listedWorkspaces, type DashboardPaseo, type ListedWorkspace } from "./paseo-directory";
import { charterKeysOf, inCharter, placementOf, repoKeyOf } from "./placements";
import { openArchiveCards, retiredPlacements, retitlePlacements } from "./placement-create";
import { isPluginHomeIn } from "./plugin-homes";
import { proposeMissionStart, takeProposedMissionStart } from "./proposed-mission-starts";
import { MAX_HELD, applyLine, cancelHeld, dropLine, heldRequestsOf, holdIdOf, isSettled, liveLineOf, liveLineStepsOf, proposeLine, releaseHeld, type LineStepInput } from "./held-requests";
import { cutText } from "../shared/text";
import { MISSION_CODE_LABEL } from "./role-title";
import { errorText } from "./rpc-kit";
import { readIncidents } from "./fallback-state";
import { actingTools, answered, boundAs, fixThese, refused, withoutNulls, type BoundCaller } from "./tool-kit";

/** The journal lines `bm_mission` shows when its input names no `journal` (§4; delivery line design §18.3). */
export const MISSION_JOURNAL_SHOWN = 20;
/** The settled (`finished` or `stopped`) requests `bm_mission` shows, newest first in the roster's order (delivery line design §18.3). */
export const MISSION_SETTLED_SHOWN = 20;
/** How much of a request's newest report `bm_mission` shows. */
export const MISSION_REPORT_SHOWN = 1_500;

const NOTHING = nothingWasSentence("changed");
/** A caller that is not a bound Manager. */
export const MISSION_NOT_BOUND_MESSAGE = `The mission tools are only for a Main paseo-bm created with its own tools. ${nothingWasSentence("read or changed")}`;
/** A bound Manager that is not the current Main of a mission. */
export const NOT_A_MAIN_MESSAGE =
  `You are not the Main of a mission: a Main with no mission yet records the one the owner names with bm_mission_start. ${nothingWasSentence("read or changed")}`;
const NO_PASEO = `paseo-bm has no connection to Paseo yet; try again in a moment. ${NOTHING}`;

const faceOf = (name: string): ToolFace => MISSION_TOOL_FACES.find((face) => face.name === name)!;

/** ADR-045 decision 8: what a refused `plan` is told, and what `bm_mission` adds to a plan from before the rule. */
const PLAN_FIX = "input.plan: give a list of 1 to 30 steps, one line of at most 200 characters each; a fact goes to bm_memory or a contract";
const OLDER_PLAN_NOTE = "written before plans held only steps; it may be stale: check before relying on it";

/** A plan's steps as `plan.text`: one numbered line each (the stored shape does not change). */
const planTextOf = (steps: readonly string[]): string => steps.map((step, index) => `${index + 1}. ${step.trim()}`).join("\n");

/** True for a stored plan with text that is not all numbered lines. */
const isOlderPlan = (text: string): boolean => text.trim() !== "" && !text.split("\n").every((line) => /^\d+\. /.test(line));

/** The mission's requests whose `finished` could not be run for real (ADR-045 decision 6); a request that cannot be read counts as none. Never throws. */
function couldNotRunRequestsOf(home: string, missionId: string, log: (message: string) => void): ReadonlySet<string> {
  const registry = createRequestRegistry(home, { log });
  return new Set(
    createMissionRoster(home)
      .list(missionId)
      .filter((entry) => {
        try {
          return registry.get(entry.workspaceId, entry.requestId)?.proof?.kind === "could-not-run";
        } catch {
          return false;
        }
      })
      .map((entry) => entry.requestId),
  );
}

/** Why `evidence` cannot meet a criterion while `flagged` requests exist, or null when it can (ADR-045 decision 6). Pure. */
function metEvidenceIssueOf(evidence: string, flagged: ReadonlySet<string>): string | null {
  if (flagged.size === 0) return null;
  const named = evidence.match(/req-\d{8}T\d{6}Z/g) ?? [];
  if (named.length === 0) return `this mission has a request that could not be run (${[...flagged].join(", ")}): name the request id that proves this criterion`;
  const unproved = named.find((id) => flagged.has(id));
  return unproved === undefined ? null : `${unproved} could not be run, so it meets no criterion: name a request that did run it`;
}

/**
 * The mission whose current Main `caller` is: its binding's, else the open
 * one naming it, else a closed one naming it (§2.3: the binding's is a cache).
 * Null for an agent that is no mission's current Main (a replaced one). Never throws.
 */
export function missionOfMain(home: string, caller: Pick<ToolCaller, "agentId" | "missionId">): Mission | null {
  if (caller.agentId === null) return null;
  try {
    const store = createMissionStore(home);
    const bound = caller.missionId == null ? null : store.get(caller.missionId);
    if (bound !== null && bound.mainId === caller.agentId) return bound;
    const entry = store.openByMain(caller.agentId) ?? store.list().find((candidate) => candidate.mainId === caller.agentId);
    return entry === undefined ? null : store.get(entry.missionId);
  } catch {
    return null;
  }
}

/**
 * The workspace ids of `given` (ids or absolute folders), or why each cannot
 * be in a charter (§3.3): not a listed, unarchived workspace, or a paseo-bm
 * home. A placement names its repo (delivery line design §3.1). Pure but for
 * the home and placement reads.
 */
export function resolveRepos(given: readonly string[], listed: readonly ListedWorkspace[] | null, home: string, field: string): { ids: string[]; reasons: string[] } {
  if (listed === null) return { ids: [], reasons: ["Paseo's workspaces cannot be read right now; try again in a moment"] };
  const ids: string[] = [];
  const reasons: string[] = [];
  for (const repo of given) {
    const byFolder = (entry: ListedWorkspace) => isAbsolute(repo) && entry.directory !== null && resolve(entry.directory) === resolve(repo);
    const matches = listed.filter((entry) => entry.id === repo || byFolder(entry));
    const entry = matches.find((candidate) => !candidate.archived) ?? matches[0];
    if (entry === undefined) reasons.push(`${field}: ${repo} is not a workspace Paseo lists`);
    else if (entry.archived) reasons.push(`${field}: ${repo} is archived`);
    else if (isPluginHomeIn(entry.id, listed, home)) reasons.push(`${field}: ${repo} is a paseo-bm home, not a repository`);
    else if (!ids.includes(repoKeyOf(home, entry.id))) ids.push(repoKeyOf(home, entry.id));
  }
  return { ids, reasons };
}

/** `repo` as a repo key: the listed workspace of that id or folder (a placement's repo, delivery line design §3.1), else as given. */
function idOf(repo: string, listed: readonly ListedWorkspace[] | null, home: string): string {
  const entry = listed?.find((candidate) => candidate.id === repo || (isAbsolute(repo) && candidate.directory !== null && resolve(candidate.directory) === resolve(repo)));
  return repoKeyOf(home, entry?.id ?? repo);
}

/** The ids of the mission's requests whose Worker is running a turn (`busyRequestsOf`, mission runtime design §5.4): what a close waits for. */
const runningIdsOf = async (home: string, paseo: unknown, mission: Mission): Promise<string[]> =>
  (await busyRequestsOf(home, paseo, mission.missionId)).map((entry) => entry.requestId);

// ---------------------------------------------------------------------------
// Applying changes (pure).
// ---------------------------------------------------------------------------

/** What `bm_mission_update` writes at once. */
export interface FreeMissionUpdate {
  plan?: string;
  newCriteria: string[];
  statuses: Array<{ id: string; status: "open" | "met"; evidence: string | null }>;
  newContracts: Array<Pick<MissionContract, "title" | "providerRepo" | "consumerRepos" | "text" | "source"> & { status?: ContractStatus }>;
  /** A new version (`text`, `source`), or only a new status (delivery line design §9.2). */
  versions: Array<{ id: string; text?: string; source?: string; title?: string; providerRepo?: string; consumerRepos?: string[]; status?: ContractStatus }>;
  addRepos: string[];
}

const emptyFree = (): FreeMissionUpdate => ({ newCriteria: [], statuses: [], newContracts: [], versions: [], addRepos: [] });

const isEmptyFree = (free: FreeMissionUpdate): boolean =>
  free.plan === undefined && [free.newCriteria, free.statuses, free.newContracts, free.versions, free.addRepos].every((list) => list.length === 0);

/** The next free number of `D…` / `C…` ids. */
const nextNumber = (ids: readonly string[]): number => Math.max(0, ...ids.map((id) => Number(id.slice(1)))) + 1;

/** `mission` with the free update applied at `at`. Pure. */
export function applyFreeUpdate(mission: Mission, free: FreeMissionUpdate, at: string): Mission {
  const { charter } = mission;
  let next = nextNumber(charter.doneCriteria.map((criterion) => criterion.id));
  const doneCriteria = [
    ...charter.doneCriteria.map((criterion) => {
      const status = free.statuses.find((entry) => entry.id === criterion.id);
      if (status === undefined) return criterion;
      const evidence = status.evidence ?? criterion.evidence;
      // Delivery line design §8.4: `metAt` moves only when the criterion becomes met with evidence; back to open, or a status sent again, keeps it.
      const metAt = status.status === "met" && criterion.status !== "met" && evidence !== null ? at : metAtOf(criterion);
      return { ...criterion, status: status.status, at, evidence, ...(metAt === null ? {} : { metAt }) };
    }),
    ...free.newCriteria.map((text) => ({ id: `D${next++}`, text, status: "open" as const, at: null, evidence: null })),
  ];
  let contractNumber = nextNumber(mission.contracts.map((contract) => contract.id));
  // Delivery line design §9.2: a new version is `proposed` unless stated otherwise; a status alone keeps the version.
  const contracts = [
    ...mission.contracts.map((contract) => {
      const version = free.versions.find((entry) => entry.id === contract.id);
      if (version === undefined) return contract;
      if (version.text === undefined) return { ...contract, status: version.status ?? contractStatusOf(contract), updatedAt: at };
      return { ...contract, ...version, status: version.status ?? "proposed", version: contract.version + 1, updatedAt: at };
    }),
    ...free.newContracts.map((contract) => ({ ...contract, status: contract.status ?? "proposed", id: `C${contractNumber++}`, version: 1, updatedAt: at })),
  ];
  return {
    ...mission,
    charter: { ...charter, repos: [...new Set([...charter.repos, ...free.addRepos])], doneCriteria },
    plan: free.plan === undefined ? mission.plan : { text: free.plan, updatedAt: at },
    contracts,
  };
}

/** `mission` with the owner's change applied at `at`, or why it cannot be. Pure. */
export function applyMissionChange(mission: Mission, change: MissionChange, at: string): Mission | { reasons: string[] } {
  const reasons = (change.criteria ?? []).flatMap((entry) => (mission.charter.doneCriteria.some((criterion) => criterion.id === entry.id) ? [] : [`no criterion ${entry.id}`]));
  if (mission.state !== "open") reasons.push(`mission ${mission.code} is closed`);
  if (reasons.length > 0) return { reasons };
  const { charter } = mission;
  const removed = new Set(change.removeRepos ?? []);
  return {
    ...mission,
    // Delivery line design §3.6: a repo leaving the charter, or the mission closing, retires its placements.
    ...(mission.placements === undefined ? {} : { placements: retiredPlacements(mission.placements, removed, change.close === true) }),
    ...(change.name === undefined ? {} : { name: change.name }),
    ...(change.code === undefined ? {} : { code: change.code }),
    ...(change.close === true ? { state: "closed" as const, closedAt: at } : {}),
    // ADR-045 decision 1: the owner's apply writes the plan from the step list's titles.
    ...(change.line === undefined ? {} : { plan: { text: planTextOf(change.line.steps.map((step) => step.title)), updatedAt: at } }),
    charter: {
      ...charter,
      ...(change.goal === undefined ? {} : { goal: change.goal }),
      ...(change.nonGoals === undefined ? {} : { nonGoals: change.nonGoals }),
      ...(change.budget === undefined ? {} : { budget: change.budget }),
      ...(change.confirmCharter === true ? { confirmedAt: at } : {}),
      repos: [...new Set([...charter.repos, ...(change.addRepos ?? [])])].filter((repo) => !removed.has(repo)),
      doneCriteria: charter.doneCriteria.map((criterion) => {
        const entry = change.criteria?.find((candidate) => candidate.id === criterion.id);
        if (entry === undefined) return criterion;
        // A drop or a restore keeps when it was last met (delivery line design §8.4).
        const metAt = metAtOf(criterion);
        return {
          ...criterion,
          ...(entry.text === undefined ? {} : { text: entry.text }),
          ...(entry.status === undefined ? {} : { status: entry.status, at, ...(metAt === null ? {} : { metAt }) }),
        };
      }),
    },
  };
}

// ---------------------------------------------------------------------------
// The owner's card (§4.1).
// ---------------------------------------------------------------------------

/** The `m:` decision that asks the owner for `change`. Pure. */
export function missionCardOf(mission: Mission, change: MissionChange, input: { id: string; mainId: string; at: string }): Decision {
  const action: MissionChangeAction = { kind: "mission-change", missionId: mission.missionId, change };
  const lines = missionChangeLinesOf(change).map((line) => `- ${line}`);
  return {
    id: input.id,
    workspaceId: mission.missionId,
    requestId: null,
    askedBy: { role: "plugin", agentId: input.mainId },
    askedAt: input.at,
    round: null,
    question: cutText([`Mission ${mission.code} (${mission.name}): its Main asks to`, ...lines].join("\n"), 1_000),
    subject: null,
    class: "scope",
    options: [
      { key: "apply", label: "Apply the change", recommended: false, effects: [], action },
      { key: "keep", label: "Keep as is", recommended: false, effects: [] },
    ],
    status: "open",
    settledAt: null,
    needsConfirmation: null,
    answer: null,
    grant: null,
    delivery: null,
    supersedes: null,
    supersededBy: null,
  };
}

/** `text` quoted line by line, as the plugin quotes an agent's words in a notice. Pure. */
const quotedLines = (text: string): string[] =>
  text
    .replace(/\r\n/g, "\n")
    .trim()
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`));

/**
 * The question of the card for another mission's work: a header naming both
 * missions and the repo, then the ask quoted in full, never cut — the owner
 * approves exactly what `send` delivers (ADR-053 decision 5). Pure.
 */
export function otherMissionQuestionOf(mission: Pick<Mission, "code" | "name">, target: Pick<Mission, "code" | "name">, repo: string, text: string): string {
  return [`Mission ${mission.code} (${mission.name}): its Main needs work or an answer from mission ${target.code} (${target.name}), repo ${repo}:`, ...quotedLines(text)].join("\n");
}

/** True when a card's question shows the ask `text` whole: the ask `send` delivers is the one the owner read. Pure. */
export function showsWholeAsk(question: string, text: string): boolean {
  return question.endsWith(`:\n${quotedLines(text).join("\n")}`);
}

/**
 * The owner's card for another mission's work (ADR-053 decision 5), which a
 * Main's `bm_owner_question` `otherMission` opens on its own mission: what the
 * Main needs from mission `target` about `repo`, and three options paseo-bm
 * carries out on the owner's tap — `send` delivers the ask to that mission's
 * Main as the owner's request (`mission-ask`), `add` adds the repo to this
 * mission (`mission-change`), `not-now` does nothing. The question shows the
 * ask whole: one longer than `MAX_DECISION_TEXT_CHARS` throws, and the tool
 * refuses it first. Pure.
 */
export function otherMissionCardOf(
  mission: Pick<Mission, "missionId" | "code" | "name">,
  target: Pick<Mission, "missionId" | "code" | "name">,
  repo: string,
  text: string,
  input: { id: string; mainId: string; at: string; subject?: string | null },
): Decision {
  const ask: MissionAskAction = { kind: "mission-ask", missionId: mission.missionId, to: target.missionId, repo, text };
  const add: MissionChangeAction = { kind: "mission-change", missionId: mission.missionId, change: { addRepos: [repo] } };
  const question = otherMissionQuestionOf(mission, target, repo, text);
  if (question.length > MAX_DECISION_TEXT_CHARS) throw new Error(`the card would cut the ask: ${question.length} characters, at most ${MAX_DECISION_TEXT_CHARS}`);
  return {
    id: input.id,
    workspaceId: mission.missionId,
    requestId: null,
    askedBy: { role: "plugin", agentId: input.mainId },
    askedAt: input.at,
    round: null,
    question,
    subject: input.subject ?? "other-mission",
    class: "scope",
    options: [
      { key: "send", label: cutText(`Send it to mission ${target.code}'s Main as a request`, 200), recommended: false, effects: [], action: ask },
      { key: "add", label: cutText(`Add ${repo} to mission ${mission.code}`, 200), recommended: false, effects: [], action: add },
      { key: "not-now", label: "Not now", recommended: false, effects: [] },
    ],
    status: "open",
    settledAt: null,
    needsConfirmation: null,
    answer: null,
    grant: null,
    delivery: null,
    supersedes: null,
    supersededBy: null,
  };
}

/** True for the card `otherMissionCardOf` builds: an option sends an ask to another mission. Pure. */
export function isOtherMissionCard(decision: Pick<Decision, "options">): boolean {
  return decision.options.some((option) => option.action?.kind === "mission-ask");
}

/** The ask to another mission the chosen option of an `m:` decision carries, or null. Pure. */
export function chosenMissionAsk(decision: Decision, optionKey: string | null): MissionAskAction | null {
  const action = decision.options.find((option) => option.key === optionKey)?.action;
  return action?.kind === "mission-ask" ? action : null;
}

/**
 * Why `ask` cannot be sent now: the card does not show it whole (the owner
 * approves only what they read), or the mission it goes to is gone, closed,
 * or has no Main. Never throws.
 */
function missionAskRefusalsOf(decision: Decision, ask: MissionAskAction, home: string): string[] {
  if (!showsWholeAsk(decision.question, ask.text)) return ["this card does not show the whole ask it would send; choose another option, and the Main asks again"];
  try {
    const target = createMissionStore(home).get(ask.to);
    if (target === null) return [`mission ${ask.to} no longer exists; choose another option`];
    if (target.state !== "open") return [`mission ${target.code} is closed; choose another option`];
    if (target.mainId === null) return [`mission ${target.code} has no Main right now; try again in a moment`];
    return [];
  } catch (error) {
    return [`the mission cannot be read: ${errorText(error)}`];
  }
}

/**
 * The owner chose to send another mission's ask (ADR-053 decision 5): the
 * text goes to that mission's current Main as the owner's request — a
 * `message` from `owner`, naming the asking mission and the card — and both
 * journals note it; the asking Main is told. Never throws.
 */
async function sendMissionAsk(decision: Decision, ask: MissionAskAction, deps: MissionAnswerDeps): Promise<void> {
  const store = createMissionStore(deps.home, { now: () => deps.now });
  const from = store.get(ask.missionId);
  const target = store.get(ask.to);
  if (from === null || target === null) return deps.log(`[paseo-bm] the ask of ${decision.id} could not be sent: mission ${from === null ? ask.missionId : ask.to} no longer exists.`);
  const about = ask.repo === null ? "" : `, about ${ask.repo}`;
  const text = [
    `The owner sends you a request from mission ${from.code} "${from.name}" (their card ${decision.id}${about}):`,
    ...quotedLines(ask.text),
    `It is the owner's request to your mission: give it a Worker, or tell the owner in one line why not. When it is done, tell the owner, naming mission ${from.code}: its Main hears of it from them.`,
  ].join("\n");
  await tellMain(target.missionId, target.missionId, text, deps, "owner");
  const gist = cutText(ask.text.replace(/\s+/g, " ").trim(), 200);
  journalQuietly(store, target.missionId, { kind: "decision", by: "owner", text: `The owner sent a request from mission ${from.code} (${decision.id}): ${gist}`, ref: decision.id }, deps.log);
  journalQuietly(store, from.missionId, { kind: "decision", by: "owner", text: `The owner sent the ask ${decision.id} to mission ${target.code}'s Main.`, ref: decision.id }, deps.log);
  await tellMain(from.missionId, decision.id, `The owner sent your ask on card ${decision.id} to mission ${target.code}'s Main as their request; you hear of the result from the owner.`, deps);
}

/**
 * `decision` with the Main's recommendation as `prediction.main` (missions
 * design §8): `bm_answer_worker` where the Main only recommends, and
 * `bm_owner_question` refused for a Worker's question already open (delivery
 * line design §7.2). The other predictions stay. Pure.
 */
export function withMainPrediction(decision: Decision, main: { optionKey: string; reason: string; at: string }): Decision {
  return { ...decision, prediction: { recommended: decision.prediction?.recommended ?? null, orchestrator: decision.prediction?.orchestrator ?? null, main } };
}

/** The mission change the chosen option of an `m:` decision carries, or null (keep as is, words, any other decision). Pure. */
export function chosenMissionChange(decision: Decision, optionKey: string | null): MissionChangeAction | null {
  const action = decision.options.find((option) => option.key === optionKey)?.action;
  return action?.kind === "mission-change" ? action : null;
}

/**
 * Why the owner's answer `optionKey` on an `m:` decision cannot be applied
 * now (checked before the answer is written, so a refusal writes nothing):
 * the mission is gone or closed, the code is taken, a repo to add is no
 * longer a listed project, `close` while a Worker of the mission runs, an
 * unknown criterion; for an ask to another mission (ADR-053 decision 5), that
 * mission gone, closed or without a Main. None for an option without a
 * change. Never throws.
 */
export async function missionAnswerRefusalsOf(decision: Decision, optionKey: string | null, paseo: unknown, home: string): Promise<string[]> {
  const ask = chosenMissionAsk(decision, optionKey);
  if (ask !== null) return missionAskRefusalsOf(decision, ask, home);
  const action = chosenMissionChange(decision, optionKey);
  if (action === null) return [];
  return missionChangeRefusalsOf(action.missionId, action.change, paseo, home);
}

/**
 * Why the owner's `change` of mission `missionId` cannot be applied now
 * (`missionAnswerRefusalsOf`'s checks; the Missions screen's `mission.change`
 * takes them too, missions design §10.4). Never throws.
 */
export async function missionChangeRefusalsOf(missionId: string, change: MissionChange, paseo: unknown, home: string): Promise<string[]> {
  try {
    const mission = createMissionStore(home).get(missionId);
    if (mission === null) return [`mission ${missionId} no longer exists`];
    const applied = applyMissionChange(mission, change, new Date(0).toISOString());
    const reasons = "reasons" in applied ? [...applied.reasons] : [];
    const taken = change.code === undefined ? null : createMissionStore(home).codeTakenBy(change.code, mission.missionId);
    if (taken !== null) reasons.push(`code ${change.code} is taken by the open mission ${taken.name}`);
    const adding = change.addRepos ?? [];
    if (adding.length > 0 || change.close === true) {
      if (paseo === null || paseo === undefined) return [...reasons, "paseo-bm has no connection to Paseo yet; try again in a moment"];
      if (adding.length > 0) reasons.push(...resolveRepos(adding, await listedWorkspaces(paseo as DashboardPaseo), home, "repo").reasons);
      const running = change.close === true ? await runningIdsOf(home, paseo, mission) : [];
      if (running.length > 0) reasons.push(`a Worker of mission ${mission.code} still runs (${running.join(", ")}); it can be closed once they finish`);
    }
    return reasons;
  } catch (error) {
    return [`the mission cannot be read: ${errorText(error)}`];
  }
}

export interface MissionAnswerDeps {
  home: string;
  now: Date;
  log: (message: string) => void;
  cli?: PaseoCliDeps;
  /** The RPC's Paseo handle, for telling the Main; the notice queue's last one when absent. */
  paseo?: unknown;
  /** Journal only: the Main recorded the answer itself (its own question answered in its chat), so it is not told. */
  quiet?: boolean;
}

function mainAddressOf(missionId: string, deps: MissionAnswerDeps): { mainId: string; workspaceId: string } | null {
  const mission = createMissionStore(deps.home).get(missionId);
  const mainId = mission?.mainId ?? null;
  const bound = mainId === null ? undefined : createBindingStore(deps.home, { log: deps.log }).list().find((binding) => binding.agentId === mainId);
  const workspaceId = bound?.workspaceId ?? mission?.workspaceId ?? missionsHomeIdOf(deps.home);
  return mainId === null || workspaceId === null ? null : { mainId, workspaceId };
}

/**
 * Tells the mission's current Main what the owner decided on its card: a
 * `message` record from `from` (`owner` by default; the governor's splits and
 * arbitrations, §9.6, pass `orchestrator`) in the Main's workspace's outbox
 * (its binding's, else the Missions home), delivered as `BM-DELIVERY
 * message`. A mission with no Main, or no workspace to store in, is one log
 * line. Never throws.
 */
export async function tellMain(missionId: string, decisionId: string, text: string, deps: MissionAnswerDeps, from = "owner"): Promise<void> {
  try {
    const address = mainAddressOf(missionId, deps);
    if (address === null) return deps.log(`[paseo-bm] the Main of mission ${missionId} could not be told of ${decisionId}: it has no Main or workspace now.`);
    const { mainId, workspaceId } = address;
    await storeAndDeliver(
      workspaceId,
      { kind: "message", requestId: decisionId, from, to: mainId, text: `${text}\nbm_mission shows the mission as it stands.` },
      { home: deps.home, log: deps.log, now: () => deps.now, ...(deps.paseo === undefined || deps.paseo === null ? {} : { paseo: deps.paseo as NoticePaseo }) },
    );
  } catch (error) {
    deps.log(`[paseo-bm] the Main of mission ${missionId} could not be told of ${decisionId}: ${errorText(error)}`);
  }
}

/**
 * Leaves the mission's current Main a note (ADR-053 decision 7): a `message`
 * record from `from`, about the mission, stored with no turn of its own
 * (`noTurn`), so it heads the Main's next delivery, or is steered into the
 * turn it runs now. A mission with no Main, or no workspace to store in, is
 * one log line. Never throws.
 */
export async function noteMain(missionId: string, text: string, deps: MissionAnswerDeps, from = "owner"): Promise<void> {
  try {
    const address = mainAddressOf(missionId, deps);
    if (address === null) return deps.log(`[paseo-bm] the Main of mission ${missionId} could not be left a note: it has no Main or workspace now.`);
    createOutbox(deps.home, { now: () => deps.now }).add(address.workspaceId, { kind: "message", requestId: missionId, from, to: address.mainId, text, noTurn: true });
    await steerNotesInto(deps.home, address.mainId, deps.paseo, { now: () => deps.now, log: deps.log });
  } catch (error) {
    deps.log(`[paseo-bm] the Main of mission ${missionId} could not be left a note: ${errorText(error)}`);
  }
}

/**
 * The decider is told at once (mission runtime design §4.4, ADR-033 decision
 * 3): for each question just opened, still open, whose decider is the
 * request's Main (`deciderOf`) — or that the Main only recommends on — one
 * message to that Main (`tellMain`, from `plugin`), naming the question, its
 * class and options and what to do. Questions for code, the Orchestrator or
 * the owner tell the Main nothing. Never throws: a failure is one log line.
 */
export async function tellMainOfQuestions(opened: readonly Decision[], deps: MissionAnswerDeps): Promise<number> {
  let told = 0;
  try {
    const facts = authorityFactsOf(deps.home, deps.log);
    for (const decision of opened) {
      const fallback = decision.id.startsWith("f:");
      if (decision.status !== "open" || (!decision.id.startsWith("q:") && !fallback) || decision.requestId === null) continue;
      const place = requestIndexOf(deps.home, decision.requestId);
      if (place === null) continue;
      const decider = deciderOf(decision, facts);
      if (decider.decider !== "main" && !decider.recommend) continue;
      const qn = fallback ? decision.id : decision.id.slice(decision.id.lastIndexOf(":") + 1);
      const options = decision.options.map((option) => `${option.key} — ${redactText(option.label).replace(/\s+/g, " ").slice(0, 120)}${option.recommended ? " (recommended)" : ""}`).join("; ");
      const question = redactText(decision.question.split("\n")[0] ?? "").replace(/\s+/g, " ").slice(0, 300);
      const what = fallback
        ? "Resolve this fallback now with bm_answer_fallback using this decisionId, an offered option and your reason. Normally switch to the configured candidate; do not ask the owner to confirm again or create a replacement yourself. Check the tool's delivery result and keep following the replacement."
        : decider.recommend
        ? "Recommend an option with bm_answer_worker; the owner decides."
        : "Answer with bm_answer_worker; the owner sees your answer and may override it.";
      const text = `${qn} of ${decision.requestId} (${decisionClassOf(decision)}${decision.subject === null ? "" : `, ${decision.subject}`}) is yours ${decider.recommend ? "to recommend on" : fallback ? "to resolve" : "to answer by the mission's switch"}: ${question}; options ${options}. ${what}`;
      if (fallback) {
        const address = mainAddressOf(place.missionId, deps);
        if (address !== null && createOutbox(deps.home).list(address.workspaceId).some((record) => record.kind === "message" && record.requestId === decision.requestId && record.from === "plugin" && record.text.startsWith(`${decision.id} of ${decision.requestId} `) && record.state !== "dropped")) continue;
      }
      await tellMain(place.missionId, decision.requestId, text, deps, "plugin");
      told += 1;
    }
  } catch (error) {
    deps.log(`[paseo-bm] could not tell a Main of its Workers' questions: ${errorText(error)}`);
  }
  return told;
}

/** ADR-040: reconcile already-open fallback once a plugin run has a Paseo handle. */
export function createMainFallbackRecovery(): (deps: MissionAnswerDeps) => Promise<number> {
  let started = false;
  return async (deps) => {
    if (started) return 0;
    started = true;
    try {
      const pending = new Set(readIncidents(deps.home, deps.log).incidents.filter((incident) => incident.status === "pending").map((incident) => `f:${incident.id}`));
      const decisions = createDecisionStore(deps.home, { log: deps.log }).list({ statuses: ["open"] }).filter((decision) => pending.has(decision.id));
      return await tellMainOfQuestions(decisions, deps);
    } catch (error) {
      started = false;
      deps.log(`[paseo-bm] pending Main fallback could not be recovered: ${errorText(error)}`);
      return 0;
    }
  };
}

/**
 * After the owner's answer on an `m:` decision is recorded: applies the
 * change of the option they chose (only the owner's answer applies one),
 * adds the journal line, retitles and relabels the Main after a new name or
 * code, and tells the Main what the owner decided (`tellMain`). Keep as is,
 * not now, or words, only adds the journal line and tells the Main. An ask
 * to another mission the owner chose to send goes to that mission's Main
 * (`sendMissionAsk`, ADR-053 decision 5). Never throws.
 */
export async function applyMissionDecision(decision: Decision, deps: MissionAnswerDeps): Promise<void> {
  const missionId = missionOfDecisionId(decision.id);
  const answer = decision.answer;
  if (missionId === null || answer === null || decision.status !== "answered") return;
  try {
    const store = createMissionStore(deps.home, { now: () => deps.now });
    // Mission runtime design §4.6: the owner answered the Main's own question.
    if (isMainQuestion(decision)) {
      const label = answer.optionKey === null ? null : (decision.options.find((option) => option.key === answer.optionKey)?.label ?? answer.optionKey);
      const what = label === null ? `in words: ${answer.words ?? ""}` : `${answer.optionKey} — ${label}`;
      journalQuietly(store, missionId, { kind: "decision", by: "owner", text: `The owner answered the Main's question ${decision.id}: ${what}`.slice(0, 500), ref: decision.id }, deps.log);
      if (deps.quiet !== true) await tellMain(missionId, decision.id, `The owner answered your question ${decision.id}: ${what}.`, deps);
      return;
    }
    // ADR-053 decision 5: the owner sends the ask to the other mission's Main.
    const ask = answer.by === "owner" ? chosenMissionAsk(decision, answer.optionKey) : null;
    if (ask !== null) return await sendMissionAsk(decision, ask, deps);
    const action = answer.by === "owner" ? chosenMissionChange(decision, answer.optionKey) : null;
    if (action === null) {
      // ADR-045 decision 1: only the owner's own answer settles a proposed line, and anything but apply cancels it.
      const proposedLine = decision.options.flatMap((option) => (option.action?.kind === "mission-change" && option.action.change.line !== undefined ? [option.action.change.line.lineId] : []))[0];
      if (proposedLine !== undefined && answer.by === "owner") dropLine(deps.home, missionId, proposedLine, `The owner kept the mission as it is on ${decision.id}.`, deps.now);
      const chosen = decision.options.find((option) => option.key === answer.optionKey)?.label ?? answer.optionKey;
      const how = answer.optionKey === null ? `answered in words: ${answer.words ?? ""}` : isOtherMissionCard(decision) ? `chose "${chosen}"` : "kept the mission as it is";
      journalQuietly(store, missionId, { kind: "decision", by: "owner", text: `The owner ${how} (${decision.id}).`, ref: decision.id }, deps.log);
      await tellMain(missionId, decision.id, `The owner ${how} on your card ${decision.id}.`, deps);
      return;
    }
    const at = deps.now.toISOString();
    const result = store.update(missionId, (mission) => applyMissionChange(mission, action.change, at));
    if (!result.ok) {
      deps.log(`[paseo-bm] the owner chose to apply ${decision.id}, but it could not be applied: ${result.reasons.join("; ")}`);
      const failed = missionCardEffect(decision.id, "your card", { ok: false, reasons: result.reasons });
      journalQuietly(store, missionId, { kind: "decision", by: "plugin", text: failed.journal, ref: decision.id }, deps.log);
      await tellMain(missionId, decision.id, failed.sentence, deps);
      return;
    }
    if (action.change.close === true) stopActiveRequests(deps.home, missionId, deps.log);
    if (action.change.line !== undefined) applyLine(deps.home, missionId, action.change.line.lineId);
    // Delivery line design §3.6: the owner's archive card for the placements just retired; §3.3: a new code retitles them.
    if (action.change.close === true || (action.change.removeRepos ?? []).length > 0) await openArchiveCards(deps.home, missionId, { log: deps.log, now: () => deps.now });
    if (action.change.code !== undefined) await retitlePlacements(deps.paseo, result.mission, deps.log);
    // Delivery line design §7.3: said from the mission as written.
    const lines = missionChangeLinesOf(action.change).join("; ");
    const applied = missionCardEffect(decision.id, "your card", { ok: true, journal: lines, main: lines });
    journalQuietly(store, missionId, { kind: "charter", by: "owner", text: applied.journal, ref: decision.id }, deps.log);
    await tellMain(missionId, decision.id, applied.sentence, deps);
    await syncMainAfterChange(result.mission, action.change, deps);
  } catch (error) {
    deps.log(`[paseo-bm] applying ${decision.id} failed: ${errorText(error)}`);
  }
}

/**
 * After the owner's applied `change` (an `m:` card's, or the Missions
 * screen's `mission.change`): the Main is retitled after a new name or code
 * and its `bm.missionCode` label set after a new code. Each failure is one
 * log line. Never throws.
 */
export async function syncMainAfterChange(mission: Mission, change: MissionChange, deps: Pick<MissionAnswerDeps, "log" | "cli">): Promise<void> {
  if (change.name === undefined && change.code === undefined) return;
  const titled = await syncMainTitle(mission, deps.cli);
  if (!titled.ok) deps.log(`[paseo-bm] the Main of mission ${mission.code} could not be retitled: ${titled.reason}`);
  if (change.code !== undefined && mission.mainId !== null) {
    const labelled = await setAgentLabel(mission.mainId, MISSION_CODE_LABEL, mission.code, deps.cli).catch((error: unknown) => ({ ok: false as const, reason: errorText(error) }));
    if (!labelled.ok) deps.log(`[paseo-bm] the Main of mission ${mission.code} could not be relabelled: ${labelled.reason}`);
  }
}

// ---------------------------------------------------------------------------
// bm_mission_start, settled at the turn's end.
// ---------------------------------------------------------------------------

export interface SettleDeps {
  home: string;
  log: (message: string) => void;
  now?: () => Date;
  cli?: PaseoCliDeps;
  /** The hook's Paseo handle: the new mission's own workspace is made with it (ADR-034 decision 4). */
  paseo?: unknown;
}

/**
 * The end of a Main's turn (the decision materialiser): the mission it
 * proposed in that turn with `bm_mission_start` is recorded only when
 * `ownerTyped` (the turn holds the owner's own message), and dropped
 * otherwise. Recorded: the mission (`createdBy: owner`, this Main), a journal
 * line, the binding's mission, the labels and the title. Returns the new
 * mission's id, or null. Never throws.
 */
export async function settleMissionStart(mainId: string, turnStartedAt: string | null, ownerTyped: boolean, deps: SettleDeps): Promise<string | null> {
  const proposal = takeProposedMissionStart(mainId, turnStartedAt);
  if (proposal === null) return null;
  const { log } = deps;
  if (!ownerTyped) {
    log(`[paseo-bm] the mission ${proposal.code} Main ${mainId} proposed was not recorded: its turn holds no message of the owner's.`);
    return null;
  }
  try {
    const store = createMissionStore(deps.home, deps.now === undefined ? {} : { now: deps.now });
    const own = missionOfMain(deps.home, { agentId: mainId, missionId: null });
    if (own !== null) {
      log(`[paseo-bm] the mission ${proposal.code} Main ${mainId} proposed was not recorded: it is the Main of mission ${own.code} already.`);
      return null;
    }
    const created = store.create({ ...proposal, createdBy: "owner", mainId });
    if (!created.ok) {
      log(`[paseo-bm] the mission ${proposal.code} Main ${mainId} proposed was not recorded: ${created.reasons.join("; ")}`);
      return null;
    }
    const mission = created.mission;
    // ADR-053 decision 3: where new missions start, as the owner's earlier repository policy implied.
    startNewMissionSwitch(deps.home, mission.missionId, undefined, { log, ...(deps.now === undefined ? {} : { now: deps.now }) });
    const text = `Mission ${mission.code} "${mission.name}" started with Main ${mainId}; repos ${mission.charter.repos.join(", ")}.`;
    journalQuietly(store, mission.missionId, { kind: "charter", by: "owner", text, ref: mainId }, log);
    const bound = await markMain(mainId, mission, { bindings: createBindingStore(deps.home, { log }), cli: deps.cli, log });
    if (!bound) log(`[paseo-bm] the binding of Main ${mainId} could not record mission ${mission.code}.`);
    // ADR-034 decision 4: the mission gets its own workspace now; this Main keeps its conversation in the root until it is replaced.
    if (deps.paseo !== undefined && deps.paseo !== null) await ensureMissionWorkspace(deps.paseo as MissionsPaseo, mission, { home: deps.home, log, ...(deps.now === undefined ? {} : { now: deps.now }) }).catch((error: unknown) => log(`[paseo-bm] the workspace of mission ${mission.code} could not be made: ${errorText(error)}`));
    return mission.missionId;
  } catch (error) {
    log(`[paseo-bm] recording the mission ${proposal.code} Main ${mainId} proposed failed: ${errorText(error)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// The tools.
// ---------------------------------------------------------------------------

export interface MissionToolDeps {
  /** The last Paseo handle a hook or RPC brought; null before any did. */
  paseo: () => unknown;
  /** The data folder (the endpoint's). */
  home: () => string;
  log: (message: string) => void;
  now?: () => Date;
  /** The start of a Main's running turn (`currentTurnStartOf`, the collector's start mark). */
  turnStartOf?: (agentId: string) => string | null;
  /** Where `bm_answer_worker`'s answers go: the delivery the owner's answers take (`settledByKind`). None: only stored. */
  onSettled?: OnDecisionsSettled;
}

interface AnswerWorkerInput {
  requestId: string;
  answers: Array<{ qn: string; option: string; why: string }>;
}

interface StartInput {
  name: string;
  code: string;
  goal: string;
  repos: string[];
}

interface UpdateInput {
  name?: string;
  code?: string;
  goal?: string;
  nonGoals?: string[];
  doneCriteria?: Array<{ id?: string; text?: string; status?: "open" | "met" | "dropped"; evidence?: string }>;
  budget?: { requests?: number; workers?: number; reviewCalls?: number; days?: number };
  plan?: string[];
  steps?: LineStepInput[];
  contracts?: Array<{ id?: string; title?: string; providerRepo?: string; consumerRepos?: string[]; text?: string; source?: string; status?: ContractStatus }>;
  repos?: { add?: string[]; remove?: string[] };
  confirmCharter?: boolean;
  close?: boolean;
  transfer?: { to: string; requestIds: string[]; reason: string };
}

/** The bound Manager's mission tools (§4), as server-run tools the endpoint composes with its others. Never throws. */
export function createMissionTools(deps: MissionToolDeps): ServerTools {
  const now = deps.now ?? (() => new Date());
  const { log } = deps;

  /** The caller as a Main, or its refusal. */
  const mainOf = (caller: ToolCaller | null): { main: BoundCaller; mission: Mission | null } | ServerToolAnswer => {
    const main = boundAs(caller, "manager");
    if (main === null) return refused(MISSION_NOT_BOUND_MESSAGE);
    return { main, mission: missionOfMain(deps.home(), main) };
  };

  const read = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const found = mainOf(caller);
    if ("ok" in found) return found;
    const input = withoutNulls(raw ?? {}) as { requestId?: string; journal?: number };
    const issues = schemaIssues(faceOf("bm_mission").inputSchema, input);
    if (issues.length > 0) return fixThese("bm_mission", issues);
    const { mission } = found;
    if (mission === null) return refused(NOT_A_MAIN_MESSAGE);
    const roster = createMissionRoster(deps.home()).list(mission.missionId);
    const asked = input.requestId === undefined ? undefined : roster.find((entry) => entry.requestId === input.requestId);
    if (asked === undefined && input.requestId !== undefined) {
      return refused(`Request ${input.requestId} is not one of mission ${mission.code} (bm_mission lists them). ${nothingWasSentence("read or changed")}`);
    }
    const home = deps.home();
    const paseo = deps.paseo();
    const listed = paseo === null || paseo === undefined ? null : await listedWorkspaces(paseo as DashboardPaseo).catch(() => null);
    const folderOf = (workspaceId: string) => directoryIn(listed, workspaceId);
    const decisions = createDecisionStore(home, { log });
    const summary = (decision: Decision) => decisionSummaryOf(decision, process.env, { grant: false });
    const lineOf = (entry: RosterEntry) => ({
      requestId: entry.requestId,
      repo: { workspaceId: entry.workspaceId, folder: folderOf(entry.workspaceId) },
      topic: entry.topic,
      state: entry.state,
      workerId: entry.workerIds.at(-1) ?? null,
    });
    const inFull = (entry: RosterEntry) => {
      const line = lineOf(entry);
      const report = line.workerId === null ? null : newestReportRecordOf(home, entry.workspaceId, line.workerId);
      return {
        ...line,
        phase: report === null ? null : reportPhaseOf(report.text),
        report: report === null ? null : { at: report.createdAt, text: cutText(report.text, MISSION_REPORT_SHOWN) },
        openQuestions: decisions.list({ workspaceId: entry.workspaceId, requestId: entry.requestId, statuses: UNSETTLED_STATUSES }).map(summary),
      };
    };
    // Delivery line design §18.3: the roster appends, so its newest settled requests are its last ones.
    // A settled request with a question still open is always shown, with that question (review of ADR-037).
    const settled = roster.filter((entry) => entry.state !== "active");
    const openOf = new Map(settled.map((entry) => [entry, decisions.list({ workspaceId: entry.workspaceId, requestId: entry.requestId, statuses: UNSETTLED_STATUSES }).map(summary)]));
    const shownSettled = new Set([...settled.slice(-MISSION_SETTLED_SHOWN), ...settled.filter((entry) => openOf.get(entry)!.length > 0)]);
    const settledMore = settled.length - shownSettled.size;
    const requests = roster
      .filter((entry) => entry.state === "active" || shownSettled.has(entry))
      .map((entry) => {
        if (entry.state === "active") return inFull(entry);
        const open = openOf.get(entry)!;
        return open.length === 0 ? lineOf(entry) : { ...lineOf(entry), openQuestions: open };
      });
    return answered({
      mission: { missionId: mission.missionId, code: mission.code, name: mission.name, state: mission.state, createdAt: mission.createdAt, closedAt: mission.closedAt },
      // Delivery line design §3.4: each repo's placement — folder, branch, target, state.
      charter: {
        ...mission.charter,
        repos: mission.charter.repos.map((workspaceId) => {
          const placement = placementOf(home, mission.missionId, workspaceId);
          return {
            workspaceId,
            folder: folderOf(workspaceId),
            ...(placement === null ? {} : { placement: { folder: placement.directory, branch: placement.branch, target: placement.target, state: placement.state } }),
          };
        }),
      },
      plan: mission.plan,
      ...(isOlderPlan(mission.plan.text) ? { planNote: OLDER_PLAN_NOTE } : {}),
      // Delivery line design §9.2: an older contract reads agreed.
      contracts: mission.contracts.map((contract) => ({ ...contract, status: contractStatusOf(contract) })),
      requests,
      ...(settledMore > 0 ? { settledMore } : {}),
      ...(asked === undefined ? {} : { request: inFull(asked) }),
      // Delivery line design §19.6: what paseo-bm holds until requests finish.
      held: heldRequestsOf(home, mission.missionId)
        .filter((entry) => !isSettled(entry))
        .map((entry) => ({ holdId: entry.holdId, topic: entry.topic, after: entry.after, state: entry.state, since: entry.at, ...(entry.note === undefined ? {} : { note: entry.note }) })),
      // ADR-045 decision 1: every step of the live line, started ones too.
      ...(liveLineStepsOf(home, mission.missionId).length === 0 ? {} : { line: liveLineStepsOf(home, mission.missionId) }),
      ownerCards: createMissionDecisionStore(home).list(mission.missionId, UNSETTLED_STATUSES).map(summary),
      // ADR-053 decision 3: who answers the Workers' questions.
      answers: createMissionAutonomyStore(home).switchOf(mission.missionId),
      journal: createMissionStore(home).journal(mission.missionId, input.journal ?? MISSION_JOURNAL_SHOWN),
    });
  };

  const start = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const found = mainOf(caller);
    if ("ok" in found) return found;
    const input = withoutNulls(raw ?? {}) as StartInput;
    const issues = schemaIssues(faceOf("bm_mission_start").inputSchema, input);
    if (issues.length > 0) return fixThese("bm_mission_start", issues);
    const { main, mission } = found;
    const home = deps.home();
    const nothing = nothingWasSentence("recorded");
    if (mission !== null || (main.missionId ?? null) !== null) {
      return refused(`You are the Main of mission ${mission?.code ?? main.missionId} already: change it with bm_mission_update. ${nothing}`);
    }
    if (!isMissionsHome(main.workspaceId, home)) return refused(`bm_mission_start is for a Main in the Missions home with no mission yet; you work in a project's workspace. ${nothing}`);
    const paseo = deps.paseo();
    if (paseo === null || paseo === undefined) return refused(NO_PASEO);
    const reasons: string[] = [];
    const taken = createMissionStore(home).codeTakenBy(input.code);
    if (taken !== null) reasons.push(`input.code: ${input.code} is taken by the open mission ${taken.name}; ask the owner for another`);
    const repos = resolveRepos(input.repos, await listedWorkspaces(paseo as DashboardPaseo), home, "input.repos");
    reasons.push(...repos.reasons);
    if (reasons.length > 0) return fixThese("bm_mission_start", reasons);
    const turnStartedAt = (deps.turnStartOf ?? (() => null))(main.agentId);
    if (turnStartedAt === null) {
      return refused(`paseo-bm cannot tie this mission to your current turn (it may have reloaded during it); call bm_mission_start again in the turn of the owner's next message. ${nothing}`);
    }
    proposeMissionStart(main.agentId, turnStartedAt, { code: input.code, name: input.name.trim(), goal: input.goal.trim(), repos: repos.ids });
    return answered({
      proposed: { code: input.code, name: input.name.trim(), repos: repos.ids },
      recorded: "when this turn ends, only if it holds the owner's own message; then you are the mission's Main",
    });
  };

  const update = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const found = mainOf(caller);
    if ("ok" in found) return found;
    const input = withoutNulls(raw ?? {}) as UpdateInput;
    const issues = schemaIssues(faceOf("bm_mission_update").inputSchema, input);
    if (issues.length > 0) return fixThese("bm_mission_update", issues.some((issue) => /^input\.plan\b/.test(issue)) ? [...issues, PLAN_FIX] : issues);
    const { main, mission } = found;
    if (mission === null) return refused(NOT_A_MAIN_MESSAGE);
    if (mission.state !== "open") return refused(`Mission ${mission.code} is closed. ${NOTHING}`);
    const home = deps.home();
    const { charter } = mission;
    const free = emptyFree();
    const card: MissionChange = {};
    const reasons: string[] = [];

    if (input.name !== undefined && input.name.trim() !== mission.name) card.name = input.name.trim();
    if (input.code !== undefined && input.code !== mission.code) {
      const taken = createMissionStore(home).codeTakenBy(input.code, mission.missionId);
      if (taken !== null) reasons.push(`input.code: ${input.code} is taken by the open mission ${taken.name}`);
      card.code = input.code;
    }
    if (input.goal !== undefined && input.goal.trim() !== charter.goal) card.goal = input.goal.trim();
    if (input.nonGoals !== undefined && JSON.stringify(input.nonGoals) !== JSON.stringify(charter.nonGoals)) card.nonGoals = input.nonGoals;
    if (input.budget !== undefined) {
      const { requests = null, workers = null, reviewCalls = null, days = null } = input.budget;
      const budget = [requests, workers, reviewCalls, days].every((value) => value === null) ? null : { requests, workers, reviewCalls, days };
      if (JSON.stringify(budget) !== JSON.stringify(charter.budget)) card.budget = budget;
    }
    if (input.confirmCharter === true) card.confirmCharter = true;
    const liveLine = input.plan === undefined && input.steps === undefined ? null : liveLineOf(home, mission.missionId);
    if (input.plan !== undefined) {
      const text = planTextOf(input.plan);
      if (input.steps !== undefined) reasons.push("input.plan: give steps or a plan, not both: the owner's apply writes the plan from the steps' titles");
      else if (liveLine !== null) reasons.push(`input.plan: ${liveLine} is live and the plan is written from its titles; to change it, cancel its entries with bm_hold_cancel and propose steps again`);
      else if (text !== mission.plan.text) free.plan = text;
    }
    if (input.steps !== undefined) {
      if (liveLine !== null) reasons.push(`input.steps: ${liveLine} is still live: cancel its entries with bm_hold_cancel, then propose again`);
      const waiting = heldRequestsOf(home, mission.missionId).filter((entry) => !isSettled(entry)).length;
      if (waiting + input.steps.length > MAX_HELD) reasons.push(`input.steps: the mission holds ${waiting} requests and takes at most ${MAX_HELD}; cancel some with bm_hold_cancel`);
      const keyCount = charterKeysOf(home, mission).length;
      input.steps.forEach((step, index) => {
        if (step.project === undefined) {
          if (keyCount > 1) reasons.push(`input.steps[${index}].project: mission ${mission.code} works in ${keyCount} repos; name the one this step works in`);
        } else if (!inCharter(home, mission, step.project)) reasons.push(`input.steps[${index}].project: ${step.project} is not a repo of mission ${mission.code}`);
      });
      card.line = { lineId: `line-${holdIdOf(now()).slice("hold-".length)}`, steps: input.steps.map((step) => ({ title: step.title.trim(), acceptance: step.acceptance.map((line) => line.trim()) })) };
    }

    // Repos: listed to add; in the scope to remove.
    const paseo = deps.paseo();
    const connected = paseo !== null && paseo !== undefined;
    if (!connected && ((input.repos?.add ?? []).length > 0 || input.close === true)) return refused(NO_PASEO);
    const listed = connected ? await listedWorkspaces(paseo as DashboardPaseo) : null;
    if (input.repos?.add !== undefined) {
      const added = resolveRepos(input.repos.add, listed, home, "input.repos.add");
      reasons.push(...added.reasons);
      const fresh = added.ids.filter((id) => !charter.repos.includes(id));
      // ADR-053 decision 3: adding a repository is the owner's card.
      if (fresh.length > 0) card.addRepos = fresh;
    }
    if (input.repos?.remove !== undefined) {
      // ADR-047: a repo leaves under every id the charter names it by.
      const idsOf = (key: string) => charter.repos.filter((repo) => repoKeyOf(home, repo) === key);
      const removed = input.repos.remove.map((repo) => idOf(repo, listed, home));
      removed.forEach((id, index) => {
        if (idsOf(id).length === 0) reasons.push(`input.repos.remove[${index}]: ${input.repos!.remove![index]} is not a repo of mission ${mission.code}`);
      });
      const gone = [...new Set(removed.flatMap(idsOf))];
      if (gone.length > 0) card.removeRepos = gone;
    }
    if (input.close === true) {
      const running = await runningIdsOf(home, paseo, mission);
      if (running.length > 0) reasons.push(`input.close: a Worker of mission ${mission.code} still runs (${running.join(", ")}); close the mission once they finish`);
      card.close = true;
    }

    // Done criteria: new ones and a status are free; a new text, a drop or a restore is the owner's.
    const criteria: NonNullable<MissionChange["criteria"]> = [];
    // ADR-045 decision 6: read once, only when a criterion turns met.
    let flagged: ReadonlySet<string> | null = null;
    (input.doneCriteria ?? []).forEach((entry, index) => {
      const at = `input.doneCriteria[${index}]`;
      if (entry.id === undefined) {
        if (entry.text === undefined) reasons.push(`${at}.text: a new criterion needs its text`);
        else if ((entry.status ?? "open") !== "open" || entry.evidence !== undefined) reasons.push(`${at}: a new criterion starts open, without evidence`);
        else free.newCriteria.push(entry.text.trim());
        return;
      }
      const criterion = charter.doneCriteria.find((candidate) => candidate.id === entry.id);
      if (criterion === undefined) return void reasons.push(`${at}.id: no criterion ${entry.id} (bm_mission lists them)`);
      if (entry.text === undefined && entry.status === undefined) return void reasons.push(`${at}: give its new text or its status`);
      const owner: NonNullable<MissionChange["criteria"]>[number] = { id: criterion.id };
      if (entry.text !== undefined && entry.text.trim() !== criterion.text) owner.text = entry.text.trim();
      if (entry.status === "dropped" && criterion.status !== "dropped") owner.status = "dropped";
      else if (entry.status !== undefined && entry.status !== "dropped" && criterion.status === "dropped") {
        if (entry.status === "met") reasons.push(`${at}.status: ${criterion.id} is dropped; restore it (status open) first`);
        else owner.status = "open";
      } else if (entry.status === "met" || entry.status === "open") {
        if (entry.status === "met" && entry.evidence === undefined) reasons.push(`${at}.evidence: a met criterion needs its evidence`);
        else {
          flagged ??= entry.status === "met" ? couldNotRunRequestsOf(home, mission.missionId, log) : null;
          const issue = entry.status === "met" && flagged !== null ? metEvidenceIssueOf(entry.evidence!, flagged) : null;
          if (issue !== null) reasons.push(`${at}.evidence: ${issue}`);
          else if (entry.status !== criterion.status || entry.evidence !== undefined) free.statuses.push({ id: criterion.id, status: entry.status, evidence: entry.evidence ?? null });
        }
      }
      if (owner.text !== undefined || owner.status !== undefined) criteria.push(owner);
    });
    if (criteria.length > 0) card.criteria = criteria;

    // Contracts: free, a new one or a new version.
    (input.contracts ?? []).forEach((entry, index) => {
      const at = `input.contracts[${index}]`;
      const repos = { ...(entry.providerRepo === undefined ? {} : { providerRepo: idOf(entry.providerRepo, listed, home) }), ...(entry.consumerRepos === undefined ? {} : { consumerRepos: entry.consumerRepos.map((repo) => idOf(repo, listed, home)) }) };
      const status = entry.status === undefined ? {} : { status: entry.status };
      if (entry.id === undefined) {
        if (entry.title === undefined || entry.providerRepo === undefined || entry.text === undefined || entry.source === undefined) {
          return void reasons.push(`${at}: a new contract needs its title, providerRepo, text and source`);
        }
        free.newContracts.push({ title: entry.title, providerRepo: repos.providerRepo!, consumerRepos: repos.consumerRepos ?? [], text: entry.text, source: entry.source, ...status });
        return;
      }
      if (!mission.contracts.some((contract) => contract.id === entry.id)) return void reasons.push(`${at}.id: no contract ${entry.id} (bm_mission lists them)`);
      // Delivery line design §9.2: a new version is its text and source; a status alone changes only the status.
      if (entry.text === undefined || entry.source === undefined) {
        if (entry.text !== undefined || entry.source !== undefined || entry.status === undefined || entry.title !== undefined || Object.keys(repos).length > 0) {
          return void reasons.push(`${at}: give a new version (text and source) or only its status`);
        }
        free.versions.push({ id: entry.id, status: entry.status });
        return;
      }
      free.versions.push({ id: entry.id, text: entry.text, source: entry.source, ...(entry.title === undefined ? {} : { title: entry.title }), ...repos, ...status });
    });

    // Mission runtime design §5.3: a move of requests to another mission is the owner's own card.
    let target: Mission | null = null;
    if (input.transfer !== undefined) {
      const entry = createMissionStore(home).list().find((candidate) => candidate.state === "open" && candidate.code === input.transfer!.to);
      target = entry === undefined ? null : createMissionStore(home).get(entry.missionId);
      if (target === null) reasons.push(`input.transfer.to: no open mission has the code ${input.transfer.to} (bm_peers lists them)`);
      else reasons.push(...transferRefusalsOf(home, { from: mission.missionId, to: target.missionId, requestIds: input.transfer.requestIds }).map((reason) => `input.transfer: ${reason}`));
    }

    if (reasons.length > 0) return fixThese("bm_mission_update", reasons);
    if (isEmptyFree(free) && isEmptyMissionChange(card) && input.transfer === undefined) return refused(`Nothing to change: what you gave is what mission ${mission.code} holds already. ${NOTHING}`);

    const at = now().toISOString();
    const store = createMissionStore(home, { now });
    const applied: string[] = [];
    if (!isEmptyFree(free)) {
      const written = store.update(mission.missionId, (current) => applyFreeUpdate(current, free, at));
      if (!written.ok) return fixThese("bm_mission_update", written.reasons);
      const journal = (kind: "plan" | "criterion" | "contract" | "charter", text: string) => {
        applied.push(text);
        journalQuietly(store, mission.missionId, { kind, by: "main", text, ref: main.agentId }, log);
      };
      if (free.plan !== undefined) journal("plan", "The Main rewrote the plan.");
      const newIds = written.mission.charter.doneCriteria.slice(charter.doneCriteria.length).map((criterion) => criterion.id);
      if (newIds.length > 0) journal("criterion", `The Main added the done criteria ${newIds.join(", ")}.`);
      for (const status of free.statuses) journal("criterion", `${status.id} is ${status.status}${status.evidence === null ? "" : `: ${status.evidence}`}.`);
      const newContracts = written.mission.contracts.slice(mission.contracts.length).map((contract) => contract.id);
      if (newContracts.length > 0) journal("contract", `The Main added the contracts ${newContracts.join(", ")}.`);
      for (const version of free.versions) {
        if (version.source !== undefined) journal("contract", `The Main wrote a new version of ${version.id} (source: ${version.source})${version.status === undefined ? "" : `, ${version.status}`}.`);
        else journal("contract", `The Main marked ${version.id} ${version.status}.`);
      }
      if (free.addRepos.length > 0) journal("charter", `The Main added the repos ${free.addRepos.join(", ")} (scope-repo is delegated).`);
    }
    let decisionId: string | null = null;
    if (!isEmptyMissionChange(card)) {
      // ADR-045 decision 1: the entries wait `proposed` for the card; nothing starts.
      if (card.line !== undefined) {
        const proposed = proposeLine(home, mission.missionId, { lineId: card.line.lineId, by: main.agentId, steps: input.steps!.map((step) => ({ ...step, title: step.title.trim(), acceptance: step.acceptance.map((line) => line.trim()) })) }, now());
        if (!proposed.ok) return fixThese("bm_mission_update", [`input.steps: ${proposed.reason}`]);
      }
      const decisions = createMissionDecisionStore(home);
      let opened: ReturnType<typeof decisions.open>;
      try {
        opened = decisions.open(missionCardOf(mission, card, { id: decisions.nextId(mission.missionId), mainId: main.agentId, at }));
      } catch (error) {
        // No card, so no one could ever apply or cancel the entries.
        if (card.line !== undefined) dropLine(home, mission.missionId, card.line.lineId, "its owner card could not be opened", now());
        throw error;
      }
      decisionId = opened.decision.id;
      journalQuietly(store, mission.missionId, { kind: "decision", by: "main", text: `The Main asked the owner to ${missionChangeLinesOf(card).join("; ")} (${decisionId}).`, ref: decisionId }, log);
    }
    let transferDecisionId: string | null = null;
    if (input.transfer !== undefined && target !== null) {
      const offered = offerTransfer(home, mission, { to: target.missionId, requestIds: input.transfer.requestIds, reason: input.transfer.reason }, { now: now(), log, askedBy: main.agentId });
      if (!offered.ok) return fixThese("bm_mission_update", offered.reasons.map((reason) => `input.transfer: ${reason}`));
      transferDecisionId = offered.decisionId;
    }
    return answered({
      applied,
      decisionId,
      ...(transferDecisionId === null ? {} : { transferDecisionId }),
      ...(decisionId === null && transferDecisionId === null
        ? {}
        : { owner: `The owner applies ${[decisionId, transferDecisionId].filter((id) => id !== null).join(" and ")} or keeps things as they are, on the cards; bm_mission shows what stands.` }),
    });
  };

  /**
   * `bm_answer_worker` (§4, §8): every answer is checked on the decision as
   * read — open, a known option, the Main named its decider by `deciderOf`
   * (mission runtime design §4.1) — and any refusal writes nothing; then each is written in one transition that checks again.
   * From the reads to the writes nothing awaits.
   */
  const answerWorker = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const found = mainOf(caller);
    if ("ok" in found) return found;
    const input = withoutNulls(raw ?? {}) as AnswerWorkerInput;
    const issues = schemaIssues(faceOf("bm_answer_worker").inputSchema, input);
    if (issues.length > 0) return fixThese("bm_answer_worker", issues);
    const { main, mission } = found;
    if (mission === null) return refused(NOT_A_MAIN_MESSAGE);
    const home = deps.home();
    const place = requestIndexOf(home, input.requestId);
    if (place === null || place.missionId !== mission.missionId) return refused(`Request ${input.requestId} is not one of mission ${mission.code} (bm_mission lists them). ${NOTHING}`);
    const store = createDecisionStore(home, { log });
    const facts = authorityFactsOf(home, log);
    const at = now();
    const reasonOf = (why: string) => redactText(why, process.env).replace(/\s+/g, " ").trim();
    const ruleOf = (decision: Decision, option: string): { rule: "answer" | "predict" } | { refusal: string } => {
      const qn = decision.id.slice(decision.id.lastIndexOf(":") + 1);
      const notOpen = notOpenRefusalOf(decision, {
        needsConfirmation: `${qn} waits for the owner to confirm an answer typed in a chat; it is the owner's`,
        answered: (by, when) => `${qn} was already answered by ${by} at ${when} (${decision.answer?.optionKey ?? "in words"}); the first answer stands`,
        superseded: (by) => `${qn} is superseded by ${by}; answer that one if it is still open`,
        closed: (status) => `${qn} is ${status}; it can no longer be answered`,
      });
      if (notOpen !== null) return { refusal: notOpen };
      const chosen = decision.options.find((entry) => entry.key === option);
      if (chosen === undefined) return { refusal: `${qn} has no option ${option}; its options are ${decision.options.map((entry) => entry.key).join(", ")}` };
      // Mission runtime design §4.1, §4.5: the one resolver names the decider; no time window. Delivery line design §5.6: no review grant is the Main's.
      const decider = deciderOf(decision, facts);
      // Delivery line design §7.1: the Main's answer grants nothing, so it covers no effect.
      const held = decider.withoutEffects === true ? heldEffectsOf(chosen) : [];
      if (held.length > 0) return { refusal: `Refused: option ${option} of ${qn} declares ${held.join(", ")}, which only the owner's answer covers here; choose an option without effects or leave it to the owner. ${nothingWasSentence("answered")}` };
      if (decider.decider === "main") return { rule: "answer" };
      if (decider.recommend) {
        if ((decision.prediction?.main ?? null) !== null) return { refusal: `you recommended an option for ${qn} already; the owner decides it` };
        return { rule: "predict" };
      }
      if (decider.rule === "owner-only") return { refusal: ownerOnlyRefusalText(decision.id) };
      // The Manager role: recommend on any other question with bm_owner_question `about` it.
      return { refusal: `${qn} is the owner's (${decider.why}): recommend an option with bm_owner_question, about: { decisionId: "${decision.id}" }` };
    };

    const reasons: string[] = [];
    const seen = new Set<string>();
    input.answers.forEach((entry, index) => {
      const decision = store.get(questionDecisionId(input.requestId, entry.qn), place.workspaceId);
      const rule = seen.has(entry.qn) ? { refusal: `${entry.qn} is answered twice` } : decision === null ? { refusal: `${entry.qn} is not a question of ${input.requestId}` } : ruleOf(decision, entry.option);
      seen.add(entry.qn);
      if ("refusal" in rule) reasons.push(`input.answers[${index}]: ${rule.refusal}`);
      else if (reasonOf(entry.why) === "") reasons.push(`input.answers[${index}].why: give your reason in one line`);
    });
    if (reasons.length > 0) return fixThese("bm_answer_worker", reasons);

    const iso = at.toISOString();
    const answeredNow: Decision[] = [];
    const results: Array<{ qn: string; decisionId: string; state: "answered" | "recommended"; written: Decision }> = [];
    for (const entry of input.answers) {
      const id = questionDecisionId(input.requestId, entry.qn);
      const reason = reasonOf(entry.why);
      let state: "answered" | "recommended" = "answered";
      const mutation = store.transition(
        id,
        (current): TransitionResult => {
          const rule = ruleOf(current, entry.option);
          if ("refusal" in rule) return { ok: false, refusal: "invalid-answer", message: rule.refusal };
          if (rule.rule === "answer") return answerDecision(current, { by: "main", via: "main", optionKey: entry.option, class: decisionClassOf(current), reason, at: iso });
          state = "recommended";
          return { ok: true, decision: withMainPrediction(current, { optionKey: entry.option, reason, at: iso }) };
        },
        place.workspaceId,
      );
      if (mutation.status !== "updated") {
        log(`[paseo-bm] Main ${main.agentId}'s answer to ${id} was not recorded: ${mutation.status === "refused" ? mutation.message : "no such decision"}`);
        continue;
      }
      if (state === "answered") answeredNow.push(mutation.decision);
      results.push({ qn: entry.qn, decisionId: id, state, written: mutation.decision });
    }
    if (results.length > 0) {
      const text = results.map((result) => `${result.state === "answered" ? "answered" : "recommended an option for"} ${result.qn}`).join(", ");
      journalQuietly(createMissionStore(home, { now }), mission.missionId, { kind: "decision", by: "main", text: `The Main ${text} of request ${input.requestId}.`, ref: input.requestId }, log);
    }
    if (answeredNow.length > 0 && deps.onSettled !== undefined) {
      try {
        await deps.onSettled(answeredNow, { paseo: deps.paseo() });
      } catch (error) {
        log(`[paseo-bm] ${answeredNow.map((decision) => decision.id).join(", ")} answered by Main ${main.agentId}, but the delivery failed: ${errorText(error)}`);
      }
    }
    // Delivery line design §7.3: each result says what the store holds after the delivery — the answer, its delivery and grant, or the recommendation.
    return answered(
      results.map((result) => {
        const written = store.get(result.decisionId, place.workspaceId) ?? result.written;
        const effect = result.state === "answered" ? answerEffect(written, "your answer, not the owner's") : recommendationEffect(written);
        return { qn: result.qn, decisionId: result.decisionId, state: result.state, said: effect.sentence };
      }),
    );
  };

  // ADR-040: the Main chooses; existing fallback settlement creates/resumes the agent.
  const answerFallback = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const found = mainOf(caller);
    if ("ok" in found) return found;
    const input = withoutNulls(raw ?? {}) as { decisionId: string; option: string; why: string };
    const issues = schemaIssues(faceOf("bm_answer_fallback").inputSchema, input);
    if (issues.length > 0) return fixThese("bm_answer_fallback", issues);
    const { mission } = found;
    if (mission === null) return refused(NOT_A_MAIN_MESSAGE);
    const reason = redactText(input.why).replace(/\s+/g, " ").trim();
    if (reason === "") return refused(`Give your reason in one line. ${NOTHING}`);
    const home = deps.home();
    const store = createDecisionStore(home, { log });
    const decision = store.get(input.decisionId);
    const place = decision?.requestId === null || decision?.requestId === undefined ? null : requestIndexOf(home, decision.requestId);
    if (decision === null || place === null || place.missionId !== mission.missionId || decision.workspaceId !== place.workspaceId) return refused(`The fallback is not of a request in mission ${mission.code}. ${NOTHING}`);
    const facts = authorityFactsOf(home, log);
    const incident = readIncidents(home, log).incidents.find((entry) => `f:${entry.id}` === input.decisionId);
    if (incident?.status !== "pending" || incident.requestId !== decision.requestId) return refused(`The fallback incident is not pending for this request. ${NOTHING}`);
    const at = now().toISOString();
    const mutation = store.transition(decision.id, (current): TransitionResult => {
      const authority = deciderOf(current, facts);
      if (authority.decider !== "main") return { ok: false, refusal: "invalid-answer", message: `The fallback is ${authority.decider}'s: ${authority.why}` };
      const option = current.options.find((entry) => entry.key === input.option);
      if (option?.action?.kind !== "fallback" || option.action.target !== incident.id || option.action.action !== input.option || heldEffectsOf(option).length > 0) {
        return { ok: false, refusal: "invalid-answer", message: "Choose a configured recovery option without effects offered by this incident" };
      }
      return answerDecision(current, { by: "main", via: "main", optionKey: input.option, class: decisionClassOf(current), reason, at });
    }, decision.workspaceId);
    if (mutation.status !== "updated") return refused(`${mutation.status === "refused" ? mutation.message : "No such fallback decision"}. ${NOTHING}`);
    journalQuietly(createMissionStore(home, { now }), mission.missionId, { kind: "decision", by: "main", text: `The Main chose ${input.option} for ${decision.id}: ${reason}`, ref: decision.requestId! }, log);
    if (deps.onSettled !== undefined) {
      try {
        await deps.onSettled([mutation.decision], { paseo: deps.paseo() });
      } catch (error) {
        log(`[paseo-bm] fallback ${decision.id} answered by the Main, but delivery failed: ${errorText(error)}`);
      }
    }
    const written = store.get(decision.id, decision.workspaceId) ?? mutation.decision;
    return answered({ decisionId: decision.id, delivery: written.delivery, said: incidentActionEffect(written.delivery).sentence });
  };

  // Delivery line design §19.6: the Main cancels a held request.
  const holdCancel = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const found = mainOf(caller);
    if ("ok" in found) return found;
    const issues = schemaIssues(faceOf("bm_hold_cancel").inputSchema, withoutNulls(raw ?? {}));
    if (issues.length > 0) return fixThese("bm_hold_cancel", issues);
    const { mission } = found;
    if (mission === null) return refused(NOT_A_MAIN_MESSAGE);
    const { holdId, why } = withoutNulls(raw ?? {}) as { holdId: string; why: string };
    const home = deps.home();
    const refusal = cancelHeld(home, mission.missionId, holdId, why, now());
    if (refusal !== null) return refused(`${refusal}. ${NOTHING}`);
    journalQuietly(createMissionStore(home, { now }), mission.missionId, { kind: "note", by: "main", text: `Held request ${holdId} cancelled: ${why}`, ref: holdId }, log);
    return answered({ cancelled: holdId });
  };

  // Mission line plan §5.8: a stopped entry goes on only on the owner's word, which the Main names and the journal keeps.
  const holdRelease = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const found = mainOf(caller);
    if ("ok" in found) return found;
    const issues = schemaIssues(faceOf("bm_hold_release").inputSchema, withoutNulls(raw ?? {}));
    if (issues.length > 0) return fixThese("bm_hold_release", issues);
    const { mission } = found;
    if (mission === null) return refused(NOT_A_MAIN_MESSAGE);
    const { holdId, why } = withoutNulls(raw ?? {}) as { holdId: string; why: string };
    const home = deps.home();
    const refusal = releaseHeld(home, mission.missionId, holdId);
    if (refusal !== null) return refused(`${refusal}. ${NOTHING}`);
    journalQuietly(createMissionStore(home, { now }), mission.missionId, { kind: "note", by: "main", text: `Held request ${holdId} released: ${why}`, ref: holdId }, log);
    return answered({ released: holdId, note: "paseo-bm creates its Worker within about a minute, and tells you" });
  };

  return actingTools(MISSION_TOOL_FACES, { bm_mission: read, bm_mission_start: start, bm_mission_update: update, bm_answer_worker: answerWorker, bm_answer_fallback: answerFallback, bm_hold_cancel: holdCancel, bm_hold_release: holdRelease }, NOTHING);
}
