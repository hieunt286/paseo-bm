/**
 * Size rollover (delivery line design §2.6; ADR-035 decision 1; ADR-053
 * decision 6): a bound request that grew past the owner's figures ends, and
 * its work goes on as a continuation. Rollover is the one way a Worker's
 * session stays small: Worker compaction and handoff are removed (ADR-053).
 *
 * Two checks ask for it, each for the request's newest Worker:
 *
 * - **During a running turn** (`createRolloverWatch`, once a minute on the
 *   stall pass): the context Paseo shows for a running bound Worker
 *   (`lastUsage.contextWindowUsedTokens`, which the daemon updates at each of
 *   the provider's usage reports) is read against `rollover.contextTokens`.
 *   At it, with nothing asked of the request yet, `BM-ROLLOVER soft` is
 *   steered into the running turn; at `rollover.ceilingFactor` × it, with no
 *   `now` asked of this Worker, `BM-ROLLOVER now` (never deferred for a
 *   review, ADR-046). The steer is the owner's words' path (ADR-038; the
 *   notice queue's `steer`), and only when its guards hold — a Claude or Codex
 *   Worker in a running turn with a turn id; an idle Worker is never steered,
 *   the turn-end check covers it. When Paseo refuses the steer or it cannot be
 *   made, nothing is noted: the turn-end check stays, and the Worker is tried
 *   again at most once every `ROLLOVER_STEER_EVERY_MS`. When the queue could
 *   not try the steer (its delivery to the Worker under way, an unreadable
 *   snapshot), the notice waits for the turn end and is noted only if it goes
 *   then; meanwhile the next minute tries the steer again.
 * - **At each recorded turn** (`rolloverTurnRecorded`, the collector's
 *   `onRecorded`): the request's figures — beads closed in its reports, its
 *   Worker turns, its tokens read, and that turn's own context (ADR-036,
 *   §17.3) — are compared with `rollover.*`:
 *   - **Soft**: one figure reached queues `BM-ROLLOVER soft` once per request.
 *     A Worker that waits by structure (§6.4) gets it at a turn end after its
 *     wake; one that reported `blocked` while it was queued has it held at the
 *     send (`holdsAtSend`), forgotten, and asked again at a later turn end.
 *   - **Now**: `rollover.ceilingFactor` × one figure, or a soft notice that has
 *     waited `MAINTENANCE_WAIT_MS.rollover` (30 minutes) without the request
 *     rolling over (the time ceiling, ADR-051 decision 2), queues `BM-ROLLOVER now`,
 *     once, at once (`rollover-now` is on the wake gate's always-at-once list),
 *     ahead of what is queued for the Worker (`first`, the maintenance
 *     ceiling's order, §6.6). It never waits for a review: `finished` with
 *     `remaining` is then accepted, and the batch goes onto the continuation
 *     (ADR-046). It is the current Worker's: a later Worker of the request is
 *     asked again, whatever its own figures (a stored `now` from an older
 *     build, which names no Worker, is not).
 *
 * The request's registry entry keeps the newest notice (`rolloverAsked`),
 * whichever check asked it, so each level is asked once.
 * `bm_report` reads it: a `finished` with `remaining` then opens the size
 * continuation (`deliver-tools.ts`, `continuation.ts`).
 *
 * Nothing here throws: a failure is one log line.
 */
