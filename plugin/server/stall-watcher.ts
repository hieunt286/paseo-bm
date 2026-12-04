/**
 * The stall pass (Orchestrator design §6, REQ-073; autonomy design §A.8;
 * ADR-053 decision 2): once a minute it looks for paseo-bm requests that
 * stopped moving and handles each in **three steps run by code**, with no
 * agent turn of its own. It never messages the owner.
 *
 * - **Step 1, the Worker.** When the stall begins, a request whose newest
 *   Worker is idle (or resting) and sent no report that ends a turn's duty
 *   (`blocked`, `finished`, `stopped`) since its last turn started gets one
 *   `BM-SIGNAL stalled` prompt through the notice queue
 *   (`stallPromptNoticeOf`): report the phase it is in, or `blocked` naming
 *   what it waits on. A Worker is prompted once, until it sends such a
 *   report or resumes on another input — a later turn the prompt did not
 *   start (`resumedSinceOf`) — (`lastPrompt`, `stall-store.ts`): the prompt's
 *   own turn never brings a second prompt. No Worker to reach, or a report already sent: the step is
 *   passed over and step 2 is due at once. A Worker someone stopped on
 *   purpose (its newest turn ended `canceled`: the owner's stop, or its Main's
 *   `cancel_agent`) is neither prompted nor reported to its Main: both steps
 *   are withheld, their waits run, and the owner's alert comes only if the
 *   request is still stalled after them (45 minutes).
 * - **Step 2, the Main.** `STALL_MAIN_AFTER_MS` after the prompt, a request
 *   still stalled tells its mission's Main once (`stallMainNoticeOf`, on the
 *   Main's channel): the request, the Worker, how long, and what it waits on
 *   when known (its structured wait, links past their ceiling). A request of
 *   no mission, or a notice that could not be delivered, skips to step 3.
 * - **A question its mission's Main decides** (`deciderOf`, ADR-053 decision
 *   3) is no wait on the owner: left unanswered by an idle request, it is a
 *   stall of its own — no prompt; its Main is told once
 *   `STALL_MAIN_AFTER_MS` after it was asked (`stallMainQuestionNoticeOf`),
 *   then the owner's alert; it ends once no such question is open.
 * - **Step 3, the owner.** `STALL_OWNER_AFTER_MS` after the Main's notice, a
 *   request still stalled raises its `request-stalled` **Inbox alert**
 *   (`alert-store.ts`), naming the steps taken. It clears when the request
 *   moves again — progress, a wait the Inbox or another agent holds, its end
 *   (its report, or its mission roster's `finished` or `stopped`) — never by
 *   age alone: a request with an open stall or alert is looked at
 *   past the 24-hour window, until it moves or its trace is gone.
 * - **The timings** come from the field (simplification plan §2.3): a Worker
 *   that resumed by itself did so at a median 2 minutes, a Main that stepped
 *   in at a median 7; 15 and 30 minutes leave each several times that, and
 *   the owner hears of a stall within the hour instead of after 24 hours.
 * - **Every step once per stall, and restart-safe.** The stall, its steps and
 *   their times live in `stall-store.ts`; each step is written before its
 *   notice goes, so a restart or a failed write never repeats one. A Worker
 *   that only runs leaves the stall as it is (the steps wait while it runs).
 * - **A Worker waiting on a Paseo permission** — any but Claude's question
 *   box (`AskUserQuestion`), which the plugin denies at once — raises its
 *   `permission-waiting` alert at once — at `permissionRequested` (the
 *   `agent.permission_requested` hook) or at the next pass, read from the
 *   agent list — and it clears when the permission is answered
 *   (`permissionResolved`, the pass, or the Worker's turn end). Such a
 *   request waits on the owner: no step is taken for it.
 * - **Not stalled while it is being woken, or waits on the owner.** A
 *   request whose structured wait this pass, or the pass before, settled is
 *   being woken by the release: it stalls nothing yet. `review-over-budget`
 *   holds only for a request that waits on nobody — not while the owner's
 *   review-cap card, or any card of the owner's, is open.
 *
 * - **Always on.** The Watch for stalled work switch is gone (§A.8): the pass
 *   costs no token (no timeline read, no model call), and a stalled request
 *   is data the Inbox shows. `start()` at plugin load, `stop()` at unload; the
 *   timer is `unref`ed. A pass that is under way when the timer stops writes
 *   and publishes nothing more.
 * - **One pass at a time**, every 60 seconds: `agents.list` once; the trace
 *   store of every workspace that saw a turn in the last 24 hours, rebuilt
 *   with `workspaceTracesOf`; **every** request with activity in those 24
 *   hours — a Manager often runs several at once.
 * - **Why a request stalls** (`stallReasonsOf`, pure), never while a Worker or
 *   a Reviewer of the request is `running` (the Manager is left out: it is
 *   shared by every request of its workspace): `idle-unfinished` — the last
 *   report is not `finished`, the request waits on no decision of the owner,
 *   and nothing happened for 5 minutes; `review-over-budget` —
 *   `review.over-budget` is raised, against the request's review cap
 *   (`reviewCapOf`, delivery line design §5.3), and the last report is not `finished`.
 *   **Waiting on the owner is read from the decision store, never from what an
 *   agent says** (ADR-024): a request with an unsettled decision (`q:`, `o:`,
 *   `h:`, `f:`) is not stalled — it waits in the Inbox; a `blocked` report
 *   whose questions are all answered, or a question asked only in chat words,
 *   waits on nobody the Inbox shows, so it stalls like any other idle request.
 *   When the store cannot be read, a `blocked` report counts as waiting, as
 *   before. A request the Manager answered itself (no Worker, no report)
 *   never stalls.
 * - **Waiting on another project** (design §7.17.5): the link store is read
 *   once per pass; a `blocked` request whose live links it asked carry
 *   `waitingSince` from that report (`waitedLinksOf`) waits, as on the owner,
 *   until each waited link passes its ceiling (`peerCeilingOf`: taken but no
 *   live agent of the answering request, or `PEER_SILENT_MS` without a word
 *   from the answering side). One `peer-unanswered` alert per asking request
 *   names its links past the ceiling and those `open` for
 *   `PEER_UNANSWERED_MS` without a word from the answering side
 *   (`unansweredOf`); it clears when none is left (taken, answered, closed or
 *   answered on), and an asking request whose newest report is `finished` or
 *   `stopped` has none (it waits on nobody). No event: the Inbox shows it.
 * - **Waits by structure** (delivery line design §6.5): a request whose
 *   structured wait (`waiting`, design §6.2) has every unsettled item live —
 *   an open question, a running Reviewer or a call younger than the pending
 *   window, an active request with a live Worker, a link under its ceiling —
 *   waits (`structuralWaitOf`): no `idle-unfinished`, no event, no re-wake.
 *   Before it looks at any request, each pass settles the **dead** items as
 *   facts — a Reviewer gone with no verdict, an awaited request stopped,
 *   finished or with no live Worker left, a link answered, closed or past its
 *   ceiling (`settleDeadWaitItems`, `waits.ts`) — and hands the waits it
 *   changed to `onWaitsSettled`, the release that wakes the Worker once
 *   (design §6.4). An item settles once, so it wakes once.
 * - **Once per stall.** A stall ends, and its alert clears, on progress
 *   (`progressSinceOf`, delivery line design §8.4: a report, a review result,
 *   a bead closed), once the request waits on the owner, a permission or
 *   another project, once it is finished, stopped or continued, or when its
 *   trace is deleted — never because one of its agents ran, nor by age; a
 *   new stall starts its steps afresh. An open alert an older build raised
 *   is taken as step 3 done: nobody is prompted for it.
 * - **The permission alert** (ADR-053 decision 2): a Worker waiting on a
 *   Paseo permission raises `permission-waiting` at once; `workerTurnEnded`
 *   clears it when the collector records the end of the Worker's turn.
 *
 * The plugin server has no Paseo handle of its own: `usePaseo` keeps the last
 * one a hook or an RPC call brought (index.server.ts). A pass
 * before any handle arrived does nothing.
 *
 * Nothing here throws into the plugin: a failure is one log line and the next
 * pass tries again.
 */
