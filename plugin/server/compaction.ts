/**
 * A Main's compaction, run by the plugin itself (mission runtime design §3.2,
 * §3.3; missions design §9.5; autonomy design §G.5; ADR-021): the sequence a
 * compaction takes once it starts, kept in `compaction-store.ts` so a reload
 * continues it. No model asks for it.
 *
 * Only an open mission's Main is compacted. Worker compaction is retired
 * (ADR-053 decision 6): rollover is the one way a Worker's session stays
 * small (`rollover.ts`), and an agent that is no mission's Main is never
 * compacted. An entry an older build left for a Worker is ignored, and one for
 * a Manager that is no Main ends `off` at its next recorded turn.
 *
 * 0. **The start** (`turnRecorded`): a Main's recorded turn whose real context
 *    crosses `MAIN_CONTEXT_SHARE` or `MAIN_CONTEXT_TOKENS` (`mainCrossingOf`)
 *    starts one, when the provider the turn shows compacts
 *    and none of it is pending.
 * 1. **The idle moment.** The Main idle with no notice queued for it, looked
 *    for at each recorded turn end of the Main (`turnRecorded`, the
 *    collector's `onRecorded`), the start's own included; never inside a
 *    running turn — the command goes through the notice queue, which sends
 *    only to an idle agent. It waits at most `SAFE_POINT_WAIT_MS`.
 *    **The maintenance ceiling** (delivery line design §6.6): once this
 *    turn's figure is at least `MAINTENANCE_CEILING_FACTOR` × its threshold, or
 *    the compaction has waited `MAINTENANCE_WAIT_MS.compact`, it goes at this
 *    turn end without the quiet-queue check, ahead of what is queued
 *    (`first`). Reached once, the ceiling holds until it runs (`ceilingAt`): a
 *    later turn's lower figure does not take it back.
 * 2. **The command** (`compactCommandOf`), recorded in the send log just
 *    before it goes (`logSend`): Claude gets `/compact` with a fixed focus,
 *    `COMPACT_FOCUS`, which it honours; Codex and OpenCode a bare `/compact`,
 *    since Paseo 0.9.2 drops the focus before either sees it (§G.5
 *    Verified). It goes as a one-item batch of the notice queue: its
 *    `onSent` marks the entry `compacting` at the moment it went out, and its
 *    `isCurrent` drops it when compaction was turned off meanwhile or it was
 *    held past its moment (`SAFE_SEND_MS`: the Main turned busy between the
 *    look and the send) — the next idle moment sends it again. One queued at
 *    its ceiling has no such moment: queued behind a notice sent at that
 *    turn end, it goes at the Main's next one.
 * 3. **The compaction.** The Main's next recorded turn with a completed
 *    `compaction` item (the collector's `compaction` evidence) at or after the
 *    send; at most `COMPACTION_WAIT_MS`, else the entry fails.
 * 4. **The state brief** (`stateBriefOf`, `BM-STATE`): the rendering of the
 *    mission's state (mission runtime design §2.2), else the Manager's recent
 *    requests and the owner's newest words — masked with `redactText`, at
 *    most `STATE_BRIEF_MAX_CHARS`. Recorded in the send log too, then handed
 *    to the notice queue ahead of what is queued (`first`, §6.6); the entry
 *    is `done`.
 *
 * The threshold check reads the context at the Main's NEXT turn end after a
 * compaction: the figure right after it understates the real one (spike run
 * note 2026-09-30 §2), so a turn with a compaction is never judged.
 *
 * Nothing here throws into the plugin: a failure is one log line.
 */
import { isMissionMain } from "./main-channel";
import { join } from "node:path";
import { MAINTENANCE_WAIT_MS, atMaintenanceCeiling, mainCompactionOnFor, mainContextCrossingOf, type CoordinationSettings, type ThresholdCrossing } from "../shared/coordination";
import type { TraceRecord } from "../shared/contracts";
import { BRIEF_CHARACTERS, turnTokensOf } from "../shared/turn-tokens";
import { STATE_NOTICE_MARKER } from "../shared/notices";
import { shorten } from "../shared/text";
import { timeOrNull } from "../shared/time";
import type { Decision } from "../shared/decisions";
import { redactText } from "./collector";
import { MAX_COMPACTION_REASON_CHARS, createCompactionStore, endedEntry, pendingCompactionOf, type CompactionEntry, type CompactionStore } from "./compaction-store";
import { readCoordinationSettings } from "./coordination-rpc";
import { TRACES_DIR_NAME, resolveDataHome, type DataHomeDeps } from "./data-home";
import { createDecisionStore } from "./decision-store";
import { noticeQueue, type BatchItem, type NoticeBatch, type NoticePaseo, type NoticeQueue } from "./notice-queue";
import { readRecords } from "./trace-store";
import { reconstructTraces, type ReconstructedTrace } from "./traces";
import { errorText } from "./rpc-kit";
import { createMissionStore } from "./mission-store";
import { missionStateOf } from "./mission-state";
import { renderMissionState } from "../shared/mission-state";

