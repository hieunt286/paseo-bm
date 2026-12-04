/**
 * What the retired Orchestrator, its governor and the mission splits, merges
 * and arbitrations left behind (ADR-053 decision 1; simplification plan §4
 * item 6), settled by the plugin itself. The mission's Main is the only
 * coordinator now.
 *
 * - **Once at load** (`retireOrchestratorData`): every unsettled Orchestrator
 *   decision (`o:`), and every unsettled override (`r:`) of one, is withdrawn
 *   — nothing delivers its answer any more (`isOrchestratorDecision`).
 *   Answering or confirming one is refused
 *   (`retiredOrchestratorDecisionRefusalOf`), and so is opening a new override
 *   of an `o:` decision (`overrideRefusalOf`). Every unsettled `m:` card one of
 *   whose options carries a `mission-split`, `mission-merge` or `arbitration`
 *   (`isRetiredMissionCard`) is withdrawn too, and answering one that is still
 *   open is refused (`retiredMissionCardRefusalOf`). Answered and withdrawn
 *   cards stay as they are, readable as before. Writes nothing when nothing
 *   is open. The alerts only the removed watches raised — `stuck`, `danger`,
 *   `writers-observed`, `coordination-off` — are no kind this build has: the
 *   alert store skips them at read and drops them at its next write
 *   (`shared/alerts.ts`).
 * - **Live Orchestrators** (`createOrchestratorRetirement`): at the first
 *   Paseo handle of the run, and at each new agent on the `bm-orchestrator`
 *   provider, every unarchived agent labelled `bm.role=orchestrator` and
 *   `bm.orchestrator=main` is retitled "Beads Orchestrator (retired)", then
 *   relabelled `bm.orchestrator=retired`. Idempotent: a retired agent no
 *   longer carries `main`, so a second pass changes nothing; a pass that
 *   could not list the agents, or failed to relabel one, runs again at the
 *   next Paseo handle. Nothing wakes it any more: its tool path is gone. The
 *   archiving pass archives it, on whatever provider, once it is idle like
 *   any finished agent (`isRetiredOrchestrator`, `agent-cleanup.ts`).
 *
 * The data folder's `orchestrator/` directory stays where it is: it holds the
 * Main's compactions (`ORCHESTRATOR_DIR_NAME`), and nothing here moves or
 * deletes a file but one: deleting a project's traces deletes the workflow
 * assessments an earlier build kept of it, which may quote them
 * (`deleteRetiredAssessments`). Never throws but there: a store that cannot be
 * read costs one log line.
 */
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { UNSETTLED_STATUSES, deliveryKindOf, withdrawDecision, type Decision } from "../shared/decisions";
import { listAllAgents } from "./agent-role";
import { ORCHESTRATOR_DIR_NAME } from "./data-home";
import { assertNoSymlink } from "./data-files";
import { createDecisionStore } from "./decision-store";
import { createMissionDecisionStore } from "./mission-decisions";
import { createMissionStore } from "./mission-store";
import { setAgentLabels, setAgentTitle, type CliResult } from "./paseo-cli";
import { providerId } from "./provider-id";
import { errorText } from "./rpc-kit";
import { assertWorkspaceId } from "./trace-store";

/** The provider alias, and Paseo profile, the Orchestrator ran on; recognised only to retire a new agent created on it. */
export const ORCHESTRATOR_PROVIDER_ID = "bm-orchestrator";
/** The label pair that marked the one Orchestrator. */
export const ORCHESTRATOR_ROLE_LABEL = "bm.role";
export const ORCHESTRATOR_ROLE_VALUE = "orchestrator";
export const ORCHESTRATOR_MAIN_LABEL = "bm.orchestrator";
export const ORCHESTRATOR_MAIN_VALUE = "main";
/** The `bm.orchestrator` value of a retired Orchestrator, and its title. */
export const ORCHESTRATOR_RETIRED_VALUE = "retired";
export const ORCHESTRATOR_RETIRED_TITLE = "Beads Orchestrator (retired)";

/** The prepared actions of the retired mission cards: the governor's split and arbitration, and the legacy merge. */
export const RETIRED_MISSION_ACTIONS = ["mission-split", "mission-merge", "arbitration"] as const;