import { isReachable } from "./agent-presence";
import { join } from "node:path";
import { readCoordinationSettings } from "./coordination-rpc";
import { TRACES_DIR_NAME, resolveDataHome, type DataHomeDeps } from "./data-home";
import type { DashboardPaseo } from "./paseo-directory";
import { createAlertStore, type AlertStore } from "./alert-store";
import { createDecisionStore } from "./decision-store";
import { isAnswerable } from "../shared/decisions";
import { deciderOf, type AuthorityFacts } from "../shared/authority";
import { authorityFactsOf } from "./authority-facts";
import { agentsOf, type AgentWalkPaseo, type AgentsSnapshot } from "./agent-walk";
import { lastActivityOf, recentWorkspacesOf, requestKeyOf, ruleInputOf, waitedLinksOf, workspaceTracesOf } from "./request-trace";
import { createPeerLinkStore, isLiveLink, type PeerLink } from "./peer-links";
import { repoKeysIn } from "./placements";
import { ruleReviewGrantOf } from "./review-tools";
import type { TraceStoreLocation } from "./trace-store";
import type { AgentFacts, ReconstructedTrace } from "./traces";
import { flagsOf, type Flag } from "../shared/review-cap";
import { roleOfProvider } from "./agent-role";
import { isPluginHome } from "./plugin-homes";
import { errorText } from "./rpc-kit";
import { settleDeadWaitItems, waitFactsOf, type DeadWaitFacts, type SettledWait } from "./waits";
import { structuralWaitOf, type WaitQuestionFact } from "../shared/structural-wait";
import { createRequestRegistry, type RegisteredRequest } from "./request-registry";
import { PENDING_TTL_MS } from "./agent-bindings";
import { enqueueNotice, type ChannelQueue } from "./main-channel";
import { noticeQueue, type NoticeOutcome, type NoticePaseo } from "./notice-queue";
import { timeOrZero } from "../shared/time";
import { alertKeyOf, type Alert } from "../shared/alerts";
import { andChainOf, brActions, shellSucceeded } from "../shared/shell";
import { SIGNAL_NOTICE_MARKER, updatesItemsOf } from "../shared/notices";
import { redactText } from "./collector";
import { createMissionRoster, missionManagerOf, requestIndexOf } from "./mission-roster";
import { createMissionStore } from "./mission-store";
import { createStallStore, whyOf, type StallRecord, type StallState, type StallStep } from "./stall-store";
import { ASK_USER_QUESTION } from "./question-box";

/** How often a pass runs (design §6). */
export const STALL_PASS_MS = 60_000;
/** `idle-unfinished`: nothing happened for this long (design §6). */
export const IDLE_UNFINISHED_MS = 5 * 60_000;
/**
 * Step 2 (ADR-053 decision 2): a request still stalled this long after its
 * Worker was prompted tells its Main. Field: a Worker that resumed by itself
 * did so at a median 2 minutes (simplification plan §2.3).
 */
export const STALL_MAIN_AFTER_MS = 15 * 60_000;
/**
 * Step 3: a request still stalled this long after its Main was told raises the
 * owner's alert. Field: a Main that stepped in did so at a median 7 minutes.
 */
export const STALL_OWNER_AFTER_MS = 30 * 60_000;
/** The reports that end a Worker's duty for its turn: after one, the Worker is not prompted. */
export const TURN_CLOSING_PHASES: readonly string[] = ["blocked", "finished", "stopped"];
/** Only workspaces and requests with activity in this window are looked at (design §6). */
export const STALL_WINDOW_MS = 24 * 3_600_000;
/** A waited link with no word from the answering side for this long stops counting as a wait (design §7.17.5). */
export const PEER_SILENT_MS = 2 * 3_600_000;
/** An `open` link with no word from the answering side for this long raises `peer-unanswered` (design §7.17.5). */
export const PEER_UNANSWERED_MS = 10 * 60_000;

// ---------------------------------------------------------------------------
// Why a request stalls (pure).
// ---------------------------------------------------------------------------

/** Why a request stalled (design §A.8): nobody ran for 5 minutes, or the review went over its budget. */
export const STALL_REASONS = ["idle-unfinished", "review-over-budget"] as const;
export type StallReason = (typeof STALL_REASONS)[number];

/** A reason that holds now, and since when. */
export interface HeldStall {
  reason: StallReason;
  since: string;
}

/**
 * The reasons one request is stalled at `now` (autonomy design §A.8), in the
 * order of `STALL_REASONS`. `agents` gives the live status of its Workers and
 * Reviewers — the Manager's is not looked at, since it serves every request of
 * its workspace; `flags` are the rules' flags for the request. `waitsOnOwner`
 * is whether the request has an unsettled decision in the decision store;
 * `null` when the store could not be read, and then a `blocked` report counts
 * as waiting on the owner (ADR-024). `waitsOnPeer`: the request waits on a
 * link within its ceiling (design §7.17.5). `waitsByStructure`: its
 * structured wait holds on live items (`structuralWaitOf`, delivery line
 * design §6.5). Pure.
 */
export function stallReasonsOf(
  trace: ReconstructedTrace,
  agents: ReadonlyMap<string, AgentFacts>,
  flags: readonly Flag[],
  now: Date,
  waitsOnOwner: boolean | null = null,
  waitsOnPeer = false,
  waitsByStructure = false,
): HeldStall[] {
  if ([...trace.workerIds, ...trace.reviewerIds].some((id) => agents.get(id)?.status === "running")) return [];
  // No Worker and no report: the Manager answered itself; nothing was handed over to stall.
  if (trace.workerIds.length === 0 && trace.reports.length === 0) return [];

  const phase = trace.reports.at(-1)?.phase ?? null;
  const lastActivityAt = lastActivityOf(trace);
  const held: HeldStall[] = [];
  const waiting = (waitsOnOwner ?? phase === "blocked") || waitsOnPeer || waitsByStructure;
  if (phase !== "finished" && !waiting && now.getTime() - timeOrZero(lastActivityAt) >= IDLE_UNFINISHED_MS) {
    held.push({ reason: "idle-unfinished", since: lastActivityAt });
  }
  // A request waiting — on the owner's review-cap card above all — is not stalled by its review count.
  if (phase !== "finished" && !waiting && flags.some((flag) => flag.state === "raised" && flag.rule === "review.over-budget")) {
    held.push({ reason: "review-over-budget", since: lastActivityAt });
  }
  return held;
}

/**
 * Whether the request made progress after `since` (delivery line design §8.4):
 * a report, a review result, or a bead closed (a successful `br close`, or a
 * report naming closed beads). A turn that only ran is none. Pure.
 */
export function progressSinceOf(trace: Pick<ReconstructedTrace, "records" | "reports" | "reviews">, since: string): boolean {
  const after = (at: string | null): boolean => timeOrZero(at) > timeOrZero(since);
  if (trace.reports.some((report) => after(report.at))) return true;
  if (trace.reviews.some((review) => review.verdict !== null && after(review.at))) return true;
  return trace.records.some(
    (record) =>
      after(record.endedAt) &&
      record.evidence.some(
        (evidence) =>
          evidence.kind === "shell" &&
          shellSucceeded(evidence.status ?? null, evidence.exitCode ?? null) &&
          andChainOf(evidence.detail) !== null &&
          brActions(evidence.detail).some((action) => action.verb === "close" && action.ids.length > 0),
      ),
  );
}

/**
 * Why a waited link no longer counts as a wait at `now` (design §7.17.5), or
 * null while it does: it is `taken` but `answering` finds no live agent of
 * the answering request, or nothing came from the answering side for
 * `PEER_SILENT_MS` since the wait began or its last word. Pure.
 */
export function peerCeilingOf(link: PeerLink, now: Date, answering: (link: PeerLink) => boolean): string | null {
  if (link.state === "taken" && !answering(link)) {
    return `${link.linkId}: taken by request ${link.to.requestId ?? "?"} of project ${link.to.workspaceId}, which has no live agent`;
  }
  const heard = Math.max(timeOrZero(link.waitingSince), ...link.messages.filter((entry) => entry.side === "answerer").map((entry) => timeOrZero(entry.at)));
  return now.getTime() - heard >= PEER_SILENT_MS ? `${link.linkId}: no word from project ${link.to.workspaceId} for 2 hours` : null;
}