/**
 * What Claude is told to keep (design §G.5 step 2): the request and the
 * owner's words, the decisions taken, the plan and bead state, open review
 * findings and files changed; tool output dropped. One line.
 */
export const COMPACT_FOCUS =
  "Keep: the owner's request and every word the owner wrote, verbatim; the decisions taken and the owner's answers; the plan and the bead state (done, ready, blocked); open review findings; the files changed and the checks run with their results. Drop: tool output, file contents and logs.";

/** The notice-queue batch the `/compact` goes in: one item, the command itself. */
export const COMPACT_BATCH_NAME = "BM-COMPACT";

/** A `/compact` still queued this long after its safe moment is dropped; the next safe point sends it again. */
export const SAFE_SEND_MS = 60_000;

/** The most characters of a `BM-STATE` brief (`BRIEF_CHARACTERS`). */
export const STATE_BRIEF_MAX_CHARS = BRIEF_CHARACTERS;

/** The provider's compaction command (design §G.5 Verified): Claude honours a focus; Paseo drops it for Codex and OpenCode. */
export function compactCommandOf(provider: CompactionEntry["provider"]): string {
  return provider === "claude" ? `/compact ${COMPACT_FOCUS}` : "/compact";
}

// ---------------------------------------------------------------------------
// The start: the owner's threshold (mission runtime design §3.1).
// ---------------------------------------------------------------------------

/** The base provider a recorded turn shows (`turnTokensOf`): claude, codex or opencode; null when it is not known. */
export function turnProviderOf(record: TraceRecord): string | null {
  const provider = turnTokensOf(record).provider;
  return provider === "unknown" ? null : provider;
}

/**
 * Whether a mission's Main's recorded turn crosses its context threshold
 * (mission runtime design §3.1): its real context against `main.*`, never the
 * per-turn token sum. Null below, or for a turn holding a compaction (the
 * next turn is judged). Pure.
 */
export function mainCrossingOf(record: TraceRecord, settings: Pick<CoordinationSettings, "main">): ThresholdCrossing | null {
  if (record.evidence.some((evidence) => evidence.kind === "compaction")) return null;
  return mainContextCrossingOf(turnTokensOf(record), settings);
}

export { isMissionMain };

/** A crossing in words, the reason a compaction keeps. */
export function crossingWordsOf(crossing: ThresholdCrossing): string {
  const count = (value: number) => Math.round(value).toLocaleString("en-US");
  switch (crossing.figure) {
    case "contextShare":
      return `its context filled ${Math.round(crossing.value * 100)} % of its window (threshold ${Math.round(crossing.threshold * 100)} %)`;
    case "tokensPerTurn":
      return `it read ${count(crossing.value)} tokens in one turn (threshold ${count(crossing.threshold)})`;
    case "requestTokens":
      return `its request read ${count(crossing.value)} tokens (threshold ${count(crossing.threshold)})`;
    case "contextTokens":
      return `its context reached ${count(crossing.value)} tokens (threshold ${count(crossing.threshold)})`;
  }
}

// ---------------------------------------------------------------------------
// The idle moment.
// ---------------------------------------------------------------------------

/** Whether another notice is queued for `agentId`: its own `/compact`, held from an earlier moment, does not count. */
function othersQueued(queue: Pick<NoticeQueue, "pending">, agentId: string): boolean {
  return queue.pending(agentId).some((notice) => !notice.kind.startsWith(`${COMPACT_BATCH_NAME}:`));
}

/** Whether a recorded turn shows a completed compaction at or after `sentAt` (a few seconds of clock slack). */
function compactedIn(record: TraceRecord, sentAt: string | null): string | null {
  const from = (timeOrNull(sentAt) ?? Number.NEGATIVE_INFINITY) - 5_000;
  const found = record.evidence.find((evidence) => evidence.kind === "compaction" && (timeOrNull(evidence.at) ?? Number.POSITIVE_INFINITY) >= from);
  return found === undefined ? null : (found.at ?? record.endedAt ?? record.at);
}

