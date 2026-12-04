/**
 * One owner per request (mission runtime design §5.3, ADR-033 decision 4,
 * REQ-206): the owner's card that moves requests between missions, applied
 * through `transferRequests` (`mission-transfer.ts`).
 *
 * - **Transfer** (`offerTransfer`): the source Main's `bm_mission_update {
 *   transfer: { to, requestIds, reason } }` opens an `m:` card on its mission
 *   whose "apply" option carries `mission-transfer`; the owner's tap moves them.
 * - The legacy **merge** card is retired with the governor's split and
 *   arbitration (ADR-053 decision 1): none is offered any more, and a stored
 *   one is withdrawn at startup and never applied (`retired-orchestrator.ts`).
 *
 * Every card is answered through `decisions.answer` (`decision-rpc.ts`):
 * `ownershipAnswerRefusalsOf` first, nothing written on a refusal, then
 * `applyOwnershipDecision`. Never throws.
 */
import { isAnswerable, type Decision } from "../shared/decisions";
import type { MissionTransferAction } from "../shared/mission-change";
import { createMissionDecisionStore, missionOfDecisionId } from "./mission-decisions";
import { createMissionStore, journalQuietly, type Mission } from "./mission-store";
import { tellMain, type MissionAnswerDeps } from "./mission-tools";
import { transferRefusalsOf, transferRequests, type TransferDeps } from "./mission-transfer";
import type { PaseoCliDeps } from "./paseo-cli";
import { errorText } from "./rpc-kit";

type OwnershipAction = MissionTransferAction;

/** An `m:` card of `mission` asked by the plugin, "apply" carrying `action`, and "keep as is". */
function cardOf(id: string, mission: Mission, question: string, applyLabel: string, action: OwnershipAction, at: string, askedBy: string | null): Decision {
  return {
    id,
    workspaceId: mission.missionId,
    requestId: null,
    askedBy: { role: "plugin", agentId: askedBy },
    askedAt: at,
    round: null,
    question,
    subject: null,
    class: "scope",
    options: [
      { key: "apply", label: applyLabel, recommended: true, effects: [], action },
      { key: "keep", label: "Keep as is", recommended: false, effects: [] },
    ],
    status: "open",
    settledAt: null,
    needsConfirmation: null,
    answer: null,
    grant: null,
    delivery: null,
    supersedes: null,
    supersededBy: null,
  };
}

/** The transfer the chosen option carries, or null. Pure. */
export function chosenOwnershipAction(decision: Decision, optionKey: string | null): OwnershipAction | null {
  const action = decision.options.find((option) => option.key === optionKey)?.action;
  return action?.kind === "mission-transfer" ? action : null;
}

/** True for an `m:` card one of whose options carries a transfer. Pure. */
export function isOwnershipCard(decision: Pick<Decision, "options">): boolean {
  return decision.options.some((option) => option.action?.kind === "mission-transfer");
}

/**
 * The transfer card the source Main asked (§5.3): refused (reasons) as
 * `transferRefusalsOf` refuses, or when an open card asks the same move; else
 * the card's id. Never throws.
 */