/** Why a live link raises `peer-unanswered` on its own (design §7.17.5): `open` for `PEER_UNANSWERED_MS` with no word from the answering side; else null. Pure. */
export function unansweredOf(link: PeerLink, now: Date): string | null {
  if (link.state !== "open" || now.getTime() - timeOrZero(link.createdAt) < PEER_UNANSWERED_MS) return null;
  if (link.messages.some((entry) => entry.side === "answerer")) return null;
  return `${link.linkId}: project ${link.to.workspaceId} has not taken it for 10 minutes`;
}

/** The unsettled decisions of a workspace's requests, by who decides them. */
export interface UnsettledDecisions {
  /** Requests with an unsettled decision the owner decides: they wait on the owner. */
  owner: Set<string>;
  /** Per request, its unsettled questions its mission's Main decides (ADR-053 decision 3), oldest first. */
  main: Map<string, Array<{ id: string; askedAt: string }>>;
}

/**
 * The requests of a workspace that wait on a decision (ADR-053 decision 2):
 * those with an unsettled decision the owner decides, and the questions their
 * Main decides — which escalate like a stall when the Main leaves them
 * (`deciderOf`). Null when the decision store cannot be read.
 */
function unsettledRequestsOf(home: string, workspaceId: string, facts: AuthorityFacts, log: (message: string) => void): UnsettledDecisions | null {
  try {
    const waiting: UnsettledDecisions = { owner: new Set<string>(), main: new Map() };
    for (const decision of createDecisionStore(home).list({ workspaceId })) {
      if (decision.requestId === null || !isAnswerable(decision)) continue;
      let decider: string;
      try {
        decider = deciderOf(decision, facts).decider;
      } catch {
        decider = "owner";
      }
      if (decider !== "main") {
        waiting.owner.add(decision.requestId);
        continue;
      }
      const questions = waiting.main.get(decision.requestId) ?? [];
      questions.push({ id: decision.id, askedAt: decision.askedAt });
      waiting.main.set(decision.requestId, questions.sort((a, b) => timeOrZero(a.askedAt) - timeOrZero(b.askedAt)));
    }
    return waiting;
  } catch (error) {
    log(`[paseo-bm] the stall pass could not read the decisions of workspace ${workspaceId}: ${errorText(error)}`);
    return null;
  }
}

/**
 * What a question of a structured wait is now (delivery line design §6.5):
 * `open` while answerable, `closed` once settled, null when the decision
 * store does not hold it or cannot be read. The store is opened once.
 */
function questionStateOf(home: string, log: (message: string) => void): (decisionId: string) => WaitQuestionFact | null {
  let store: ReturnType<typeof createDecisionStore> | null = null;
  return (decisionId) => {
    try {
      store ??= createDecisionStore(home, { log });
      const decision = store.get(decisionId);
      return decision === null ? null : isAnswerable(decision) ? "open" : "closed";
    } catch {
      return null;
    }
  };
}

// ---------------------------------------------------------------------------
// The three steps (pure; ADR-053 decision 2).
// ---------------------------------------------------------------------------

/**
 * The request's newest Worker by creation, with what Paseo lists of it; the
 * last one the trace names, without facts, when Paseo lists none of them;
 * null when it has none. Pure.
 */
export function newestWorkerOf(trace: Pick<ReconstructedTrace, "workerIds">, agents: ReadonlyMap<string, AgentFacts>): { id: string; facts: AgentFacts | null } | null {
  let newest: AgentFacts | null = null;
  for (const id of trace.workerIds) {
    const facts = agents.get(id);
    if (facts !== undefined && (newest === null || timeOrZero(facts.createdAt) >= timeOrZero(newest.createdAt))) newest = facts;
  }
  if (newest !== null) return { id: newest.id, facts: newest };
  const last = trace.workerIds.at(-1);
  return last === undefined ? null : { id: last, facts: null };
}

/** When the Worker's last recorded turn started (its creation when none is recorded); null when neither is known. Pure. */
export function lastTurnStartOf(trace: Pick<ReconstructedTrace, "records">, workerId: string, createdAt: string | null = null): string | null {
  let latest: string | null = null;
  for (const record of trace.records) {
    if (record.agentId !== workerId) continue;
    const started = record.startedAt ?? record.at;
    if (latest === null || timeOrZero(started) > timeOrZero(latest)) latest = started;
  }
  return latest ?? createdAt;
}

/** The Worker's reports with a phase at or after `since`, oldest first. */
function reportsSince(trace: Pick<ReconstructedTrace, "reports">, workerId: string, since: string | null): Array<{ phase: string; at: string }> {
  return trace.reports.flatMap((report) =>
    report.agentId === workerId && report.phase !== null && (since === null || timeOrZero(report.at) >= timeOrZero(since)) ? [{ phase: report.phase, at: report.at }] : [],
  );
}

/**
 * The Worker's newest report at or after `since` when it ends a turn's duty
 * (`TURN_CLOSING_PHASES`); null when there is none, or a newer `received` or
 * `beads-done` reopened the work. Pure.
 */
export function closingReportOf(trace: Pick<ReconstructedTrace, "reports">, workerId: string, since: string | null): { phase: string; at: string } | null {
  const newest = reportsSince(trace, workerId, since).at(-1);
  return newest !== undefined && TURN_CLOSING_PHASES.includes(newest.phase) ? newest : null;
}

/** The Worker's newest report that ends a turn's duty at or after `since`, whatever came after it; null when none. Pure. */
export function anyClosingReportOf(trace: Pick<ReconstructedTrace, "reports">, workerId: string, since: string | null): { phase: string; at: string } | null {
  return reportsSince(trace, workerId, since).filter((report) => TURN_CLOSING_PHASES.includes(report.phase)).at(-1) ?? null;
}

/** What step 1 needs to know about the request's Worker. */
export interface PromptFacts {
  /** The newest Worker; null when the request has none. */
  worker: { id: string; reachable: boolean; status: string } | null;
  /** Its newest report since its last turn started, when that one ends a turn's duty (`closingReportOf`); null otherwise. */
  closing: { phase: string; at: string } | null;
  /** The newest prompt to a Worker of this request, kept between stalls. */
  lastPrompt: { workerId: string; at: string } | null;
  /** Its newest report since `lastPrompt` that ends a turn's duty (`anyClosingReportOf`); null when none. */
  closingSincePrompt: { phase: string; at: string } | null;
  /** Whether it started a turn since `lastPrompt` on another input than the prompt (`resumedSinceOf`); absent reads as false. */
  resumedSincePrompt?: boolean;
}

/** Whether `text` is, or carries as a `BM-UPDATES` item, a step 1 prompt (`stallPromptNoticeOf`). */
function carriesStallPrompt(text: string): boolean {
  return (updatesItemsOf(text) ?? [text]).some((item) => item.startsWith(`${SIGNAL_NOTICE_MARKER} stalled`));
}

/**
 * Whether the Worker resumed after `since`: a turn of it that started later,
 * on an inbound message, none of which is a step 1 prompt — the Main's word,
 * an answer, a verdict, the owner's. The prompt's own turn, and a turn with no
 * inbound message recorded, are no resumption, so a prompt never feeds a
 * loop. Pure.
 */
export function resumedSinceOf(trace: Pick<ReconstructedTrace, "records">, workerId: string, since: string): boolean {
  return trace.records.some(
    (record) =>
      record.agentId === workerId &&
      timeOrZero(record.startedAt ?? record.at) > timeOrZero(since) &&
      record.sent.length > 0 &&
      !record.sent.some((message) => carriesStallPrompt(message.text)),
  );
}

/** Why step 1 is passed over for this Worker, or null when it is prompted. Pure. */
export function promptRefusalOf(facts: PromptFacts): string | null {
  const { worker } = facts;
  if (worker === null) return "the request has no Worker";
  if (!worker.reachable) return `its Worker ${worker.id} is gone`;
  if (worker.status === "running" || worker.status === "initializing") return `its Worker ${worker.id} is running`;
  if (facts.closing !== null) return `its Worker ${worker.id} reported ${facts.closing.phase} at ${facts.closing.at}`;
  if (facts.lastPrompt?.workerId === worker.id && facts.closingSincePrompt === null && facts.resumedSincePrompt !== true) {
    return `its Worker ${worker.id} was prompted at ${facts.lastPrompt.at} and has not reported since`;
  }
  return null;
}