// ---------------------------------------------------------------------------
// The state brief.
// ---------------------------------------------------------------------------

const BRIEF_INTRO =
  "From the paseo-bm plugin, not the owner: your context was just compacted, as it crossed the owner's threshold. Below is what the plugin's stores hold, so what matters comes from the records rather than from the summary alone; keep it as your working memory. Nothing is asked of you: reply `noted` in one line and end this turn.";

/**
 * A Main's brief (mission runtime design §2.2, §3.3): the rendering of its
 * open mission's state — what is in flight, whom it waits on, links, the
 * owner's recent exchange, the journal. Null for an agent that is no open
 * mission's Main. Never throws: a store that cannot be read is null.
 */
function mainStateLines(entry: CompactionEntry, home: string, env: NodeJS.ProcessEnv): string[] | null {
  try {
    const mission = createMissionStore(home).openByMain(entry.agentId);
    if (mission === null) return null;
    const state = missionStateOf(home, mission.missionId, { env });
    return state === null ? null : [`role: manager, the Main of mission ${mission.code}`, renderMissionState(state, { maxChars: STATE_BRIEF_MAX_CHARS - 600 })];
  } catch {
    return null;
  }
}

/** The brief when the mission's state cannot be read: the Manager's newest requests with where they stand, and the owner's newest words to it. */
function managerBrief(
  entry: CompactionEntry,
  traces: readonly ReconstructedTrace[],
  decisions: readonly Decision[],
  records: readonly TraceRecord[],
  env: NodeJS.ProcessEnv,
): string[] {
  const own = traces
    .filter((trace) => trace.requestId !== null && trace.managerAgentId === entry.agentId)
    .sort((a, b) => (timeOrNull(b.requestedAt) ?? 0) - (timeOrNull(a.requestedAt) ?? 0))
    .slice(0, 5);
  const owner = records
    .filter((record) => record.agentId === entry.agentId)
    .flatMap((record) => record.sent.filter((message) => message.origin === "user"))
    .sort((a, b) => (timeOrNull(a.at) ?? 0) - (timeOrNull(b.at) ?? 0))
    .slice(-3);
  // Written as `- req-…`, never `requestId: req-…`, so the turn is not taken for one request's (`requestIdFromText`).
  const requestLine = (trace: ReconstructedTrace): string => {
    const phase = trace.reports.at(-1)?.phase ?? "no report yet";
    const open = decisions.filter((decision) => decision.requestId === trace.requestId && (decision.status === "open" || decision.status === "needs-confirmation")).length;
    const asked = trace.requestText === null ? "" : `; asked: ${shorten(redactText(trace.requestText, env), 240)}`;
    const worker = trace.workerIds.at(-1) ?? trace.records.filter((record) => record.role === "worker").at(-1)?.agentId ?? "unknown";
    return `- ${trace.requestId}: ${phase}, Worker ${worker}, open decisions ${open}${asked}`;
  };
  return [
    "role: manager",
    ...(own.length === 0 ? ["requests: none recorded"] : ["requests (newest first):", ...own.map(requestLine)]),
    ...(owner.length === 0 ? ["ownerSaid: nothing recorded"] : ["ownerSaid (newest last):", ...owner.map((message) => `- ${message.at}: ${shorten(redactText(message.text, env), 400)}`)]),
  ];
}

/**
 * The `BM-STATE` brief for `entry`'s Main, from the mission's state, else
 * from the trace store and the decision store of the data folder `home`
 * (design §G.5 step 4): masked, at most `STATE_BRIEF_MAX_CHARS`. A store that
 * cannot be read gives what the others hold. Never throws.
 */
