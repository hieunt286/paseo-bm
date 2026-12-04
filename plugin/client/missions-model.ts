/**
 * The Missions screen's model (missions design §10; the approved mockup
 * `docs/design/mockups/missions-screen.html`, artboards A–F): what the list
 * card, a mission's page, the New mission form and a project's memory show,
 * and the words of §10.3 — the mission's switch (who answers Workers'
 * questions, ADR-053 decision 3) and the Main's state chip.
 *
 * The data comes from `missions.list`, `mission.get` and `memory.list`
 * (`shared/contracts/missions.ts`) — a mission's requests with their phase
 * and tier from `mission.get` —, and its repositories' beads from
 * `beads.list` (ADR-053 decision 8). `missions.tsx` reads it and draws this.
 *
 * Pure: no React, no React Native, no `server/` import.
 */
import type { BeadRow, BeadStats, MemoryListOutput, MissionGetOutput, MissionLane, MissionLine, MissionPlacement, MissionRow, MissionSummary, MissionWaiting, MissionsCreateInput } from "../shared/contracts";
import { ANSWER_SWITCHES, DEFAULT_ANSWER_SWITCH, type AnswerSwitch } from "../shared/autonomy";
import { MISSION_CHANGE_CODE_PATTERN } from "../shared/mission-change";
import { sortBeads } from "./bead-row-model";
import { clockText, localTimeText, ordinal, shortRequestOf, shortSpan } from "./format";
import type { Badge, Tone } from "./tone";
import type { ConfirmDialog } from "./ui-types";

/** A repository's name by its workspace id; null when no project of that id is known. */
export type NameOf = (workspaceId: string) => string | null;

// ---------------------------------------------------------------------------
// The words (§10.3).
// ---------------------------------------------------------------------------

/** The switch's three positions as the page offers them (ADR-053 decision 3), in `ANSWER_SWITCHES` order. */
export const ANSWER_SWITCH_LABELS: Readonly<Record<AnswerSwitch, string>> = {
  owner: "You",
  technical: "Main: technical",
  effects: "Main: technical + effects",
};

/** What each position means, in one sentence under the switch. */
export const ANSWER_SWITCH_SENTENCES: Readonly<Record<AnswerSwitch, string>> = {
  owner: "You answer every Worker question.",
  technical: "The Main answers scope inside the goal, preference and reversible-technical questions, with a choice that has no effect; you answer the rest.",
  effects: "The Main also answers security, data, release, cost, dependency and environment questions, only with a choice that has no effect. Choices with effects stay yours.",
};

/** The list card's short line: "Main answers technical". */
export const ANSWER_SWITCH_SHORT: Readonly<Record<AnswerSwitch, string>> = {
  owner: "You answer all",
  technical: "Main answers technical",
  effects: "Main answers technical + effects",
};

/** The switch's positions, in order, for the cells. */
export const ANSWER_SWITCH_OPTIONS: readonly AnswerSwitch[] = ANSWER_SWITCHES;

/** Whether choosing `answers` waits for an in-place confirmation: only `effects`. */
export function answersNeedConfirmation(answers: AnswerSwitch): boolean {
  return answers === "effects";
}

/** The in-place confirmation of `effects`; `code` names the mission (null in the New mission form). */
export function answersConfirmDialog(code: string | null): ConfirmDialog {
  return {
    title: code === null ? "Let the Main answer effect questions?" : `Let the Main of ${code} answer effect questions?`,
    body: "The Main will also answer Workers' security, data, release, cost, dependency and environment questions, but only with a choice that has no effect. A choice with an effect, a push or a merge request stays yours. You can turn this down at any time.",
    confirmLabel: "Let the Main answer",
    cancelLabel: "Cancel",
    defaultAction: "cancel",
  };
}

/** The in-place confirmation of Close mission. */
export function closeMissionDialog(code: string): ConfirmDialog {
  return {
    title: `Close ${code}?`,
    body: "The mission closes: its Main is not replaced and its files stay. A Worker of the mission still at work must stop first.",
    bodyTone: "plain",
    confirmLabel: "Close mission",
    confirmKind: "danger",
    cancelLabel: "Cancel",
    defaultAction: "cancel",
  };
}

/** The Main's state chip (§10.2): its Paseo status in words and a square's tone. */
export const MAIN_STATE_CHIPS: Readonly<Record<MissionSummary["main"]["state"], Badge>> = {
  idle: { text: "Main idle", tone: "success" },
  working: { text: "Main working", tone: "info" },
  stopped: { text: "Main stopped", tone: "danger" },
  none: { text: "No Main", tone: "muted" },
};

/** `1 Worker`, `3 Workers`. */
function count(value: number, one: string, many = `${one}s`): string {
  return `${value} ${value === 1 ? one : many}`;
}

// ---------------------------------------------------------------------------
// The list (artboards A, C).
// ---------------------------------------------------------------------------

export interface MissionCardView {
  missionId: string;
  code: string;
  name: string;
  open: boolean;
  main: Badge;
  /** Who answers Workers' questions, short: "Main answers technical". */
  answers: string;
  repos: string[];
  /** "3 live Workers · 7 requests". */
  counts: string;
  /** Met criteria of those not dropped, 0..1. */
  progress: number;
  criteria: string;
  /** "2 questions for you". */
  attention: Badge[];
  /** "No questions" when there is nothing to attend; else null. */
  quiet: string | null;
  /** A closed card's one line: "closed 2026-10-08 · xspace-ai-assistant". */
  closedLine: string | null;
  /** The phone's lines: "2 repositories · 3 live Workers · Main idle", then "Done 5 of 11 · 2 questions". */
  phoneLine: string;
  phoneParts: Badge[];
}

const dateOf = (at: string | null) => (at === null ? "—" : at.slice(0, 10));

/** A list card's view of one mission. */
export function missionCardOf(summary: MissionSummary): MissionCardView {
  const names = summary.repos.map((repo) => repo.name);
  const { met, total } = summary.criteria;
  const attention: Badge[] = summary.questions > 0 ? [{ text: `${count(summary.questions, "question")} for you`, tone: "warning" }] : [];
  return {
    missionId: summary.missionId,
    code: summary.code,
    name: summary.name,
    open: summary.state === "open",
    main: MAIN_STATE_CHIPS[summary.main.state],
    answers: ANSWER_SWITCH_SHORT[summary.answers],
    repos: names,
    counts: `${count(summary.liveWorkers, "live Worker")} · ${count(summary.requests, "request")}`,
    progress: total === 0 ? 0 : Math.min(1, met / total),
    criteria: `Done criteria ${met} of ${total}`,
    attention,
    quiet: attention.length === 0 ? "No questions" : null,
    closedLine: summary.state === "closed" ? [`closed ${dateOf(summary.closedAt)}`, ...(names.length === 0 ? [] : [names.join(", ")])].join(" · ") : null,
    phoneLine: `${count(names.length, "repository", "repositories")} · ${count(summary.liveWorkers, "live Worker")} · ${MAIN_STATE_CHIPS[summary.main.state].text}`,
    phoneParts: [
      { text: `Done ${met} of ${total}`, tone: "plain" },
      ...(summary.questions > 0 ? [{ text: count(summary.questions, "question"), tone: "warning" as const }] : []),
    ],
  };
}