/** The step due for `stall` at `now`, or null while none is (the waits of `STALL_MAIN_AFTER_MS` and `STALL_OWNER_AFTER_MS`). Pure. */
export function stallStepDueOf(stall: Pick<StallState, "prompt" | "main" | "alertedAt">, now: Date): 1 | 2 | 3 | null {
  if (stall.prompt === null) return 1;
  // A step sent, or withheld, starts the wait before the next; a step passed over makes the next due at once.
  const after = (step: StallStep, waitMs: number): boolean => now.getTime() >= timeOrZero(step.at) + (step.outcome === "skipped" ? 0 : waitMs);
  if (stall.main === null) return after(stall.prompt, STALL_MAIN_AFTER_MS) ? 2 : null;
  if (stall.alertedAt === null) return after(stall.main, STALL_OWNER_AFTER_MS) ? 3 : null;
  return null;
}

/** Whole minutes from `since` to `now`, at least 1. */
function minutesSince(since: string, now: Date): number {
  return Math.max(1, Math.floor((now.getTime() - timeOrZero(since)) / 60_000));
}

/** Step 1: the `BM-SIGNAL stalled` prompt to the Worker. Pure. */
export function stallPromptNoticeOf(input: { requestKey: string; idleSince: string; now: Date }): string {
  return [
    `${SIGNAL_NOTICE_MARKER} stalled`,
    `From the paseo-bm plugin, not the owner: request ${input.requestKey} has not moved for ${minutesSince(input.idleSince, input.now)} minutes, and your last turn ended without a report.`,
    "Send bm_report now for the phase you are in: finished, with its evidence, if the work is done; blocked, naming each wait by id, if you wait on something; stopped, if you were told to stop. Only if nobody stopped you and work remains, carry on and report when it is done.",
    `Your Main is told in ${STALL_MAIN_AFTER_MS / 60_000} minutes if the request still has not moved.`,
  ].join("\n");
}

/** Step 2: the `BM-SIGNAL stalled` notice to the request's Main. Pure. */
export function stallMainNoticeOf(input: {
  requestKey: string;
  workspaceId: string;
  idleSince: string;
  now: Date;
  workerId: string | null;
  prompt: StallStep | null;
  waitsOn: readonly string[];
}): string {
  const worker =
    input.workerId === null
      ? "It has no Worker."
      : input.prompt?.outcome === "sent"
        ? `Its Worker ${input.workerId} was prompted to report at ${input.prompt.at} and has not moved since.`
        : `Its Worker ${input.workerId} was not prompted: ${input.prompt?.why ?? "nothing to prompt"}.`;
  return [
    `${SIGNAL_NOTICE_MARKER} stalled`,
    `From the paseo-bm plugin, not the owner: request ${input.requestKey} (repo ${input.workspaceId}) has not moved for ${minutesSince(input.idleSince, input.now)} minutes. ${worker}`,
    input.waitsOn.length === 0 ? "It named nothing it waits on." : `It waits on: ${input.waitsOn.join("; ")}.`,
    `Look at its activity, then move it: tell the Worker what it needs with bm_tell_worker; cancel a run stuck in its turn with cancel_agent, telling the owner why; ask the owner with bm_owner_question what only they can decide, stopping the request included. The owner gets an Inbox alert in ${STALL_OWNER_AFTER_MS / 60_000} minutes if it still has not moved.`,
  ].join("\n");
}

/** Step 3: the alert's detail — the reasons, then the steps taken. Pure. */
export function stallAlertDetailOf(reasons: readonly string[], stall: Pick<StallState, "prompt" | "main">): string {
  const step = (name: string, entry: StallStep | null): string | null =>
    entry === null ? null : entry.outcome === "sent" ? `${name} told at ${entry.at}` : `${name} not told: ${entry.why ?? "passed over"}`;
  return [reasons.join(", "), step("Worker", stall.prompt), step("Main", stall.main)].filter((part): part is string => part !== null).join("; ");
}

/** How the Main answers these decisions: a fallback incident (`f:`) with `bm_answer_fallback`, a Worker's question with `bm_answer_worker`. Pure. */
export function answerToolsOf(ids: readonly string[]): string {
  const fallbacks = ids.filter((id) => id.startsWith("f:"));
  const questions = ids.filter((id) => !id.startsWith("f:"));
  if (fallbacks.length === 0) return "Answer it with bm_answer_worker";
  if (questions.length === 0) return "Resolve it with bm_answer_fallback";
  return `Resolve ${fallbacks.join(", ")} with bm_answer_fallback and answer ${questions.join(", ")} with bm_answer_worker`;
}

/**
 * Step 2 of a stall on questions the mission's Main decides (ADR-053
 * decision 2): the `BM-SIGNAL stalled` notice to that Main. Pure.
 */
export function stallMainQuestionNoticeOf(input: { requestKey: string; workspaceId: string; questions: ReadonlyArray<{ id: string; askedAt: string }>; now: Date }): string {
  const oldest = input.questions[0]?.askedAt ?? input.now.toISOString();
  return [
    `${SIGNAL_NOTICE_MARKER} stalled`,
    `From the paseo-bm plugin, not the owner: request ${input.requestKey} (repo ${input.workspaceId}) waits on your answer to ${input.questions.map((question) => question.id).join(", ")}, open for ${minutesSince(oldest, input.now)} minutes.`,
    `${answerToolsOf(input.questions.map((question) => question.id))}, or, if only the owner can decide, recommend on it with bm_owner_question.`,
    `The owner gets an Inbox alert in ${STALL_OWNER_AFTER_MS / 60_000} minutes if it is still unanswered.`,
  ].join("\n");
}

/** The newest recorded turn of `workerId` ended `canceled`: the owner or its Main stopped it on purpose. Pure. */
export function stoppedOnPurposeOf(trace: Pick<ReconstructedTrace, "records">, workerId: string): boolean {
  let newest: ReconstructedTrace["records"][number] | null = null;
  for (const record of trace.records) {
    if (record.agentId === workerId && (newest === null || timeOrZero(record.endedAt) >= timeOrZero(newest.endedAt))) newest = record;
  }
  return newest?.outcome === "canceled";
}

/** True when an item of the request's structured wait settled within `withinMs` of `now`: the release is waking its Worker. Pure. */
export function waitSettledLatelyOf(request: Pick<RegisteredRequest, "waiting"> | undefined, now: Date, withinMs: number): boolean {
  return (request?.waiting?.items ?? []).some((item) => item.settled && item.settledAt !== undefined && now.getTime() - timeOrZero(item.settledAt) < withinMs);
}

/**
 * True for a permission request that waits on the owner: not Claude's
 * question box (`AskUserQuestion`), which the plugin denies at once
 * (`question-box.ts`), so it never raises a `permission-waiting` alert. Pure.
 */
export function waitsOnOwnerPermission(request: Record<string, unknown> | null | undefined): boolean {
  return request?.["name"] !== ASK_USER_QUESTION;
}

/** One line about a pending permission request, as the owner's alert shows it. Pure. */
export function permissionLineOf(request: Record<string, unknown>): string {
  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
  const detail = (request["detail"] ?? {}) as { command?: unknown; filePath?: unknown };
  const parts = [text(request["title"]) ?? text(request["name"]) ?? "a permission", text(request["description"]), text(detail.command) ?? text(detail.filePath)].filter(
    (part): part is string => part !== null,
  );
  return `Waiting for the owner to allow: ${parts.join(" — ")}`;
}

/** What a stalled request waits on, when it named anything: its structured wait's unsettled items, and links past their ceiling. Pure. */
export function waitsOnOf(request: Pick<RegisteredRequest, "waiting" | "reviews"> | undefined, waitFacts: Parameters<typeof structuralWaitOf>[1], ceilings: readonly string[]): string[] {
  const items =
    request === undefined
      ? []
      : structuralWaitOf(request, waitFacts).items.map((entry) =>
          entry.state === "dead" && entry.fact !== undefined ? entry.fact : `${entry.item.kind} ${entry.item.id} (${entry.state === "live" ? "still open" : entry.state === "dead" ? "settled" : "not known"})`,
        );
  return [...items, ...ceilings];
}

