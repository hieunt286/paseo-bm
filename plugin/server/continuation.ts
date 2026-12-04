/**
 * Continuations (delivery line design §2.4, §2.5, §2.7; ADR-035 decision 1).
 *
 * A bound request that is finished — or stopped — is final (§2.3). More work
 * on it goes on as a **continuation**: a new request of the same placement,
 * linked both ways (`continuationOf` / `chainRootId` on the new one,
 * `continuedBy` / `rollover` on the old), with a new Worker — always a new
 * one (§2.4 item 3). `openContinuation` is the one way to open it, through the
 * creation path every request takes (`createRequestWorker`), in the mission's
 * repo as before. A refused creation keeps the new id
 * registered with no Worker, and the old request is not marked continued.
 *
 * The new Worker's brief carries a block after its Manager's line (§2.5),
 * built from the stores with the handoff brief's helper
 * (`workerHandoverFacts`), masked and capped at the handoff brief's size.
 *
 * The predecessor's review batches that did not pass are copied onto the new
 * request (`openBatchesOf`, ADR-045 decision 10), so its Worker goes on with
 * `bm_rereview` instead of a new batch. A batch still waiting for a verdict
 * stays behind, unless a `BM-ROLLOVER now` ended the request: then it goes
 * too, its newest call `awaited`, and the verdict is stored on the copy and
 * reaches the continuation's Worker (`noteReviewResult`, `verdictTargetOf`;
 * ADR-046).
 *
 * **The progress guard** (ADR-053 decision 6): rollover is the one way a
 * Worker's session stays small, so a step that does not fit one session would
 * roll over without end — each new Worker reads in, hears `BM-ROLLOVER now`
 * and finishes with `remaining` having done nothing. `emptySizeRolloversOf`
 * counts the size continuations in a row that made no progress; at
 * `EMPTY_SIZE_ROLLOVERS_MAX` the next one does not open (`deliver-tools.ts`):
 * the request's Main is told what happened and its options
 * (`rolloverStoppedLineOf`), and the owner gets a `rollover-stopped` alert,
 * cleared once a continuation of the request opens here, or by the in-turn
 * check's minute pass when the request was stopped or its mission closed
 * (`rollover.ts` `clearSettledRolloverStops`).
 *
 * Nothing here throws: a failure is one refusal line.
 */
import { join } from "node:path";
import type { ParsedReport, TraceRecord } from "../shared/contracts";
import { NO_BINDER, type AgentBinder } from "./agent-bindings";
import { createAlertStore } from "./alert-store";
import { readBeads } from "./beads-store";
import { redactText } from "./collector";
import {
  NO_WORKER_PROFILE_MESSAGE,
  createRequestWorker,
  folderOfAgent,
  missionBriefLines,
  missionRepoOf,
  peerLinesFor,
  takeLinkQuietly,
  workerProfileOf,
  type ContextFact,
} from "./create-worker";
import { TRACES_DIR_NAME } from "./data-home";
import { createDecisionStore } from "./decision-store";
import type { ServerToolAnswer } from "./decision-tools";
import { firstUserMessage, workerHandoverFacts } from "./fallback-handover";
import { HANDOFF_BRIEF_MAX_CHARS } from "./handoff";
import { AGENT_TOOLS_OFF_TOOL_MESSAGE, agentToolsOff } from "./manager";
import { createMemoryStore } from "./memory-store";
import { createMissionRoster, requestIndexOf } from "./mission-roster";
import { createMissionStore } from "./mission-store";
import { listedWorkspaces, titleIn, type DashboardPaseo } from "./paseo-directory";
import { createPeerLinkStore, isLiveLink } from "./peer-links";
import { repoKeyOf } from "./placements";
import { NO_VERDICT_RESULT, createRequestRegistry, isBoundRequest, newestCallOf, type RegisteredRequest, type ReviewBatch, type ReviewResult } from "./request-registry";
import { isPassVerdict } from "./review-tools";
import { reasonOf } from "./role-choices";
import { refused } from "./tool-kit";
import { createOutbox } from "./outbox";
import { readRecords } from "./trace-store";
import { chainOf, locateRequest, type LocatedRequest } from "./waits";
import { parseReports } from "../shared/bm-report";
import { decisionKindOf, isAnswerable } from "../shared/decisions";
import { BRIEF_PROMPT_MARKER } from "../shared/notices";
import { shorten } from "../shared/text";
import { timeOrZero } from "../shared/time";

