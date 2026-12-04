import { HELD_ID_PREFIX, type Decision } from "../../plugin/shared/decisions";
import { declaredEffectsOf, heldClassOf, type HeldFinding } from "../../plugin/shared/effectful-actions";

/**
 * A held decision (`h:<agentId>:<requestId>`) as the removed action boundary
 * stored it (ADR-019, removed by ADR-053 decision 4): Allow once (the held
 * effects) or Deny, none recommended. No build opens one any more, but the
 * readers of stored decisions (the Inbox, the replay, the Worker watch) still
 * read the ones a data folder keeps.
 */
export function heldDecisionOf(input: {
  agentId: string;
  permissionId: string;
  workspaceId: string;
  requestId: string | null;
  question: string;
  findings: readonly HeldFinding[];
  at: string;
}): Decision {
  const decisionClass = heldClassOf(input.findings);
  return {
    id: `${HELD_ID_PREFIX}${input.agentId}:${input.permissionId}`,
    workspaceId: input.workspaceId,
    requestId: input.requestId,
    askedBy: { role: "plugin", agentId: input.agentId },
    askedAt: input.at,
    round: null,
    question: input.question,
    subject: `held-${decisionClass}`,
    class: decisionClass,
    options: [
      { key: "allow", label: "Allow once", recommended: false, effects: declaredEffectsOf(input.findings), action: { kind: "permission", agentId: input.agentId, requestId: input.permissionId, allow: true } },
      { key: "deny", label: "Deny", recommended: false, effects: ["none"], action: { kind: "permission", agentId: input.agentId, requestId: input.permissionId, allow: false } },
    ],
    status: "open",
    settledAt: null,
    needsConfirmation: null,
    answer: null,
    grant: null,
    delivery: null,
    supersedes: null,
    supersededBy: null,
    prediction: { recommended: null, orchestrator: null },
  };
}
