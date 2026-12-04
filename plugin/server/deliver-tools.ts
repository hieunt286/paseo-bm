/**
 * The bound agents' delivering tools (design §16.6, §16.7; ADR-027 decisions
 * 4 and 9, ship point C): a bound agent writes the content, the plugin's code
 * carries it.
 *
 * | Tool | Caller | Does |
 * |---|---|---|
 * | `bm_report` | bound Worker | builds and checks the `BM-REPORT`, stores a `report` outbox record, delivers it to the Manager that created the Worker (`received` and `beads-done` are stored as notes and start no turn, ADR-053 decision 7: delivery `no-turn`; a Main in a running turn has them steered in, never while its `/compact` runs, else they head its next wake, whatever wakes it; a `received` is always shown, before the report when that wake is the request's own, and a later report of the request supersedes a `beads-done`); any report on a finished bound request is refused, naming its continuation (delivery line design §2.3); `finished` is refused while a review call of the request has no verdict delivered (`batchesAwaitingVerdict`), but a `finished` with `remaining` after `BM-ROLLOVER now` is accepted and carries such a batch onto its continuation (ADR-046); `finished` expires the request's unsettled questions; `finished` with `remaining` after a `BM-ROLLOVER` opens a size continuation before the report goes, and at the `now` figure leaves its questions open and moves its live links to it (delivery line design §2.6) — unless the chain's last two size continuations made no progress: then none opens, the report's delivery wakes the Main with what happened and its options, and the owner gets a `rollover-stopped` alert (ADR-053 decision 6); `finished` or `stopped` clears its `delivery-dropped` and `off-tool-reviewer` alerts; a placement's `finished` that changed files is refused without its `integration` commit, and its delivery gains the line of what read-only git confirmed (`line-state.ts`, delivery line design §4.4, §4.6); every `finished` records whether its chain passes the finish gate before its roster entry turns finished, and its delivery says when it failed (`finish-gate.ts`, ADR-045 decision 2); after a pass the owner's grant fast-forwards the local integration branch, and a refused merge fails the gate (`lane-merge.ts`, ADR-045 decision 4); the registry's `tier` and `finishedAt`, and a mission request's roster state (`noteRosterReport`), follow it; a step's `finished` with a next step starts no Main turn and the last step's delivery says the line is complete (`lineStepOf`, ADR-045 decision 2), and it carries `forNextStep`, stored beside the gate for the next step's brief (decision 3) |
 * | `bm_questions` | bound Worker | opens each question through the materialiser's shared open path (`openQuestions`), numbered after the request's highest `Qn` |
 * | `bm_review` | bound Reviewer | builds and checks the `BM-REVIEW`, stores a `review` record for its batch, delivers it to its Worker |
 * | `bm_answers` | bound Manager | checks each `Qn` is an open question of a request of its own and proposes the answers for its current turn (`proposed-answers.ts`); the materialiser settles them at the turn's end only with the owner's own message in it |
 * | `bm_tell_worker` | bound Manager | stores a `message` record in the request's repo (the request index's, missions design §4) and delivers `Continue <requestId>.`, the owner's words and their source to the request's sole live Worker — the head of its chain's (`chainHeadOf`); with `peerLink` the request takes that open link (a bound Worker only) and the message carries its `peer:` block and rules. A finished or stopped bound request gets its continuation instead (`openContinuation`, delivery line design §2.4) |
 *
 * **Peer links** (design §7.17.3): `finished` of a request that carries a
 * `taken` or `answered` link needs `forPeer`; `waitingOnPeers` (blocked only)
 * names live links the request asked and sets their `waitingSince`, which
 * every report clears. In the report's `before` step a `pending` `peer-reply`
 * is written for each carried link on `finished`, `blocked` or `stopped`,
 * delivered after the report, not awaited; a `finished` one marks its link
 * `answered` once it is delivered (`peerDelivered`, `peer-tools.ts`), so the
 * link stays `taken` until then. `finished` also closes, by the asker, each
 * link the request asked that is still `open` (no request took it).
 * A `stopped` report sent in the first turn after a Paseo cut carries
 * `CUT_NOTE_LINE` (§7.17.8 g).
 *
 * **Structured waits** (delivery line design §6.2, §6.3, `waits.ts`):
 * `waitingOnRequests` names requests paseo-bm knows and `waitingOnBatches`
 * batches whose verdict is owed; in the `before` step `blocked` sets the
 * registry's `waiting` (a `req-…` id of `waitingFor` promoted) and any other
 * report clears it; `finished` or `stopped` settles the waits on the request
 * and on the requests it continues, and a reply on a carried link the
 * asker's wait on that link. The wake gate (delivery line design §6.4,
 * `wake-gate.ts`): a wait the ended request meets is released after the
 * report, its fact first (`releaseSettledWaits`); what is held for the
 * reporting Worker is released when its report left no wait unmet
 * (`releaseHeldOf`). A `bm_tell_worker` the gate holds answers
 * `delivery: "held"` and names what the Worker waits on (`heldTellText`);
 * with `now: true` it passes the gate, and is the owner's words (delivery
 * line design §19.5): steered into the Worker's running turn when the
 * queue's guards hold (`delivery: "steered"`); a turn Paseo replaced with it
 * answers `delivery: "sent"`, `turnReplaced: true` and `TURN_REPLACED_NOTE`.
 *
 * An unbound caller never reaches `bm_report`, `bm_review` or `bm_answers`
 * here: the endpoint answers it with the pure builders (`agent-tools.ts`).
 * `bm_questions` and `bm_tell_worker` refuse it with one line.
 *
 * Common rules (§16.6): a refusal is `{ ok: false }` (the endpoint's
 * `isError`), one line per reason, and nothing is written, created or sent; a
 * pending binding is refused by the shared guard ("try again in a moment",
 * `tool-kit.ts`). **The binding is the
 * authority for the request**: a bound Worker's or Reviewer's call whose input
 * `requestId` (or a Reviewer's `batchId`) differs from its binding's is
 * refused, naming both. **A bound Manager's requests** are only those whose
 * registry record names it as `managerId`.
 *
 * Nothing here throws into the endpoint: a failure is one refusal line.
 */
