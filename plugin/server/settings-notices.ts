/**
 * Tells live agents that a child's start mode changed (delta 20260921 §4.3.5,
 * REQ-064 d).
 *
 * The daemon validates an explicit mode BEFORE the `agent.create` hook runs
 * (design F5): a Manager created before the user moved the Worker to another
 * provider would pass the old `## Runtime facts` mode and be refused. So after
 * a save that changes the Runtime-facts line of a child role, every live agent
 * that creates that child gets the new line as a `BM-SETTINGS` notice, through
 * the notice queue (it may be running, design F13):
 *
 * - the Worker line changed → every live Manager, on every workspace;
 * - the Reviewer line changed → every live Worker (fallback Workers too).
 *
 * The queue lives in memory; lost on a plugin reload, the agent falls back to
 * today's behaviour (Paseo refuses the creation, the agent sends `blocked`).
 *
 * A bound creator (design §16.5) is never told: its Runtime facts carry no
 * child mode line (§16.12), because its tools create the child with its mode
 * (§16.6). Unbound creators keep the notice. There is no action boundary
 * (ADR-053 decision 4): every creator, in every project, is told one line.
 */
import { listAllAgents, roleOfAgent, type BmRole } from "./agent-role";
import { createBindingStore } from "./agent-bindings";
import { SETTINGS_NOTICE_MARKER } from "./notices";
import { enqueue as defaultEnqueue, type NoticeOutcome, type NoticePaseo } from "./notice-queue";
import { RUNTIME_FACTS_HEADING, dataHomeOf, modeFactsOf, runtimeFactsText } from "./role-instructions";

/** Which role's Runtime facts carry the child mode of each saved role. */
const CREATOR_OF: Readonly<Partial<Record<BmRole, "manager" | "worker">>> = { worker: "manager", reviewer: "worker" };

/**
 * The child line the creator of `savedRole` is told now (for example
 * ``Worker mode: `bypassPermissions` — …``), `""` when there is none, or
 * `null` when `savedRole` is not a child role (the Manager). Never throws.
 */
export async function childFactLine(savedRole: BmRole, paseo: unknown, cwd?: string): Promise<string | null> {
  const creator = CREATOR_OF[savedRole];
  if (creator === undefined) return null;
  try {
    const text = runtimeFactsText(creator, await modeFactsOf(creator, paseo, cwd, () => {}));
    const prefix = `${RUNTIME_FACTS_HEADING}\n\n`;
    if (!text.startsWith(prefix)) return "";
    // Only the child's mode line: other facts (the Manager's `Worker skills`) are not role settings.
    return text.slice(prefix.length).split("\n").find((line) => / mode: /.test(line)) ?? "";
  } catch {
    return "";
  }
}

/** The notice, word for word (agent-facing, so English). */
export function settingsNotice(line: string): string {
  return [
    `${SETTINGS_NOTICE_MARKER} The user changed the paseo-bm role settings. This replaces the matching line under "${RUNTIME_FACTS_HEADING}":`,
    line,
    "Do not reply to this message; carry on with what you were doing.",
  ].join("\n");
}

/**
 * The line a Worker gets when its Manager was replaced after a plugin fallback
 * (delta 20260921 §4.5.2, step 5), word for word.
 */
export function managerIdLine(managerId: string): string {
  return `Manager agent id: \`${managerId}\` — send every BM-REPORT to this agent from now on.`;
}

/** The `BM-SETTINGS` notice that carries `managerIdLine` (agent-facing, so English). */
export function managerIdNotice(managerId: string): string {
  return [
    `${SETTINGS_NOTICE_MARKER} The Beads Manager you report to was replaced. This replaces the Manager agent id you were given:`,
    managerIdLine(managerId),
    "Do not reply to this message; carry on with what you were doing.",
  ].join("\n");
}

/**
 * The `BM-SETTINGS` notice that refreshes a placement Worker's `Integration:`
 * line when the owner's integration grant changes (delivery line design
 * §3.4, §4.3), word for word (agent-facing, so English).
 */
export function integrationNotice(line: string): string {
  return [
    `${SETTINGS_NOTICE_MARKER} The owner changed what your mission branch may do. This replaces the "Integration:" line under "${RUNTIME_FACTS_HEADING}":`,
    line,
    "Do not reply to this message; carry on with what you were doing.",
  ].join("\n");
}