export type ContinuationReason = NonNullable<RegisteredRequest["rollover"]>["reason"];

/**
 * The size continuations in a row with no progress after which the next one
 * does not open (ADR-053 decision 6): two Workers in a row read in, heard
 * `BM-ROLLOVER` and finished having closed no bead, changed no file and made
 * no new commit.
 */
export const EMPTY_SIZE_ROLLOVERS_MAX = 2;

/** How far back the guard walks a chain, at most. */
const MAX_GUARD_STEPS = 50;

/** What a report says of a request's progress (the guard's reading): the beads it closed, the files it changed, its commit. */
export type ProgressReport = Pick<ParsedReport, "beadsClosed" | "filesChanged"> & { integration?: { commit?: string | undefined } | undefined };

/** Whether `own` reports made progress after `before`: a bead closed, a file changed, or a commit `before` never named. Pure. */
export function madeProgress(own: readonly ProgressReport[], before: readonly ProgressReport[]): boolean {
  if (own.some((report) => report.beadsClosed.length > 0 || report.filesChanged.length > 0)) return true;
  const earlier = new Set(before.flatMap((report) => (report.integration?.commit === undefined ? [] : [report.integration.commit])));
  return own.some((report) => report.integration?.commit !== undefined && !earlier.has(report.integration.commit));
}

/**
 * The size continuations in a row, back from `located` (itself first), that
 * made no progress (`madeProgress`): each one its predecessor rolled over for
 * size (`rollover.reason` `size`), whose reports — the `report` records its
 * Worker's `bm_report` stored, those the trace store recorded, and `current`,
 * the report being stored, for `located` — closed no bead, changed
 * no file and named no commit its predecessor's reports had not. The count
 * stops at a request that made progress, at one a follow-up opened, and at
 * the chain's root, so progress resets it. Never throws: what cannot be read
 * counts as progress, so the guard never stops a chain on a read error.
 */
export function emptySizeRolloversOf(home: string, located: LocatedRequest, current: ProgressReport | null, deps: { log?: (message: string) => void } = {}): number {
  try {
    const registry = createRequestRegistry(home, { log: deps.log ?? (() => {}) });
    const records = new Map<string, TraceRecord[]>();
    const recordsOf = (workspaceId: string): TraceRecord[] => {
      let found = records.get(workspaceId);
      if (found === undefined) {
        found = readRecords({ tracesDir: join(home, TRACES_DIR_NAME) }, workspaceId).records;
        records.set(workspaceId, found);
      }
      return found;
    };
    const outbox = createOutbox(home);
    const reportsOf = (place: LocatedRequest): ParsedReport[] => {
      const id = place.request.requestId;
      // A bound Worker's reports are its outbox records at once; the trace store has them from its recorded turn on.
      const stored = outbox.list(place.workspaceId).filter((record) => record.kind === "report" && record.requestId === id).flatMap((record) => parseReports(record.text, { agentId: record.from, at: record.createdAt }));
      const recorded = recordsOf(place.workspaceId).flatMap((record) => record.reports.filter((report) => (report.requestId ?? record.requestId) === id));
      return [...stored, ...recorded];
    };
    let count = 0;
    let cursor = located;
    let extra: ProgressReport[] = current === null ? [] : [current];
    for (let step = 0; step < MAX_GUARD_STEPS && cursor.request.continuationOf !== undefined; step += 1) {
      const before = locateRequest(home, cursor.request.continuationOf, cursor.workspaceId, registry);
      if (before === null || before.request.rollover?.reason !== "size" || before.request.continuedBy !== cursor.request.requestId) break;
      if (madeProgress([...reportsOf(cursor), ...extra], reportsOf(before))) break;
      count += 1;
      cursor = before;
      extra = [];
    }
    return count;
  } catch (error) {
    deps.log?.(`[paseo-bm] could not read the progress of the chain of ${located.request.requestId}: ${reasonOf(error)}`);
    return 0;
  }
}