/** The list: open missions, then closed ones, in the server's order (§10.4). */
export function missionListOf(missions: readonly MissionSummary[]): { open: MissionCardView[]; closed: MissionCardView[] } {
  const cards = missions.map((summary) => missionCardOf(summary));
  return { open: cards.filter((card) => card.open), closed: cards.filter((card) => !card.open) };
}

// ---------------------------------------------------------------------------
// A mission's page (artboards B, D).
// ---------------------------------------------------------------------------

export interface MissionStat {
  label: string;
  /** The phone's label: "Done", "Workers", "For you". */
  short: string;
  value: string;
  shortValue: string;
  hint: string | null;
  tone: Tone;
}

export interface CriterionView {
  id: string;
  /** "D1 Chat UI talks to backend endpoint /api/chat"; a dropped one ends "— dropped". */
  line: string;
  status: "open" | "met" | "dropped";
}

/** One row of the Requests card (ADR-053 decision 8): a request of the mission, newest first. */
export interface RequestRowView {
  requestId: string;
  repo: string;
  /** "req-…042844Z". */
  request: string;
  topic: string | null;
  /** The Worker's first 7; null when the request has none. */
  worker: string | null;
  workerId: string | null;
  /** "working", "blocked · Q1 for you", "finished", "stopped", in its tone. */
  phase: Badge;
  /** "Small", "Medium" or "Large", as `mission.get` reads it from the request registry; "—" until a report sized it. */
  tier: string;
  /** When it started, from its id: "09:41" today, "yesterday 18:02", "Thu 8 Oct 14:20"; "—" when the id does not say. */
  time: string;
  /** Still at work (not finished, not stopped). */
  active: boolean;
}

export interface MissionPageView {
  missionId: string;
  code: string;
  name: string;
  open: boolean;
  main: Badge;
  /** A closed mission's "closed 2026-10-08"; null while open. */
  closedLine: string | null;
  stats: MissionStat[];
  charter: {
    label: string;
    goal: string;
    repos: Array<{ workspaceId: string; name: string }>;
    /** "Shell registration (xspace-shell) · mobile layout"; null when none. */
    nonGoals: string | null;
    criteria: CriterionView[];
  };
  /** The mission's switch (ADR-053 decision 3) and what it means. */
  answers: { value: AnswerSwitch; sentence: string };
  /** The Requests card (ADR-053 decision 8): every request of the mission, newest first. */
  requests: RequestRowView[];
  contracts: Array<{ id: string; title: string; parties: string; version: string }>;
  journal: Array<{ time: string; text: string }>;
  plan: { text: string; meta: string };
  /** The header's Main card (mission runtime design §7, artboards G and H); null from an older server. */
  mains: MainHistoryView | null;
  /** The In flight card (mission runtime design §7); null from an older server. */
  inFlight: InFlightView | null;
  /** The Repositories card (delivery line design §4.9, artboards I and J); null when no repo has a worktree of the mission. */
  repositories: RepositoriesView | null;
}

/** Push and merge request of one repo (delivery line design §4.3): what the row says and the action beside it. */
export interface RepoPushView {
  /** "allowed since 10:42", "waiting for you", "not now", "revoked 12:10", "—". */
  text: string;
  /** The Repositories table's word beside the merge request (mockup Q): "allowed", else as `text`. */
  short: string;
  tone: Tone;
  /** The phone's line: "Push & MR allowed", "Push & MR: waiting for you"; null before any card. */
  phone: string | null;
  /** Revoke beside a grant, Answer beside the open card, "Ask me again" after not now or a revoke (§4.3); null otherwise. */
  action: "revoke" | "answer" | "ask" | null;
  /** The integration card's id, for Answer. */
  decisionId: string | null;
}

/** One row of the Repositories card (artboards I and J). */
export interface RepoRowView {
  workspaceId: string;
  name: string;
  branch: string;
  target: string;
  /** The phone's branch: "m/INO/…" for a mission branch. */
  shortBranch: string;
  /** "↑4 ↓0"; "not read yet" before paseo-bm's first read of the line. */
  counts: string;
  /** "● uncommitted" (warning) or "clean"; null when unknown. */
  dirty: Badge | null;
  /** "last commit 11:52"; null when unknown. */
  lastCommit: string | null;
  /** "!42 open" with its link; the phone shows `short` ("!42"). Null without a merge request. */
  mr: { text: string; short: string; tone: Tone; url: string } | null;
  /** "CI passed", "CI failed", "CI running", "CI not run"; null when unknown, and always while `integration.ci` is off. */
  ci: Badge | null;
  push: RepoPushView;
  /** ADR-045 decision 4: the local fast-forward in the same shape; null before any card, and from an older server. */
  localMerge: RepoPushView | null;
  /** Delivery line design §19.8 (mockup Q, R): "3 of 7 lanes"; null from an older server. */
  lanesLine: string | null;
  /** Its lanes, lane 1 first; none from an older server. */
  lanes: LaneRowView[];
  /** Two lanes changing the same files, as the Main was told (§19.3). */
  overlaps: OverlapView[];
}

/** One lane of a repo (delivery line design §19.8, mockup Q and R). */
export interface LaneRowView {
  lane: number;
  /** "lane 1". */
  label: string;
  branch: string;
  /** Its work: the topic, its live Workers ("3729405"), and "2 Workers" from two on; null when it has none. */
  work: { topic: string; workers: Array<{ short: string; agentId: string }>; count: string | null } | null;
  /** "free", "no live request" or "being made" when it has no work; null otherwise. */
  idle: string | null;
  /** "working · 2 h 12 min" in its request's tone, "merge waits · 5 min"; null for a lane with no work. */
  state: Badge | null;
  /** The small line under the state: "merges into the mission branch at finished", "merged 03:58 · kept for the next piece of work", a waiting merge's reason; null when none. */
  note: string | null;
  /** The phone's line before its state: "1 · Audit both repos", "2 · Menu entries · 2 Workers", "3 · free". */
  phone: string;
  /** The phone's state: "working 2 h 12 min"; null for a lane with no work. */
  phoneState: Badge | null;
}

/** Two lanes of a repo changing the same files (§19.3, mockup Q and R). */
export interface OverlapView {
  /** "Lanes 1 and 2 of xspace-ai-assistant both change". */
  lead: string;
  /** The files, in mono: "a.tsx, b.tsx, and 2 more". */
  files: string;
  /** "the Main was told 04:38". */
  told: string;
  /** The phone's line after its mark: "Lanes 1 and 2 change the same file · Main told". */
  phone: string;
}

export interface RepositoriesView {
  /** "up to 7 lanes a repository · read 04:40" (mockup Q); "each mission writes on its own branch · read 12:40" from an older server. */
  meta: string;
  /** The merge request column's header: "Merge request · CI · push"; "Merge request · push" while `integration.ci` is off (ADR-036, mockup Q). */
  mrHeader: string;
  rows: RepoRowView[];
}

/** One Main of the mission, newest first (artboard G). */
export interface MainRowView {
  agentId: string;
  /** Its id's first 7. */
  short: string;
  from: string;
  /** "now" for the current Main. */
  until: string;
  why: string;
  /** The phone's one word: created, replaced, handoff, fallback, you asked. */
  shortWhy: string;
  current: boolean;
}