import { join } from "node:path";
import type { TraceRecord } from "../shared/contracts";
import { MAINTENANCE_WAIT_MS, type CoordinationSettings } from "../shared/coordination";
import { requestTokensReadOf } from "../shared/handoff";
import { ROLLOVER_NOTICE_MARKER } from "../shared/notices";
import { listAllAgents, roleOfProvider } from "./agent-role";
import { createAlertStore } from "./alert-store";
import { aliasBases } from "./alias-bases";
import { readCoordinationSettings } from "./coordination-rpc";
import { TRACES_DIR_NAME } from "./data-home";
import { createMissionRoster, requestIndexOf } from "./mission-roster";
import { createMissionStore } from "./mission-store";
import { STEER_PROVIDERS, noticeQueue, steerRefusalOf, type NoticeAgentSnapshot, type NoticeOutcome, type NoticePaseo, type NoticeQueue } from "./notice-queue";
import { providerId } from "./provider-id";
import { createRequestRegistry, isBoundRequest, knownRequestIdOf, type RegisteredRequest } from "./request-registry";
import { errorText } from "./rpc-kit";
import { readRecords } from "./trace-store";
import { gatedWaitOf, holdsAtSend, wakeGate } from "./wake-gate";
import { chainOf, locateRequest } from "./waits";

export type RolloverLevel = "soft" | "now";

/**
 * A request's size (§2.6): beads closed in its reports, its Worker turns, its
 * tokens read, and (§17.3) the context of the Worker's turn being judged —
 * null when that turn's provider reported none.
 */
export interface RolloverFigures {
  beads: number;
  turns: number;
  tokens: number;
  context: number | null;
}

/**
 * The figures of `requestId` in its workspace's turn records. `turn` is the
 * recorded turn being judged: its `contextUsed` (the field the Main's
 * compaction reads, mission runtime design §3.1) is the context figure — that
 * turn's own, never a sum over turns. Pure.
 */
export function rolloverFiguresOf(records: readonly TraceRecord[], requestId: string, turn: Pick<TraceRecord, "usage"> | null = null): RolloverFigures {
  const own = records.filter((record) => record.requestId === requestId);
  const beads = new Set(own.flatMap((record) => record.reports.filter((report) => (report.requestId ?? requestId) === requestId).flatMap((report) => report.beadsClosed)));
  return {
    beads: beads.size,
    turns: own.filter((record) => record.role === "worker").length,
    tokens: requestTokensReadOf(records, requestId, null) ?? 0,
    context: turn?.usage?.contextUsed ?? null,
  };
}

/**
 * The notice a request's figures call for (§2.6): `now` at `ceilingFactor` ×
 * any figure, else `soft` at any figure, with the figure's words; null below
 * them all. Rollover is always on (ADR-053 decision 8). Pure.
 */
export function rolloverCrossingOf(figures: RolloverFigures, settings: Pick<CoordinationSettings, "rollover">): { level: RolloverLevel; figure: string } | null {
  const { rollover } = settings;
  const parts = [
    { value: figures.beads, at: rollover.beads, words: `${figures.beads} beads closed` },
    { value: figures.turns, at: rollover.turns, words: `${figures.turns} turns` },
    { value: figures.tokens, at: rollover.tokens, words: `${Math.round(figures.tokens / 1_000_000)}M tokens read` },
    { value: figures.context ?? 0, at: rollover.contextTokens, words: `context ${Math.round((figures.context ?? 0) / 1_000)}k` },
  ];
  const hard = parts.find((part) => part.value >= part.at * rollover.ceilingFactor);
  if (hard !== undefined) return { level: "now", figure: hard.words };
  const soft = parts.find((part) => part.value >= part.at);
  return soft === undefined ? null : { level: "soft", figure: soft.words };
}

/** What a `now` of the time ceiling adds to the soft notice's figure (§6.6). */
const WAITED_WORDS = `, then ${MAINTENANCE_WAIT_MS.rollover / 60_000} minutes without rolling over`;

/**
 * The time ceiling (§6.6, ADR-051 decision 2): a `soft` asked at least
 * `MAINTENANCE_WAIT_MS.rollover` before `now` of a request that has not rolled
 * over (not finished, no continuation) calls for `now`, its figure the soft
 * one's and the wait. Null otherwise, a `now` already asked included: asking
 * a stored `now` again of a later Worker is `rolloverTurnRecorded`'s (ADR-046).
 * Pure.
 */