/** True for an `m:` card one of whose options carries a retired action (`RETIRED_MISSION_ACTIONS`). Pure. */
export function isRetiredMissionCard(decision: Pick<Decision, "options">): boolean {
  return decision.options.some((option) => (RETIRED_MISSION_ACTIONS as readonly string[]).includes(option.action?.kind ?? ""));
}

/**
 * Why an answer to `decision` is refused: a retired mission card is never
 * applied, whatever the option. Null for any other card. Pure.
 */
export function retiredMissionCardRefusalOf(decision: Pick<Decision, "id" | "options">): string | null {
  if (!isRetiredMissionCard(decision)) return null;
  return `${decision.id} is withdrawn: mission splits, merges and arbitrations are retired, so nothing was applied; the mission's Main coordinates its requests, and asks you to move one with a transfer card`;
}

/**
 * True for a decision whose answer goes to the retired Orchestrator: an
 * Orchestrator decision (`o:`), or an override (`r:`) of one
 * (`deliveryKindOf`). Pure.
 */
export function isOrchestratorDecision(decision: Pick<Decision, "id" | "supersedes">): boolean {
  return deliveryKindOf(decision) === "orchestrator";
}

/**
 * Why an answer to an Orchestrator decision (`o:`), or to an override (`r:`)
 * of one, is refused; null for any other decision. A bare id is read as a
 * decision that overrides nothing. Pure.
 */
export function retiredOrchestratorDecisionRefusalOf(decision: string | Pick<Decision, "id" | "supersedes">): string | null {
  const read = typeof decision === "string" ? { id: decision, supersedes: null } : decision;
  return isOrchestratorDecision(read) ? `${read.id} is withdrawn: the Orchestrator is retired and the mission's Main coordinates; nothing was delivered` : null;
}

export interface OrchestratorDataRetired {
  /** The `o:` decisions, and the `r:` overrides of one, withdrawn. */
  withdrawn: string[];
  /** The retired `m:` cards withdrawn. */
  cards: string[];
}

/** Withdraws the open `o:` decisions, their open `r:` overrides and the retired `m:` cards (see the module comment). Never throws. */
export function retireOrchestratorData(home: string | null, deps: { now?: () => Date; log?: (message: string) => void } = {}): OrchestratorDataRetired {
  const done: OrchestratorDataRetired = { withdrawn: [], cards: [] };
  if (home === null) return done;
  const log = deps.log ?? ((message: string) => console.warn(message));
  const at = (deps.now ?? (() => new Date()))().toISOString();
  try {
    const store = createDecisionStore(home, { log });
    for (const decision of store.list({ statuses: UNSETTLED_STATUSES })) {
      if (!isOrchestratorDecision(decision)) continue;
      const moved = store.transition(decision.id, (current) => withdrawDecision(current, { at }), decision.workspaceId);
      if (moved.status === "updated") done.withdrawn.push(decision.id);
    }
  } catch (error) {
    log(`[paseo-bm] could not withdraw the open decisions of the retired Orchestrator: ${errorText(error)}`);
  }
  try {
    const cards = createMissionDecisionStore(home);
    for (const { missionId } of createMissionStore(home).list()) {
      for (const card of cards.list(missionId, UNSETTLED_STATUSES)) {
        if (!isRetiredMissionCard(card)) continue;
        const moved = cards.transition(card.id, (current) => withdrawDecision(current, { at }));
        if (moved.status === "updated") done.cards.push(card.id);
      }
    }
  } catch (error) {
    log(`[paseo-bm] could not withdraw the open split, merge and arbitration cards: ${errorText(error)}`);
  }
  return done;
}

/** Where an earlier build kept the workflow assessments, under `orchestrator/`; never read or written. */
export const RETIRED_ASSESSMENTS_DIR_NAME = "assessments";

/**
 * Deletes `orchestrator/assessments/<workspaceId>.jsonl`, the workflow
 * assessments an earlier build kept of a project (orchestrator design §5.3,
 * REQ-075 e). Deleting the project's traces calls it first, as the
 * Orchestrator's store did. True when a file was deleted, false when there was
 * none. Throws on a workspace id the stores refuse, on a symlink
 * (`E_ORCHESTRATOR_WRITE_FAILED`) and on any other failure to delete.
 */