export function offerTransfer(
  home: string,
  source: Mission,
  transfer: { to: string; requestIds: readonly string[]; reason: string },
  deps: { now: Date; log: (message: string) => void; askedBy: string | null },
): { ok: true; decisionId: string } | { ok: false; reasons: string[] } {
  try {
    const reasons = transferRefusalsOf(home, { from: source.missionId, to: transfer.to, requestIds: transfer.requestIds });
    if (reasons.length > 0) return { ok: false, reasons };
    const target = createMissionStore(home).get(transfer.to)!;
    const cards = createMissionDecisionStore(home);
    const wanted = [...transfer.requestIds].sort().join(",");
    const same = cards
      .list(source.missionId)
      .find((decision) => isAnswerable(decision) && decision.options.some((option) => option.action?.kind === "mission-transfer" && option.action.to === transfer.to && [...option.action.requestIds].sort().join(",") === wanted));
    if (same !== undefined) return { ok: false, reasons: [`the owner's card ${same.id} asks this move already`] };
    const question = [
      `Move ${transfer.requestIds.length === 1 ? `request ${transfer.requestIds[0]}` : `requests ${transfer.requestIds.join(", ")}`} from mission ${source.code} to ${target.code}`,
      `- because ${transfer.reason.replace(/\s+/g, " ").slice(0, 300)}`,
      `- their Workers report to ${target.code}'s Main from then on`,
    ].join("\n");
    const id = cards.nextId(source.missionId);
    cards.open(cardOf(id, source, question, "Move them", { kind: "mission-transfer", missionId: source.missionId, to: transfer.to, requestIds: [...transfer.requestIds], reason: transfer.reason }, deps.now.toISOString(), deps.askedBy));
    journalQuietly(createMissionStore(home), source.missionId, { kind: "decision", by: "main", text: `The Main asked the owner (${id}) to move ${transfer.requestIds.join(", ")} to mission ${target.code}.`, ref: id }, deps.log);
    return { ok: true, decisionId: id };
  } catch (error) {
    return { ok: false, reasons: [`the card could not be opened: ${errorText(error)}`] };
  }
}

/** Why the owner's answer `optionKey` on a transfer card cannot be applied now; none for "keep" or words. Never throws. */
export function ownershipAnswerRefusalsOf(decision: Decision, optionKey: string | null, home: string): string[] {
  const action = chosenOwnershipAction(decision, optionKey);
  if (action === null) return [];
  try {
    return transferRefusalsOf(home, { from: action.missionId, to: action.to, requestIds: action.requestIds });
  } catch (error) {
    return [`the missions cannot be read: ${errorText(error)}`];
  }
}

export interface OwnershipAnswerDeps extends MissionAnswerDeps {
  bindings?: TransferDeps["bindings"];
  cli?: PaseoCliDeps;
}

/**
 * After the owner's answer on a transfer card is recorded: the transfer of
 * the option they chose, only on the owner's own answer; keep as is, or
 * words, is a journal line and a word to the mission's Main. Never throws.
 */
export async function applyOwnershipDecision(decision: Decision, deps: OwnershipAnswerDeps): Promise<void> {
  const missionId = missionOfDecisionId(decision.id);
  const answer = decision.answer;
  if (missionId === null || answer === null || decision.status !== "answered") return;
  const store = createMissionStore(deps.home, { now: () => deps.now });
  const transferDeps: TransferDeps = {
    home: deps.home,
    now: deps.now,
    paseo: deps.paseo,
    log: deps.log,
    ...(deps.bindings === undefined ? {} : { bindings: deps.bindings }),
    ...(deps.cli === undefined ? {} : { cli: deps.cli }),
  };
  try {
    const action = answer.by === "owner" ? chosenOwnershipAction(decision, answer.optionKey) : null;
    if (action === null) {
      const how = answer.optionKey === null ? `answered in words: ${answer.words ?? ""}` : "kept things as they are";
      journalQuietly(store, missionId, { kind: "decision", by: "owner", text: `The owner ${how} (${decision.id}).`, ref: decision.id }, deps.log);
      await tellMain(missionId, decision.id, `The owner ${how} on card ${decision.id}.`, deps);
      return;
    }
    const done = await transferRequests({ from: action.missionId, to: action.to, requestIds: action.requestIds, reason: action.reason, by: "owner", ref: decision.id }, transferDeps);
    if (!done.ok) journalQuietly(store, missionId, { kind: "decision", by: "plugin", text: `${decision.id} could not be applied: ${done.reasons.join("; ")}`, ref: decision.id }, deps.log);
  } catch (error) {
    deps.log(`[paseo-bm] applying ${decision.id} failed: ${errorText(error)}`);
  }
}
