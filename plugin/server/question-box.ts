/**
 * Claude's interactive question box (`AskUserQuestion`) is never the owner's
 * channel in paseo-bm (ADR-027, amended 2026-10-03): the plugin denies it for
 * every Manager, Worker and Reviewer, whatever its base provider, with a
 * plain deny whose message names the role's channel
 * (`QUESTION_DENIED_MESSAGES`). Paseo 0.9 raises it as
 * `name: "AskUserQuestion"`, `kind: "question"`.
 *
 * This is the only permission request the plugin answers. The action
 * boundary that answered the others is gone (ADR-053 decision 4): every other
 * request waits in Paseo's own prompt for the owner, and a Worker's is an
 * Inbox alert at once (`stall-watcher.ts`, `permission-waiting`).
 *
 * Events are not replayed after a reload, and a deny can fail: the pending
 * boxes of live Managers, Workers and Reviewers are denied at the first Paseo
 * handle of a run (`usePaseo`) and again at each minute pass of the stall
 * watcher (`scan`, wired in `index.server.ts`). A box denied this run is never
 * denied again; one whose deny failed is retried at the next scan. Only a
 * plain `{ behavior: "deny", message }` is ever sent.
 *
 * Never throws into Paseo: a failure is one log line, and a box the plugin
 * could not deny waits in Paseo's own prompt.
 */
import { listAllAgents, roleOfProvider } from "./agent-role";
import { errorText } from "./rpc-kit";

/** Claude's interactive question tool: never the owner's channel in paseo-bm (ADR-027, amended). */
export const ASK_USER_QUESTION = "AskUserQuestion";

/** The roles whose question box is denied. */
export type QuestionBoxRole = "manager" | "worker" | "reviewer";

/** What the deny of an `AskUserQuestion` tells each role: the channel it asks through instead. */
export const QUESTION_DENIED_MESSAGES: Readonly<Record<QuestionBoxRole, string>> = {
  manager: "This question box does not reach the owner in paseo-bm. Ask the owner in your reply instead, then end your turn.",
  worker:
    "This question box does not reach the owner in paseo-bm. Ask with bm_questions (without it, in your report's questions, as your instructions say), then report blocked.",
  reviewer: "This question box does not reach anyone in paseo-bm. Do not ask: put what you could not decide or check in notChecked and give your verdict.",
};

/** How many denied boxes are remembered, so a scan and an event never deny the same one twice. */
const ANSWERED_MEMORY = 2000;

/** The agent of a permission hook event (`PluginHookAgent`), read defensively. */
export interface QuestionBoxAgent {
  id: string;
  provider: unknown;
}

/** The request of a permission hook event, read defensively. */
export interface QuestionBoxRequest {
  id: unknown;
  name: unknown;
}

/** What a scan reads of an agent snapshot. */
export interface QuestionBoxSnapshot {
  id: string;
  provider?: unknown;
  archivedAt?: unknown;
  pendingPermissions?: unknown;
}

/** The Paseo slice (`@getpaseo/client` `PaseoApi` is structurally assignable). */
export interface QuestionBoxPaseo {
  agents: {
    list(options: { filter: { includeArchived: boolean }; page: { limit: number; cursor?: string } }): Promise<{
      entries: Array<{ agent: QuestionBoxSnapshot }>;
      pageInfo?: { nextCursor: string | null; hasMore: boolean };
    }>;
    ref(agentId: string): {
      respondToPermission(options: { requestId: string; response: { behavior: "deny"; message: string } }): Promise<void>;
    };
  };
}

export type QuestionBoxOutcome = "denied" | "ignored" | "failed";

export interface QuestionBox {
  /** Registers `agent.permission_requested`; returns its removal. A host without `on` registers nothing. */
  register(server: { on?: unknown }): () => void;
  /** One `agent.permission_requested`. Never rejects. */
  onRequested(event: { agent: QuestionBoxAgent; request: QuestionBoxRequest } | null | undefined, paseo: unknown): Promise<QuestionBoxOutcome>;
  /** The first handle of a run starts the scan, once. */
  usePaseo(paseo: unknown): void;
  /** Denies every pending box of a live Manager, Worker or Reviewer. Returns `<agentId>|<requestId>` of each denied. Never rejects. */
  scan(paseo: unknown): Promise<string[]>;
}

