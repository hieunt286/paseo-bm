/**
 * The Inbox's server side (autonomy design §A.8, §A.12, §B.7): `inbox.alerts`,
 * the open alerts of the alerts store (`alert-store.ts`) as the Inbox lists
 * them; `inbox.seen`, the Inbox is shown (`inbox-seen-store.ts`); and
 * `inbox.digest`, Decided for you — the decisions the mission's Main answered
 * for the owner since then (ADR-053 decision 3). The Inbox's own decisions come from
 * `decisions.list` (`decision-rpc.ts`), and Override is `decisions.override`
 * (`decision-override.ts`).
 *
 * `inbox.alerts` and `inbox.digest` read only: an alert is raised and cleared
 * by its producers (the stall pass, the role pairing check, the fallback
 * decisions), never by the Inbox. `inbox.seen` writes the one file it owns.
 * The handlers take an injectable `InboxRpcDeps`, like the `decisions.*`
 * handlers, and read through the RPC kit (`rpc-kit.ts`).
 *
 * The Orchestrator's interventions are retired with it (ADR-053 decision 1):
 * the digest no longer lists them, and their log is never read.
 */
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  INBOX_ALERTS_MAX,
  INBOX_DIGEST_MAX,
  inboxAlertsRpc,
  inboxDigestRpc,
  inboxSeenRpc,
  type InboxAlertsInput,
  type InboxAlertsOutput,
  type InboxDigestInput,
  type InboxDigestOutput,
  type InboxSeenOutput,
} from "../shared/contracts";
import { ALERT_KINDS, type Alert } from "../shared/alerts";
import type { Decision } from "../shared/decisions";
import { createAlertStore } from "./alert-store";
import { createDecisionStore } from "./decision-store";
import { createInboxSeenStore } from "./inbox-seen-store";
import { READ_FAILED, coded, dataHome, readOr, requireDataHome, withPaseoTap, type RpcHomeDeps, type RpcLogDeps } from "./rpc-kit";
import { timeOrZero } from "../shared/time";

/** `log`: where an unreadable store is reported; `console.warn` by default. */
export type InboxRpcDeps = RpcHomeDeps &
  RpcLogDeps & {
    /**
     * Called with the RPC's Paseo handle at each read of the alerts, before
     * the store is read and not waited for: the throttled outdated-agents pass
     * (`outdated-agents.ts`), whose alerts show from the next read on.
     */
    onRead?: (paseo: unknown) => unknown;
    /** The clock `inbox.seen` records; `new Date()` by default. */
    now?: () => Date;
  };

/** `ALERT_KINDS` order, then oldest first; the key breaks a tie so the order is stable. */
export function inboxAlertOrder(a: Alert, b: Alert): number {
  return (
    ALERT_KINDS.indexOf(a.kind) - ALERT_KINDS.indexOf(b.kind) ||
    timeOrZero(a.since) - timeOrZero(b.since) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

/**
 * `inbox.alerts`. No usable data folder, or a store that cannot be read (a
 * symlink below the data folder), reads as no alerts: the Inbox must still
 * show its decisions. The unreadable store costs one log line.
 */
export function handleInboxAlerts(input: InboxAlertsInput, deps: InboxRpcDeps = {}): InboxAlertsOutput {
  const open = readOr(deps, "the Inbox alerts", [] as Alert[], (home) =>
    createAlertStore(home).list({ open: true, ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }) }),
  );
  const ordered = [...open].sort(inboxAlertOrder);
  return { alerts: ordered.slice(0, INBOX_ALERTS_MAX), truncated: ordered.length > INBOX_ALERTS_MAX };
}

/**
 * `inbox.seen` (§B.7, §B.9): the Inbox is shown now. Records it and answers
 * where Decided for you starts for this visit (`inbox-seen-store.ts`). No
 * usable data folder, or a file below it that cannot be read safely →
 * `E_DATA_HOME_UNAVAILABLE`; a newer or unwritable file → `E_INBOX_WRITE_FAILED`.
 */
export function handleInboxSeen(deps: InboxRpcDeps = {}): InboxSeenOutput {
  const home = requireDataHome(deps, "record that the Inbox was shown");
  const store = createInboxSeenStore(home);
  // A symlink is a data folder that cannot be used here, as for every read (rpc-kit).
  coded(READ_FAILED, "read when the Inbox was last shown", () => store.inspect());
  const now = deps.now?.() ?? new Date();
  const seen = coded("E_INBOX_WRITE_FAILED", "record that the Inbox was shown", () => store.shown(now));
  return { since: seen.since, seenAt: seen.seenAt ?? now.toISOString() };
}

/** The latest answer first; the id breaks a tie so the order is stable. */
function latestAnswerFirst(a: Decision, b: Decision): number {
  return timeOrZero(b.answer?.at ?? null) - timeOrZero(a.answer?.at ?? null) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** True for a decision the mission's Main answered for the owner (ADR-053 decision 3): Decided for you lists only these. */
export function isDecidedByMain(decision: Pick<Decision, "status" | "answer">): boolean {
  return decision.status === "answered" && decision.answer?.by === "main";
}

/**
 * `inbox.digest` (§B.7; PRD REQ-125 a; ADR-053 decision 3): the decisions the
 * mission's Main answered for the owner (`isDecidedByMain`) after `since`, the
 * latest first, at most `INBOX_DIGEST_MAX`. An earlier build's answers by the
 * policy, a precedent or the Orchestrator are not listed. Reads only. No
 * usable data folder reads as none; a store that cannot be read safely →
 * `E_DATA_HOME_UNAVAILABLE`. Each comes back as stored: its answer, reason
 * and class, and its reversals — an `overridden` one names the owner's
 * override.
 */
export function handleInboxDigest(input: InboxDigestInput, deps: InboxRpcDeps = {}): InboxDigestOutput {
  const home = dataHome(deps);
  if (home === null) return { decisions: [], truncated: false };
  const store = createDecisionStore(home, deps.log === undefined ? {} : { log: deps.log });
  const after = input.since === undefined ? null : Date.parse(input.since);
  const answered = coded(READ_FAILED, "read the decisions decided for you", () =>
    store.list({ ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }), statuses: ["answered"] }),
  );
  const matched = answered.filter((decision) => isDecidedByMain(decision) && (after === null || timeOrZero(decision.answer!.at) > after)).sort(latestAnswerFirst);
  return { decisions: matched.slice(0, INBOX_DIGEST_MAX), truncated: matched.length > INBOX_DIGEST_MAX };
}

/**
 * `inbox.alerts` hears each read's Paseo handle first (`onRead`, through
 * `withPaseoTap`): a producer's failure never costs the Inbox its alerts.
 * `inbox.seen` and `inbox.digest`, polled beside it, do not start it again.
 */
export function registerInboxRpcs(server: PluginServerContext, deps: InboxRpcDeps = {}): void {
  withPaseoTap(server, deps.onRead).handle(inboxAlertsRpc, (input) => handleInboxAlerts(input, deps));
  server.handle(inboxSeenRpc, () => handleInboxSeen(deps));
  server.handle(inboxDigestRpc, (input) => handleInboxDigest(input, deps));
}