// ---------------------------------------------------------------------------
// The watcher.
// ---------------------------------------------------------------------------

/** The SDK slice a pass uses; `PaseoApi` is structurally assignable. */
export type StallWatcherPaseo = AgentWalkPaseo;

export interface StallWatcherDeps extends DataHomeDeps {
  now?: () => Date;
  /** Milliseconds between passes; `STALL_PASS_MS` by default. */
  intervalMs?: number;
  /** Secrets to mask in an alert's detail; the process's own by default. */
  redactEnv?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  /**
   * How the stall pass prompts a Worker and tells a Main (steps 1 and 2,
   * ADR-053 decision 2); the shared notice queue by default.
   */
  signalQueue?: ChannelQueue;
  /** Runs with the handle before each pass (design §7.17.7: the hook bindings' recovery). A failure is logged; the pass goes on. */
  beforePass?: (handle: StallWatcherPaseo) => Promise<unknown>;
  /**
   * The release (delivery line design §6.4, §6.5): the waits this pass
   * settled dead items in, each with whether it is now met, so the Worker is
   * woken once with their facts. Called only when some wait changed; absent:
   * the items are settled and nobody is woken here. A failure is logged.
   */
  onWaitsSettled?: (settled: SettledWait[], handle: StallWatcherPaseo) => Promise<unknown> | unknown;
}

/** What one pass did, for the tests and the log. */
export interface StallPassResult {
  status: "done" | "busy" | "no-paseo" | "no-data-folder" | "off" | "failed";
  /** The stalls this pass found begin, by their alert's key (`alertKeyOf("request-stalled", …)`). */
  stalled: string[];
  /** Step 1: the Workers this pass prompted. */
  prompted: string[];
  /** Step 2: the Mains this pass told, one entry per notice. */
  mainsTold: string[];
  /** Alert keys raised by this pass (step 3, and `permission-waiting` and `peer-unanswered`). */
  raised: string[];
  /** Alert keys cleared by this pass. */
  cleared: string[];
}

/** One `agent.permission_requested` or `agent.permission_resolved`, as far as this module reads it. */
export interface PermissionHookEvent {
  agent?: { id?: unknown; provider?: unknown; workspaceId?: unknown } | null;
  request?: Record<string, unknown> | null;
  requestId?: unknown;
}

export interface StallWatcher {
  /** Starts the timer (plugin load); a second call changes nothing. */
  start(): void;
  /** Stops the timer; a pass under way writes nothing more. */
  stop(): void;
  /** True while the timer is set. */
  isRunning(): boolean;
  /** Keeps the handle a hook or RPC context brought; anything that is not one is ignored. */
  usePaseo(paseo: unknown): void;
  /** One pass now (the timer calls this). Never rejects. */
  pass(): Promise<StallPassResult>;
  /**
   * A recorded turn end (the collector's `onRecorded`): when it is a Beads
   * Worker's, its `permission-waiting` alert is cleared. Returns the cleared
   * alert keys. Never throws.
   */
  workerTurnEnded(agent: { id?: unknown; provider?: unknown } | null | undefined): string[];
  /**
   * One `agent.permission_requested`: a Beads Worker's raises its
   * `permission-waiting` alert at once (ADR-053 decision 2). Returns the
   * raised alert's key, or null. Never throws.
   */
  permissionRequested(event: PermissionHookEvent | null | undefined): string | null;
  /**
   * One `agent.permission_resolved` of a request this watcher raised the
   * alert for: once the Worker has no other permission known to wait, its
   * alert clears. Any other request changes nothing (the next pass reads the
   * agent list). Returns the cleared keys. Never throws.
   */
  permissionResolved(event: PermissionHookEvent | null | undefined): string[];
}

function isPaseo(value: unknown): value is StallWatcherPaseo {
  const candidate = value as { agents?: { list?: unknown; ref?: unknown }; workspaces?: { list?: unknown } } | null | undefined;
  return (
    typeof candidate?.agents?.list === "function" &&
    typeof candidate?.agents?.ref === "function" &&
    typeof candidate?.workspaces?.list === "function"
  );
}

const result = (status: StallPassResult["status"]): StallPassResult => ({ status, stalled: [], prompted: [], mainsTold: [], raised: [], cleared: [] });

/** A notice the queue took: it went, waits for its target's idle moment, or replaced one of its kind. */
const delivered = (outcome: NoticeOutcome): boolean => outcome !== "dropped";

/** The mission's Main of a request (missions design §3.4): the registry's Manager, else the mission's `mainId`; null for a request of no mission. Never throws. */
function missionMainOf(home: string, requestId: string | null): { missionId: string; mainId: string | null } | null {
  if (requestId === null) return null;
  try {
    const place = requestIndexOf(home, requestId);
    if (place === null) return null;
    const mainId = missionManagerOf(home, requestId) ?? createMissionStore(home).get(place.missionId)?.mainId ?? null;
    return { missionId: place.missionId, mainId };
  } catch {
    return null;
  }
}

/** The request's state on its mission's roster (`active`, `finished`, `stopped`); null for a request of no mission. Never throws. */
function rosterStateOf(home: string, requestId: string | null): string | null {
  if (requestId === null) return null;
  try {
    const place = requestIndexOf(home, requestId);
    return place === null ? null : (createMissionRoster(home).get(place.missionId, requestId)?.state ?? null);
  } catch {
    return null;
  }
}

/** The raw `agents.list` entries of one walk, besides the snapshot `agentsOf` builds from them. */
async function walkWithRaw(handle: StallWatcherPaseo): Promise<{ snapshot: Awaited<ReturnType<typeof agentsOf>>; raw: Map<string, Record<string, unknown>> }> {
  const raw = new Map<string, Record<string, unknown>>();
  const list = async (options?: unknown) => {
    const page = await handle.agents.list(options as never);
    for (const entry of page.entries) {
      const agent = ((entry as { agent?: unknown }).agent ?? entry) as Record<string, unknown>;
      if (typeof agent["id"] === "string") raw.set(agent["id"], agent);
    }
    return page;
  };
  const snapshot = await agentsOf({ agents: { list } } as unknown as Pick<StallWatcherPaseo, "agents">);
  return { snapshot, raw };
}

