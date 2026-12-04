/**
 * What started a turn (delivery line design §8.4): the collector sets a trace
 * record's `trigger` from the turn's first inbound message with
 * `turnTriggerOf`. The evaluation suite's A-14 (`scripts/eval/eval-metrics/
 * mains.ts`) reads a Main's turns with the same notice rule
 * (`noticeTriggerOf`), unfolded:
 *
 * | Trigger | First inbound message |
 * |---|---|
 * | `owner` | typed in the app (`origin: user`, no plugin marker) |
 * | `report` | `BM-DELIVERY report` or `review` |
 * | `message` | `BM-DELIVERY message` or `no-verdict` |
 * | `peer` | `BM-DELIVERY peer`, `peer-reply` or `peer-message` |
 * | `command` | `BM-COMMAND` |
 * | `state` | `BM-STATE` |
 * | `other` | any other notice or prompt, another agent's message, a record of no origin, none |
 *
 * `shared/`, pure: no Node and no React Native imports.
 */
import type { TurnTrigger } from "./contracts";
import type { MessageOrigin } from "./message-origin";
import { COMMAND_NOTICE_MARKER, STATE_NOTICE_MARKER, noticeMarkerOf, parseDelivery, updatesItemsOf } from "./notices";

/** What started a Main's turn, in a fixed order. */
export const MAIN_TRIGGERS = ["owner", "report", "message", "peer", "command", "state", "other"] as const;
export type MainTrigger = (typeof MAIN_TRIGGERS)[number];

/** What a notice's text started (one item of a `BM-UPDATES` message, or a whole notice). */
export function noticeTriggerOf(text: string): MainTrigger {
  const delivery = parseDelivery(text);
  if (delivery !== null) {
    if (delivery.kind === "report" || delivery.kind === "review") return "report";
    if (delivery.kind === "message" || delivery.kind === "no-verdict") return "message";
    return "peer";
  }
  const marker = noticeMarkerOf(text);
  if (marker === COMMAND_NOTICE_MARKER) return "command";
  if (marker === STATE_NOTICE_MARKER) return "state";
  return "other";
}

/**
 * The trace record's `trigger` (delivery line design §8.4), set by the
 * collector from a turn's first inbound message and its `originOf`: the A-14
 * classification above, folded — `owner` is A-14's `owner`, `report` its
 * `report` (a `BM-UPDATES` message by its first item), every other notice or
 * prompt `plugin`, another agent's message `agent`. Pure.
 */
export function turnTriggerOf(text: string, origin: MessageOrigin): TurnTrigger {
  if (origin === "owner") return "owner";
  if (origin === "agent") return "agent";
  if (origin === "plugin-prompt") return "plugin";
  const items = updatesItemsOf(text);
  const first = items === null ? text : items[0];
  return first !== undefined && noticeTriggerOf(first) === "report" ? "report" : "plugin";
}