export interface MainHistoryView {
  /** "3 Mains since 2026-10-10 08:12" (wide), "3 Mains" (phone). */
  count: string;
  shortCount: string;
  rows: MainRowView[];
}

export interface InFlightRequestView {
  requestId: string;
  request: string;
  topic: string;
  /** "ai-assistant · 1" when its lane is known (mockup Q), else the repo's name. */
  repo: string;
  /** The phone's "ai-assistant 1" (mockup R); null when its lane is not known. */
  phoneRepo: string | null;
  worker: string | null;
  workerId: string | null;
  /** Its other live Workers: the "+1" after the Worker (mockup Q); 0 when none. */
  moreWorkers: number;
  state: Badge;
  /** The phone's words: another request named by its topic. */
  phoneState: string;
  lastReport: string;
  /** The commit's first 7 within `lastReport` ("committed a1b2c3d"), drawn in mono; null when none. */
  commit: string | null;
  active: boolean;
  /**
   * Delivery line design §2.7 (artboard I): "continues req-…105259Z · 3rd of
   * its chain" under the topic of a request that continues another and is not
   * continued itself; null otherwise.
   */
  chain: { request: string; position: string | null } | null;
  /** The phone's line (artboard J): "continues Review and propose the feature · 3rd"; null without a chain. */
  phoneChain: string | null;
  /** "→ req-…124012Z" after "finished" when another request continues it (artboard I); null otherwise. */
  next: string | null;
}

export interface InFlightQuestionView {
  id: string;
  who: Badge;
  /** "Q1" or the decision id. */
  label: string;
  request: string | null;
  text: string;
  /** The question alone (the phone's line). */
  question: string;
  meta: string;
  /** The owner's to answer: an "Answer" that opens the Inbox. */
  yours: boolean;
}

export interface InFlightView {
  meta: string;
  requests: InFlightRequestView[];
  /** The phone's "+ 1 finished"; null when none. */
  restLine: string | null;
  questions: InFlightQuestionView[];
  /** The Main's open questions to the owner. */
  asks: Array<{ id: string; text: string; meta: string }>;
  links: Array<{ id: string; who: string; text: string }>;
  /** "Repository · lane" once a lane is known (mockup Q), else "Repository". */
  repoHeader: string;
  /** The Waiting part (delivery line design §19.8); null from an older server. */
  waiting: WaitingRowView[] | null;
  /** The mission's line, one row (ADR-045 decision 5); null with none and from an older server. */
  line: { text: string; state: Badge } | null;
}

/** One line of In flight's Waiting part (§19.8, mockup Q and R): a held request or a tell to a busy Worker. */
export interface WaitingRowView {
  id: string;
  /** What: the held request's topic, `Your words "…"`, or a Main's `"…"`. */
  what: string;
  /** The small line under it: "a request paseo-bm starts by itself", "to", "a Main's tell to" — the Worker after it. */
  note: string;
  /** The Worker it is for, its first 7; null for a held request. */
  worker: string | null;
  /** For, of a held request: the requests it waits for. */
  after: Array<{ request: string; topic: string | null }> | null;
  /** For, of a tell: "reached it mid-turn", "the end of its turn"; of a held request waiting on a stop, why. */
  status: Badge | null;
  /** "04:09 · 31 min"; a steered tell's time alone. */
  since: string;
  /** Then: "a new Worker in a free lane of xspace-ai-assistant", "delivered when its turn ends", "—". */
  then: Badge;
  /** The phone's line: its lead (bold for a held request), the rest, its status and age. */
  phone: { lead: string; bold: boolean; rest: string; status: Badge | null; age: string | null };
}

/** How many criteria the charter card shows before "+ N more". */
export const CRITERIA_SHOWN = 4;
/** Journal lines on a wide page; the phone's sub-view shows `JOURNAL_PHONE`. */
export const JOURNAL_DESKTOP = 5;
export const JOURNAL_PHONE = 20;

const PHASE_TONES: Readonly<Record<MissionRow["phase"], Tone>> = { working: "info", finished: "success", stopped: "muted", blocked: "warning" };

/** How many requests the Requests card shows before "+ N more"; the rest on demand. */
export const REQUESTS_SHOWN = 8;

/** A request id's own time (`req-YYYYMMDDTHHMMSSZ`, minted when the request was made); null for another shape. */
export function requestTimeOf(requestId: string): Date | null {
  const match = /^req-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(requestId);
  if (match === null) return null;
  const [year, month, day, hours, minutes, seconds] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  const at = new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds));
  return Number.isNaN(at.getTime()) ? null : at;
}

/** One row of the Requests card. */
function requestRowOf(row: MissionRow, now: Date): RequestRowView {
  const questions = row.ownerQuestions.length === 0 ? "" : ` · ${row.ownerQuestions.join(", ")} for you`;
  const started = requestTimeOf(row.requestId);
  return {
    requestId: row.requestId,
    repo: row.repo.name,
    request: shortRequestOf(row.requestId),
    topic: row.topic,
    worker: row.workerId === null ? null : row.workerId.slice(0, 7),
    workerId: row.workerId,
    phase: { text: `${row.phase}${questions}`, tone: PHASE_TONES[row.phase] },
    tier: row.tier ?? "—",
    time: started === null ? "—" : localTimeText(started, now) || "—",
    active: row.phase === "working" || row.phase === "blocked",
  };
}

/** The Requests card's rows: newest first, by the time in each id (ids of one shape sort as their times do). Pure. */
export function requestRowsOf(rows: readonly MissionRow[], now: Date): RequestRowView[] {
  return [...rows].sort((a, b) => b.requestId.localeCompare(a.requestId)).map((row) => requestRowOf(row, now));
}

// ---------------------------------------------------------------------------
// Beads by repository (ADR-053 decision 8).
// ---------------------------------------------------------------------------

/** How many ready beads a repository shows before "+ N more ready". */
export const READY_SHOWN = 5;

/** One repository of the Beads card. */
export interface RepoBeadsView {
  /** The repository (the charter's workspace). */
  repo: string;
  name: string;
  /** "3 open · 1 in progress · 12 closed"; null when there is nothing to count. */
  counts: string | null;
  /** "Ready · 2", "Nothing ready"; null when there is nothing to count. */
  readyLabel: string | null;
  /** The ready beads, most urgent first: id and title. */
  ready: Array<{ id: string; title: string }>;
  /** "+ 4 more ready"; null when every ready bead shows. */
  more: string | null;
  /** What stands in place of the counts: reading, no store, or the error; null with counts. */
  note: Badge | null;
}

/** One repository to read the beads of: its name, and the workspace whose bead store is the mission's. */
export interface BeadsSource {
  repo: string;
  name: string;
  workspaceId: string;
}

/**
 * Where each repository's beads are read (ADR-053 decision 8): a repo the
 * mission has a worktree of is read in lane 1, the mission branch's own
 * placement (delivery line design §19.1), whose bead store the mission's
 * Workers write; any other repo in its own workspace. Pure.
 */
export function beadsSourcesOf(repos: MissionSummary["repos"]): BeadsSource[] {
  return repos.map((repo) => ({
    repo: repo.workspaceId,
    name: repo.name,
    workspaceId: repo.placement?.lanes?.find((lane) => lane.lane === 1)?.workspaceId ?? repo.workspaceId,
  }));
}