export function createStallWatcher(deps: StallWatcherDeps = {}): StallWatcher {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const now = deps.now ?? (() => new Date());
  const intervalMs = deps.intervalMs ?? STALL_PASS_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let paseo: StallWatcherPaseo | null = null;
  let passing = false;
  /** Moves on every stop, so a pass that began before it knows to write nothing more. */
  let epoch = 0;

  const homeOf = (): string | null => {
    try {
      return resolveDataHome(deps).home;
    } catch {
      return null;
    }
  };

  const start = (): void => {
    if (timer !== null) return;
    timer = setInterval(() => void pass(), intervalMs);
    timer.unref?.();
  };

  const stop = (): void => {
    epoch += 1;
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  /** The Workers known to wait on a permission (`permissionRequested`): their permission request ids; each pass rebuilds it from the agent list. */
  const permissionWaits = new Map<string, Set<string>>();
  /** When a pass last settled a wait of each request (`<workspaceId>::<requestId>`): its release is waking the Worker. */
  const wokenAt = new Map<string, number>();

  /**
   * The `permission-waiting` alerts (ADR-053 decision 2): one per Beads Worker
   * the agent list shows with a pending permission request, cleared for every
   * other. Nothing answers the request: it waits in Paseo's own prompt for
   * the owner (ADR-053 decision 4). Returns the Workers that wait.
   */
  function permissionPass(alerts: AlertStore, snapshot: AgentsSnapshot, raw: ReadonlyMap<string, Record<string, unknown>>, done: StallPassResult): Set<string> {
    const env = deps.redactEnv ?? process.env;
    /** Worker → the workspace its alert is keyed by. */
    const waiting = new Map<string, string | null>();
    for (const { workspaceId, facts: agent } of snapshot.bm) {
      if (agent.role !== "worker" || agent.archived) continue;
      const pending = raw.get(agent.id)?.["pendingPermissions"];
      const requests = (Array.isArray(pending) ? (pending as unknown[]) : [])
        .filter((request): request is Record<string, unknown> => request !== null && typeof request === "object")
        // The question box is denied at once by the plugin: it is nobody's to grant.
        .filter(waitsOnOwnerPermission);
      if (requests.length === 0) {
        permissionWaits.delete(agent.id);
        continue;
      }
      waiting.set(agent.id, workspaceId);
      permissionWaits.set(agent.id, new Set(requests.map((request) => String(request["id"]))));
      const raised = alerts.raise({ workspaceId, kind: "permission-waiting", subject: agent.id, detail: redactText(permissionLineOf(requests[0]!), env) });
      if (raised.raised) done.raised.push(raised.alert.key);
    }
    done.cleared.push(
      ...alerts.clearWhere((alert) => alert.kind === "permission-waiting" && (!waiting.has(alert.subject) || waiting.get(alert.subject) !== alert.workspaceId)),
    );
    return new Set(waiting.keys());
  }

  async function run(handle: StallWatcherPaseo, home: string, live: () => boolean): Promise<StallPassResult> {
    const done = result("done");
    const at = now();
    const atIso = at.toISOString();
    const alerts = createAlertStore(home, { now });
    const stalls = createStallStore(home, { now });
    const queue = deps.signalQueue ?? noticeQueue;
    const location: TraceStoreLocation = { tracesDir: join(home, TRACES_DIR_NAME) };
    const { snapshot, raw } = await walkWithRaw(handle);
    if (!live()) return result("off");
    const since = at.getTime() - STALL_WINDOW_MS;
    // ADR-053 decision 2: a Worker waiting on a Paseo permission is the owner's at once, and its request waits on them.
    const onPermission = permissionPass(alerts, snapshot, raw, done);
    // The owner's review settings for the cap (delivery line design §5.3), read once per pass (an unreadable store reads the defaults).
    const facts = { review: readCoordinationSettings({ home, log }).review };
    const examined = new Set<string>();
    /** Workspaces whose open alerts stay as they are: unreadable ones. */
    const untouched = new Set<string>();
    // The link store, read once per pass (design §7.17.5), and the live agents of each request.
    const peerLinks = createPeerLinkStore(home).list();
    // A link's `to` is a repo key (delivery line design §3.1): a request is found by its repo.
    const keyOf = repoKeysIn(home);
    const liveAgents = new Set(
      snapshot.bm
        .filter(({ facts }) => isReachable(facts) && (facts.replacedBy ?? null) === null)
        .flatMap(({ workspaceId, facts }) => [facts.id, ...(facts.requestIdLabel === null || facts.role === "manager" ? [] : [`${workspaceId === null ? null : keyOf(workspaceId)}::${facts.requestIdLabel}`])]),
    );
    const answering = (link: PeerLink): boolean =>
      (link.to.workerId !== null && liveAgents.has(link.to.workerId)) || liveAgents.has(`${keyOf(link.to.workspaceId)}::${link.to.requestId}`);
    const running = new Set(snapshot.bm.filter(({ facts }) => facts.status === "running").map(({ facts }) => facts.id));
    const deadWaitFacts: DeadWaitFacts = {
      links: peerLinks,
      ceilingOf: (link) => peerCeilingOf(link, at, answering),
      isLive: (agentId) => liveAgents.has(agentId),
      isRunning: (agentId) => running.has(agentId),
      question: questionStateOf(home, log),
      pendingMs: PENDING_TTL_MS,
    };

    // Delivery line design §6.5: dead wait items settle as facts first, so a wait is judged on what is left; the release wakes the Worker once.
    const settled = settleDeadWaitItems(home, deadWaitFacts, atIso, log);
    for (const [key, time] of wokenAt) if (time <= at.getTime() - STALL_PASS_MS) wokenAt.delete(key);
    for (const wait of settled) wokenAt.set(`${wait.workspaceId}::${wait.requestId}`, at.getTime());
    if (settled.length > 0 && deps.onWaitsSettled !== undefined) {
      try {
        await deps.onWaitsSettled(settled, handle);
      } catch (error) {
        log(`[paseo-bm] the stall pass could not release the waits it settled: ${errorText(error)}`);
      }
    }
    if (!live()) return result("off");
    const waitFacts = waitFactsOf(home, deadWaitFacts, atIso, createRequestRegistry(home, { log }));
    // ADR-053 decision 3: who decides each open question, read once per pass.
    const authority = authorityFactsOf(home, log);
    /** `peer-unanswered` per asking request: `<workspaceId>::<requestId>` → why, per link. */
    const unanswered = new Map<string, { workspaceId: string; requestId: string; why: Map<string, string> }>();
    /** The requests whose newest report is `finished` or `stopped`: `<workspaceId>::<requestId>`; they raise no `peer-unanswered`. */
    const ended = new Set<string>();
    const noteUnanswered = (link: PeerLink, why: string): void => {
      // A Main's ask of another mission has no asking request (missions design §2.6).
      if (link.from.requestId === null) return;
      const key = `${link.from.workspaceId}::${link.from.requestId}`;
      if (ended.has(key)) return;
      const entry = unanswered.get(key) ?? { workspaceId: link.from.workspaceId, requestId: link.from.requestId, why: new Map<string, string>() };
      if (!entry.why.has(link.linkId)) entry.why.set(link.linkId, why);
      unanswered.set(key, entry);
    };

    // ADR-053 decision 2: a request with an open stall or an open alert is looked at past the window, until it moves —
    // never cleared by age alone.
    let records: StallRecord[] = [];
    try {
      // Closed records past the window guard nothing: dropped, and never a reason to look at a workspace again.
      stalls.evictClosed();
      records = stalls.list();
    } catch (error) {
      log(`[paseo-bm] the stall pass could not read its steps: ${errorText(error)}`);
    }
    const openAlerts = alerts.list({ open: true, kinds: ["request-stalled"] });
    const watchedPast = new Set([
      ...records.filter((record) => record.stall !== null).map((record) => `${record.workspaceId}::${record.requestKey}`),
      ...openAlerts.map((alert) => `${alert.workspaceId}::${alert.subject}`),
    ]);
    const keepWorkspaces = new Set([
      ...records.filter((record) => record.stall !== null).map((record) => record.workspaceId),
      ...openAlerts.flatMap((alert) => (alert.workspaceId === null ? [] : [alert.workspaceId])),
    ]);

    // A workspace the store did not see in 24 hours has no request in the window. A Main's turns are
    // traced under its home, never a project: its requests are watched in their repos (missions design §6).
    for (const { workspaceId } of recentWorkspacesOf(location, since, keepWorkspaces)) {
      if (!live()) return result("off");
      if (isPluginHome(workspaceId, home)) continue;
      try {
        const { agents, traces, requests: registered } = await workspaceTracesOf(
          { location, paseo: handle as unknown as DashboardPaseo, home, allAgents: snapshot.bm },
          workspaceId,
        );
        if (!live()) return result("off");
        const waitingRequests = unsettledRequestsOf(home, workspaceId, authority, log);
        for (const trace of traces) {
          const phase = trace.reports.at(-1)?.phase ?? null;
          if (trace.requestId !== null && (phase === "finished" || phase === "stopped")) ended.add(`${workspaceId}::${trace.requestId}`);
          // The group of agents linked to no request has no Manager to name.
          if (trace.managerAgentId === null) continue;
          const requestKey = requestKeyOf(trace);
          const pairKey = `${workspaceId}::${requestKey}`;
          if (timeOrZero(lastActivityOf(trace)) < since && !watchedPast.has(pairKey)) continue;
          examined.add(pairKey);
          // A Worker waiting on a permission waits on the owner, as a request with an open question of the owner's does.
          const waitsOnOwner = trace.workerIds.some((id) => onPermission.has(id))
            ? true
            : waitingRequests === null
              ? null
              : trace.requestId !== null && waitingRequests.owner.has(trace.requestId);
          // ADR-053 decision 2: the questions its mission's Main decides, when nothing waits on the owner, escalate like a stall.
          const mainQuestions = waitsOnOwner === true || trace.requestId === null ? [] : (waitingRequests?.main.get(trace.requestId) ?? []);
          // Design §16.8, delivery line design §5.3: the request's grants and milestone batches, read as the review tools enforce them.
          const request = trace.requestId === null ? undefined : registered.find((entry) => entry.requestId === trace.requestId);
          const grant = request === undefined ? undefined : ruleReviewGrantOf(request);
          // Design §7.17.5: a wait on another project, until each waited link passes its ceiling.
          const waited = waitedLinksOf(trace, workspaceId, peerLinks);
          let withinCeiling = 0;
          const pastCeiling: string[] = [];
          for (const link of waited) {
            const ceiling = peerCeilingOf(link, at, answering);
            if (ceiling === null) withinCeiling += 1;
            else {
              noteUnanswered(link, ceiling);
              pastCeiling.push(ceiling);
            }
          }
          // Delivery line design §2.7: a continued request stalls nothing; its work goes on as its continuation.
          const continued = request?.continuedBy !== undefined;
          // Finished, stopped (by its Worker's report, or on the mission's roster by its Main) or continued: no stall, nobody prompted.
          const rosterState = rosterStateOf(home, trace.requestId);
          const over = phase === "finished" || phase === "stopped" || rosterState === "finished" || rosterState === "stopped" || continued;
          // A wait this pass settled, or one settled within the last pass: the release is waking its Worker, so it stalls nothing yet.
          const waking =
            (trace.requestId !== null && (wokenAt.get(`${workspaceId}::${trace.requestId}`) ?? Number.NEGATIVE_INFINITY) > at.getTime() - STALL_PASS_MS) ||
            waitSettledLatelyOf(request, at, STALL_PASS_MS);
          const working = [...trace.workerIds, ...trace.reviewerIds].some((id) => agents.get(id)?.status === "running");
          const onMain = mainQuestions.length > 0 && !over && !working;
          // Delivery line design §6.5: a structured wait whose every unsettled item is live — a question its Main leaves open is no such wait.
          const byStructure = request !== undefined && !onMain && structuralWaitOf(request, waitFacts).holds;
          const held = over || waking || onMain ? [] : stallReasonsOf(trace, agents, flagsOf(ruleInputOf(trace, grant), facts), at, waitsOnOwner, withinCeiling > 0, byStructure);
          const stalledNow = held.length > 0 || (onMain && !waking);
          const waits = (waitsOnOwner ?? phase === "blocked") || withinCeiling > 0 || byStructure;

          const alertKey = alertKeyOf("request-stalled", workspaceId, requestKey);
          let record = stalls.get(workspaceId, requestKey);
          let stall = record?.stall ?? null;
          const openAlert = alerts.get(alertKey);
          let alertOpen = openAlert !== null && openAlert.clearedAt === null;
          /** Ends the stall and clears its alert: the request moved. */
          const endStall = (): void => {
            try {
              stalls.endWhere((entry) => entry.workspaceId === workspaceId && entry.requestKey === requestKey);
            } catch (error) {
              log(`[paseo-bm] the stall pass could not end the stall of request ${requestKey}: ${errorText(error)}`);
            }
            done.cleared.push(...alerts.clearWhere((alert) => alert.kind === "request-stalled" && alert.workspaceId === workspaceId && alert.subject === requestKey));
            record = record === null ? null : { ...record, stall: null };
            stall = null;
            alertOpen = false;
          };
          // Delivery line design §8.4: progress — a report, a review result, a bead closed — ends a stall; an agent that only ran does not.
          const stallSince = stall?.since ?? (alertOpen ? openAlert!.since : null);
          if (stallSince !== null && progressSinceOf(trace, stallSince)) endStall();
          // A stall on the Main's questions ends once none is open; a stall of the other kind ends when such a question opens.
          if (stall !== null && (stall.mainQuestions !== undefined) !== (mainQuestions.length > 0) && !working) endStall();
          if (!stalledNow) {
            // Not stalled now. It ends once the request is over or waits on the owner, a permission, another project or live
            // items by structure (§6.5); a Worker that only runs, or a wait being released, leaves it, and its steps wait.
            if ((stall !== null || alertOpen) && (over || waits)) endStall();
            continue;
          }

          /** Writes the request's steps; false (logged) when they could not be written, and then no notice goes. */
          const save = (next: StallState, lastPrompt: StallRecord["lastPrompt"] = record?.lastPrompt ?? null): boolean => {
            try {
              record = stalls.put({ workspaceId, requestKey, stall: next, lastPrompt });
              stall = next;
              return true;
            } catch (error) {
              log(`[paseo-bm] the stall pass could not write the steps of request ${requestKey}: ${errorText(error)}`);
              return false;
            }
          };
          const newest = newestWorkerOf(trace, agents);
          const mainIds = mainQuestions.map((question) => question.id);
          if (stall === null) {
            // An open alert of an older build is step 3 done: nobody is prompted for it.
            const adopted: StallStep | null = alertOpen ? { at: openAlert!.since, outcome: "skipped", why: "the alert was raised before the steps" } : null;
            // The Main's questions: no prompt, and its notice once they have waited `STALL_MAIN_AFTER_MS` since asked.
            const onMainStep: StallStep | null = onMain ? { at: mainQuestions[0]!.askedAt, outcome: "withheld", why: whyOf(`it waits on its Main's answer to ${mainIds.join(", ")}`) } : null;
            const begun: StallState = {
              since: adopted?.at ?? atIso,
              workerId: newest?.id ?? null,
              prompt: adopted ?? onMainStep,
              main: adopted,
              alertedAt: adopted?.at ?? null,
              ...(onMain ? { mainQuestions: mainIds } : {}),
            };
            if (!save(begun)) continue;
            if (adopted === null) done.stalled.push(alertKey);
          }
          const idleSince = lastActivityOf(trace);
          // Every step due now, in order: a step passed over makes the next one due at once.
          for (let guard = 0; guard < 3 && stall !== null; guard += 1) {
            const current: StallState = stall;
            const step = stallStepDueOf(current, at);
            if (step === null) break;
            if (step === 1) {
              // A Worker the owner or its Main stopped on purpose is not prompted, nor is its Main told; the owner's
              // alert comes only if the request is still stalled once both waits have run.
              if (newest !== null && stoppedOnPurposeOf(trace, newest.id)) {
                if (!save({ ...current, prompt: { at: atIso, outcome: "withheld", why: whyOf(`its Worker ${newest.id} was stopped: its last turn was canceled`) } })) break;
                continue;
              }
              const facts = newest?.facts ?? null;
              const lastPrompt = record?.lastPrompt ?? null;
              const turnStart = newest === null ? null : lastTurnStartOf(trace, newest.id, facts?.createdAt ?? null);
              const refusal = promptRefusalOf({
                worker: newest === null ? null : { id: newest.id, reachable: facts !== null && isReachable(facts) && (facts.replacedBy ?? null) === null, status: facts?.status ?? "closed" },
                closing: newest === null ? null : closingReportOf(trace, newest.id, turnStart),
                lastPrompt,
                closingSincePrompt: newest === null || lastPrompt === null ? null : anyClosingReportOf(trace, newest.id, lastPrompt.at),
                resumedSincePrompt: newest !== null && lastPrompt !== null && resumedSinceOf(trace, newest.id, lastPrompt.at),
              });
              if (refusal !== null || newest === null) {
                if (!save({ ...current, prompt: { at: atIso, outcome: "skipped", why: whyOf(refusal ?? "the request has no Worker") } })) break;
                continue;
              }
              // Written before it goes: a restart never sends it twice.
              if (!save({ ...current, workerId: newest.id, prompt: { at: atIso, outcome: "sent", to: newest.id } }, { workerId: newest.id, at: atIso })) break;
              const outcome = await enqueueNotice({
                home,
                queue,
                targetId: newest.id,
                kind: `${SIGNAL_NOTICE_MARKER}:stalled:${requestKey}`,
                text: stallPromptNoticeOf({ requestKey, idleSince, now: at }),
                paseo: handle as unknown as NoticePaseo,
              });
              if (delivered(outcome)) done.prompted.push(newest.id);
              else if (!save({ ...current, workerId: newest.id, prompt: { at: atIso, outcome: "skipped", to: newest.id, why: "the prompt could not be delivered" } }, lastPrompt)) break;
              if (!live()) return result("off");
              continue;
            }
            if (step === 2) {
              if (current.mainQuestions === undefined && current.prompt?.outcome === "withheld") {
                if (!save({ ...current, main: { at: atIso, outcome: "withheld", why: "its Worker was stopped on purpose, by the owner or its Main" } })) break;
                continue;
              }
              const place = missionMainOf(home, trace.requestId);
              if (place === null || place.mainId === null) {
                const why = place === null ? "the request belongs to no mission" : `mission ${place.missionId} has no Main`;
                if (!save({ ...current, main: { at: atIso, outcome: "skipped", why } })) break;
                continue;
              }
              const mainId = place.mainId;
              if (!save({ ...current, main: { at: atIso, outcome: "sent", to: mainId } })) break;
              const outcome = await enqueueNotice({
                home,
                queue,
                targetId: mainId,
                kind: `${SIGNAL_NOTICE_MARKER}:stalled:${requestKey}`,
                text:
                  current.mainQuestions !== undefined
                    ? stallMainQuestionNoticeOf({ requestKey, workspaceId, questions: mainQuestions, now: at })
                    : stallMainNoticeOf({
                        requestKey,
                        workspaceId,
                        idleSince,
                        now: at,
                        workerId: current.workerId,
                        prompt: current.prompt,
                        waitsOn: waitsOnOf(request, waitFacts, pastCeiling),
                      }),
                paseo: handle as unknown as NoticePaseo,
              });
              if (delivered(outcome)) done.mainsTold.push(mainId);
              else if (!save({ ...current, main: { at: atIso, outcome: "skipped", to: mainId, why: `the notice to its Main ${mainId} could not be delivered` } })) break;
              if (!live()) return result("off");
              continue;
            }
            // Step 3: the owner's alert, raised once.
            const reasons = current.mainQuestions !== undefined ? [`waits on its Main's answer to ${mainIds.join(", ")}`] : held.map((entry) => entry.reason);
            const raised = alerts.raise({ workspaceId, kind: "request-stalled", subject: requestKey, detail: stallAlertDetailOf(reasons, current) });
            save({ ...current, alertedAt: raised.alert.since });
            if (raised.raised) done.raised.push(raised.alert.key);
            break;
          }
        }
      } catch (error) {
        untouched.add(workspaceId);
        log(`[paseo-bm] the stall pass could not look at workspace ${workspaceId}: ${errorText(error)}`);
      }
    }

    // Design §7.17.5: the links nobody on the answering side took or answered.
    if (!live()) return done;
    for (const link of peerLinks) {
      const why = isLiveLink(link) ? unansweredOf(link, at) : null;
      if (why !== null) noteUnanswered(link, why);
    }
    for (const entry of unanswered.values()) {
      const raised = alerts.raise({ workspaceId: entry.workspaceId, kind: "peer-unanswered", subject: entry.requestId, detail: [...entry.why.values()].join("; ") });
      if (raised.raised) done.raised.push(raised.alert.key);
    }
    done.cleared.push(
      ...alerts.clearWhere(
        (alert) =>
          alert.kind === "peer-unanswered" &&
          !(alert.workspaceId !== null && untouched.has(alert.workspaceId)) &&
          !unanswered.has(`${alert.workspaceId}::${alert.subject}`),
      ),
    );

    // A request whose trace was deleted is no longer stalled (an open stall or alert keeps it looked at past the window).
    const gone = (workspaceId: string | null, subject: string): boolean => !(workspaceId !== null && untouched.has(workspaceId)) && !examined.has(`${workspaceId}::${subject}`);
    done.cleared.push(...alerts.clearWhere((alert: Alert) => alert.kind === "request-stalled" && gone(alert.workspaceId, alert.subject)));
    try {
      stalls.endWhere((record) => gone(record.workspaceId, record.requestKey));
    } catch (error) {
      log(`[paseo-bm] the stall pass could not end the stalls of deleted requests: ${errorText(error)}`);
    }
    return done;
  }

  async function pass(): Promise<StallPassResult> {
    if (passing) return result("busy");
    const handle = paseo;
    if (handle === null) return result("no-paseo");
    const home = homeOf();
    if (home === null) return result("no-data-folder");
    passing = true;
    const started = epoch;
    try {
      if (deps.beforePass !== undefined) {
        try {
          await deps.beforePass(handle);
        } catch (error) {
          log(`[paseo-bm] the step before a stall pass failed: ${errorText(error)}`);
        }
      }
      return await run(handle, home, () => epoch === started);
    } catch (error) {
      log(`[paseo-bm] a stall pass failed: ${errorText(error)}`);
      return result("failed");
    } finally {
      passing = false;
    }
  }

  function workerTurnEnded(agent: { id?: unknown; provider?: unknown } | null | undefined): string[] {
    if (roleOfProvider(agent?.provider) !== "worker" || typeof agent?.id !== "string" || agent.id === "") return [];
    const workerId = agent.id;
    const home = homeOf();
    if (home === null) return [];
    try {
      // A turn that ended waits on no permission any more (ADR-053 decision 2).
      permissionWaits.delete(workerId);
      const permission = createAlertStore(home, { now }).clearWhere((alert) => alert.kind === "permission-waiting" && alert.subject === workerId);
      return permission;
    } catch (error) {
      log(`[paseo-bm] the stall pass could not clear the permission alert of ${workerId}: ${errorText(error)}`);
      return [];
    }
  }

  function permissionRequested(event: PermissionHookEvent | null | undefined): string | null {
    const agent = event?.agent;
    if (roleOfProvider(agent?.provider) !== "worker" || typeof agent?.id !== "string" || agent.id === "") return null;
    const workerId = agent.id;
    const home = homeOf();
    if (home === null) return null;
    try {
      const request = event?.request ?? {};
      // The question box is denied at once by the plugin (`question-box.ts`): no alert to flash and clear.
      if (!waitsOnOwnerPermission(request)) return null;
      const known = permissionWaits.get(workerId) ?? new Set<string>();
      if (typeof request["id"] === "string") known.add(request["id"]);
      permissionWaits.set(workerId, known);
      const workspaceId = typeof agent.workspaceId === "string" && agent.workspaceId !== "" ? agent.workspaceId : null;
      const raised = createAlertStore(home, { now }).raise({
        workspaceId,
        kind: "permission-waiting",
        subject: workerId,
        detail: redactText(permissionLineOf(request), deps.redactEnv ?? process.env),
      });
      return raised.raised ? raised.alert.key : null;
    } catch (error) {
      log(`[paseo-bm] could not raise the permission alert of Worker ${workerId}: ${errorText(error)}`);
      return null;
    }
  }

  function permissionResolved(event: PermissionHookEvent | null | undefined): string[] {
    const workerId = event?.agent?.id;
    if (typeof workerId !== "string" || workerId === "") return [];
    const home = homeOf();
    if (home === null) return [];
    try {
      const known = permissionWaits.get(workerId);
      // A request this watcher never raised the alert for (the question box's, or one from before a reload) changes
      // nothing here: the next pass reads what still waits from the agent list.
      if (known === undefined || typeof event?.requestId !== "string" || !known.has(event.requestId)) return [];
      known.delete(event.requestId);
      // Another permission of the Worker still waits: its alert stays.
      if (known.size > 0) return [];
      permissionWaits.delete(workerId);
      return createAlertStore(home, { now }).clearWhere((alert) => alert.kind === "permission-waiting" && alert.subject === workerId);
    } catch (error) {
      log(`[paseo-bm] could not clear the permission alert of Worker ${workerId}: ${errorText(error)}`);
      return [];
    }
  }

  return {
    start,
    stop,
    isRunning: () => timer !== null,
    usePaseo(value) {
      if (isPaseo(value)) paseo = value;
    },
    pass,
    workerTurnEnded,
    permissionRequested,
    permissionResolved,
  };
}