/**
 * What the Main is told when the guard stops a chain (ADR-053 decision 6):
 * what happened, that the step does not fit one Worker session, and its two
 * options. One paragraph after the report.
 */
export function rolloverStoppedLineOf(requestId: string, empty: number): string {
  return [
    `rollover stopped: the last ${empty} size continuations of ${requestId} closed no bead, changed no file and made no commit, so paseo-bm opened no further one.`,
    "This step does not fit one Worker session. Either split it into smaller requests (bm_create_worker, one part each), or continue it once more (bm_tell_worker on this request, saying what to do first).",
  ].join("\n");
}

/**
 * How a bound request ended (delivery line design §2.3): `finished` by its
 * registry entry (or its roster), `stopped` by its mission's roster; null
 * while it runs, and for a hand-path request, which reopens. Never throws.
 */
export function endedPhaseOf(home: string, request: Pick<RegisteredRequest, "requestId" | "source" | "finishedAt">): "finished" | "stopped" | null {
  if (!isBoundRequest(request)) return null;
  if (request.finishedAt !== null) return "finished";
  try {
    const place = requestIndexOf(home, request.requestId);
    const state = place === null ? null : createMissionRoster(home).get(place.missionId, request.requestId)?.state;
    return state === "finished" || state === "stopped" ? state : null;
  } catch {
    return null;
  }
}

type CarriedBatch = { batch: ReviewBatch; verdict: ReviewResult | null };

/**
 * The batches a continuation inherits (ADR-045 decision 10), each with the
 * verdict that keeps it open: its newest real one is no pass, and a result
 * answers its newest call. A batch `inFlight` names whose newest call has no
 * result yet goes too, with no verdict to name (ADR-046). Any other batch
 * with no verdict, or one from an older build whose results live only in the
 * trace, is left behind. Pure.
 */
function openBatchesOf(request: Pick<RegisteredRequest, "reviews">, inFlight: readonly string[] = []): CarriedBatch[] {
  return request.reviews.batches.flatMap((batch): CarriedBatch[] => {
    if (batch.results === undefined) return [];
    const last = batch.results.at(-1);
    const answered = last !== undefined && timeOrZero(last.at) >= timeOrZero(newestCallOf(batch)?.at ?? "");
    if (!answered && inFlight.includes(batch.batchId)) return [{ batch, verdict: null }];
    const verdict = batch.results.findLast((entry) => entry.verdict !== NO_VERDICT_RESULT);
    if (verdict === undefined || isPassVerdict(verdict.verdict)) return [];
    return answered ? [{ batch, verdict }] : [];
  });
}

/** A batch as a continuation copies it: one with no verdict yet has its newest call marked `awaited` (ADR-046). Pure. */
function carriedBatchOf({ batch, verdict }: CarriedBatch): ReviewBatch {
  if (verdict !== null) return batch;
  const newest = newestCallOf(batch);
  return { ...batch, calls: batch.calls.map((call) => (call === newest ? { ...call, awaited: true as const } : call)) };
}

const list = (values: readonly string[] | null | undefined): string => (values === null || values === undefined || values.length === 0 ? "none" : [...new Set(values)].join(", "));

/**
 * The continuation's block of the brief (delivery line design §2.5): what it
 * continues and its place in the chain; the predecessor's last report; the
 * `feature:` labels of its beads; the chain's open questions and live links.
 * Masked, at most `HANDOFF_BRIEF_MAX_CHARS`. Never throws.
 */