export function rolloverWaitedOf(request: Pick<RegisteredRequest, "finishedAt" | "continuedBy" | "rolloverAsked">, now: Date): { level: "now"; figure: string } | null {
  const asked = request.rolloverAsked;
  if (asked?.level !== "soft" || request.finishedAt !== null || request.continuedBy !== undefined) return null;
  const at = Date.parse(asked.at);
  return Number.isFinite(at) && now.getTime() - at >= MAINTENANCE_WAIT_MS.rollover ? { level: "now", figure: `${asked.figure}${WAITED_WORDS}` } : null;
}

/** The `BM-ROLLOVER` notice (§2.6). Pure. */
export function rolloverNoticeOf(level: RolloverLevel, requestId: string, figure: string): string {
  return [
    `${ROLLOVER_NOTICE_MARKER} ${level}`,
    `From the paseo-bm plugin, not the owner: request ${requestId} reached ${figure}.`,
    level === "soft"
      ? "Finish the bead in progress, review as your tier says, and report `finished` with `remaining`; paseo-bm opens the continuation."
      : "Report `finished` with `remaining` at the end of this turn; put the work in progress in `remaining`.",
  ].join("\n");
}

export interface RolloverDeps {
  queue?: Pick<NoticeQueue, "enqueue">;
  now?: () => Date;
  log?: (message: string) => void;
}

/** The Worker a notice goes to, and the request it is noted on (its registry entry's workspace). */
interface RolloverTarget {
  workspaceId: string;
  requestId: string;
  agentId: string;
}

/**
 * Queues the notice `crossing` calls for to `target`'s Worker and notes it on
 * the request (`rolloverAsked`), as both checks do: `now` ahead of what is
 * queued (§6.6); `soft` held at the send when the wake gate holds then, and
 * forgotten (§6.4). Nothing is noted when it was dropped or held.
 *
 * `steer` (the in-turn check, ADR-053 decision 6): into the Worker's running
 * turn when the notice queue's steer guards hold. The queue tries the steer
 * only then; when it cannot (its delivery to the Worker is under way, or the
 * snapshot cannot be read) it keeps the notice for the turn end (`queued`).
 * Such a notice is noted only once it goes (`onSent`), so the in-turn check
 * tries the steer again a minute later; a steer that goes replaces it. A
 * notice steered in, sent at once, or (without `steer`) queued is noted now.
 *
 * Returns the queue's outcome, or `"held"`. Throws only what the stores throw.
 */
