import { z } from "zod";

/**
 * Inbox alerts (autonomy design §A.8): what needs the owner's eyes without
 * being a decision — a request that stopped moving, a Worker waiting on a
 * permission, a role created by the wrong role, a Manager on older
 * instructions, a fallback action that failed, a report, review or message
 * the plugin could not deliver (design §16.7), a Reviewer a bound Worker
 * created outside its tools (design §16.8), an ask that is not answered
 * (design §7.17.5), a Worker's turn Paseo replaced instead of steering the
 * owner's words in (§19.5), size continuations that made no progress
 * (ADR-053 decision 6).
 *
 * Kept in `<data folder>/inbox/alerts.json` (`server/alert-store.ts`), shared
 * here so the Inbox (part b) reads the same shape. An alert is data the Inbox
 * shows; it is never a message to anybody. An entry of a kind this build no
 * longer has is skipped when the store is read and dropped by its next write:
 * `autonomy-demoted` (ADR-025), and the kinds only the removed watches raised
 * (ADR-053; simplification plan P6) — `danger` and `stuck` (the Worker
 * watch), `writers-observed`, `coordination-off` (the A-12 guard) and
 * `boundary-off` (the action boundary).
 *
 * This module is `shared/`, so it stays free of Node and React Native imports.
 */

/** Every alert kind, in the order the Inbox lists them. */
export const ALERT_KINDS = [
  "request-stalled",
  "peer-unanswered",
  "permission-waiting",
  "pairing-mismatch",
  "outdated-agent",
  "fallback-failed",
  "delivery-dropped",
  "off-tool-reviewer",
  "turn-replaced",
  "rollover-stopped",
] as const;
export const alertKindSchema = z.enum(ALERT_KINDS);
export type AlertKind = z.infer<typeof alertKindSchema>;

/** The roles an `outdated-agent` alert can name; the Inbox offers a Manager's replacement. */
export const alertRoleSchema = z.enum(["manager", "worker", "reviewer"]);
export type AlertRole = z.infer<typeof alertRoleSchema>;

/** Longest `detail` an alert keeps. */
export const MAX_ALERT_DETAIL_CHARS = 300;

/**
 * One alert. Open while `clearedAt` is null. `subject` names what it is about:
 * the request key (`request-stalled`), the asking request's id
 * (`peer-unanswered`, its links and why in the detail), the Worker's id
 * (`permission-waiting`; `turn-replaced`: Paseo replaced its running turn
 * instead of steering the owner's words in, delivery line design §19.5), the
 * agent's id (`pairing-mismatch`, `outdated-agent`), the decision's id
 * (`fallback-failed`), the request's id (`delivery-dropped`, the record in its
 * detail; `rollover-stopped`: its size continuations made no progress, so no
 * more open, ADR-053 decision 6) or the Reviewer's id (`off-tool-reviewer`, its
 * Worker and request in its detail). `workspaceId` is null when the project
 * is not known (an agent created outside a workspace). `detail` is an
 * optional short line, already redacted: why the request stalled, what the
 * permission asks. `role` is set on an `outdated-agent` alert of a Manager:
 * the Inbox offers its replacement (an older build's alert of a Worker or a
 * Reviewer may still carry theirs). `missionId` is set on the `outdated-agent`
 * alert of a Main, or of an extra Manager of a repo a mission holds (missions
 * design §3.6, §6): the Inbox opens or replaces that mission's Main
 * (`mission.ensure`) instead of calling `manager.ensure`.
 */
export const alertEntrySchema = z.object({
  workspaceId: z.string().min(1).nullable(),
  kind: alertKindSchema,
  subject: z.string().min(1),
  since: z.string(),
  clearedAt: z.string().nullable(),
  detail: z.string().max(MAX_ALERT_DETAIL_CHARS).optional(),
  role: alertRoleSchema.optional(),
  missionId: z.string().min(1).optional(),
});
export type AlertEntry = z.infer<typeof alertEntrySchema>;

/** An alert with its key. */
export type Alert = AlertEntry & { key: string };

/** An alert with its key, as `inbox.alerts` returns it. */
export const alertSchema = alertEntrySchema.extend({ key: z.string().min(1) });

/** The file format this build reads and writes. */
export const ALERTS_FILE_VERSION = 1;

/**
 * The key of an alert: `<kind>:<workspaceId or ->:<subject>`. One key is raised
 * once while open; a cleared key raised again opens afresh.
 */
export function alertKeyOf(kind: AlertKind, workspaceId: string | null, subject: string): string {
  return `${kind}:${workspaceId ?? "-"}:${subject}`;
}