export function deleteRetiredAssessments(home: string, workspaceId: string): boolean {
  assertWorkspaceId(workspaceId);
  const path = join(home, ORCHESTRATOR_DIR_NAME, RETIRED_ASSESSMENTS_DIR_NAME, `${workspaceId}.jsonl`);
  assertNoSymlink(home, path, "E_ORCHESTRATOR_WRITE_FAILED");
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Live Orchestrators.
// ---------------------------------------------------------------------------

/** What a listed agent carries that the retirement reads; `PaseoAgent` is structurally assignable. */
export interface OrchestratorAgentSnapshot {
  id: string;
  createdAt?: string;
  labels?: Record<string, string>;
  archivedAt?: string | null;
}

/** The SDK slice the retirement uses. */
export interface OrchestratorAgentPaseo {
  agents: {
    list(options: {
      filter: { labels?: Record<string, string>; includeArchived: boolean };
      page: { limit: number; cursor?: string };
    }): Promise<{
      entries: Array<{ agent: OrchestratorAgentSnapshot }>;
      pageInfo?: { nextCursor: string | null; hasMore: boolean };
    }>;
  };
}

/** True when `labels` mark the one Orchestrator that was (`main`). */
function isMainOrchestrator(agent: OrchestratorAgentSnapshot): boolean {
  return !agent.archivedAt && agent.labels?.[ORCHESTRATOR_ROLE_LABEL] === ORCHESTRATOR_ROLE_VALUE && agent.labels?.[ORCHESTRATOR_MAIN_LABEL] === ORCHESTRATOR_MAIN_VALUE;
}

/**
 * True for a retired Orchestrator the archiving pass may take: labelled
 * `bm.role=orchestrator` and `bm.orchestrator=retired`, the labels the
 * retirement writes, whatever its provider: `retireOrchestrators` relabels an
 * Orchestrator on any provider. One still labelled `main` waits for the
 * retirement. Never throws.
 */
export function isRetiredOrchestrator(agent: { provider?: unknown; labels?: unknown }): boolean {
  const labels = agent.labels !== null && typeof agent.labels === "object" ? (agent.labels as Record<string, unknown>) : {};
  return labels[ORCHESTRATOR_ROLE_LABEL] === ORCHESTRATOR_ROLE_VALUE && labels[ORCHESTRATOR_MAIN_LABEL] === ORCHESTRATOR_RETIRED_VALUE;
}

/** What retiring an Orchestrator uses; the Paseo CLI by default (`paseo agent update`). */
export interface OrchestratorRetirementDeps {
  setLabels?: (agentId: string, labels: Readonly<Record<string, string>>) => Promise<CliResult>;
  setTitle?: (agentId: string, title: string) => Promise<CliResult>;
  log?: (message: string) => void;
  /** The clock of `start`'s wait between tries (`ORCHESTRATOR_RETIREMENT_RETRY_MS`). */
  now?: () => Date;
}

/** The least time between two tries of `start` after one failed: Paseo handles come often, a failing daemon is not asked at each. */
export const ORCHESTRATOR_RETIREMENT_RETRY_MS = 60_000;

/** A just-created agent's snapshot through `agents.ref(id).refresh()`, or null when the host cannot give one. */
async function createdSnapshotOf(paseo: unknown, agentId: string): Promise<OrchestratorAgentSnapshot | null> {
  try {
    const ref = (paseo as { agents?: { ref?: (id: string) => { refresh?: () => Promise<{ agent?: unknown } | null> } } } | null)?.agents?.ref?.(agentId);
    const agent = (await ref?.refresh?.())?.agent as Partial<OrchestratorAgentSnapshot> | undefined;
    if (agent === undefined || agent === null || typeof agent !== "object") return null;
    return {
      id: agentId,
      ...(agent.labels !== undefined && agent.labels !== null && typeof agent.labels === "object" ? { labels: agent.labels } : {}),
      archivedAt: typeof agent.archivedAt === "string" ? agent.archivedAt : null,
    };
  } catch {
    return null;
  }
}

/** What one retirement pass did: the agents relabelled, and those it could not relabel. */
export interface OrchestratorRetirementPass {
  retired: string[];
  failed: string[];
}

/**
 * Retires every live Orchestrator still labelled `main` (see the module
 * comment); `createdId` is the agent whose `agent.created` started the pass,
 * counted even when the list does not show it yet. The title goes first, so a
 * failed relabel retries both at the next pass. Nothing is archived or
 * stopped here. Throws only when the agents cannot be listed.
 */
export async function retireOrchestrators(paseo: OrchestratorAgentPaseo, deps: OrchestratorRetirementDeps = {}, createdId: string | null = null): Promise<OrchestratorRetirementPass> {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const setLabels = deps.setLabels ?? ((agentId, labels) => setAgentLabels(agentId, labels));
  const setTitle = deps.setTitle ?? ((agentId, title) => setAgentTitle(agentId, title));
  const labels = { [ORCHESTRATOR_ROLE_LABEL]: ORCHESTRATOR_ROLE_VALUE, [ORCHESTRATOR_MAIN_LABEL]: ORCHESTRATOR_MAIN_VALUE };
  // The label filter is checked again here, so a host that ignores it cannot retire another agent.
  const mains = (await listAllAgents((options) => paseo.agents.list(options), { labels, includeArchived: false })).filter(isMainOrchestrator);
  if (createdId !== null && !mains.some((agent) => agent.id === createdId)) {
    const created = await createdSnapshotOf(paseo, createdId);
    if (created !== null && isMainOrchestrator(created)) mains.push(created);
  }
  const done: OrchestratorRetirementPass = { retired: [], failed: [] };
  for (const agent of mains) {
    try {
      const titled = await setTitle(agent.id, ORCHESTRATOR_RETIRED_TITLE);
      if (!titled.ok) log(`[paseo-bm] could not retitle the retired Beads Orchestrator ${agent.id}: ${titled.reason}`);
      const labelled = await setLabels(agent.id, { [ORCHESTRATOR_MAIN_LABEL]: ORCHESTRATOR_RETIRED_VALUE });
      if (labelled.ok) {
        done.retired.push(agent.id);
        log(`[paseo-bm] retired the Beads Orchestrator ${agent.id}: the mission's Main coordinates now`);
      } else {
        done.failed.push(agent.id);
        log(`[paseo-bm] could not label the Beads Orchestrator ${agent.id} as retired: ${labelled.reason}`);
      }
    } catch (error) {
      done.failed.push(agent.id);
      log(`[paseo-bm] could not retire the Beads Orchestrator ${agent.id}: ${errorText(error)}`);
    }
  }
  return done;
}

/**
 * The two triggers: `start` runs the pass at the first Paseo handle of the run
 * (the server has none of its own), and again at a later handle while a pass
 * could not list the agents or relabel one — at most once a minute
 * (`ORCHESTRATOR_RETIREMENT_RETRY_MS`); `agentCreated` runs it for each
 * new agent on the `bm-orchestrator` provider. Passes run one after another,
 * so two triggers at once never retire the same agent twice. Each resolves to
 * the ids it relabelled. Never rejects.
 */
export function createOrchestratorRetirement(deps: OrchestratorRetirementDeps = {}) {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const now = deps.now ?? (() => new Date());
  let started = false;
  /** When the last `start` pass failed; null when none did. */
  let failedAt: number | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const usable = (paseo: unknown): paseo is OrchestratorAgentPaseo => typeof (paseo as Partial<OrchestratorAgentPaseo> | null | undefined)?.agents?.list === "function";
  const pass = (paseo: OrchestratorAgentPaseo, createdId: string | null): Promise<OrchestratorRetirementPass | null> => {
    const next = chain.then(() => retireOrchestrators(paseo, deps, createdId)).catch((error: unknown) => {
      log(`[paseo-bm] could not look for Beads Orchestrators to retire: ${errorText(error)}`);
      return null;
    });
    chain = next;
    return next;
  };
  return {
    start(paseo: unknown): Promise<string[]> {
      if (started || !usable(paseo)) return Promise.resolve([]);
      if (failedAt !== null && now().getTime() - failedAt < ORCHESTRATOR_RETIREMENT_RETRY_MS) return Promise.resolve([]);
      started = true;
      return pass(paseo, null).then((done) => {
        // Tried again at a handle a minute on: the list failed, or an Orchestrator is still labelled main.
        if (done === null || done.failed.length > 0) {
          started = false;
          failedAt = now().getTime();
        } else failedAt = null;
        return done?.retired ?? [];
      });
    },
    agentCreated(agent: { id: string; provider: unknown }, paseo: unknown): Promise<string[]> {
      if (providerId(agent.provider) !== ORCHESTRATOR_PROVIDER_ID || !usable(paseo)) return Promise.resolve([]);
      return pass(paseo, agent.id).then((done) => done?.retired ?? []);
    },
  };
}