/** One read of `beads.list`: its answer, or why there is none yet. */
export interface BeadsRead {
  data: { beads: readonly BeadRow[]; stats: BeadStats } | undefined;
  /** The failure, in words; null when the read did not fail. */
  error: string | null;
}

/** A repository's beads: open, in progress and closed, and the ready ones, most urgent first. Pure. */
export function repoBeadsOf(source: Pick<BeadsSource, "repo" | "name">, read: BeadsRead): RepoBeadsView {
  const empty = { repo: source.repo, name: source.name, counts: null, readyLabel: null, ready: [], more: null };
  if (read.data === undefined) {
    return { ...empty, note: read.error === null ? { text: "Reading…", tone: "muted" } : { text: `Could not read the beads: ${read.error}`, tone: "danger" } };
  }
  const { stats } = read.data;
  if (!stats.present) return { ...empty, note: { text: "No beads in this repository.", tone: "muted" } };
  if (stats.total === 0) return { ...empty, note: { text: "No beads yet.", tone: "muted" } };
  const ready = sortBeads(read.data.beads.filter((bead) => bead.ready && bead.status !== "closed"), "priority");
  const shown = ready.slice(0, READY_SHOWN);
  return {
    repo: source.repo,
    name: source.name,
    counts: `${stats.open} open · ${stats.inProgress} in progress · ${stats.closed} closed`,
    readyLabel: ready.length === 0 ? "Nothing ready" : `Ready · ${ready.length}`,
    ready: shown.map((bead) => ({ id: bead.id, title: bead.title ?? "" })),
    more: ready.length > shown.length ? `+ ${ready.length - shown.length} more ready` : null,
    note: null,
  };
}

/**
 * Why a Main changed, in words (mission runtime design §7). A `handoff` is an
 * outdated Main handed over when idle (`main-upgrade.ts`, delivery line design
 * §19.12); an entry an older build stored may be a Main handed over for its
 * full context instead (ADR-053 decision 6 retired that), and the record does
 * not say which, so the words name both.
 */
const MAIN_REASON_WORDS: Readonly<Record<string, string>> = {
  created: "created with the mission",
  replaced: "replaced",
  handoff: "handed over — outdated instructions, or a full context in an older build; this Main carries on",
  fallback: "fallback — its provider plan stopped it",
  owner: "you asked",
};

const timeOrDate = (at: string, now: Date): string => localTimeText(new Date(at), now) || "—";

/** The header's Main card from `mission.get`'s `mainHistory`, newest first; null with none. */
export function mainHistoryOf(history: NonNullable<MissionGetOutput["mainHistory"]> | undefined, now: Date): MainHistoryView | null {
  if (history === undefined || history.length === 0) return null;
  const rows = [...history]
    .sort((a, b) => b.from.localeCompare(a.from))
    .map((entry) => ({
      agentId: entry.agentId,
      short: entry.agentId.slice(0, 7),
      from: timeOrDate(entry.from, now),
      until: entry.to === null ? "now" : timeOrDate(entry.to, now),
      why: MAIN_REASON_WORDS[entry.reason] ?? entry.reason,
      shortWhy: entry.reason === "owner" ? "you asked" : entry.reason,
      current: entry.to === null,
    }));
  const oldest = history.reduce((first, entry) => (entry.from < first ? entry.from : first), history[0]!.from);
  const count = history.length === 1 ? "1 Main" : `${history.length} Mains`;
  const first = new Date(oldest);
  const day = Number.isNaN(first.getTime()) ? "—" : `${first.getFullYear()}-${String(first.getMonth() + 1).padStart(2, "0")}-${String(first.getDate()).padStart(2, "0")}`;
  return { count: `${count} since ${day} ${clockText(first)}`.trim(), shortCount: count, rows };
}

type MissionState = NonNullable<MissionGetOutput["inFlight"]>;

const REQUEST_STATE_TONES: Readonly<Record<MissionState["requests"][number]["state"], Tone>> = {
  working: "info",
  undelivered: "warning",
  "waiting-owner": "warning",
  "waiting-main": "warning",
  "waiting-other": "plain",
  finished: "success",
  stopped: "muted",
};

const REQUEST_ID_IN_TEXT = /req-\d{8}T\d{6}Z/g;

/** Where each lane's workspace is (delivery line design §19.8): its repo's name, its number, and its requests' live Workers and start. */
export type LaneIndex = ReadonlyMap<string, { name: string; lane: number; requests: ReadonlyMap<string, { workerIds: readonly string[]; since: string }> }>;

/** The lanes of every repo of `summary`, by workspace. Pure. */
export function laneIndexOf(summary: Pick<MissionSummary, "repos">): LaneIndex {
  const index = new Map<string, { name: string; lane: number; requests: Map<string, { workerIds: readonly string[]; since: string }> }>();
  for (const repo of summary.repos) {
    for (const lane of repo.placement?.lanes ?? []) {
      if (lane.workspaceId === null) continue;
      index.set(lane.workspaceId, { name: repo.name, lane: lane.lane, requests: new Map(lane.requests.map((request) => [request.requestId, { workerIds: request.workerIds, since: request.since }])) });
    }
  }
  return index;
}