async function askRollover(
  home: string,
  target: RolloverTarget,
  crossing: { level: RolloverLevel; figure: string },
  paseo: unknown,
  deps: { queue: Pick<NoticeQueue, "enqueue">; now: () => Date; log: (message: string) => void; steer?: boolean },
): Promise<NoticeOutcome | "held"> {
  const { workspaceId, requestId, agentId } = target;
  const { log } = deps;
  const text = rolloverNoticeOf(crossing.level, requestId, crossing.figure);
  const askedAt = (at: Date) => ({ level: crossing.level, figure: crossing.figure, at: at.toISOString(), ...(crossing.level === "now" ? { workerId: agentId } : {}) });
  const asked = askedAt(deps.now());
  const hint = { workspaceId, requestId };
  let heldNow = false;
  // §6.4: a soft notice the gate holds at its send (the Worker reported `blocked` meanwhile) is forgotten, to be asked again.
  const onHeld = (): void => {
    heldNow = true;
    try {
      const current = createRequestRegistry(home, { log }).get(workspaceId, requestId)?.rolloverAsked;
      if (current?.level === "soft" && current.at === asked.at) createRequestRegistry(home, { log }).noteRolloverAsked(workspaceId, requestId, null);
    } catch (error) {
      log(`[paseo-bm] could not forget the held rollover notice of request ${requestId}: ${errorText(error)}`);
    }
  };
  // §6.6: the hard notice goes before what is queued, as maintenance at its ceiling does.
  const options = {
    ...(crossing.level === "now" ? { first: true } : { isHeld: holdsAtSend(home, agentId, "rollover-soft", [], hint, { log }) }),
    ...(deps.steer === true ? { steer: true } : {}),
  };
  // A steer the queue kept for the turn end is noted when it goes, never before (set once the enqueue answered `queued`).
  let noteWhenSent = false;
  const onSent = (): void => {
    if (!noteWhenSent) return;
    noteWhenSent = false;
    try {
      createRequestRegistry(home, { log }).noteRolloverAsked(workspaceId, requestId, askedAt(deps.now()));
    } catch (error) {
      log(`[paseo-bm] could not note the rollover notice sent to ${agentId} at its turn end: ${errorText(error)}`);
    }
  };
  const callbacks = {
    ...(crossing.level === "now" ? {} : { onHeld }),
    ...(deps.steer === true ? { onSent } : {}),
  };
  const outcome = await deps.queue.enqueue(agentId, ROLLOVER_NOTICE_MARKER, text, paseo as NoticePaseo | undefined, Object.keys(callbacks).length === 0 ? undefined : callbacks, options);
  if (heldNow) return "held";
  if (outcome === "dropped") return outcome;
  if (deps.steer === true && outcome === "queued") {
    noteWhenSent = true;
    return outcome;
  }
  createRequestRegistry(home, { log }).noteRolloverAsked(workspaceId, requestId, asked);
  return outcome;
}

/** Whether the wake gate keeps the notice from `agentId` now (§6.4): a soft one while it waits by structure, a `now` only when the gate holds it. */
function gateHolds(home: string, target: RolloverTarget, level: RolloverLevel): boolean {
  const hint = { workspaceId: target.workspaceId, requestId: target.requestId };
  return level === "soft" ? gatedWaitOf(home, target.agentId, hint) !== null : wakeGate(home, target.agentId, "rollover-now", [], hint).action === "hold";
}

/**
 * One recorded turn (the collector's `onRecorded`): the notice the turn's
 * bound request now calls for, queued to its newest Worker and noted on the
 * request. Returns the level queued, or null. Never rejects.
 */
