/**
 * What the removed action boundary (ADR-019, removed by ADR-053 decision 4)
 * left in the data folder, settled once when the plugin loads:
 *
 * - every unsettled held decision (`h:<agentId>:<requestId>`) is withdrawn:
 *   nothing delivers its answer any more, and its permission request, if it
 *   is still pending, waits in Paseo's own prompt (a Worker's with its
 *   `permission-waiting` alert).
 *
 * A `boundary-off` Inbox alert an older build raised is no kind this build
 * has: the alert store skips it at read and drops it at its next write
 * (`shared/alerts.ts`).
 *
 * Answered and withdrawn `h:` decisions stay as they are, readable as before.
 * A `bm.boundary` label an older build left on a running agent is ignored:
 * nothing reads it. Writes nothing when nothing is open. Never throws: a store
 * that cannot be read costs one log line.
 */
import { UNSETTLED_STATUSES, decisionKindOf, withdrawDecision } from "../shared/decisions";
import { createDecisionStore } from "./decision-store";
import { errorText } from "./rpc-kit";

export interface BoundaryRetired {
  /** The `h:` decisions withdrawn. */
  withdrawn: string[];
}

export function retireActionBoundary(home: string | null, deps: { now?: () => Date; log?: (message: string) => void } = {}): BoundaryRetired {
  const done: BoundaryRetired = { withdrawn: [] };
  if (home === null) return done;
  const log = deps.log ?? ((message: string) => console.warn(message));
  const at = (deps.now ?? (() => new Date()))().toISOString();
  try {
    const store = createDecisionStore(home, { log });
    for (const decision of store.list({ statuses: UNSETTLED_STATUSES })) {
      if (decisionKindOf(decision.id) !== "held") continue;
      const moved = store.transition(decision.id, (current) => withdrawDecision(current, { at }), decision.workspaceId);
      if (moved.status === "updated") done.withdrawn.push(decision.id);
    }
  } catch (error) {
    log(`[paseo-bm] could not withdraw the open held decisions of the removed action boundary: ${errorText(error)}`);
  }
  return done;
}