/** The In flight card from `mission.get`'s `inFlight` (mission runtime design §7, artboards G and H; lanes and Waiting, mockup Q and R); null from an older server. */
export function inFlightOf(state: MissionState | undefined, now: Date, lanes: LaneIndex = new Map(), waiting?: readonly MissionWaiting[], line?: MissionLine | null): InFlightView | null {
  if (state === undefined) return null;
  const topicOf = new Map(state.requests.map((request) => [request.requestId, request.topic]));
  const qnsOf = (requestId: string, decider: "owner" | "main") =>
    state.questions.filter((question) => question.requestId === requestId && (decider === "owner" ? question.decider === "owner" || question.recommend : question.decider === "main" && !question.recommend)).map((question) => question.qn ?? question.id);
  const requests = state.requests.map((request): InFlightRequestView => {
    const waitingOn = request.waitingOn ?? "other work";
    const words =
      request.state === "waiting-owner"
        ? ["waiting for you", ...qnsOf(request.requestId, "owner")].join(" · ")
        : request.state === "waiting-main"
          ? ["waiting for the Main", ...qnsOf(request.requestId, "main")].join(" · ")
          : request.state === "waiting-other"
            ? `waiting for ${waitingOn.replace(REQUEST_ID_IN_TEXT, (id) => shortRequestOf(id))}`
            : request.state;
    const phone = request.state === "waiting-other" ? `waiting for ${waitingOn.replace(REQUEST_ID_IN_TEXT, (id) => topicOf.get(id) ?? shortRequestOf(id))}` : words;
    // Delivery line design §2.7: the chain is told on its newest request; the one it continues points on with "→".
    const continuedBy = request.continuedBy ?? null;
    const continuationOf = continuedBy === null ? (request.continuationOf ?? null) : null;
    const position = request.chainPosition ?? null;
    const nth = position !== null && position >= 3 ? ordinal(position) : null;
    // Delivery line design §19.8 (mockup Q): the lane in the repository column, the lane's other Workers after the Worker.
    const lane = lanes.get(request.workspaceId) ?? null;
    const inLane = lane?.requests.get(request.requestId) ?? null;
    const name = request.repo ?? lane?.name ?? request.workspaceId;
    return {
      requestId: request.requestId,
      request: shortRequestOf(request.requestId),
      topic: request.topic,
      repo: lane === null ? name : `${name} · ${lane.lane}`,
      phoneRepo: lane === null ? null : `${name} ${lane.lane}`,
      worker: request.workerId === null ? null : request.workerId.slice(0, 7),
      workerId: request.workerId,
      moreWorkers: inLane === null ? 0 : inLane.workerIds.filter((id) => id !== request.workerId).length,
      state: { text: words, tone: REQUEST_STATE_TONES[request.state] },
      phoneState: phone,
      // Delivery line design §4.6 (artboard I): "finished · committed a1b2c3d · 11:58".
      lastReport:
        request.lastReport === null
          ? inLane === null
            ? "—"
            : `started ${timeOrDate(inLane.since, now)}`
          : [request.lastReport.phase, ...(request.committed === true ? [`committed${request.commit == null ? "" : ` ${request.commit.slice(0, 7)}`}`] : []), timeOrDate(request.lastReport.at, now)].join(" · "),
      commit: request.lastReport !== null && request.committed === true && request.commit != null ? request.commit.slice(0, 7) : null,
      active: request.state !== "finished" && request.state !== "stopped",
      chain: continuationOf === null ? null : { request: shortRequestOf(continuationOf), position: nth === null ? null : `${nth} of its chain` },
      phoneChain: continuationOf === null ? null : [`continues ${topicOf.get(continuationOf) || shortRequestOf(continuationOf)}`, ...(nth === null ? [] : [nth])].join(" · "),
      next: request.state === "finished" && continuedBy !== null ? `→ ${shortRequestOf(continuedBy)}` : null,
    };
  });
  const finished = requests.filter((request) => request.state.text === "finished").length;
  const stopped = requests.filter((request) => request.state.text === "stopped").length;
  const rest = [...(finished > 0 ? [`${finished} finished`] : []), ...(stopped > 0 ? [`${stopped} stopped`] : [])];
  const questions = state.questions.map((question): InFlightQuestionView => {
    const yours = question.decider === "owner" || question.recommend;
    const who: Badge = yours
      ? { text: "you decide", tone: "warning" }
      : { text: question.decider === "main" ? "the Main decides" : "paseo-bm", tone: "muted" };
    const recommended = question.recommended === null ? [] : [`recommended: ${question.recommended}`];
    return {
      id: question.id,
      who,
      label: question.qn ?? question.id,
      request: question.requestId === null ? null : shortRequestOf(question.requestId),
      text: `${question.class}${question.subject === null ? "" : `, ${question.subject}`} — ${question.question}`,
      question: question.question,
      meta: (yours ? recommended : [`asked ${timeOrDate(question.askedAt, now)}`, ...recommended]).join(" · "),
      yours,
    };
  });
  const asks = state.asks
    .filter((ask) => ask.byMain !== false)
    .map((ask) => ({ id: ask.id, text: ask.question, meta: [...(ask.recommended == null ? [] : [`recommended: ${ask.recommended}`]), `m:…:${ask.id.split(":").at(-1) ?? ""}`].join(" · ") }));
  const links = state.links.map((link) => ({
    id: link.linkId,
    who: link.waitingSince === null ? link.state : `waiting ${shortSpan(now.getTime() - (Date.parse(link.waitingSince) || now.getTime()))}`,
    text: `${link.partner} · ${link.gist}`,
  }));
  return {
    meta: `what the Main knows · read ${clockText(new Date(state.at)) || "—"}`,
    requests,
    restLine: rest.length === 0 ? null : `+ ${rest.join(" · ")}`,
    questions,
    asks,
    links,
    repoHeader: lanes.size === 0 ? "Repository" : "Repository · lane",
    waiting: waiting === undefined ? null : waiting.map((entry) => waitingRowOf(entry, now)),
    line: line == null ? null : lineRowOf(line, requests),
  };
}

const shortIdsIn = (text: string): string => text.replace(REQUEST_ID_IN_TEXT, (id) => shortRequestOf(id));

const LINE_TONES: Readonly<Record<MissionLine["state"], Tone>> = { running: "info", blocked: "warning", stopped: "warning", done: "success" };

/** The line's row: "Step 2 of 4 · its title · its repo" and where it stands; a started step that stopped still reads as started (ADR-045 decision 5). Pure. */
function lineRowOf(line: MissionLine, requests: readonly InFlightRequestView[]): NonNullable<InFlightView["line"]> {
  const repo = requests.find((request) => request.requestId === line.requestId)?.repo;
  const why = line.why === null ? "" : `: ${shortIdsIn(line.why)}`;
  const words = line.state === "stopped" && line.requestId !== null ? "started, stopped" : line.state;
  return { text: [`Step ${line.n} of ${line.of}`, line.title, ...(repo === undefined ? [] : [repo])].join(" · "), state: { text: `${words}${why}`, tone: LINE_TONES[line.state] } };
}

/** Since when, and how long: "04:09 · 31 min". */
const sinceAndAge = (at: string, now: Date): string => `${timeOrDate(at, now)} · ${shortSpan(now.getTime() - (Date.parse(at) || now.getTime()))}`;

/** A tell's For words, wide and on a phone, and its Then (§19.5, mockup Q and R). */
const TELL_WORDS: Readonly<Record<Extract<MissionWaiting, { kind: "tell" }>["state"], { status: Badge; phone: string; then: Badge }>> = {
  steered: { status: { text: "reached it mid-turn", tone: "success" }, phone: "reached it mid-turn", then: { text: "—", tone: "muted" } },
  replaced: { status: { text: "its turn was replaced", tone: "warning" }, phone: "its turn was replaced", then: { text: "the Main and your Inbox were told", tone: "muted" } },
  queued: { status: { text: "the end of its turn", tone: "warning" }, phone: "end of its turn", then: { text: "delivered when its turn ends", tone: "muted" } },
  held: { status: { text: "the end of its wait", tone: "warning" }, phone: "end of its wait", then: { text: "delivered when its wait ends", tone: "muted" } },
};