function isQuestionBoxPaseo(value: unknown): value is QuestionBoxPaseo {
  const candidate = value as { agents?: { list?: unknown; ref?: unknown } } | null | undefined;
  return typeof candidate?.agents?.list === "function" && typeof candidate?.agents?.ref === "function";
}

/** The role whose box is denied, or null for any other agent (the Orchestrator, a plain agent). */
function questionRoleOf(provider: unknown): QuestionBoxRole | null {
  const role = roleOfProvider(provider);
  return role === "manager" || role === "worker" || role === "reviewer" ? role : null;
}

export function createQuestionBox(deps: { log?: (message: string) => void } = {}): QuestionBox {
  const log = deps.log ?? ((message: string) => console.warn(message));
  /** Boxes being denied now, and the ones denied this run. */
  const inFlight = new Set<string>();
  const answered = new Set<string>();
  const remember = (key: string): void => {
    answered.add(key);
    if (answered.size > ANSWERED_MEMORY) answered.delete(answered.values().next().value!);
  };

  async function deny(paseo: QuestionBoxPaseo, agentId: string, role: QuestionBoxRole, requestId: string): Promise<QuestionBoxOutcome> {
    const key = `${agentId}|${requestId}`;
    if (inFlight.has(key) || answered.has(key)) return "ignored";
    inFlight.add(key);
    try {
      await paseo.agents.ref(agentId).respondToPermission({ requestId, response: { behavior: "deny", message: QUESTION_DENIED_MESSAGES[role] } });
      remember(key);
      return "denied";
    } catch (error) {
      log(`[paseo-bm] could not deny the question box ${requestId} of ${agentId}: ${errorText(error)}; it waits in Paseo's own prompt.`);
      return "failed";
    } finally {
      inFlight.delete(key);
    }
  }

  async function onRequested(event: { agent: QuestionBoxAgent; request: QuestionBoxRequest } | null | undefined, paseo: unknown): Promise<QuestionBoxOutcome> {
    try {
      const agent = event?.agent;
      const request = event?.request;
      const role = questionRoleOf(agent?.provider);
      if (role === null || typeof agent?.id !== "string" || request?.name !== ASK_USER_QUESTION || typeof request.id !== "string") return "ignored";
      if (!isQuestionBoxPaseo(paseo)) return "ignored";
      return await deny(paseo, agent.id, role, request.id);
    } catch (error) {
      log(`[paseo-bm] could not read a permission request: ${errorText(error)}`);
      return "failed";
    }
  }

  async function scan(paseo: unknown): Promise<string[]> {
    const denied: string[] = [];
    if (!isQuestionBoxPaseo(paseo)) return denied;
    try {
      const agents = await listAllAgents(paseo.agents.list.bind(paseo.agents), { includeArchived: false });
      for (const snapshot of agents) {
        const role = questionRoleOf(snapshot.provider);
        if (role === null || (typeof snapshot.archivedAt === "string" && snapshot.archivedAt !== "")) continue;
        const pending = Array.isArray(snapshot.pendingPermissions) ? (snapshot.pendingPermissions as unknown[]) : [];
        for (const entry of pending) {
          const request = (entry ?? {}) as { id?: unknown; name?: unknown };
          if (request.name !== ASK_USER_QUESTION || typeof request.id !== "string") continue;
          if ((await deny(paseo, snapshot.id, role, request.id)) === "denied") denied.push(`${snapshot.id}|${request.id}`);
        }
      }
    } catch (error) {
      log(`[paseo-bm] the scan of pending question boxes failed: ${errorText(error)}`);
    }
    return denied;
  }

  let scanned = false;
  const usePaseo = (paseo: unknown): void => {
    if (scanned || !isQuestionBoxPaseo(paseo)) return;
    scanned = true;
    void scan(paseo);
  };

  return {
    register(server) {
      if (typeof server?.on !== "function") return () => {};
      const on = (server.on as (name: string, handler: (event: never, context: { paseo?: unknown } | undefined) => Promise<void>) => () => void).bind(server);
      return on("agent.permission_requested", async (event: { agent: QuestionBoxAgent; request: QuestionBoxRequest }, hook) => {
        await onRequested(event, hook?.paseo);
        usePaseo(hook?.paseo);
      });
    },
    onRequested,
    usePaseo,
    scan,
  };
}