import { PENDING_TTL_MS, createBindingStore, liveBindingOf, type AgentBinder, type ToolCaller } from "./agent-bindings";
import { redactText } from "./collector";
import { createAlertStore } from "./alert-store";
import { EMPTY_SIZE_ROLLOVERS_MAX, emptySizeRolloversOf, endedPhaseOf, openContinuation, rolloverStoppedLineOf, rolloverTextOf } from "./continuation";
import { openLinkOf, slotChoicesOf, unboundPeerReason } from "./create-worker";
import { CUT_NOTE_LINE, followsPaseoCut } from "./interruption-watch";
import { LIVE_PAGE_LIMIT, readTimelinePages, type LiveTimelinePaseo } from "./live-timeline";
import { noteFollowUp, noteRosterReport, requestIndexOf } from "./mission-roster";
import { createMissionStore } from "./mission-store";
import { createPeerLinkStore, type PeerLink } from "./peer-links";
import { peerBriefOf, peerReplyText, titleIn } from "./peer-tools";
import { answersKindOf, soleWorkerOfRequest, verdictTargetOf } from "./decision-delivery";
import { expireQuestionsOf, highestQuestionOf, openQuestions, type OpenContext, type OpenableQuestion } from "./decision-materialiser";
import { createDecisionStore } from "./decision-store";
import type { ServerToolAnswer, ServerTools } from "./decision-tools";
import type { NoticeQueue } from "./notice-queue";
import { clearOffToolAlertsOfRequest } from "./off-tool-reviewer";
import { clearTurnReplacedAlert } from "./owner-words";
import { stopRunningReviewers, type StopPaseo } from "./stop-propagation";
import { OUTBOX_SETTLED_MS, clearDroppedAlert, createOutbox, deliverRecord, isOpenRecord, mainTargetOf, steerNotesInto, storeAndDeliver, type OutboxDeps, type OutboxInit, type OutboxRecord } from "./outbox";
import { listedWorkspaces, type DashboardPaseo } from "./paseo-directory";
import { proposeAnswers } from "./proposed-answers";
import { createRequestRegistry, finishedRequestRefusal, isBoundRequest, isEmptyCreateCall, newestCallOf, noteReviewResult, type RegisteredRequest, type ReviewCall } from "./request-registry";
import { reasonOf } from "./role-choices";
import { actingTools, answered, boundAs, deliveryOf, fixThese, outboxDepsOf, refused, withoutNulls, type DeliveryState } from "./tool-kit";
import { DOC_PATH } from "./handoff";
import { chainHeadOf, locateRequest, settleLinkWait, settleRequestWaits, waitingForReport, type SettledWait } from "./waits";
import { gatedWaitOf, heldTellText, releaseHeldOf, releaseSettledWaits } from "./wake-gate";
import { openIntegrationCardIfNeeded, openLocalMergeCardIfNeeded } from "./integration-grant";
import { committedOf, finishedLineOf, liveChecksOf, liveRecordOf, verifiedOf, type TimelineEntries } from "./line-state";
import { finishGateLineOf, readFinishGate } from "./finish-gate";
import { lineStepOf } from "./held-requests";
import { lineSupervisedOf } from "./coordination-store";
import { laneOf, placementEntryOf, placementOfWorkspace } from "./placements";
import { turnStartOf, type TurnSnapshot } from "./agent-presence";
import { laneMergeIssueOf, laneMergeLineOf, localMergeRefusalOf, mergeLane } from "./lane-merge";
import type { GitRunner } from "./repo-tool";
import type { ReportCiState } from "../shared/contracts";
import { timeOrZero } from "../shared/time";
import {
  BOUND_ANSWERS_TOOL,
  BOUND_REPORT_TOOL,
  BOUND_REVIEW_TOOL,
  DELIVERING_LIMITS,
  QUESTIONS_FACE,
  TELL_WORKER_FACE,
  actHeaderOf,
  boundReportTool,
  questionsRules,
  schemaIssues,
  type AgentTool,
  type MessageRefs,
  type QuestionsInput,
} from "../shared/bm-tools";
import { refsRefusals } from "./message-refs";
import { isAnswerable, ownerOnlyRefusalText, questionDecisionId, type Decision } from "../shared/decisions";
import { reportSummaryOf, type WakeOn } from "../shared/waits";
import { parseReports } from "../shared/bm-report";

const QUESTIONS_TOOL = QUESTIONS_FACE.name;
const TELL_WORKER_TOOL = TELL_WORKER_FACE.name;

/** No Paseo handle has reached the plugin yet (as `bm_create_worker` says, design §7.4). */
export const NO_PASEO_DELIVERY_MESSAGE = "paseo-bm has no connection to Paseo yet; try again in a moment. Nothing was stored or sent.";
/** `bm_questions` for a caller that is not a Worker bound with the tools. */
export const QUESTIONS_NOT_BOUND_MESSAGE =
  "bm_questions is only for a Worker paseo-bm created with its own tools, and you are not one: ask in your bm_report's questions as your instructions say. Nothing was opened.";
/** `bm_tell_worker` for a caller that is not a Manager bound with the tools. */
export const TELL_NOT_BOUND_MESSAGE =
  "bm_tell_worker is only for a Manager paseo-bm created with its own tools, and you are not one: give the Worker the owner's words as your instructions say. Nothing was sent.";
/** `bm_tell_worker`'s note when Paseo replaced the Worker's running turn with the words instead of steering them in (delivery line design §19.5). */
export const TURN_REPLACED_NOTE = "Paseo could not steer your message into the Worker's running turn, so it stopped that turn and started a new one with it; the owner's Inbox shows it.";
/** A bound builder name reached with a caller that is not bound (the endpoint answers unbound callers with the builders). */
export const DELIVERY_NOT_BOUND_MESSAGE = "This tool delivers only for an agent paseo-bm created with its own tools. Nothing was stored or sent.";

export interface DeliveringToolDeps {
  /** The last Paseo handle a hook or RPC brought; null before any did. */
  paseo: () => unknown;
  /** The data folder (the endpoint's: it serves no tools without one). */
  home: () => string;
  log?: (message: string) => void;
  now?: () => Date;
  /** The notice queue deliveries go through; the plugin's shared one by default. */
  queue?: Pick<NoticeQueue, "enqueue">;
  /** The outbox's record ids and masking; tests pin them. */
  outbox?: Pick<OutboxDeps, "newId" | "env">;
  /** Decisions `bm_questions` opened: the event bus's `decision.opened` (delegation, autonomy design §B.5). */
  onOpened?: (opened: readonly Decision[], paseo: unknown) => unknown;
  /** The start of a Manager's running turn (`currentTurnStartOf`, the collector's start mark). */
  turnStartOf?: (agentId: string) => string | null;
  /** The request's sole live Worker; `soleWorkerOfRequest` by default. */
  workerOf?: (input: { workspaceId: string; requestId: string; home: string }, paseo: DashboardPaseo) => Promise<string | null>;
  /** The binder of the endpoint, for a continuation's new Worker (delivery line design §2.4); unbound Workers when absent. */
  binder?: () => AgentBinder;
  /**
   * Stops a Worker's running Reviewers when it reports `stopped` (design §7.9):
   * the Worker no longer cancels them itself, and a stop typed in its chat
   * reaches no Stop-button hook. `stopRunningReviewers` by default.
   */
  stopReviewers?: (paseo: unknown, workerId: string, workspaceId: string) => Promise<unknown>;
  /** How the placement's read-only git runs (delivery line design §4.5); `runGit` by default. */
  git?: GitRunner;
}

export interface DeliveringTools {
  /** `bm_report`, `bm_questions`. */
  worker: ServerTools;
  /** `bm_review`. */
  reviewer: ServerTools;
  /** `bm_answers`, `bm_tell_worker`. */
  manager: ServerTools;
}

/** The input's `field` when it is a string, else null. */
function stringField(input: unknown, field: string): string | null {
  const value = input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>)[field] : undefined;
  return typeof value === "string" ? value : null;
}

/** The refusal of a call whose input names another request (or batch) than the binding's (design §16.6), or null. */
function bindingMismatch(field: "requestId" | "batchId", given: string | null, bound: string | null): string | null {
  if (given === null || bound === null || given === bound) return null;
  const what = field === "requestId" ? "request" : "batch";
  return `${field} ${given} is not yours: paseo-bm created you for ${what} ${bound}. Use ${bound}. Nothing was stored or sent.`;
}

/**
 * The batches of `request` whose newest review call has no verdict delivered
 * yet (design §16.6, `bm_report`; acceptance finding F3): no `review` or
 * `no-verdict` record of that batch, created at or after the call, has
 * settled. A verdict still `pending` has not reached the Worker, so it does
 * not count; a `dropped` one does (its alert is the owner's). A `no-verdict`
 * settles the call: the Worker reports the batch as not reviewed — the one
 * `withheld` for a canceled Reviewer turn too (`no-verdict.ts`). A call older
 * than the outbox keeps settled records (`OUTBOX_SETTLED_MS`) counts as
 * settled, since its verdict can no longer be read; so does a create call
 * that got no Reviewer within `PENDING_TTL_MS` (Paseo failed the creation:
 * no Reviewer will ever answer it). Off-tool Reviewers are not registry calls:
 * the plugin cancels them at once (§16.8), so none of them owes a verdict. A
 * call an adopted batch inherited had its verdict before it was copied, on a
 * request of the chain whose records name it (ADR-045 decision 10), so only a
 * call of this request can be waited for, or one a `BM-ROLLOVER now` carried
 * with its verdict still on its way (`awaited`): that verdict's record names
 * the request that made the call, so it is matched by the batch's Reviewers
 * (ADR-046).
 * Pure.
 */