/**
 * Sends `text` as a `BM-SETTINGS` notice to every live Worker in the
 * placement workspace `workspaceId` (delivery line design §4.3). Returns how
 * many were sent or queued. Never throws.
 */
export async function notifyPlacementWorkers(workspaceId: string, text: string, paseo: SettingsPaseo, deps: Pick<SettingsNoticeDeps, "enqueue" | "log"> = {}): Promise<number> {
  try {
    const agents = await listAllAgents((options) => paseo.agents.list(options), { includeArchived: false });
    const send = deps.enqueue ?? defaultEnqueue;
    const targets = agents.filter((agent) => !agent.archivedAt && agent.workspaceId === workspaceId && roleOfAgent(agent)?.role === "worker");
    const outcomes = await Promise.all(targets.map((agent) => send(agent.id, SETTINGS_NOTICE_MARKER, text, paseo)));
    return outcomes.filter((outcome) => outcome === "sent" || outcome === "queued").length;
  } catch (error) {
    (deps.log ?? ((message: string) => console.warn(message)))(`[paseo-bm] telling the Workers of ${workspaceId} about their integration line failed: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

/** The SDK slice this module uses; `PaseoApi` is structurally assignable. */
export interface SettingsPaseo extends NoticePaseo {
  agents: NoticePaseo["agents"] & {
    list(options: {
      filter: { includeArchived: boolean };
      page: { limit: number; cursor?: string };
    }): Promise<{
      entries: Array<{ agent: { id: string; provider?: string; labels?: Record<string, string> | null; archivedAt?: string | null; workspaceId?: string | null } }>;
      pageInfo?: { nextCursor: string | null; hasMore: boolean };
    }>;
  };
}

export interface SettingsNoticeDeps {
  enqueue?: (targetId: string, kind: string, text: string, paseo?: NoticePaseo) => Promise<NoticeOutcome>;
  log?: (message: string) => void;
  /**
   * Whether an agent was created bound (design §16.5): a binding of it, live
   * or revoked, in the data folder's binding store by default.
   */
  isBound?: (agentId: string) => boolean;
}

/** `isBound` from the data folder's binding store; nothing is bound when it cannot be read. Never throws. */
function boundFromStore(): (agentId: string) => boolean {
  let ids: Set<string> | null = null;
  return (agentId) => {
    if (ids === null) {
      try {
        const home = dataHomeOf();
        ids = new Set(home === null ? [] : createBindingStore(home).list().flatMap((binding) => (binding.agentId === null || binding.state === "pending" ? [] : [binding.agentId])));
      } catch {
        ids = new Set();
      }
    }
    return ids.has(agentId);
  };
}

/**
 * Sends the new line to every live agent that creates `savedRole`'s agents,
 * when it differs from `before` and is not empty. Returns how many were sent
 * or queued. Never throws.
 */
export async function notifyChildFactChange(
  savedRole: BmRole,
  before: string | null,
  after: string | null,
  paseo: SettingsPaseo,
  deps: SettingsNoticeDeps = {},
): Promise<number> {
  const creator = CREATOR_OF[savedRole];
  const line = after === null || after === "" || after === before ? null : after;
  if (creator === undefined || line === null) return 0;
  const log = deps.log ?? ((message: string) => console.warn(message));
  try {
    const agents = await listAllAgents((options) => paseo.agents.list(options), { includeArchived: false });
    // A bound creator has no child mode line to replace (§16.12).
    const isBound = deps.isBound ?? boundFromStore();
    const targets = agents.filter((agent) => !agent.archivedAt && roleOfAgent(agent)?.role === creator && !isBound(agent.id));
    const send = deps.enqueue ?? defaultEnqueue;
    const outcomes = await Promise.all(targets.map((agent) => send(agent.id, SETTINGS_NOTICE_MARKER, settingsNotice(line), paseo)));
    return outcomes.filter((outcome) => outcome === "sent" || outcome === "queued").length;
  } catch (error) {
    log(`[paseo-bm] telling live agents about the new ${savedRole} mode failed: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}