export function stateBriefOf(entry: CompactionEntry, home: string, env: NodeJS.ProcessEnv = process.env): string {
  const main = mainStateLines(entry, home, env);
  let body: string[];
  if (main !== null) {
    body = main;
  } else {
    let records: TraceRecord[] = [];
    let decisions: Decision[] = [];
    try {
      records = readRecords({ tracesDir: join(home, TRACES_DIR_NAME) }, entry.workspaceId).records;
    } catch {
      // The brief holds what the other store gives.
    }
    try {
      decisions = createDecisionStore(home, { log: () => {} })
        .list({ workspaceId: entry.workspaceId })
        .sort((a, b) => (timeOrNull(a.askedAt) ?? 0) - (timeOrNull(b.askedAt) ?? 0));
    } catch {
      // Idem.
    }
    let traces: ReconstructedTrace[] = [];
    try {
      traces = reconstructTraces({ records, agents: [] });
    } catch {
      // Idem.
    }
    body = managerBrief(entry, traces, decisions, records, env);
  }
  const text = [STATE_NOTICE_MARKER, BRIEF_INTRO, ...body].join("\n");
  return text.length <= STATE_BRIEF_MAX_CHARS ? text : `${text.slice(0, STATE_BRIEF_MAX_CHARS - 2).trimEnd()}\n…`;
}

// ---------------------------------------------------------------------------
// The runner.
// ---------------------------------------------------------------------------

export interface CompactionRunnerDeps extends DataHomeDeps {
  /** The notice queue; the plugin's shared one by default. */
  queue?: Pick<NoticeQueue, "enqueue" | "enqueueBatch" | "pending">;
  /** The data folder; `resolveDataHome` by default. */
  home?: () => string | null;
  now?: () => Date;
  log?: (message: string) => void;
  /** Secrets to mask in the brief; the process's own by default. */
  redactEnv?: NodeJS.ProcessEnv;
}

export interface CompactionRunner {
  /**
   * One recorded turn (the collector's `onRecorded`): a Main's turn crossing
   * its threshold starts a compaction (missions design §9.5); for its pending
   * compaction, sends the `/compact` at its idle moment — this turn's
   * included — or the brief once the compaction completed. A Worker's turn
   * does nothing (ADR-053 decision 6). Never rejects.
   */
  turnRecorded(event: unknown, record: TraceRecord | null | undefined, paseo: unknown): Promise<void>;
  /** The notice queue it sends through. */
  readonly queue: Pick<NoticeQueue, "pending">;
}