export function batchesAwaitingVerdict(request: RegisteredRequest | null, records: readonly OutboxRecord[], now: Date): string[] {
  if (request === null) return [];
  const stale = (call: ReviewCall): boolean =>
    isEmptyCreateCall(call) && now.getTime() - timeOrZero(call.at) > PENDING_TTL_MS;
  return request.reviews.batches.flatMap((batch) => {
    const call = newestCallOf(batch, (entry) => !stale(entry) && (entry.adopted !== true || entry.awaited === true));
    if (call === undefined) return [];
    const newest = timeOrZero(call.at);
    if (now.getTime() - newest > OUTBOX_SETTLED_MS) return [];
    const settled = records.some(
      (record) =>
        (record.kind === "review" || record.kind === "no-verdict") &&
        (record.requestId === request.requestId || (call.awaited === true && (record.from === call.reviewerId || batch.reviewerIds.includes(record.from)))) &&
        record.batchId === batch.batchId &&
        timeOrZero(record.createdAt) >= newest &&
        !isOpenRecord(record),
    );
    return settled ? [] : [batch.batchId];
  });
}

/**
 * `bm_tell_worker`'s refusal of new work for a request still at work (delivery
 * line design §19.12): where it goes instead. Pure.
 */
export function newWorkRefusalOf(requestId: string, missionId: string | null): string {
  const where =
    missionId === null
      ? `give it its own Worker with bm_create_worker (after: ["${requestId}"] if it needs this request first)`
      : `give it its own Worker with bm_create_worker: ${slotChoicesOf(requestId)}`;
  return `New work never goes into request ${requestId}, which is still at work: ${where}. Nothing was sent.`;
}

/** The whole minutes a Worker's running turn has lasted (delivery line design §19.4); null when it runs none or Paseo cannot tell. Never throws. */
async function turnMinutesOf(paseo: unknown, workerId: string, now: Date): Promise<number | null> {
  try {
    const handle = paseo as { agents?: { ref(id: string): { refresh(): Promise<{ agent?: unknown } | null> } } };
    const agent = ((await handle.agents?.ref(workerId).refresh())?.agent ?? null) as TurnSnapshot | null;
    if (agent === null) return null;
    const started = turnStartOf(agent);
    return started === null ? null : Math.max(0, Math.floor((now.getTime() - Date.parse(started)) / 60_000));
  } catch {
    return null;
  }
}