/** One line of the Waiting part (delivery line design §19.8, mockup Q and R). Pure. */
export function waitingRowOf(line: MissionWaiting, now: Date): WaitingRowView {
  const age = shortSpan(now.getTime() - (Date.parse(line.since) || now.getTime()));
  if (line.kind === "held") {
    const stopped = line.state === "waiting-stopped";
    const where = line.repo === null ? "a new Worker of the mission" : line.newLane ? `a new Worker in a free lane of ${line.repo}` : `a new Worker in ${line.repo}`;
    const status: Badge | null = stopped ? { text: line.why === undefined ? "a request it waits for stopped" : shortIdsIn(line.why), tone: "warning" } : null;
    const what = line.step === undefined ? line.topic : `Step ${line.step.n} of ${line.step.of} · ${line.step.title}`;
    return {
      id: line.id,
      what,
      note: "a request paseo-bm starts by itself",
      worker: null,
      after: line.after.map((entry) => ({ request: shortRequestOf(entry.requestId), topic: entry.topic })),
      status,
      since: sinceAndAge(line.since, now),
      then: stopped ? { text: "it does not start by itself: the Main gives it again or cancels it", tone: "warning" } : { text: where, tone: "muted" },
      phone: { lead: what, bold: true, rest: ` · after ${line.after.map((entry) => entry.topic ?? shortRequestOf(entry.requestId)).join(", ")}`, status: stopped ? { text: "stopped", tone: "warning" } : null, age },
    };
  }
  const words = TELL_WORDS[line.state];
  const waits = line.state === "queued" || line.state === "held";
  const worker = line.workerId.slice(0, 7);
  return {
    id: line.id,
    what: line.owner ? `Your words "${line.text}"` : `"${line.text}"`,
    note: line.owner ? "to" : "a Main's tell to",
    worker,
    after: null,
    status: words.status,
    since: waits ? sinceAndAge(line.since, now) : timeOrDate(line.since, now),
    then: words.then,
    phone: { lead: line.owner ? `Your words to ${worker}` : `A tell to ${worker}`, bold: false, rest: "", status: { text: words.phone, tone: words.status.tone }, age: waits ? age : null },
  };
}

/** The merge request's number as the forge writes it: "!42" (GitLab), "#42" (GitHub), else "MR". Pure. */
export function mrNumberOf(url: string): string {
  const gitlab = /\/merge_requests\/(\d+)/.exec(url);
  if (gitlab !== null) return `!${gitlab[1]}`;
  const github = /\/pull\/(\d+)/.exec(url);
  return github === null ? "MR" : `#${github[1]}`;
}

/** The merge request's state in the mockup's words: open, merged, conflicting (and closed). */
function mrStateOf(mr: NonNullable<MissionPlacement["mr"]>): Badge {
  const state = (mr.state ?? "").toLowerCase();
  if (state === "merged") return { text: "merged", tone: "success" };
  if (state === "closed") return { text: "closed", tone: "muted" };
  return mr.mergeable === false ? { text: "conflicting", tone: "danger" } : { text: "open", tone: "info" };
}

const CI_WORDS: Readonly<Record<string, Badge>> = {
  success: { text: "CI passed", tone: "success" },
  failure: { text: "CI failed", tone: "danger" },
  pending: { text: "CI running", tone: "plain" },
  "not-run": { text: "CI not run", tone: "muted" },
};

/** Push and merge request in the mockup's words (delivery line design §4.3). */
function pushOf(integration: MissionPlacement["integration"], now: Date): RepoPushView {
  const id = integration.decisionId;
  switch (integration.state) {
    case "allowed":
      return { text: `allowed since ${integration.at === null ? "—" : timeOrDate(integration.at, now)}`, short: "allowed", tone: "plain", phone: "Push & MR allowed", action: "revoke", decisionId: id };
    case "waiting":
      return { text: "waiting for you", short: "waiting for you", tone: "warning", phone: "Push & MR: waiting for you", action: "answer", decisionId: id };
    case "not-now":
      return { text: "not now", short: "not now", tone: "muted", phone: "Push & MR: not now", action: "ask", decisionId: id };
    case "revoked": {
      const text = `revoked${integration.at === null ? "" : ` ${timeOrDate(integration.at, now)}`}`;
      return { text, short: text, tone: "muted", phone: "Push & MR: revoked", action: "ask", decisionId: id };
    }
    default:
      return { text: "—", short: "—", tone: "muted", phone: null, action: null, decisionId: id };
  }
}

/** The local fast-forward in the row's words (ADR-045 decision 4); null before any card. */
function localMergeOf(state: MissionPlacement["localMerge"], now: Date): RepoPushView | null {
  if (state === undefined || state.state === "none") return null;
  const view = (text: string, tone: Tone, phone: string, action: RepoPushView["action"], short = text): RepoPushView => ({ text, short, tone, phone, action, decisionId: state.decisionId });
  switch (state.state) {
    case "allowed":
      return view(`local merge allowed since ${state.at === null ? "—" : timeOrDate(state.at, now)}`, "plain", "Local merge allowed", "revoke", "local merge allowed");
    case "waiting":
      return view("local merge: waiting for you", "warning", "Local merge: waiting for you", "answer");
    case "not-now":
      return view("local merge: not now", "muted", "Local merge: not now", "ask");
    default:
      return view(`local merge: revoked${state.at === null ? "" : ` ${timeOrDate(state.at, now)}`}`, "muted", "Local merge: revoked", "ask");
  }
}

/** The most files an overlap line names. */
const OVERLAP_FILES_SHOWN = 3;

/** A request's state in In flight's words, by its id; null when In flight does not list it. */
export type RequestStateOf = (requestId: string) => Badge | null;

/** One lane row (delivery line design §19.8, mockup Q and R). Pure. */
export function laneRowOf(lane: MissionLane, now: Date, stateOf: RequestStateOf = () => null): LaneRowView {
  const label = `lane ${lane.lane}`;
  const newest = lane.requests.at(-1);
  const pending = lane.mergePending;
  if (newest !== undefined) {
    const workers = [...new Set(lane.requests.flatMap((request) => request.workerIds))].map((agentId) => ({ short: agentId.slice(0, 7), agentId }));
    const count = workers.length >= 2 ? `${workers.length} Workers` : null;
    const since = lane.requests.map((request) => request.since).sort()[0]!;
    const age = shortSpan(now.getTime() - (Date.parse(since) || now.getTime()));
    const words = stateOf(newest.requestId) ?? { text: "working", tone: "info" as Tone };
    return {
      lane: lane.lane,
      label,
      branch: lane.branch,
      work: { topic: newest.topic, workers, count },
      idle: null,
      state: { text: `${words.text} · ${age}`, tone: words.tone },
      note: pending !== null ? `merge waits: ${pending.reason}` : lane.lane >= 2 ? "merges into the mission branch at finished" : null,
      phone: [`${lane.lane} · ${newest.topic}`, ...(count === null ? [] : [count])].join(" · "),
      phoneState: { text: `${words.text} ${age}`, tone: words.tone },
    };
  }
  if (pending !== null) {
    const age = shortSpan(now.getTime() - (Date.parse(pending.since) || now.getTime()));
    return {
      lane: lane.lane,
      label,
      branch: lane.branch,
      work: null,
      idle: "no live request",
      state: { text: `merge waits · ${age}`, tone: "warning" },
      note: pending.reason,
      phone: `${lane.lane} · no live request`,
      phoneState: { text: `merge waits ${age}`, tone: "warning" },
    };
  }
  const free = lane.lane === 1 || lane.freeSince !== null;
  const idle = free ? "free" : lane.state === "creating" ? "being made" : "no live request";
  const note = lane.freeSince === null ? null : [...(lane.mergedAt === null ? [] : [`merged ${timeOrDate(lane.mergedAt, now)}`]), "kept for the next piece of work"].join(" · ");
  return { lane: lane.lane, label, branch: lane.branch, work: null, idle, state: null, note, phone: `${lane.lane} · ${idle}`, phoneState: null };
}