export function createCompactionRunner(deps: CompactionRunnerDeps = {}): CompactionRunner {
  const queue = deps.queue ?? noticeQueue;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((message: string) => console.warn(message));
  const homeOf = (): string | null => {
    try {
      return deps.home === undefined ? resolveDataHome(deps).home : deps.home();
    } catch {
      return null;
    }
  };
  const storeOf = (home: string): CompactionStore => createCompactionStore(home, { now });

  /** Its `/compact` went out: `compacting` from now, and the send log takes the time it went. */
  const batch: NoticeBatch = {
    name: COMPACT_BATCH_NAME,
    // One item per batch; were two ever pending, only the newest goes.
    compose: (lines) => lines[lines.length - 1]!,
    onSent: (_targetId, keys) => {
      const home = homeOf();
      if (home === null) return;
      const store = storeOf(home);
      for (const id of keys) {
        store.update(id, (entry) => (entry.state === "waiting" ? { ...entry, state: "compacting", sentAt: now().toISOString() } : entry));
        store.markSendTime(id);
      }
    },
  };

  /**
   * Whether compaction is on for an entry's agent: a mission's Main on a
   * provider that compacts (mission runtime design §3.3); never for any other agent
   * (ADR-053 decision 6), so an older build's entry of one ends `off`.
   */
  const onFor = (home: string, entry: Pick<CompactionEntry, "agentId" | "role" | "provider">): boolean =>
    entry.role === "manager" && isMissionMain(home, entry.agentId) && mainCompactionOnFor(entry.provider);

  /** At the idle moment, synchronously: still waiting, compaction still on, and not held past its safe moment (none at its ceiling). */
  const currentAt =
    (id: string, enqueuedAt: number, ceiling: boolean) =>
    (): boolean => {
      const home = homeOf();
      if (home === null) return false;
      const store = storeOf(home);
      const entry = store.get(id);
      if (entry === null || entry.state !== "waiting") return false;
      if (!onFor(home, entry)) {
        store.update(id, (current) => endedEntry(current, "off", now().toISOString()));
        return false;
      }
      return ceiling || now().getTime() - enqueuedAt <= SAFE_SEND_MS;
    };

  async function sendCompact(home: string, entry: CompactionEntry, paseo: unknown, first: boolean): Promise<"sent" | "queued" | "waiting"> {
    const text = compactCommandOf(entry.provider);
    // Before the send: the collector must find it when the compaction's turn is recorded.
    storeOf(home).logSend(entry.agentId, text, entry.id);
    const item: BatchItem = { key: entry.id, line: text, isCurrent: currentAt(entry.id, now().getTime(), first), ...(first ? { first } : {}) };
    const [outcome] = await queue.enqueueBatch(entry.agentId, batch, [item], paseo as NoticePaseo | undefined);
    return outcome === "sent" || outcome === "queued" ? outcome : "waiting";
  }

  async function sendBrief(home: string, entry: CompactionEntry, compactedAt: string, paseo: unknown): Promise<void> {
    const brief = stateBriefOf(entry, home, deps.redactEnv ?? process.env);
    const store = storeOf(home);
    store.logSend(entry.agentId, brief, entry.id);
    const at = now().toISOString();
    store.update(entry.id, (current) => ({ ...current, state: "done", compactedAt, briefAt: at, endedAt: at }));
    // Delivery line design §6.6: the brief goes before anything queued meanwhile.
    const outcome = await queue.enqueue(entry.agentId, STATE_NOTICE_MARKER, brief, paseo as NoticePaseo | undefined, undefined, { first: true });
    if (outcome === "dropped") log(`[paseo-bm] the BM-STATE brief of compaction ${entry.id} could not be delivered to ${entry.agentId}.`);
  }

  /**
   * A Main's turn with no pending compaction that crosses its threshold
   * (mission runtime design §3.3, missions design §9.5): a `waiting`
   * compaction, in place, by its real context and without a cap — when the
   * provider the turn shows compacts. Null otherwise, and
   * for every agent that is no open mission's Main.
   */
  function start(home: string, store: CompactionStore, record: TraceRecord): CompactionEntry | null {
    if (!isMissionMain(home, record.agentId)) return null;
    const settings = readCoordinationSettings({ home, log });
    const provider = turnProviderOf(record);
    if (!mainCompactionOnFor(provider)) return null;
    const crossing = mainCrossingOf(record, settings);
    if (crossing === null) return null;
    return store.add({
      workspaceId: record.workspaceId,
      requestId: null,
      agentId: record.agentId,
      role: "manager",
      provider: provider as CompactionEntry["provider"],
      interventionId: null,
      reason: shorten(crossingWordsOf(crossing), MAX_COMPACTION_REASON_CHARS),
    });
  }

  /**
   * Delivery line design §6.6: this turn's real context is at least
   * `MAINTENANCE_CEILING_FACTOR` × its threshold, or the compaction has waited
   * `MAINTENANCE_WAIT_MS.compact`; or it reached its ceiling at an earlier turn
   * end (`ceilingAt`), which holds until it runs.
   */
  function atCeiling(home: string, entry: CompactionEntry, record: TraceRecord): boolean {
    if (entry.ceilingAt !== undefined) return true;
    if (now().getTime() - (timeOrNull(entry.requestedAt) ?? now().getTime()) >= MAINTENANCE_WAIT_MS.compact) return true;
    const settings = readCoordinationSettings({ home, log });
    return atMaintenanceCeiling(mainCrossingOf(record, settings), settings);
  }

  return {
    queue,

    async turnRecorded(_event, record, paseo) {
      try {
        // ADR-053 decision 6: a Worker is never compacted; rollover keeps its session small.
        if (record === null || record === undefined || record.role !== "manager") return;
        const home = homeOf();
        if (home === null) return;
        const store = storeOf(home);
        store.expire();
        const entry = pendingCompactionOf(store.list(), record.agentId, now()) ?? start(home, store, record);
        if (entry === null) return;
        if (entry.state === "compacting") {
          const compactedAt = compactedIn(record, entry.sentAt);
          if (compactedAt !== null) await sendBrief(home, entry, compactedAt, paseo);
          return;
        }
        if (!onFor(home, entry)) {
          store.update(entry.id, (current) => endedEntry(current, "off", now().toISOString()));
          return;
        }
        const ceiling = atCeiling(home, entry, record);
        if (ceiling && entry.ceilingAt === undefined) {
          const at = now().toISOString();
          store.update(entry.id, (current) => (current.state === "waiting" && current.ceilingAt === undefined ? { ...current, ceilingAt: at } : current));
        }
        // A Main's idle moment is its safe point; below the ceiling, it waits for a quiet queue.
        if (!ceiling && othersQueued(queue, entry.agentId)) return;
        await sendCompact(home, entry, paseo, ceiling);
      } catch (error) {
        log(`[paseo-bm] could not advance a compaction after a turn of ${record?.agentId ?? "an agent"}: ${errorText(error)}`);
      }
    },
  };
}
