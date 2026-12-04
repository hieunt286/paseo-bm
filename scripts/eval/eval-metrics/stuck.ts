/**
 * M-45, stuck work (simplification plan §1, ADR-053 decision 2): how long a
 * stalled request waits for its Worker's next turn, and how many stalls are
 * left alone for 24 hours. Read from the stores alone, whichever build wrote
 * them:
 *
 * - **This build** keeps one record per stalled request in
 *   `inbox/stalls.json` (`plugin/server/stall-store.ts`): an open stall has
 *   its start (`stall.since`) and its Worker; a closed one keeps only its
 *   last prompt (`lastPrompt`, step 1, sent at the stall's first pass) and
 *   when it was last written (`updatedAt`, its end), so it is dated by its
 *   prompt (`byPrompt`, approximate). The store drops a closed record 24 hours
 *   after its last write. Its `request-stalled` alert is step 3, the owner's
 *   (`ownerAlerts`).
 * - **0.9.0** kept a stall as a `request-stalled` Inbox alert
 *   (`inbox/alerts.json`): raised when the stall was found, cleared on
 *   progress. An alert inside a stall this build recorded is that stall's step
 *   3, not a stall of its own.
 * - **Older builds** kept stall keys in `orchestrator/stalls.json`
 *   (`<workspaceId>::<requestKey>::<reason>`, `raisedAt` to `clearedAt`); 0.9.0
 *   kept only its `danger-open` allowances there, which are no stalls.
 *
 * A stall counts when its start is in the window. Its Worker's next turn is
 * the first trace record, started at or after the stall's start, of its Worker
 * when known, else of any Worker of its request in its workspace. A stall is
 * left alone when no such turn came within 24 hours, and it did not end
 * within them either, as far as the stores reach: the window's end, else the
 * newest time any of these inputs holds.
 *
 * Pure: no Node and no React Native imports.
 */
import { z } from "zod";
import type { TraceRecord } from "../../../plugin/shared/contracts";
import { timeOrNull } from "../../../plugin/shared/time";
import { percentile, recordStart, within, workspaceOfStallKey } from "./helpers";
import { stallEntrySchema } from "./legacy-records";
import { DANGER_OPEN_KEY } from "./orchestrator";
import type { EvalScope } from "./scope";
import type { EvalInput, EvalMetrics, EvalUnknowns } from "./types";

/** How long a stall may wait for its Worker before it counts as left alone (plan §1). */
export const LEFT_ALONE_MS = 24 * 3_600_000;

/** The fields of an `inbox/stalls.json` record M-45 reads (`stall-store.ts`). */
const stallRecordSchema = z.object({
  workspaceId: z.string().min(1),
  requestKey: z.string().min(1),
  stall: z.object({ since: z.string(), workerId: z.string().min(1).nullable() }).nullable(),
  lastPrompt: z.object({ workerId: z.string().min(1), at: z.string() }).nullable(),
  updatedAt: z.string(),
});

/** The fields of a `request-stalled` alert M-45 reads (`shared/alerts.ts`). */
const stallAlertSchema = z.object({
  workspaceId: z.string().min(1).nullable(),
  kind: z.literal("request-stalled"),
  subject: z.string().min(1),
  since: z.string(),
  clearedAt: z.string().nullable(),
});

/** One stall: its request, when it began and ended (null: still open), its Worker when known. */
interface Stall {
  workspaceId: string;
  requestKey: string;
  start: number;
  end: number | null;
  workerId: string | null;
  /** Dated by its step-1 prompt: a closed record of this build. */
  byPrompt: boolean;
}

/** The request key of an older build's stall key, between its workspace and its reason; null when the key has none. */
function requestKeyOfLegacy(key: string): string | null {
  const parts = key.split("::");
  return parts.length >= 2 && parts[1] !== "" ? parts[1]! : null;
}

/** True when `at` falls within `stall`, its end open or not. */
const covers = (stall: Stall, workspaceId: string, requestKey: string, at: number): boolean =>
  stall.workspaceId === workspaceId && stall.requestKey === requestKey && at >= stall.start && (stall.end === null || at <= stall.end);

/** The first Worker turn of `stall` started at or after its start, as its start time; null when none. */
function nextWorkerTurn(stall: Stall, workers: readonly TraceRecord[]): number | null {
  let first: number | null = null;
  for (const record of workers) {
    if (record.workspaceId !== stall.workspaceId) continue;
    if (stall.workerId !== null ? record.agentId !== stall.workerId : record.requestId !== stall.requestKey) continue;
    const start = recordStart(record);
    if (start !== null && start >= stall.start && (first === null || start < first)) first = start;
  }
  return first;
}