export async function continuationLinesOf(
  home: string,
  prev: LocatedRequest,
  init: { reason: ContinuationReason; figure: string; cwd: string; report?: ParsedReport; inFlightBatches?: readonly string[] },
  paseo: unknown,
  log: (message: string) => void,
): Promise<string[]> {
  const { workspaceId, request } = prev;
  const chain = chainOf(home, request.requestId, workspaceId);
  const facts = await workerHandoverFacts(
    { workspaceId, requestId: request.requestId, agentId: request.workerIds.at(-1) ?? "" },
    { paseo, location: { tracesDir: join(home, "traces") }, log },
  );
  // A size finish's own report is not in the trace yet: the caller gives it.
  const report = init.report ?? facts.report;
  // `bm_report` writes its suggestions into `blockers`, each as "Suggestion (not done): …".
  const suggestions = [...(report?.blockers ?? "").matchAll(/Suggestion \(not done\): (.*?)(?=; Suggestion \(not done\):|$)/g)].map((match) => match[1]!.trim());
  let features: string[] = [];
  try {
    const beads = readBeads(init.cwd).beads;
    const ids = [...(report?.beadsClosed ?? []), ...(report?.beadsReady ?? []), ...(report?.beadsCreated ?? [])];
    features = ids.flatMap((id) => beads.get(id)?.labels.filter((label) => label.startsWith("feature:")) ?? []);
  } catch {
    // No labels: the beads cannot be read.
  }
  const ids = new Set(chain);
  let questions: string[] = [];
  try {
    const store = createDecisionStore(home, { log });
    questions = chain.flatMap((id) =>
      store
        .list({ workspaceId, requestId: id })
        .filter((decision) => decisionKindOf(decision.id) === "question" && isAnswerable(decision))
        .map((decision) => `- ${decision.id}: ${shorten(decision.question, 200)}`),
    );
  } catch (error) {
    log(`[paseo-bm] could not read the questions of the chain of ${request.requestId}: ${reasonOf(error)}`);
  }
  let links: string[] = [];
  try {
    links = createPeerLinkStore(home)
      .list()
      .filter((link) => isLiveLink(link) && (ids.has(link.from.requestId ?? "") || ids.has(link.to.requestId ?? "")))
      .map((link) => `- ${link.linkId} (${ids.has(link.from.requestId ?? "") ? "asked" : "answering"}, ${link.state}): ${shorten(link.text, 160)}`);
  } catch (error) {
    log(`[paseo-bm] could not read the links of the chain of ${request.requestId}: ${reasonOf(error)}`);
  }
  const carried = openBatchesOf(request, init.inFlightBatches);
  const open = carried.flatMap(({ batch, verdict }) => (verdict === null ? [] : [`${batch.batchId} (${verdict.verdict}${verdict.blocking === null ? "" : `, ${verdict.blocking} blocking`})`]));
  const awaited = carried.filter(({ verdict }) => verdict === null).map(({ batch }) => batch.batchId);
  const lines = [
    `continues: ${request.requestId} (${init.reason}: ${init.figure})`,
    `chain: root ${request.chainRootId ?? request.requestId}, request ${chain.length + 1}`,
    `${request.requestId} last reported: ${report === null ? "nothing paseo-bm can read" : `${report.phase ?? "unknown"} at ${report.at}`}`,
    `tier: ${facts.tier ?? request.tier ?? "unknown"}`,
    `beadsClosed: ${list(report?.beadsClosed)}`,
    `beadsReady: ${list(report?.beadsReady)}`,
    `reviewFindingsOpen: ${report?.reviewFindingsOpen ?? "none"}`,
    ...(open.length === 0 ? [] : [`open review batches: ${open.join(", ")}: use bm_rereview`]),
    ...(awaited.length === 0 ? [] : [`review batches with a verdict on its way: ${awaited.join(", ")}: it comes to you`]),
    `decided: ${list(report?.decided)}`,
    `suggestions: ${list(suggestions)}`,
    `buildAndTests: ${report?.buildAndTests ?? "unknown"}`,
    ...(report?.remaining === undefined ? [] : [`remaining: ${report.remaining.join("; ")}`]),
    `features: ${list(features)}`,
    questions.length === 0 ? "open questions of the chain: none" : "open questions of the chain (their answers come to you):",
    ...questions,
    links.length === 0 ? "live links of the chain: none" : "live links of the chain:",
    ...links,
  ];
  const block = redactText(lines.join("\n"));
  return (block.length <= HANDOFF_BRIEF_MAX_CHARS ? block : `${block.slice(0, HANDOFF_BRIEF_MAX_CHARS - 1)}…`).split("\n");
}

