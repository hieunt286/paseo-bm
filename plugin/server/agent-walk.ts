/**
 * The one agent walk the watchers read (`agentsOf`): every paseo-bm agent
 * `agents.list` shows, archived ones included, from one walk over every page.
 * The stall watcher and the interruption watch read it.
 *
 * Reads only: nothing here sends to an agent or writes anything.
 */
import type { NoticeAgentSnapshot } from "./notice-queue";
import { listAllAgents } from "./agent-role";
import { bmAgentsOf, type DashboardPaseo } from "./paseo-directory";
import type { AgentFacts } from "./traces";

/** The SDK slice the watchers use; `PaseoApi` from a handler context is structurally assignable. */
export interface AgentWalkPaseo {
  agents: {
    list: DashboardPaseo["agents"]["list"];
    ref(agentId: string): {
      refresh(): Promise<{ agent?: NoticeAgentSnapshot | null } | null>;
      send(text: string): Promise<void>;
    };
  };
  workspaces: {
    list(options?: unknown): Promise<{ entries: Array<Record<string, unknown>> }>;
  };
}

export interface AgentsSnapshot {
  /** Every paseo-bm Manager, Worker and Reviewer, archived ones included. */
  bm: Array<{ workspaceId: string | null; facts: AgentFacts }>;
}

/** One walk over every page of `agents.list`, read by `bmAgentsOf`. */
export async function agentsOf(paseo: Pick<AgentWalkPaseo, "agents">): Promise<AgentsSnapshot> {
  const raw = await listAllAgents(
    async (options) => {
      const result = await paseo.agents.list(options);
      // Entries are `{ agent }` on the SDK; older fakes hand the agent itself.
      return {
        entries: result.entries.map((entry) => ({ agent: (entry["agent"] ?? entry) as Record<string, unknown> })),
        ...(result.pageInfo === undefined ? {} : { pageInfo: result.pageInfo }),
      };
    },
    { includeArchived: true },
  );
  const listOnce = async () => ({ entries: raw.map((agent) => ({ agent })) });
  return { bm: await bmAgentsOf({ agents: { list: listOnce } } as unknown as DashboardPaseo) };
}