/** One overlap line (§19.3, mockup Q and R). Pure. */
function overlapOf(overlap: NonNullable<MissionPlacement["overlaps"]>[number], repo: string, now: Date): OverlapView {
  const [a, b] = overlap.lanes;
  const shown = overlap.files.slice(0, OVERLAP_FILES_SHOWN).join(", ");
  const more = overlap.files.length - OVERLAP_FILES_SHOWN;
  return {
    lead: `Lanes ${a} and ${b} of ${repo} both change`,
    files: more > 0 ? `${shown}, and ${more} more` : shown,
    told: overlap.toldAt === null ? "the Main was told" : `the Main was told ${timeOrDate(overlap.toldAt, now)}`,
    phone: `Lanes ${a} and ${b} change the same ${overlap.files.length === 1 ? "file" : "files"} · Main told`,
  };
}

/**
 * The Repositories card from `mission.get`'s summary (delivery line design
 * §4.9, §19.8; mockup `mission-lanes.html`, artboards Q and R); null when no
 * repo has a placement. With `integration.ci` off (§17.1) the merge request
 * shows without CI. `stateOf` gives a lane's request its In flight words.
 */
export function repositoriesOf(summary: Pick<MissionSummary, "code" | "repos" | "ci">, now: Date, stateOf: RequestStateOf = () => null): RepositoriesView | null {
  const placed = summary.repos.flatMap((repo) => (repo.placement === undefined ? [] : [{ repo, placement: repo.placement }]));
  if (placed.length === 0) return null;
  const ciShown = summary.ci !== "off";
  const prefix = `m/${summary.code}/`;
  const rows = placed.map(({ repo, placement }): RepoRowView => {
    const read = placement.readAt !== null;
    return {
      workspaceId: repo.workspaceId,
      name: repo.name,
      branch: placement.branch,
      target: placement.target,
      shortBranch: placement.branch.startsWith(prefix) ? `${prefix}…` : placement.branch,
      counts: read ? `↑${placement.ahead ?? "?"} ↓${placement.behind ?? "?"}` : "not read yet",
      dirty: !read || placement.dirty === null ? null : placement.dirty ? { text: "● uncommitted", tone: "warning" } : { text: "clean", tone: "plain" },
      lastCommit: placement.lastCommitAt === null ? null : `last commit ${timeOrDate(placement.lastCommitAt, now)}`,
      mr: placement.mr === null ? null : (() => {
        const state = mrStateOf(placement.mr);
        const number = mrNumberOf(placement.mr.url);
        return { text: `${number} ${state.text}`, short: number, tone: state.tone, url: placement.mr.url };
      })(),
      ci: !ciShown || placement.ci === null ? null : (CI_WORDS[placement.ci] ?? null),
      push: pushOf(placement.integration, now),
      localMerge: localMergeOf(placement.localMerge, now),
      lanesLine: placement.lanes === undefined || placement.maxLanes === undefined ? null : `${placement.lanes.length} of ${placement.maxLanes} lanes`,
      lanes: (placement.lanes ?? []).map((lane) => laneRowOf(lane, now, stateOf)),
      overlaps: (placement.overlaps ?? []).map((overlap) => overlapOf(overlap, repo.name, now)),
    };
  });
  const maxLanes = placed.map(({ placement }) => placement.maxLanes).find((max) => max !== undefined);
  const newest = placed.reduce<string | null>((latest, { placement }) => (placement.readAt !== null && (latest === null || placement.readAt > latest) ? placement.readAt : latest), null);
  return {
    meta: [maxLanes === undefined ? "each mission writes on its own branch" : `up to ${maxLanes} lanes a repository`, ...(newest === null ? [] : [`read ${clockText(new Date(newest)) || "—"}`])].join(" · "),
    mrHeader: ciShown ? "Merge request · CI · push" : "Merge request · push",
    rows,
  };
}

/** The in-place confirmation of Revoke (delivery line design §4.3). */
export function revokeIntegrationDialog(code: string, row: Pick<RepoRowView, "name" | "branch" | "target">): ConfirmDialog {
  return {
    title: `Revoke push and merge request for ${row.name}?`,
    body: `${code}'s Workers stop pushing ${row.branch} and updating its merge request into ${row.target}; they go on committing on the branch. The merge request stays as it is.`,
    bodyTone: "plain",
    confirmLabel: "Revoke",
    confirmKind: "danger",
    cancelLabel: "Cancel",
    defaultAction: "cancel",
  };
}

/** The in-place confirmation of revoking the local merge (ADR-045 decision 4). */
export function revokeLocalMergeDialog(code: string, row: Pick<RepoRowView, "name" | "branch" | "target">): ConfirmDialog {
  return {
    title: `Revoke the local merge for ${row.name}?`,
    body: `${code}'s finished requests stop moving your local ${row.target} forward; ${row.branch} goes on as it is. What was merged stays.`,
    bodyTone: "plain",
    confirmLabel: "Revoke",
    confirmKind: "danger",
    cancelLabel: "Cancel",
    defaultAction: "cancel",
  };
}

/** A mission's page from `mission.get`. */
export function missionPageOf(page: MissionGetOutput, now: Date): MissionPageView {
  const { summary, charter } = page;
  const workersBudget = charter.budget?.workers ?? null;
  // Delivery line design §19.8: In flight names each request's lane and lists what waits.
  const inFlight = inFlightOf(page.inFlight, now, laneIndexOf(summary), page.waiting, page.line);
  return {
    missionId: summary.missionId,
    code: summary.code,
    name: summary.name,
    open: summary.state === "open",
    main: MAIN_STATE_CHIPS[summary.main.state],
    closedLine: summary.state === "closed" ? `closed ${dateOf(summary.closedAt)}` : null,
    stats: [
      { label: "Done criteria", short: "Done", value: `${summary.criteria.met} / ${summary.criteria.total}`, shortValue: `${summary.criteria.met}/${summary.criteria.total}`, hint: null, tone: "plain" },
      { label: "Live Workers", short: "Workers", value: String(summary.liveWorkers), shortValue: String(summary.liveWorkers), hint: workersBudget === null ? null : `budget ${workersBudget}`, tone: "plain" },
      { label: "Questions for you", short: "For you", value: String(summary.questions), shortValue: String(summary.questions), hint: null, tone: summary.questions > 0 ? "warning" : "plain" },
    ],
    charter: {
      label: charter.confirmedAt === null ? "Charter · not confirmed" : `Charter · confirmed ${dateOf(charter.confirmedAt)}`,
      goal: charter.goal,
      repos: summary.repos.map((repo) => ({ workspaceId: repo.workspaceId, name: repo.name })),
      nonGoals: charter.nonGoals.length === 0 ? null : charter.nonGoals.join(" · "),
      criteria: charter.criteria.map((criterion) => ({
        id: criterion.id,
        line: `${criterion.id} ${criterion.text}${criterion.status === "dropped" ? " — dropped" : ""}`,
        status: criterion.status,
      })),
    },
    answers: { value: summary.answers, sentence: ANSWER_SWITCH_SENTENCES[summary.answers] },
    requests: requestRowsOf(page.rows, now),
    contracts: page.contracts.map((contract) => ({
      id: contract.id,
      title: `${contract.id} ${contract.title}`,
      parties: `${contract.provider.name} → ${contract.consumers.map((repo) => repo.name).join(", ") || "—"}`,
      version: `v${contract.version} · ${localTimeText(new Date(contract.updatedAt), now) || "—"}`,
    })),
    journal: page.journal.map((line) => ({ time: clockText(new Date(line.at)) || "—", text: line.text })),
    plan: {
      text: page.plan.text.trim() === "" ? "No plan yet." : page.plan.text,
      meta: page.plan.updatedAt === null ? "not written yet · read-only" : `updated ${localTimeText(new Date(page.plan.updatedAt), now) || "—"} by the Main · read-only`,
    },
    mains: mainHistoryOf(page.mainHistory, now),
    inFlight,
    repositories: repositoriesOf(summary, now, (requestId) => inFlight?.requests.find((request) => request.requestId === requestId)?.state ?? null),
  };
}