/**
 * A size continuation's request (delivery line design §2.4 item 2): the
 * chain root's request, verbatim — the quote of its first Worker's brief —
 * then "Remaining:" and the list. Never throws.
 */
export async function rolloverTextOf(home: string, prev: LocatedRequest, remaining: readonly string[], paseo: unknown): Promise<string> {
  const rootId = prev.request.chainRootId ?? prev.request.requestId;
  let words: string | null = null;
  try {
    const root = rootId === prev.request.requestId ? prev : locateRequest(home, rootId, prev.workspaceId);
    const first = root?.request.workerIds[0];
    const brief = first === undefined ? null : await firstUserMessage(paseo, first);
    if (brief !== null) {
      const lines = brief.startsWith(BRIEF_PROMPT_MARKER) ? brief.split("\n").slice(2) : [];
      const end = lines.findIndex((line) => !line.startsWith(">"));
      words = (end === -1 ? lines : lines.slice(0, end)).map((line) => line.replace(/^> ?/, "")).join("\n").trim() || brief;
    }
  } catch {
    // The root's words cannot be read: the line below says so.
  }
  return [words ?? `The request of ${rootId}; paseo-bm could not read its words.`, "", "Remaining:", ...remaining.map((item) => `- ${item}`)].join("\n");
}

export interface ContinuationInit {
  reason: ContinuationReason;
  /** The words the new Worker gets as its request: the Main's follow-up, verbatim, or a size rollover's `rolloverTextOf`. */
  text: string;
  /** What made it a continuation: `a follow-up after finished`, a size figure (§2.6). */
  figure: string;
  /** The Manager (the mission's current Main) the new Worker reports to. */
  managerId: string;
  source?: string;
  /** An open link of the placement the new request takes (§7.17.3). */
  peerLink?: string;
  /** The predecessor's final report, when the trace does not hold it yet (a size finish, §2.6). */
  report?: ParsedReport;
  /** The batches with no verdict delivered that a finish at `BM-ROLLOVER now` left: they are carried on too (ADR-046). */
  inFlightBatches?: readonly string[];
}

export interface ContinuationDeps {
  paseo: unknown;
  binder?: AgentBinder;
  log: (message: string) => void;
  now?: () => Date;
}

/**
 * Opens the continuation of `prev` (delivery line design §2.4): a new request
 * in `prev`'s placement with a new Worker briefed from the stores, linked
 * both ways once the Worker exists. Refused, creating nothing, as
 * `bm_create_worker` refuses (no Paseo tools, no profile, the mission's repo,
 * a link it cannot take). Never throws.
 */