/** M-45 (module comment). */
export function m45Of(scope: EvalScope, input: Pick<EvalInput, "stalls" | "stallRecords" | "stallAlerts">, unknowns: EvalUnknowns): EvalMetrics["m45"] {
  const stalls: Stall[] = [];
  const times: number[] = [];
  const seen = (...values: Array<number | null>): void => {
    for (const value of values) if (value !== null) times.push(value);
  };

  for (const raw of input.stallRecords ?? []) {
    const parsed = stallRecordSchema.safeParse(raw);
    if (!parsed.success) {
      unknowns.invalidStallEntries += 1;
      continue;
    }
    const record = parsed.data;
    const updatedAt = timeOrNull(record.updatedAt);
    seen(updatedAt);
    if (record.stall !== null) {
      const since = timeOrNull(record.stall.since);
      if (since === null) unknowns.invalidStallEntries += 1;
      else stalls.push({ workspaceId: record.workspaceId, requestKey: record.requestKey, start: since, end: null, workerId: record.stall.workerId, byPrompt: false });
    } else if (record.lastPrompt !== null) {
      const prompted = timeOrNull(record.lastPrompt.at);
      if (prompted === null) unknowns.invalidStallEntries += 1;
      else stalls.push({ workspaceId: record.workspaceId, requestKey: record.requestKey, start: prompted, end: updatedAt, workerId: record.lastPrompt.workerId, byPrompt: true });
    }
  }

  for (const key of Object.keys(input.stalls ?? {}).sort()) {
    if (DANGER_OPEN_KEY.test(key)) continue;
    const parsed = stallEntrySchema.safeParse(input.stalls?.[key]);
    const workspaceId = workspaceOfStallKey(key);
    const requestKey = requestKeyOfLegacy(key);
    const start = parsed.success ? timeOrNull(parsed.data.raisedAt) : null;
    // A7 counts a key it cannot read; this reads the same keys, so it does not count them again.
    if (!parsed.success || workspaceId === null || requestKey === null || start === null) continue;
    const end = timeOrNull(parsed.data.clearedAt);
    seen(start, end, timeOrNull(parsed.data.lastSeenAt));
    stalls.push({ workspaceId, requestKey, start, end, workerId: null, byPrompt: false });
  }

  // 0.9.0's stalls, and this build's step 3: an alert inside a recorded stall is its step, else a stall of its own.
  const recorded = [...stalls];
  let ownerAlerts = 0;
  for (const raw of input.stallAlerts ?? []) {
    const parsed = stallAlertSchema.safeParse(raw);
    const since = parsed.success ? timeOrNull(parsed.data.since) : null;
    const workspaceId = parsed.success ? parsed.data.workspaceId : null;
    if (!parsed.success || since === null || workspaceId === null) {
      unknowns.invalidStallEntries += 1;
      continue;
    }
    const requestKey = parsed.data.subject;
    const cleared = timeOrNull(parsed.data.clearedAt);
    seen(since, cleared);
    if (within(since, scope.bounds)) ownerAlerts += 1;
    if (recorded.some((stall) => covers(stall, workspaceId, requestKey, since))) continue;
    stalls.push({ workspaceId, requestKey, start: since, end: cleared, workerId: null, byPrompt: false });
  }

  const workers = scope.records.filter((record) => record.role === "worker");
  for (const record of scope.records) seen(timeOrNull(record.at));
  const horizon = scope.bounds.until ?? (times.length === 0 ? null : Math.max(...times));
  const counted = stalls.filter((stall) => within(stall.start, scope.bounds));
  const waits: number[] = [];
  let withoutNextTurn = 0;
  let leftAlone = 0;
  for (const stall of counted) {
    const next = nextWorkerTurn(stall, workers);
    if (next === null) withoutNextTurn += 1;
    else waits.push((next - stall.start) / 60_000);
    const deadline = stall.start + LEFT_ALONE_MS;
    const movedInTime = next !== null && next < deadline;
    const endedInTime = stall.end !== null && stall.end < deadline;
    if (!movedInTime && !endedInTime && horizon !== null && horizon >= deadline) leftAlone += 1;
  }
  return {
    stallStoreIncluded: input.stallRecords !== undefined,
    alertsIncluded: input.stallAlerts !== undefined,
    stalls: counted.length,
    byPrompt: counted.filter((stall) => stall.byPrompt).length,
    toNextWorkerTurnMinutes: { p50: percentile(waits, 50), p90: percentile(waits, 90), max: waits.length === 0 ? null : Math.max(...waits) },
    withoutNextTurn,
    leftAlone24h: leftAlone,
    ownerAlerts,
  };
}