export async function rolloverTurnRecorded(home: string, record: TraceRecord | null | undefined, paseo: unknown, deps: RolloverDeps = {}): Promise<RolloverLevel | null> {
  const log = deps.log ?? ((message: string) => console.warn(message));
  if (record?.role !== "worker" || record.requestId === null) return null;
  const { workspaceId, requestId, agentId } = record;
  try {
    const registry = createRequestRegistry(home, { log });
    const request = registry.get(workspaceId, requestId);
    if (!isBoundRequest(request) || request.finishedAt !== null || request.workerIds.at(-1) !== agentId || (request.rolloverAsked?.level === "now" && (request.rolloverAsked.workerId ?? agentId) === agentId)) return null;
    const records = readRecords({ tracesDir: join(home, TRACES_DIR_NAME) }, workspaceId).records;
    const settings = readCoordinationSettings({ home, log });
    const now = deps.now?.() ?? new Date();
    let crossing = rolloverCrossingOf(rolloverFiguresOf(records, requestId, record), settings);
    // A figure at its ceiling says `now` in its own words. Else ADR-046: a `now` that reached an earlier Worker (the guard
    // above excludes the one it reached) is asked again of this one, whatever its figures — that Worker was replaced before
    // it could finish; else §6.6: a soft notice that waited the time ceiling says `now`.
    const stored = request.rolloverAsked;
    if (crossing?.level !== "now") crossing = (stored?.level === "now" ? { level: "now" as const, figure: stored.figure } : null) ?? rolloverWaitedOf(request, now) ?? crossing;
    if (crossing === null || (crossing.level === "soft" && request.rolloverAsked !== undefined)) return null;
    const target = { workspaceId, requestId, agentId };
    if (gateHolds(home, target, crossing.level)) return null;
    const outcome = await askRollover(home, target, crossing, paseo, { queue: deps.queue ?? noticeQueue, now: () => now, log });
    return outcome === "dropped" || outcome === "held" ? null : crossing.level;
  } catch (error) {
    log(`[paseo-bm] could not check the size of request ${requestId}: ${errorText(error)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// A stopped chain's alert (ADR-053 decision 6, `continuation.ts`'s guard).
// ---------------------------------------------------------------------------

/**
 * Clears each open `rollover-stopped` alert whose request no longer needs the
 * owner: it has a continuation (the Main continued it), its chain was
 * superseded (a newer request of the same chain that does not continue it),
 * its mission's roster stopped it, its Main created a new Worker in the same
 * mission after the alert (a request of the mission created since: the step
 * split, or done another way), its mission is closed, or paseo-bm no longer
 * knows it. Returns the cleared keys. Never throws: a store that cannot be
 * read clears nothing.
 */
export function clearSettledRolloverStops(home: string, deps: { now?: () => Date; log?: (message: string) => void } = {}): string[] {
  const log = deps.log ?? ((message: string) => console.warn(message));
  try {
    const alerts = createAlertStore(home, deps.now === undefined ? {} : { now: deps.now });
    const open = alerts.list({ open: true, kinds: ["rollover-stopped"] });
    if (open.length === 0) return [];
    const registry = createRequestRegistry(home, { log });
    const settled = new Set(
      open
        .filter((alert) => {
          const located = locateRequest(home, alert.subject, alert.workspaceId, registry);
          if (located === null || located.request.continuedBy !== undefined) return true;
          // The chain superseded: a request of the same chain that is neither this one nor one it continues.
          const root = located.request.chainRootId ?? located.request.requestId;
          const own = new Set(chainOf(home, alert.subject, located.workspaceId, registry));
          if (registry.list(located.workspaceId).some((request) => !own.has(request.requestId) && (request.chainRootId ?? request.requestId) === root)) return true;
          const place = requestIndexOf(home, alert.subject);
          if (place === null) return false;
          const roster = createMissionRoster(home);
          if (roster.get(place.missionId, alert.subject)?.state === "stopped") return true;
          // The Main created a new Worker in the mission after the alert.
          const raisedAt = Date.parse(alert.since);
          if (Number.isFinite(raisedAt) && roster.list(place.missionId).some((entry) => !own.has(entry.requestId) && Date.parse(entry.createdAt) > raisedAt)) return true;
          return createMissionStore(home).get(place.missionId)?.state === "closed";
        })
        .map((alert) => alert.key),
    );
    return settled.size === 0 ? [] : alerts.clearWhere((alert) => settled.has(alert.key));
  } catch (error) {
    log(`[paseo-bm] could not clear the settled rollover-stopped alerts: ${errorText(error)}`);
    return [];
  }
}

// ---------------------------------------------------------------------------
// During a running turn (ADR-053 decision 6).
// ---------------------------------------------------------------------------

/** One Worker's in-turn steer is tried at most this often (simplification plan §4 item 5): the stall pass's minute. */
export const ROLLOVER_STEER_EVERY_MS = 60_000;

/**
 * The notice a running Worker's context calls for (ADR-053 decision 6), in
 * `rolloverCrossingOf`'s words: `now` at `ceilingFactor` × `contextTokens`
 * unless a `now` was asked of this Worker; `soft` at `contextTokens` while
 * nothing was asked of the request. Null below, or after that. Pure.
 */
export function inTurnCrossingOf(
  context: number,
  request: Pick<RegisteredRequest, "rolloverAsked">,
  workerId: string,
  settings: Pick<CoordinationSettings, "rollover">,
): { level: RolloverLevel; figure: string } | null {
  const crossing = rolloverCrossingOf({ beads: 0, turns: 0, tokens: 0, context }, settings);
  const asked = request.rolloverAsked;
  if (crossing?.level === "now") return asked?.level === "now" && (asked.workerId ?? workerId) === workerId ? null : crossing;
  return crossing?.level === "soft" && asked === undefined ? crossing : null;
}

/** The fields of an `agents.list` entry the watch reads; `PaseoAgent` is structurally assignable. */
export interface RunningAgentSnapshot extends NoticeAgentSnapshot {
  id: string;
  workspaceId?: string | null;
  labels?: Record<string, string> | null;
  lastUsage?: { contextWindowUsedTokens?: number | null } | null;
}

/** The SDK slice the watch uses: the agents' list, and the notice queue's steer (`ref().refresh()`, `ref().send()`). */
export interface RolloverWatchPaseo extends NoticePaseo {
  agents: NoticePaseo["agents"] & {
    list(options: { filter: Record<string, unknown>; page: { limit: number; cursor?: string } }): Promise<{
      entries: Array<Record<string, unknown>>;
      pageInfo?: { nextCursor: string | null; hasMore: boolean };
    }>;
  };
}

/** What one Worker's look came to: the notice's outcome, or why nothing was sent (`held`: the wake gate; `unsteerable`: a steer guard). */
export interface RolloverSteer {
  workerId: string;
  workspaceId: string;
  requestId: string;
  level: RolloverLevel;
  context: number;
  outcome: NoticeOutcome | "held" | "unsteerable";
}

export interface RolloverWatchDeps {
  /** The notice queue whose steer it uses; the plugin's shared one by default. */
  queue?: Pick<NoticeQueue, "enqueue">;
  now?: () => Date;
  log?: (message: string) => void;
  /** The base provider of a provider id (`bm-worker` → `claude`), for the steer's guard; the aliases' `extends` by default. */
  baseOf?: (paseo: unknown, provider: string | null | undefined) => Promise<string | null>;
}

export interface RolloverWatch {
  /**
   * One look at every running bound Worker (the stall pass, once a minute):
   * the notice its context calls for, steered into its running turn when the
   * steer's guards hold, and noted on its request. Returns one line per
   * Worker it tried. First, without a handle too, the `rollover-stopped`
   * alerts whose request was continued, stopped or closed are cleared
   * (`clearSettledRolloverStops`). Never rejects.
   */
  pass(home: string, paseo: unknown): Promise<RolloverSteer[]>;
}

/** A Worker's context in the snapshot: the provider's newest report, or null when it reported none. */
function contextOf(agent: RunningAgentSnapshot): number | null {
  const used = agent.lastUsage?.contextWindowUsedTokens;
  return typeof used === "number" && Number.isFinite(used) && used >= 0 ? used : null;
}

/** A provider id's base: a base itself, else its alias's `extends` (one config read per pass); null when not known. */
async function defaultBaseOf(paseo: unknown, provider: string | null | undefined, bases: () => Promise<Record<string, string>>): Promise<string | null> {
  const id = providerId(provider);
  if (id === null) return null;
  if (STEER_PROVIDERS.includes(id)) return id;
  return (await bases())[id] ?? null;
}

export function createRolloverWatch(deps: RolloverWatchDeps = {}): RolloverWatch {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const now = deps.now ?? (() => new Date());
  /** When each Worker was last tried at each level (`<agentId>:<level>`), so a refused steer is tried again at most once a minute. */
  const tried = new Map<string, number>();

  async function runningWorkersOf(paseo: RolloverWatchPaseo): Promise<RunningAgentSnapshot[]> {
    const listed = await listAllAgents(
      async (options) => {
        const result = await paseo.agents.list(options);
        // Entries are `{ agent }` on the SDK; older fakes hand the agent itself.
        return {
          entries: result.entries.map((entry) => ({ agent: (entry["agent"] ?? entry) as unknown as RunningAgentSnapshot })),
          ...(result.pageInfo === undefined ? {} : { pageInfo: result.pageInfo }),
        };
      },
      { statuses: ["running"], includeArchived: false } as Record<string, unknown>,
    );
    // The filter is the daemon's to honour; the watch checks for itself.
    return listed.filter((agent) => typeof agent?.id === "string" && agent.status === "running" && (agent.archivedAt ?? null) === null && roleOfProvider(agent.provider) === "worker");
  }

  return {
    async pass(home, paseo) {
      const steers: RolloverSteer[] = [];
      clearSettledRolloverStops(home, { now, log });
      try {
        const handle = paseo as RolloverWatchPaseo | null | undefined;
        if (typeof handle?.agents?.list !== "function" || typeof handle.agents.ref !== "function") return steers;
        const settings = readCoordinationSettings({ home, log });
        const running = await runningWorkersOf(handle);
        const at = now();
        const runningIds = new Set(running.map((agent) => agent.id));
        for (const key of [...tried.keys()]) if (!runningIds.has(key.slice(0, key.lastIndexOf(":")))) tried.delete(key);
        let bases: Promise<Record<string, string>> | null = null;
        const basesOnce = (): Promise<Record<string, string>> => (bases ??= aliasBases(handle));
        const baseOf = deps.baseOf ?? ((paseoHandle: unknown, provider: string | null | undefined) => defaultBaseOf(paseoHandle, provider, basesOnce));
        const registry = createRequestRegistry(home, { log });
        for (const agent of running) {
          const context = contextOf(agent);
          if (context === null || context < settings.rollover.contextTokens) continue;
          // Design §16.4: the `bm.requestId` label as far as the plugin trusts it; the registry below must agree.
          const requestId = knownRequestIdOf({ id: agent.id, workspaceId: agent.workspaceId ?? null, labels: agent.labels ?? null }, { home, log });
          if (requestId === null) continue;
          const located = locateRequest(home, requestId, agent.workspaceId ?? null, registry);
          const request = located?.request ?? null;
          if (located === null || !isBoundRequest(request) || request.finishedAt !== null || request.workerIds.at(-1) !== agent.id) continue;
          const crossing = inTurnCrossingOf(context, request, agent.id, settings);
          if (crossing === null) continue;
          const triedKey = `${agent.id}:${crossing.level}`;
          const last = tried.get(triedKey);
          if (last !== undefined && at.getTime() - last < ROLLOVER_STEER_EVERY_MS) continue;
          tried.set(triedKey, at.getTime());
          const target = { workspaceId: located.workspaceId, requestId, agentId: agent.id };
          const line = { workerId: agent.id, workspaceId: located.workspaceId, requestId, level: crossing.level, context };
          try {
            if (gateHolds(home, target, crossing.level)) {
              steers.push({ ...line, outcome: "held" });
              continue;
            }
            // Never into an idle turn, nor one the steer cannot reach: the turn-end check stays, and the next pass tries again.
            const text = rolloverNoticeOf(crossing.level, requestId, crossing.figure);
            if (steerRefusalOf(agent, text, await baseOf(handle, agent.provider)) !== null) {
              steers.push({ ...line, outcome: "unsteerable" });
              continue;
            }
            const outcome = await askRollover(home, target, crossing, handle, { queue: deps.queue ?? noticeQueue, now, log, steer: true });
            steers.push({ ...line, outcome });
            if (outcome === "dropped") log(`[paseo-bm] could not steer BM-ROLLOVER ${crossing.level} into Worker ${agent.id}'s turn (request ${requestId}); its turn end asks again.`);
          } catch (error) {
            log(`[paseo-bm] could not check the running Worker ${agent.id} of request ${requestId} for its size: ${errorText(error)}`);
          }
        }
      } catch (error) {
        log(`[paseo-bm] could not check the running Workers for their size: ${errorText(error)}`);
      }
      return steers;
    },
  };
}