export async function openContinuation(
  home: string,
  prev: LocatedRequest,
  init: ContinuationInit,
  deps: ContinuationDeps,
): Promise<{ requestId: string; workerId: string; peerLinkNotTaken?: string } | ServerToolAnswer> {
  const { paseo, log } = deps;
  const { workspaceId, request } = prev;
  try {
    if (await agentToolsOff(paseo)) return refused(AGENT_TOOLS_OFF_TOOL_MESSAGE);
    const profile = await workerProfileOf(paseo, log);
    if (profile === null) return refused(NO_WORKER_PROFILE_MESSAGE);
    const place = requestIndexOf(home, request.requestId);
    const mission = place === null ? null : createMissionStore(home).get(place.missionId);
    if (place !== null && mission === null) return refused(`paseo-bm could not read the mission of request ${request.requestId}; try again in a moment. Nothing was created.`);
    let cwd: string | null;
    let missionLines: string[] | undefined;
    if (mission === null) {
      // The predecessor's own folder: its Worker's, else its Manager's.
      cwd = await folderOfAgent(paseo, request.workerIds.at(-1) ?? init.managerId, workspaceId);
      if (cwd === null) return refused(`paseo-bm could not read the folder of request ${request.requestId} from Paseo; try again in a moment. Nothing was created.`);
    } else {
      const listed = await listedWorkspaces(paseo as DashboardPaseo);
      const repo = missionRepoOf(home, mission, workspaceId, listed, { continuing: true });
      if (Array.isArray(repo)) return refused([...repo, "Nothing was created."].join("\n"));
      cwd = repo.directory;
      missionLines = missionBriefLines({ mission, workspaceId: repoKeyOf(home, workspaceId), memory: createMemoryStore(home).live(workspaceId), request: init.text, titleOf: (id) => titleIn(listed, id) });
    }
    const peer = init.peerLink === undefined ? undefined : await peerLinesFor(home, paseo, init.peerLink, workspaceId, mission?.missionId ?? null, deps.binder ?? NO_BINDER);
    if (typeof peer === "string") return refused(`${peer} Nothing was created.`);
    const lines = await continuationLinesOf(home, prev, { reason: init.reason, figure: init.figure, cwd, ...(init.report === undefined ? {} : { report: init.report }), ...(init.inFlightBatches === undefined ? {} : { inFlightBatches: init.inFlightBatches }) }, paseo, log);
    const context: ContextFact[] = init.source === undefined ? [] : [{ fact: "the words above", source: init.source }];
    const made = await createRequestWorker(
      home,
      paseo,
      {
        tool: "bm_tell_worker",
        workspaceId,
        managerId: init.managerId,
        cwd,
        request: init.text,
        context,
        model: profile.model,
        mission,
        ...(missionLines === undefined ? {} : { missionLines }),
        ...(peer === undefined ? {} : { peer }),
        continuation: { of: request, lines },
      },
      { ...(deps.binder === undefined ? {} : { binder: deps.binder }), log },
    );
    if ("ok" in made) return made;
    try {
      // Read again: a verdict can have landed while the Worker was being created.
      const registry = createRequestRegistry(home, { log });
      const open = openBatchesOf(registry.get(workspaceId, request.requestId) ?? request, init.inFlightBatches).map(carriedBatchOf);
      if (open.length > 0) registry.adoptReviewBatches(workspaceId, made.requestId, open, request.requestId);
    } catch (error) {
      log(`[paseo-bm] could not copy the review batches of ${request.requestId} onto ${made.requestId}: ${reasonOf(error)}`);
    }
    try {
      const at = (deps.now?.() ?? new Date()).toISOString();
      createRequestRegistry(home, { log }).noteContinuedBy(workspaceId, request.requestId, made.requestId, { reason: init.reason, figure: init.figure, at });
    } catch (error) {
      log(`[paseo-bm] could not note that request ${made.requestId} continues ${request.requestId}: ${reasonOf(error)}`);
    }
    // ADR-053 decision 6: a chain the progress guard stopped goes on: its owner's alert has nothing left to say.
    try {
      createAlertStore(home, deps.now === undefined ? {} : { now: deps.now }).clearWhere((alert) => alert.kind === "rollover-stopped" && alert.subject === request.requestId);
    } catch (error) {
      log(`[paseo-bm] could not clear the rollover-stopped alert of ${request.requestId}: ${reasonOf(error)}`);
    }
    if (init.peerLink === undefined) return made;
    const taken = takeLinkQuietly(home, init.peerLink, { workspaceId, requestId: made.requestId, workerId: made.workerId, managerId: init.managerId }, log);
    return taken === null ? made : { ...made, peerLinkNotTaken: taken };
  } catch (error) {
    return refused(`paseo-bm could not open the continuation of ${request.requestId} (${reasonOf(error)}). Nothing was created.`);
  }
}