/**
 * The projects "+ Add" offers (`mission-projects.html`, artboard N): listed
 * projects not in the charter yet — by workspace, and by project when
 * `projectOf` knows the charter's workspaces (a repo chosen through another
 * workspace of the same project is in the mission).
 */
export function addableReposOf<T extends { id: string; name: string; projectId?: string }>(
  projects: readonly T[],
  repos: ReadonlyArray<{ workspaceId: string }>,
  projectOf: (workspaceId: string) => string | null = () => null,
): T[] {
  const inMission = new Set(repos.map((repo) => projectOf(repo.workspaceId)).filter((id): id is string => id !== null));
  return projects.filter((project) => !repos.some((repo) => repo.workspaceId === project.id) && (project.projectId === undefined || !inMission.has(project.projectId)));
}

// ---------------------------------------------------------------------------
// New mission (artboard E) and Rename.
// ---------------------------------------------------------------------------

export interface MissionDraft {
  name: string;
  code: string;
  goal: string;
  repos: string[];
  /**
   * Who answers Workers' questions (ADR-053 decision 3), as the owner chose it in the form; null until they choose:
   * the mission then starts where new missions start (`missions.list`'s `newMissionAnswers`, `draftAnswersOf`).
   */
  answers: AnswerSwitch | null;
}

export const EMPTY_MISSION_DRAFT: MissionDraft = { name: "", code: "", goal: "", repos: [], answers: null };

/** The switch the form shows: the owner's choice, else where new missions start (`technical` from a server that does not say). */
export function draftAnswersOf(draft: Pick<MissionDraft, "answers">, start: AnswerSwitch | null | undefined): AnswerSwitch {
  return draft.answers ?? start ?? DEFAULT_ANSWER_SWITCH;
}

export const MAX_MISSION_NAME = 80;
export const MAX_MISSION_GOAL = 4_000;

/** The short code as typed: upper case, no spaces, at most 8 characters. */
export function codeAsTyped(text: string): string {
  return text.toUpperCase().replace(/\s+/g, "").slice(0, 8);
}

/** Why a name and a short code cannot be used, one line each; empty when they can. */
export function nameAndCodeErrors(name: string, code: string): string[] {
  const errors: string[] = [];
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_MISSION_NAME) errors.push(`Name: 1 to ${MAX_MISSION_NAME} characters.`);
  if (!MISSION_CHANGE_CODE_PATTERN.test(code)) errors.push("Short code: a capital letter, then 1 to 7 capitals or digits (AIX, ORA2).");
  return errors;
}

/** Why the New mission form cannot be sent, one line each; empty when it can. */
export function missionDraftErrors(draft: MissionDraft): string[] {
  return [
    ...nameAndCodeErrors(draft.name, draft.code),
    ...(draft.goal.length > MAX_MISSION_GOAL ? [`Goal: at most ${MAX_MISSION_GOAL.toLocaleString("en-US")} characters.`] : []),
    ...(draft.repos.length === 0 ? ["Projects: choose at least one."] : []),
  ];
}

/** `missions.create`'s input from a valid draft: the switch only when the owner chose it, confirmed for `effects` (the form asked). */
export function createInputOf(draft: MissionDraft): MissionsCreateInput {
  const goal = draft.goal.trim();
  const answers = draft.answers === null ? {} : { answers: draft.answers, ...(answersNeedConfirmation(draft.answers) ? { confirmed: true } : {}) };
  return { name: draft.name.trim(), code: draft.code, repos: [...draft.repos], ...(goal === "" ? {} : { goal }), ...answers };
}

/** A project toggled in the draft (its row's checkbox). */
export function toggleRepo(draft: MissionDraft, workspaceId: string): MissionDraft {
  return { ...draft, repos: draft.repos.includes(workspaceId) ? draft.repos.filter((id) => id !== workspaceId) : [...draft.repos, workspaceId] };
}

/** `mission.change`'s rename: only what changed; null when nothing did. */
export function renameInputOf(missionId: string, current: { name: string; code: string }, name: string, code: string): { missionId: string; name?: string; code?: string } | null {
  const trimmed = name.trim();
  const change = { ...(trimmed !== current.name ? { name: trimmed } : {}), ...(code !== current.code ? { code } : {}) };
  return Object.keys(change).length === 0 ? null : { missionId, ...change };
}

// ---------------------------------------------------------------------------
// Project memory (artboard F).
// ---------------------------------------------------------------------------

type MemoryEntry = MemoryListOutput["entries"][number];

export interface MemoryView {
  title: string;
  count: string;
  rows: Array<{ id: string; kind: MemoryEntry["kind"]; text: string; source: string }>;
}

/** "Q2" of a decision id that ends with one, else the id. */
function questionOf(decisionId: string): string {
  return /(Q\d+)$/.exec(decisionId)?.[1] ?? decisionId;
}

/**
 * Where an entry came from (§10.2): "owner, Q2 · 2026-10-09" for the owner's
 * answer, "Worker 733918b" for a Worker's, "owner · all projects" for a
 * precedent of every project.
 */
export function memorySourceOf(entry: Pick<MemoryEntry, "kind" | "source" | "by" | "at">): string {
  const date = dateOf(entry.at);
  const id7 = entry.by.agentId === null ? null : entry.by.agentId.slice(0, 7);
  if (entry.by.role === "worker") return id7 === null ? "a Worker" : `Worker ${id7}`;
  if (entry.by.role === "main") return id7 === null ? "the Main" : `Main ${id7}`;
  if (entry.kind === "precedent" && /all projects/i.test(entry.source)) return "owner · all projects";
  const answer = /^the owner's answer to (\S+)$/.exec(entry.source);
  if (answer !== null) return `owner, ${questionOf(answer[1]!)} · ${date}`;
  if (entry.kind === "precedent") return entry.source === "" ? `owner · ${date}` : `owner, ${questionOf(entry.source)} · ${date}`;
  // A source written by hand may already name the owner or carry the date: neither is said twice.
  const dated = (text: string): string => (text.includes(date) ? text : `${text} · ${date}`);
  const said = entry.source.replace(/^owner\b[,·\s]*/i, "").trim();
  if (entry.by.role === "owner") return said === "" || said === date ? `owner · ${date}` : `owner, ${dated(said)}`;
  return entry.source === "" ? date : dated(entry.source);
}

/** A project's memory from `memory.list`. */
export function memoryViewOf(memory: MemoryListOutput): MemoryView {
  return {
    title: `Memory · ${memory.name}`,
    count: count(memory.total, "entry", "entries"),
    rows: memory.entries.map((entry) => ({ id: entry.id, kind: entry.kind, text: entry.text, source: memorySourceOf(entry) })),
  };
}