export function createDeliveringTools(deps: DeliveringToolDeps): DeliveringTools {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const now = deps.now ?? (() => new Date());
  const paseoOf = (): unknown => {
    const paseo = deps.paseo();
    return paseo === null || paseo === undefined ? null : paseo;
  };

  /**
   * `storeAndDeliver` (§16.7) for a tool: a record that cannot be stored is the
   * refusal. A `noTurn` record (ADR-045 decision 14) is only stored and never
   * reaches `deliverRecord`; `before` runs all the same. `noteIf`, read once
   * `before` ran, settles the stored record as a note instead of delivering it
   * (ADR-053 decision 7: a size finish whose continuation opened); a record
   * that cannot be settled so is delivered.
   */
  const storeThenDeliver = async (
    home: string,
    workspaceId: string,
    init: OutboxInit,
    paseo: unknown,
    before?: (record: OutboxRecord) => void | Promise<void>,
    noteIf?: () => boolean,
  ): Promise<ServerToolAnswer | { record: OutboxRecord; delivery: DeliveryState; turnReplaced?: true }> => {
    try {
      if (init.noTurn === true) {
        const record = createOutbox(home, { now, ...deps.outbox }).add(workspaceId, init);
        try {
          await before?.(record);
        } catch (error) {
          log(`[paseo-bm] after storing the ${init.kind} ${record.id}: ${reasonOf(error)}`);
        }
        return { record, delivery: "no-turn" };
      }
      if (noteIf !== undefined) {
        const outbox = createOutbox(home, { now, ...deps.outbox });
        const record = outbox.add(workspaceId, init);
        try {
          await before?.(record);
        } catch (error) {
          log(`[paseo-bm] after storing the ${init.kind} ${record.id}: ${reasonOf(error)}`);
        }
        if (noteIf()) {
          try {
            return { record: outbox.settleAsNote(workspaceId, record.id)?.record ?? record, delivery: "no-turn" };
          } catch (error) {
            log(`[paseo-bm] could not keep the ${init.kind} ${record.id} as a note; it is delivered: ${reasonOf(error)}`);
          }
        }
        const outcome = await deliverRecord(workspaceId, record, outboxDepsOf(home, { ...deps, now, log }, paseo));
        return { record, delivery: deliveryOf(outcome), ...(outcome === "turn-replaced" ? { turnReplaced: true as const } : {}) };
      }
      const { record, outcome } = await storeAndDeliver(workspaceId, init, outboxDepsOf(home, { ...deps, now, log }, paseo), before);
      // Delivery line design §19.5: Paseo replaced the Worker's running turn with the owner's words instead of steering them in.
      return { record, delivery: deliveryOf(outcome), ...(outcome === "turn-replaced" ? { turnReplaced: true as const } : {}) };
    } catch (error) {
      return refused(`paseo-bm could not store your ${init.kind} (${reasonOf(error)}); nothing was sent. Tell the owner in one line.`);
    }
  };

  /** One run of a bound block tool's builder: its text, or the refusal listing each problem. */
  const build = (tool: AgentTool, input: unknown): { text: string } | ServerToolAnswer => {
    const result = tool.run(input);
    return result.ok ? { text: result.text } : fixThese(tool.name, result.issues);
  };

  /** The newest page of an agent's timeline, its items only; none when it cannot be read. */
  const recentItemsOf = async (paseo: unknown, agentId: string): Promise<unknown[]> => {
    const items: unknown[] = [];
    try {
      await readTimelinePages(paseo as LiveTimelinePaseo, agentId, { pages: 1, limit: 50 }, (entries) => items.push(...entries.map((entry) => entry.item)));
    } catch {
      // None: no note.
    }
    return items;
  };

  /** The newest pages of an agent's live timeline, newest first (`liveChecksOf`); none when it cannot be read. */
  const timelinePagesOf = async (paseo: unknown, agentId: string): Promise<TimelineEntries[]> => {
    const pages: TimelineEntries[] = [];
    try {
      await readTimelinePages(paseo as LiveTimelinePaseo, agentId, { pages: 3, limit: LIVE_PAGE_LIMIT }, (entries) => pages.push(entries));
    } catch {
      // None: the checks read as not detected.
    }
    return pages;
  };

  /** One `pending` `peer-reply` in the answering side's outbox, noted on its link (§7.17.4); a `finished` one answers the link once delivered. */
  const storeReply = (
    link: PeerLink,
    reply: { workspaceId: string; requestId: string; agentId: string; phase: "finished" | "blocked" | "stopped"; body: string; title: string },
    outbox: ReturnType<typeof createOutbox>,
    links: ReturnType<typeof createPeerLinkStore>,
  ): OutboxRecord[] => {
    try {
      const text = peerReplyText({ linkId: link.linkId, ...reply });
      const record = outbox.add(reply.workspaceId, { kind: "peer-reply", requestId: reply.requestId, from: reply.agentId, to: link.from.agentId, text });
      links.appendMessage(link.linkId, { recordId: record.id, workspaceId: reply.workspaceId, side: "answerer", agentId: reply.agentId, kind: "peer-reply", phase: reply.phase, text: reply.body });
      return [record];
    } catch (error) {
      log(`[paseo-bm] could not store the reply of request ${reply.requestId} on link ${link.linkId}: ${reasonOf(error)}`);
      return [];
    }
  };

  // -------------------------------------------------------------------------
  // bm_report (bound Worker).
  // -------------------------------------------------------------------------

  const report = async (input: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const worker = boundAs(caller, "worker");
    if (worker === null) return refused(DELIVERY_NOT_BOUND_MESSAGE);
    if (worker.requestId === null) return refused("paseo-bm does not know your request, so it cannot deliver your report; tell the owner in one line and stop. Nothing was stored or sent.");
    const mismatch = bindingMismatch("requestId", stringField(input, "requestId"), worker.requestId);
    if (mismatch !== null) return refused(mismatch);
    const built = build(BOUND_REPORT_TOOL, input);
    if ("ok" in built) return built;
    const home = deps.home();
    const paseo = paseoOf();
    if (paseo === null) return refused(NO_PASEO_DELIVERY_MESSAGE);
    if (worker.parentId === null) return refused("paseo-bm does not know the Manager that created you, so it cannot deliver your report; tell the owner in one line and stop. Nothing was stored or sent.");
    const managerId = worker.parentId;
    const { phase, tier, waitingOn, waitingOnPeers = [], waitingOnRequests = [], waitingOnBatches = [], waitingFor, wakeOn, forPeer, buildAndTests, filesChanged, blockers, remaining = [], integration, forNextStep, runtimeProof, goal, acceptance = [] } = withoutNulls(input) as {
      phase: string;
      tier: { level: "Small" | "Medium" | "Large" };
      waitingOn?: string[];
      waitingOnPeers?: string[];
      waitingOnRequests?: string[];
      waitingOnBatches?: string[];
      waitingFor?: string;
      wakeOn?: WakeOn;
      forPeer?: string;
      buildAndTests?: string;
      filesChanged?: string[];
      blockers?: string;
      remaining?: string[];
      integration?: { branch: string; commit: string; pushed: boolean; mr?: string; ci?: ReportCiState };
      forNextStep?: { summary: string; contract?: string; remaining?: string };
      runtimeProof?: { kind: "ran" | "could-not-run"; what: string; showed?: string };
      goal?: string;
      acceptance?: string[];
    };
    const requestId = worker.requestId;
    const registered = createRequestRegistry(home, { log }).get(worker.workspaceId, requestId);
    // Delivery line design §2.3: a finished bound request is final; its work goes on as its continuation.
    if (isBoundRequest(registered) && registered.finishedAt !== null) return refused(finishedRequestRefusal(registered));
    // Delivery line design §2.6: `finished` with `remaining` after a rollover notice is a size finish, and opens the
    // continuation; at the hard figure (`now`) the request's questions and links carry over to it.
    const sized = phase === "finished" && remaining.length > 0 && isBoundRequest(registered) ? registered.rolloverAsked : undefined;
    const carry = sized?.level === "now";
    // A review the request has running ends before `finished` (F3); `stopped` and `blocked` are never held for it.
    // ADR-046: a size finish at `BM-ROLLOVER now` is not held either: such a batch goes onto its continuation.
    const inFlightBatches = phase === "finished" ? batchesAwaitingVerdict(registered, createOutbox(home, { now }).list(worker.workspaceId), now()) : [];
    if (inFlightBatches.length > 0 && !carry) {
      return refused(
        [...inFlightBatches.map((batchId) => `a review of batch ${batchId} has no verdict yet: wait for its delivery, then report finished`), "Nothing was stored or sent."].join("\n"),
      );
    }
    // Delivery line design §4.4: a placement's request finishes with the commit of the files it changed.
    const place = phase === "finished" ? placementOfWorkspace(home, worker.workspaceId) : null;
    if (place !== null && (filesChanged ?? []).length > 0 && integration === undefined) {
      return fixThese("bm_report", [`input.integration.commit: commit on ${place.branch} and report its sha`]);
    }
    // ADR-045 decisions 2 and 3: a step with a next step passes on what that step needs; a size finish's continuation still owes it.
    const line = phase === "finished" || phase === "received" ? lineStepOf(home, requestId, worker.workspaceId) : null;
    if (phase === "finished" && line?.hasNext === true && sized === undefined && forNextStep === undefined) return fixThese("bm_report", [`input.forNextStep: step ${line.step.n} of ${line.step.of} has a next step: write what its Worker needs (summary, and contract or remaining when there are any)`]);
    // ADR-045 decision 7: outside a step, a Medium or Large Worker restates the goal once, before the work starts; a Small report and a step's cost no turn.
    if (phase === "received" && tier.level !== "Small" && line === null && (goal === undefined || acceptance.length === 0)) {
      return fixThese("bm_report", ["input.goal: a Medium or Large received outside a step restates the goal and its acceptance (goal and acceptance), so your Main can compare them with what the owner asked"]);
    }
    // ADR-045 decision 6: a Medium or Large finish that changed code says what ran for real, or why it could not; a size finish's continuation still owes it.
    if (phase === "finished" && tier.level !== "Small" && sized === undefined && runtimeProof === undefined && (filesChanged ?? []).some((path) => !DOC_PATH.test(path))) {
      return fixThese("bm_report", ["input.runtimeProof: a Medium or Large finished that changed code says what you ran for real and what it showed, or kind could-not-run and why"]);
    }
    // Delivery line design §19.2 step 1: a lane finishes with the mission branch merged into it.
    const laneIssue = place !== null && laneOf(place) >= 2 ? await laneMergeIssueOf(place, deps.git === undefined ? {} : { git: deps.git }) : null;
    if (laneIssue !== null) return fixThese("bm_report", [`input.phase: ${laneIssue}`]);
    const store = createDecisionStore(home, { log });
    // Only open questions of this request: the owner can still answer them.
    const notOpen = (waitingOn ?? []).filter((id) => {
      const decision = store.get(id, worker.workspaceId);
      return decision === null || decision.requestId !== requestId || !isAnswerable(decision);
    });
    if (notOpen.length > 0) {
      return fixThese(
        "bm_report",
        notOpen.map((id) => `input.waitingOn: ${id} is not an open question of ${requestId}; ask it with bm_questions, or leave it out`),
      );
    }
    // Delivery line design §6.2: a request paseo-bm knows, and a batch of this request whose verdict is still owed.
    const awaited = waitingOnBatches.length === 0 ? [] : batchesAwaitingVerdict(registered, createOutbox(home, { now }).list(worker.workspaceId), now());
    const waitIssues = [
      ...waitingOnRequests.filter((id) => locateRequest(home, id, worker.workspaceId) === null).map((id) => `input.waitingOnRequests: ${id} is not a request paseo-bm knows; name it in waitingFor, or leave it out`),
      ...waitingOnBatches.filter((id) => !awaited.includes(id)).map((id) => `input.waitingOnBatches: batch ${id} has no review awaiting its verdict; leave it out`),
    ];
    if (waitIssues.length > 0) return fixThese("bm_report", waitIssues);
    // The links this request answers (§7.17.3), and the live ones it asked.
    const links = createPeerLinkStore(home, { now });
    const carried = links.linksOfRequest(worker.workspaceId, requestId, "answerer").filter((link) => link.state === "taken" || link.state === "answered");
    const asked = new Set(links.liveLinksFrom(worker.workspaceId, requestId).map((link) => link.linkId));
    const peerIssues = [
      ...(phase === "finished" && !carry && carried.length > 0 && forPeer === undefined
        ? [`input.forPeer: request ${requestId} answers link ${carried.map((link) => link.linkId).join(", ")}: write what that project needs to know`]
        : []),
      ...waitingOnPeers.filter((id) => !asked.has(id)).map((id) => `input.waitingOnPeers: ${id} is not a live link your request asked; leave it out`),
    ];
    if (peerIssues.length > 0) return fixThese("bm_report", peerIssues);
    const listed = carried.length > 0 || waitingOnPeers.length > 0 ? await listedWorkspaces(paseo as DashboardPaseo) : null;
    let text = built.text;
    if (waitingOnPeers.length > 0) {
      const named = build(boundReportTool((id) => titleIn(listed, links.get(id)?.to.workspaceId ?? id)), input);
      if ("ok" in named) return named;
      text = named.text;
    }
    // Delivery line design §4.6: the Main's delivery says what the plugin confirmed of the commit, from read-only git.
    if (place !== null && integration !== undefined) {
      const committed = await committedOf(home, place, integration.commit, deps.git === undefined ? {} : { git: deps.git });
      // ADR-036 (§17.1): CI is off (a constant since ADR-053 decision 8), so verified is a check detected in the Worker's own turns, read live.
      const checks = committed.committed
        ? liveChecksOf(await timelinePagesOf(paseo, worker.agentId), worker.agentId, { buildAndTests: buildAndTests ?? null, filesChanged: filesChanged ?? [], beadsClosed: [] }, place.directory ?? null)
        : null;
      const verified = verifiedOf({ ci: "off", committed: committed.committed, integration, aheadOfOrigin: committed.line?.aheadOfOrigin ?? null, checks });
      text = `${text}\n\n${finishedLineOf(committed, place.branch, verified)}`;
    }
    // Delivery line design §19.2 step 2: the mission branch moves forward to a finished lane; the Main reads the outcome.
    let laneMerged = false;
    if (place !== null && laneOf(place) >= 2) {
      const mission = placementEntryOf(home, worker.workspaceId);
      if (mission !== null) {
        const outcome = await mergeLane(home, mission.missionId, place, { log, now, ...(deps.git === undefined ? {} : { git: deps.git }) });
        laneMerged = outcome.merged;
        text = `${text}\n${laneMergeLineOf(place, outcome)}`;
      }
    }
    // §7.17.8 (g): the Manager reads a stop in the first turn after a Paseo cut as no stop of the owner's.
    if (phase === "stopped" && (await followsPaseoCut(worker.agentId, () => recentItemsOf(paseo, worker.agentId)))) text = `${text}\n\n${CUT_NOTE_LINE}`;
    const outbox = createOutbox(home, { now, ...deps.outbox });
    const replies: OutboxRecord[] = [];
    const settledWaits: SettledWait[] = [];
    const at = now().toISOString();
    // ADR-053 decision 6: a size finish whose chain's last size continuations made no progress opens no further one;
    // this report's delivery tells its Main once (it wakes the Main), and the owner gets a `rollover-stopped` alert.
    const sizedPlace = sized === undefined ? null : locateRequest(home, requestId, worker.workspaceId);
    const emptyRollovers = sizedPlace === null ? 0 : emptySizeRolloversOf(home, sizedPlace, parseReports(built.text, { agentId: worker.agentId, at })[0] ?? null, { log });
    const rolloverStopped = emptyRollovers >= EMPTY_SIZE_ROLLOVERS_MAX;
    if (rolloverStopped) text = `${text}\n\n${rolloverStoppedLineOf(requestId, emptyRollovers)}`;
    // ADR-045 decision 2: every `finished` records whether its chain passes the finish gate; the delivery says so when it does not.
    const gate =
      phase === "finished"
        ? await readFinishGate(
            home,
            { workspaceId: worker.workspaceId, requestId, report: parseReports(text, { agentId: worker.agentId, at })[0] ?? null, place, live: liveRecordOf(await timelinePagesOf(paseo, worker.agentId), worker.agentId), paseo },
            { log, ...(deps.git === undefined ? {} : { git: deps.git }) },
          )
        : null;
    // ADR-045 decision 4: after a pass, under the owner's grant, the local integration branch moves to the chain's newest commit; a refusal is the gate's failure, stored with it.
    const mergeRefusal = gate?.passed === true && gate.commit !== null && place !== null ? await localMergeRefusalOf(home, place, gate.commit, laneMerged, { log, now, ...(deps.git === undefined ? {} : { git: deps.git }) }) : null;
    const finishGate = gate === null ? null : { ...gate, ...(mergeRefusal === null ? {} : { passed: false, reasons: [mergeRefusal] }), at };
    if (finishGate !== null && !finishGate.passed) text = `${text}\n\n${finishGateLineOf(finishGate.reasons)}`;
    // ADR-045 decision 2: a step with a next step costs no Main turn, whatever its gate says: the pass starts that step or tells the one stop.
    if (line?.lastOfLine === true && finishGate?.passed === true && sized === undefined) text = `${text}\n\nline complete: step ${line.step.n} of ${line.step.of}`;
    // ADR-053 decision 7: `received` and `beads-done` start no Main turn, whatever the tier, the line or the owner's switch; the note
    // goes into the Main's running turn, else with its next wake, whatever wakes it. ADR-045 decision 2: a step's `finished` with a
    // next step starts none either while the line is supervised.
    const asNote = phase === "received" || phase === "beads-done" || (line?.hasNext === true && !rolloverStopped && lineSupervisedOf(home));
    // Simplification plan §4 item 2: a size finish whose continuation opens costs no Main turn either — paseo-bm staffs the
    // continuation, and the Main gets a note. Its chain stopped, or a continuation that could not open, wakes the Main.
    const sizedNote = !asNote && sizedPlace !== null && !rolloverStopped;
    let continuationOpened = false;
    const mainTo = asNote || sizedNote ? (mainTargetOf(home, worker.workspaceId, { requestId, to: managerId })?.to ?? managerId) : managerId;
    const noteTo = asNote ? mainTo : null;
    const reportInit: OutboxInit = noteTo !== null ? { kind: "report", requestId, from: worker.agentId, to: noteTo, text, noTurn: true } : { kind: "report", requestId, from: worker.agentId, to: mainTo, text };
    const stored = await storeThenDeliver(
      home,
      worker.workspaceId,
      reportInit,
      paseo,
      async (record) => {
        // ADR-045 decision 2: first, so a pass that sees `finished` sees the final result; a failed write leaves none, which reads as failed.
        if (finishGate !== null) {
          try {
            createRequestRegistry(home, { log }).noteFinishGate(worker.workspaceId, requestId, finishGate);
          } catch (error) {
            log(`[paseo-bm] could not note the finish gate of request ${requestId} in the registry: ${reasonOf(error)}`);
          }
        }
        // ADR-045 decision 3: beside the gate; the next step's brief reads it when that step starts.
        if (phase === "finished" && forNextStep !== undefined) {
          const branch = integration?.branch ?? place?.branch;
          try {
            createRequestRegistry(home, { log }).noteForNextStep(worker.workspaceId, requestId, {
              summary: redactText(forNextStep.summary),
              ...(forNextStep.contract === undefined ? {} : { contract: redactText(forNextStep.contract) }),
              ...(forNextStep.remaining === undefined ? {} : { remaining: redactText(forNextStep.remaining) }),
              ...(branch === undefined ? {} : { branch }),
            });
          } catch (error) {
            log(`[paseo-bm] could not note what request ${requestId} left for the next step: ${reasonOf(error)}`);
          }
        }
        // ADR-045 decision 6: masked, as the report's own line is when it is stored.
        if (phase === "finished" && runtimeProof !== undefined) {
          try {
            createRequestRegistry(home, { log }).noteProof(worker.workspaceId, requestId, { kind: runtimeProof.kind, what: redactText(runtimeProof.what), ...(runtimeProof.showed === undefined ? {} : { showed: redactText(runtimeProof.showed) }), at });
          } catch (error) {
            log(`[paseo-bm] could not note the runtime proof of request ${requestId}: ${reasonOf(error)}`);
          }
        }
        try {
          links.clearWaiting(worker.workspaceId, requestId);
          if (phase === "blocked" && waitingOnPeers.length > 0) links.setWaiting(worker.workspaceId, requestId, waitingOnPeers, at);
        } catch (error) {
          log(`[paseo-bm] could not note the wait of request ${requestId} on its links: ${reasonOf(error)}`);
        }
        if (phase === "finished" && !carry) {
          // A finished request asks no more: an ask nobody took yet is withdrawn; a taken one still gets its reply.
          for (const link of links.liveLinksFrom(worker.workspaceId, requestId).filter((entry) => entry.state === "open")) {
            try {
              links.closeLink(link.linkId, "asker");
            } catch (error) {
              log(`[paseo-bm] could not close link ${link.linkId} of finished request ${requestId}: ${reasonOf(error)}`);
            }
          }
        }
        if ((phase === "finished" && !carry) || phase === "blocked" || phase === "stopped") {
          const blockers = text.split("\n").find((entry) => entry.startsWith("blockers: ")) ?? "";
          const body = phase === "finished" ? forPeer! : [blockers, forPeer ?? ""].filter((entry) => entry !== "").join("\n");
          for (const link of carried) {
            const reply = storeReply(link, { workspaceId: worker.workspaceId, requestId, agentId: worker.agentId, phase, body, title: titleIn(listed, worker.workspaceId) }, outbox, links);
            replies.push(...reply);
            // Delivery line design §6.3: the reply settles the asker's wait on the link.
            if (reply.length > 0) settleLinkWait(home, link, { kind: "message", side: "answerer", text: body }, at, log);
          }
        }
        // A finished request no longer waits on its questions (§A.3); a stopped one expires nothing.
        if (phase === "finished" && !carry) expireQuestionsOf({ store, workspaceId: worker.workspaceId, log }, requestId, at);
        try {
          createRequestRegistry(home, { log }).noteReport(worker.workspaceId, requestId, { tier: tier.level, phase, at });
        } catch (error) {
          log(`[paseo-bm] could not note the report of request ${requestId} in the registry: ${reasonOf(error)}`);
        }
        // Delivery line design §6.2: blocked sets the request's structured wait; any other report clears it.
        try {
          const wait = phase === "blocked" ? waitingForReport(home, { workspaceId: worker.workspaceId, requestId, recordId: record.id, at }, { waitingOn, waitingOnPeers, waitingOnRequests, waitingOnBatches, waitingFor, wakeOn }, DELIVERING_LIMITS.waitingOnRequests) : null;
          createRequestRegistry(home, { log }).setWaiting(worker.workspaceId, requestId, wait);
        } catch (error) {
          log(`[paseo-bm] could not note the wait of request ${requestId} in the registry: ${reasonOf(error)}`);
        }
        // Delivery line design §6.3: an ended request settles the waits on it and on the requests it continues;
        // a size finish's work goes on, so its waits settle when its chain's head ends.
        if ((phase === "finished" && (sized === undefined || rolloverStopped)) || phase === "stopped") settledWaits.push(...settleRequestWaits(home, worker.workspaceId, requestId, phase, reportSummaryOf(phase, { forPeer, buildAndTests, filesChanged, blockers }), at, log));
        // Missions design §2.3: a mission request's roster state follows its reports.
        noteRosterReport(home, requestId, phase, log, text);
        // Delivery line design §4.3: a placement's first finished with a commit asks the owner, once, for push and merge request.
        if (phase === "finished" && integration !== undefined) {
          const entry = placementEntryOf(home, worker.workspaceId);
          if (entry !== null) openIntegrationCardIfNeeded(home, entry.missionId, entry.repo, { now: now(), log, requestId });
        }
        // ADR-045 decision 4: the first `finished` that passes its gate with a commit asks the owner, once, for the local merge.
        if (finishGate?.passed === true && finishGate.commit !== null) {
          const entry = placementEntryOf(home, worker.workspaceId);
          if (entry !== null) openLocalMergeCardIfNeeded(home, entry.missionId, entry.repo, { now: now(), log, requestId });
        }
        if (phase === "finished" || phase === "stopped") {
          try {
            clearDroppedAlert(home, worker.workspaceId, requestId, null, { now });
          } catch (error) {
            log(`[paseo-bm] could not clear the delivery-dropped alert of request ${requestId}: ${reasonOf(error)}`);
          }
          // Design §16.8: an ended request's off-tool Reviewer alerts end with it.
          clearOffToolAlertsOfRequest(home, worker.workspaceId, requestId, { now });
          // Delivery line design §19.5: so does its Worker's replaced-turn alert.
          clearTurnReplacedAlert(home, worker.workspaceId, worker.agentId, { now });
        }
        // Delivery line design §2.6, §2.7: the size continuation opens before the report goes, so its delivery names it.
        const prev = sized === undefined ? null : locateRequest(home, requestId, worker.workspaceId);
        if (sized === undefined || prev === null) return;
        if (rolloverStopped) {
          try {
            createAlertStore(home, { now }).raise({
              workspaceId: prev.workspaceId,
              kind: "rollover-stopped",
              subject: requestId,
              detail: `${emptyRollovers} size continuations in a row made no progress; its Main can split the step or continue it once more`,
            });
          } catch (error) {
            log(`[paseo-bm] could not raise the rollover-stopped alert of request ${requestId}: ${reasonOf(error)}`);
          }
          log(`[paseo-bm] request ${requestId}: ${emptyRollovers} size continuations in a row made no progress; no further one was opened.`);
          return;
        }
        const final = parseReports(text, { agentId: worker.agentId, at })[0];
        const opened = await openContinuation(
          home,
          prev,
          { reason: "size", text: await rolloverTextOf(home, prev, remaining, paseo), figure: sized.figure, managerId: prev.request.managerId ?? managerId, ...(final === undefined ? {} : { report: final }), ...(carry ? { inFlightBatches } : {}) },
          { paseo, ...(deps.binder === undefined ? {} : { binder: deps.binder() }), log, now },
        );
        if ("ok" in opened) log(`[paseo-bm] could not open the size continuation of request ${requestId}: ${opened.text}`);
        else {
          continuationOpened = true;
          if (carry) links.moveRequest(worker.workspaceId, requestId, opened);
        }
      },
      sizedNote ? () => continuationOpened : undefined,
    );
    if ("ok" in stored) return stored;
    // After the report, in order; not awaited: none of these rejects.
    const delivery = outboxDepsOf(home, { ...deps, now, log }, paseo);
    void (async () => {
      for (const reply of replies) await deliverRecord(worker.workspaceId, reply, delivery);
      // Delivery line design §6.4: a wait the ended request met wakes its Worker, the fact first; this Worker's held items go once it waits on nothing unmet.
      await releaseSettledWaits(home, settledWaits, delivery);
      await releaseHeldOf({ workspaceId: worker.workspaceId, requestId, workerId: worker.agentId }, delivery);
    })();
    // ADR-053 decision 7: a Main in a running turn reads the note there. Not awaited: it never rejects, and never starts a turn.
    if (noteTo !== null || stored.delivery === "no-turn") void steerNotesInto(home, noteTo ?? mainTo, paseo, { now, log });
    if (phase === "stopped") {
      // Not awaited: the report is answered at once; a failure costs one log line.
      const stop = deps.stopReviewers ?? ((handle, workerId, workspaceId) => stopRunningReviewers(handle as StopPaseo, workerId, workspaceId));
      void stop(paseo, worker.agentId, worker.workspaceId).catch((error: unknown) => log(`[paseo-bm] could not stop the Reviewers of Worker ${worker.agentId}: ${reasonOf(error)}`));
    }
    return answered({ recordId: stored.record.id, delivery: stored.delivery });
  };

  // -------------------------------------------------------------------------
  // bm_questions (bound Worker).
  // -------------------------------------------------------------------------

  const answerTextOf = (decision: Decision): string | undefined => {
    const answer = decision.answer;
    if (answer === null) return undefined;
    if (answer.optionKey !== null) return `${answer.optionKey} — ${decision.options.find((option) => option.key === answer.optionKey)?.label ?? ""}`.trim();
    return answer.words ?? undefined;
  };

  const questions = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const worker = boundAs(caller, "worker");
    if (worker === null) return refused(QUESTIONS_NOT_BOUND_MESSAGE);
    if (worker.requestId === null) return refused("paseo-bm does not know your request, so it cannot open your questions; tell the owner in one line and stop. Nothing was opened.");
    const input = withoutNulls(raw);
    const shape = schemaIssues(QUESTIONS_FACE.inputSchema, input);
    if (shape.length > 0) return fixThese(QUESTIONS_TOOL, shape);
    const typed = input as QuestionsInput;
    const broken = questionsRules(typed);
    if (broken.length > 0) return fixThese(QUESTIONS_TOOL, broken);
    const home = deps.home();
    const requestId = worker.requestId;
    const store = createDecisionStore(home, { log });
    // A question it asks again must be one of this request's.
    const known = new Set(store.list({ workspaceId: worker.workspaceId, requestId }).map((decision) => decision.id));
    const unknown = typed.questions.flatMap((question, index) =>
      question.supersedes !== undefined && !known.has(questionDecisionId(requestId, question.supersedes))
        ? [`input.questions[${index}].supersedes: ${question.supersedes} is not a question of ${requestId}`]
        : [],
    );
    if (unknown.length > 0) return fixThese(QUESTIONS_TOOL, unknown);

    // Numbered after the request's highest Qn, and opened at once: nothing reads the store in between.
    const first = highestQuestionOf(store, worker.workspaceId, requestId) + 1;
    const openable: OpenableQuestion[] = typed.questions.map((question, index) => ({
      id: `Q${first + index}`,
      text: question.text,
      subject: question.subject,
      class: question.class,
      ...(question.supersedes === undefined ? {} : { supersedes: question.supersedes }),
      ...(question.ownerOnly === true ? { ownerOnly: true } : {}),
      options: question.options.map((option) => ({
        key: option.key,
        text: option.text,
        recommended: option.recommended === true,
        effects: option.effects,
      })),
    }));
    const at = now().toISOString();
    const context: OpenContext = { home, store, workspaceId: worker.workspaceId, now: at, log, outcome: { opened: [], superseded: [], answered: [], reversed: [] } };
    openQuestions(context, { requestId, questions: openable, askedBy: worker.agentId, askedAt: at });

    // A question a precedent answered at once comes back answered: the Worker has the answer, so the plugin sends nothing.
    for (const decision of context.outcome.answered) {
      try {
        store.transition(
          decision.id,
          (current) => ({ ok: true, decision: { ...current, delivery: { to: worker.agentId, kind: answersKindOf(requestId), at, outcome: "sent" } } }),
          worker.workspaceId,
        );
      } catch (error) {
        log(`[paseo-bm] could not record that ${decision.id} reached its Worker in bm_questions' answer: ${reasonOf(error)}`);
      }
    }
    if (context.outcome.opened.length > 0 && deps.onOpened !== undefined) {
      try {
        await deps.onOpened(context.outcome.opened, paseoOf());
      } catch (error) {
        log(`[paseo-bm] the questions ${context.outcome.opened.map((decision) => decision.id).join(", ")} opened, but their events failed: ${reasonOf(error)}`);
      }
    }
    const results = openable.map((question) => {
      const decisionId = questionDecisionId(requestId, question.id);
      return { qn: question.id, decisionId, decision: store.get(decisionId, worker.workspaceId) };
    });
    const missing = results.filter((entry) => entry.decision === null).map((entry) => entry.qn);
    if (missing.length > 0) {
      return refused(`paseo-bm could not open ${missing.join(", ")}; see its log. Tell the owner in one line.`);
    }
    return answered(
      results.map(({ qn, decisionId, decision }) => {
        const state = decision!.status === "answered" ? "answered" : "open";
        const answer = state === "answered" ? answerTextOf(decision!) : undefined;
        return { qn, decisionId, state, ...(answer === undefined ? {} : { answer }) };
      }),
    );
  };

  // -------------------------------------------------------------------------
  // bm_review (bound Reviewer).
  // -------------------------------------------------------------------------

  const review = async (input: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const reviewer = boundAs(caller, "reviewer");
    if (reviewer === null) return refused(DELIVERY_NOT_BOUND_MESSAGE);
    if (reviewer.requestId === null || reviewer.batchId === null) {
      return refused("paseo-bm does not know your request or batch, so it cannot deliver your review; make the BM-REVIEW block your final answer. Nothing was stored or sent.");
    }
    const mismatch =
      bindingMismatch("requestId", stringField(input, "requestId"), reviewer.requestId) ?? bindingMismatch("batchId", stringField(input, "batchId"), reviewer.batchId);
    if (mismatch !== null) return refused(mismatch);
    const built = build(BOUND_REVIEW_TOOL, input);
    if ("ok" in built) return built;
    const home = deps.home();
    const paseo = paseoOf();
    if (paseo === null) return refused(NO_PASEO_DELIVERY_MESSAGE);
    if (reviewer.parentId === null) return refused("paseo-bm does not know the Worker that created you, so it cannot deliver your review; make the BM-REVIEW block your final answer. Nothing was stored or sent.");
    // Delivery line design §6.4: the request's current Worker, when a handoff replaced the one that opened the batch.
    const to = await verdictTargetOf({ workspaceId: reviewer.workspaceId, requestId: reviewer.requestId, home }, reviewer.parentId, paseo);
    // Delivery line design §5.2: the batch's result is recorded with the record, before the Worker is woken.
    const stored = await storeThenDeliver(
      home,
      reviewer.workspaceId,
      { kind: "review", requestId: reviewer.requestId, batchId: reviewer.batchId, from: reviewer.agentId, to, text: built.text },
      paseo,
      (record) => noteReviewResult(home, reviewer.workspaceId, record, log),
    );
    if ("ok" in stored) return stored;
    return answered({ recordId: stored.record.id, delivery: stored.delivery });
  };

  // -------------------------------------------------------------------------
  // The bound Manager's requests (design §16.6).
  // -------------------------------------------------------------------------

  /**
   * The request when its registry record names `managerId` as its Manager;
   * otherwise the refusal. A request of a mission is read in its repo's
   * registry (`requestIndexOf`, missions design §6), so its `workspaceId` may
   * differ from the caller's.
   */
  const managersRequest = (home: string, workspaceId: string, requestId: string, managerId: string, nothing: string): RegisteredRequest | ServerToolAnswer => {
    const place = requestIndexOf(home, requestId);
    const request = createRequestRegistry(home, { log }).get(place?.workspaceId ?? workspaceId, requestId);
    if (request === null) return refused(`paseo-bm knows no request ${requestId} in this workspace; use the requestId bm_create_worker gave you. ${nothing}`);
    // Missions design §3.4: the mission's current Main owns every request of its roster.
    const isMain = place !== null && createMissionStore(home).get(place.missionId)?.mainId === managerId;
    if (request.managerId !== managerId && !isMain) return refused(`request ${requestId} is not one of yours: another Manager created its Worker. ${nothing}`);
    return request;
  };

  // -------------------------------------------------------------------------
  // bm_answers (bound Manager).
  // -------------------------------------------------------------------------

  const answers = async (input: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const manager = boundAs(caller, "manager");
    if (manager === null) return refused(DELIVERY_NOT_BOUND_MESSAGE);
    const built = build(BOUND_ANSWERS_TOOL, input);
    if ("ok" in built) return built;
    const home = deps.home();
    const { requestId, answers: given } = withoutNulls(input) as { requestId: string; answers: Array<{ id: string; option?: string; optionText?: string; other?: string }> };
    const nothing = "Nothing was recorded.";
    const request = managersRequest(home, manager.workspaceId, requestId, manager.agentId, nothing);
    if ("ok" in request) return request;
    const store = createDecisionStore(home, { log });
    const issues = given.flatMap((answer, index) => {
      // The request's repo holds its decisions: a Main's Worker lives there (missions design §6).
      const decision = store.get(questionDecisionId(requestId, answer.id), request.workspaceId);
      if (decision === null || !isAnswerable(decision)) return [`input.answers[${index}]: ${answer.id} is not an open question of ${requestId}; read them with bm_decisions`];
      // Missions design §5: an owner-only fact is answered on its card or in the Worker's chat, never relayed.
      if (decision.ownerOnly === true) return [`input.answers[${index}]: ${ownerOnlyRefusalText(decision.id)}; tell the owner so`];
      if (answer.option !== undefined && !decision.options.some((option) => option.key === answer.option)) {
        return [`input.answers[${index}].option: ${answer.id} has no option ${answer.option}`];
      }
      return [];
    });
    if (issues.length > 0) return fixThese("bm_answers", issues);
    const turnStartedAt = (deps.turnStartOf ?? (() => null))(manager.agentId);
    if (turnStartedAt === null) {
      return refused("paseo-bm cannot tie these answers to your current turn (it may have reloaded during it); tell the owner to answer on the question's card. Nothing was recorded.");
    }
    proposeAnswers(manager.agentId, turnStartedAt, {
      workspaceId: request.workspaceId,
      requestId,
      answers: given.map((answer) => ({ id: answer.id, text: answer.other !== undefined ? `other — ${answer.other}` : `${answer.option} — ${answer.optionText ?? ""}` })),
    });
    return answered({ proposed: given.map((answer) => answer.id) });
  };

  // -------------------------------------------------------------------------
  // bm_tell_worker (bound Manager).
  // -------------------------------------------------------------------------

  const tell = async (raw: unknown, caller: ToolCaller | null): Promise<ServerToolAnswer> => {
    const manager = boundAs(caller, "manager");
    if (manager === null) return refused(TELL_NOT_BOUND_MESSAGE);
    const input = withoutNulls(raw);
    const shape = schemaIssues(TELL_WORKER_FACE.inputSchema, input);
    if (shape.length > 0) return fixThese(TELL_WORKER_TOOL, shape);
    const { requestId: given, text: words, source, peerLink, now: atOnce = false, refs, about } = input as {
      requestId: string;
      text: string;
      source?: string;
      peerLink?: string;
      now?: boolean;
      refs?: MessageRefs;
      about?: "current" | "new";
    };
    const home = deps.home();
    const nothing = "Nothing was sent.";
    const asked = managersRequest(home, manager.workspaceId, given, manager.agentId, nothing);
    if ("ok" in asked) return asked;
    // Delivery line design §9.1: every id it names exists; they go on a `refs:` line after the words.
    const unknown = refsRefusals(home, refs, [asked.missionId ?? requestIndexOf(home, given)?.missionId, manager.missionId]);
    if (unknown.length > 0) return refused([...unknown, nothing].join("\n"));
    const refsLine = actHeaderOf(null, refs);
    const text = refsLine === null ? words : `${words.replace(/\r\n/g, "\n").trim()}\n${refsLine}`;
    // Delivery line design §2.7: a continued request's work goes on at the head of its chain.
    const head = chainHeadOf(home, given, asked.workspaceId) ?? { workspaceId: asked.workspaceId, request: asked };
    const requestId = head.request.requestId;
    // The request's repo: a Main's Worker lives there, not in the Main's home (missions design §4).
    const workspaceId = head.workspaceId;
    const paseo = paseoOf();
    if (paseo === null) return refused(NO_PASEO_DELIVERY_MESSAGE);
    // Delivery line design §2.4: a finished (or stopped) bound request is final; more work opens its continuation.
    const ended = endedPhaseOf(home, head.request);
    if (ended !== null) {
      const opened = await openContinuation(
        home,
        head,
        { reason: "follow-up", text, figure: `a follow-up after ${ended}`, managerId: manager.agentId, ...(source === undefined ? {} : { source }), ...(peerLink === undefined ? {} : { peerLink }) },
        { paseo, ...(deps.binder === undefined ? {} : { binder: deps.binder() }), log, now },
      );
      if ("ok" in opened) return opened;
      return answered({ requestId: opened.requestId, continuationOf: requestId, workerId: opened.workerId, delivery: "sent", opened: "follow-up", ...(opened.peerLinkNotTaken === undefined ? {} : { peerLinkNotTaken: opened.peerLinkNotTaken }) });
    }
    // Delivery line design §19.12 (owner, 2026-10-25): a request still at work takes only words about its own work;
    // new work gets its own Worker, so the running one is never pulled off what it is doing.
    if (about === undefined) {
      return fixThese(TELL_WORKER_TOOL, [
        `input.about: request ${requestId} is still at work: "current" when these words correct, stop or answer its own work; "new" for any other work, which gets its own Worker`,
      ]);
    }
    if (about === "new") return refused(newWorkRefusalOf(requestId, asked.missionId ?? manager.missionId ?? null));
    const moved = requestId === given ? {} : { requestId };
    let workerId: string | null;
    try {
      workerId = await (deps.workerOf ?? soleWorkerOfRequest)({ workspaceId, requestId, home }, paseo as DashboardPaseo);
    } catch (error) {
      return refused(`paseo-bm could not read the Workers of ${requestId} (${reasonOf(error)}); try again in a moment. ${nothing}`);
    }
    if (workerId === null) return refused(`request ${requestId} has no single live Worker to tell; tell the owner in one line. ${nothing}`);
    // §7.17.3: the request takes an open link of this workspace when its Worker is bound; links run only inside a
    // mission (ADR-053 decision 5), so the link is an ask-main of the request's own mission.
    let peer: string[] = [];
    if (peerLink !== undefined) {
      const link = openLinkOf(home, peerLink, workspaceId, requestIndexOf(home, requestId)?.missionId ?? asked.missionId ?? null);
      if (typeof link === "string") return refused(`${link} ${nothing}`);
      if (liveBindingOf(createBindingStore(home, { log }).list(), workerId, "worker") === null) return refused(`${unboundPeerReason(peerLink)} ${nothing}`);
      peer = peerBriefOf(link, titleIn(await listedWorkspaces(paseo as DashboardPaseo), link.from.workspaceId));
    }
    const message = [
      `Continue ${requestId}.`,
      text.replace(/\r\n/g, "\n").trim(),
      ...(source === undefined ? [] : [`source: ${source.replace(/\s*\r?\n\s*/g, " ").trim()}`]),
      ...peer,
    ].join("\n");
    const to = workerId;
    const take = (): void => {
      const taken = createPeerLinkStore(home, { now }).takeLink(peerLink!, { workspaceId, requestId, workerId: to, managerId: manager.agentId });
      if (!taken.ok) log(`[paseo-bm] request ${requestId} could not take link ${peerLink}: ${taken.reasons.join("; ")}`);
    };
    const stored = await storeThenDeliver(
      home,
      workspaceId,
      { kind: "message", requestId, from: manager.agentId, to: workerId, text: message, ...(atOnce ? { atOnce: true } : {}) },
      paseo,
      peerLink === undefined ? undefined : take,
    );
    if ("ok" in stored) return stored;
    // Mission runtime design §2.3: a follow-up reopens the request in its mission, and is its history.
    noteFollowUp(home, requestId, text, now().toISOString(), log);
    if (stored.delivery === "held") {
      // Delivery line design §6.4: what the Worker waits on, by id.
      const wait = gatedWaitOf(home, workerId, { workspaceId, requestId });
      return answered({ ...moved, workerId, delivery: stored.delivery, ...(wait === null ? {} : { note: heldTellText(wait.waiting) }) });
    }
    // Delivery line design §19.4: a queued tell says how long the Worker's turn has run, so the Main can choose a lane instead.
    const turnMinutes = stored.delivery === "queued" ? await turnMinutesOf(paseo, workerId, now()) : null;
    return answered({
      ...moved,
      workerId,
      delivery: stored.delivery,
      ...(turnMinutes === null ? {} : { turnMinutes }),
      ...(stored.turnReplaced === true ? { turnReplaced: true, note: TURN_REPLACED_NOTE } : {}),
    });
  };

  // -------------------------------------------------------------------------

  const nothingDone = "Nothing was stored or sent";
  return {
    worker: actingTools([BOUND_REPORT_TOOL, QUESTIONS_FACE], { bm_report: report, [QUESTIONS_TOOL]: questions }, nothingDone),
    reviewer: actingTools([BOUND_REVIEW_TOOL], { bm_review: review }, nothingDone),
    manager: actingTools([TELL_WORKER_FACE, BOUND_ANSWERS_TOOL], { [TELL_WORKER_TOOL]: tell, bm_answers: answers }, nothingDone),
  };
}
