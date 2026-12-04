import type { PluginClientContext, PluginWorkspaceCommandContext } from "@getpaseo/plugin/client";
import {
  LAUNCHER_ICON,
  LAUNCHER_SURFACE_ID,
  selectFromCommandCenter,
} from "./client/launch-manager";
import { agentsStopAllRpc, managerEnsureRpc } from "./shared/contracts";
import { NEW_REQUEST_MARKER } from "./shared/new-request";
import { ManagerLauncherSurface } from "./client/launcher";
import { AGENT_TREE_ICON, AGENT_TREE_PANEL_ID } from "./client/agent-tree";
import { AgentTreePanel } from "./client/tree";
import { BEADS_TAB_PANEL_ID, launcherNotices, openNewMissionFromCommandCenter, selectMissionFromCommandCenter, selectSectionFromCommandCenter } from "./client/surface-view";
import { DashboardSettingsScreen, SETTINGS_ICON, SETTINGS_SCREEN_ID } from "./client/settings";
import { CHAT_CARD_KIND, CHAT_CARD_VERSION, chatCardSchema, toChatCards } from "./client/chat-card-parse";
import { ChatCardView } from "./client/chat-card";
import { ChatBeadsPanel } from "./client/chat-beads-panel";
import { workerNewNoticeOf, workerNewNotices } from "./client/worker-new";
import { BeadsTabPanel } from "./client/beads-tab";
import { registerBeadsComposerPills } from "./client/beads-composer-pill";
import { registerBeadsHeaderButtons } from "./client/beads-header-button";
import { registerBeadsManagerSidebarItem } from "./client/sidebar-item";

/**
 * A chat item as paseo-bm cards (v2, autonomy design §A.12), or nothing (the
 * item stays Paseo's). A report that asks questions is one card per question.
 */
function chatCardItems(item: { type: string }, phase: "streaming" | "complete") {
  const cards = toChatCards(item, phase);
  return cards === undefined || cards.length === 0
    ? undefined
    : { items: cards.map((card) => ({ type: "plugin" as const, kind: CHAT_CARD_KIND, version: CHAT_CARD_VERSION, data: card })) };
}

// ---------------------------------------------------------------------------
// Slash commands (delta 20260917e §4.4).
// ---------------------------------------------------------------------------

/** What Paseo hands a slash command: the workspace context plus the typed text. */
type WorkspaceCommand = PluginWorkspaceCommandContext & { args: string };

/**
 * `/bm-worker-new <request>`.
 *
 * A typing shortcut, not a second way to create a Worker (owner decision Q24):
 * the request goes to the Manager, and the Manager keeps doing what it always
 * does — mint the `requestId`, size the work, create the Worker, report back.
 * Creating a Worker here would leave those steps to nobody.
 *
 * `paseo.agents.ref().send()` is the path the app's own composer uses, so the
 * request is recorded as a real user message (verified fact P2) and none of the
 * three role prompts has to learn about this command.
 *
 * After sending, the owner reads where it went in THIS workspace (field report
 * 2026-10-21): the Beads tab opens here with the Main that got it, an "Open
 * Main" action, and where the new Worker will appear (`worker-new.ts`).
 */
async function runWorkerNew(context: WorkspaceCommand): Promise<void> {
  const request = context.args.trim();
  // `manager.ensure` is the same call the launcher button makes: it finds this
  // workspace's live Manager or starts one, and de-duplicates server-side.
  // `forNewRequest` also answers the Main's mission and where its Worker appears.
  const ensured = await context.rpc(managerEnsureRpc, { workspaceId: context.workspace.id, forNewRequest: true });
  const { agentId } = ensured;
  // Verbatim: anything we prefixed would be quoted back at the user as their
  // own words, and would land in the trace store as part of the request. No
  // args sends nothing at all, because an empty message would force the Manager
  // to invent a request, which its own rules forbid.
  // The flag line tells the Manager this is NEW work, not a follow-up. Without
  // it the Manager applies its own rule -- a message while a request is live is
  // a follow-up -- and hands the words to the Worker already busy, which is the
  // opposite of what this command is for (delta 20260917f §2, bug A).
  if (request !== "") {
    await context.paseo.agents.ref(agentId).send(`${NEW_REQUEST_MARKER}\n${request}`);
    // Sent: the notice is drawn by this workspace's Beads tab, a workspace
    // panel (it has `navigation.openAgent`; a command context has none).
    workerNewNotices.put(workerNewNoticeOf(ensured, context.workspace.id));
    context.openPanel(BEADS_TAB_PANEL_ID);
    return;
  }
  // Nothing typed: the chat opens, so the user can type into it. That goes
  // through the Command Center hand-off, because a command context has no
  // `navigation.openAgent` — only a surface does. The surface calls
  // `manager.ensure` a second time on the way; that call is idempotent and
  // returns the Manager this one just ensured.
  selectFromCommandCenter(context);
}

/** English plural for a count: `1 Worker`, `0 Workers`, `2 Workers`. */
function counted(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

/**
 * What the user is told after `/bm-worker-stop-all`.
 *
 * Every word is weighed against verified fact P4: Paseo gives a plugin no way
 * to cancel an agent, so the command delivers a notice and nothing more.
 * "Asked … to stop" is what happened; "stopped" would be a promise the product
 * cannot keep, and a user who believes it will not go back and check.
 */
function stopAllSummary(result: { workers: number; reviewers: number; skipped: number }): string {
  return (
    `Asked ${counted(result.workers, "Worker")} and ${counted(result.reviewers, "Reviewer")} ` +
    `in this workspace to stop; skipped ${counted(result.skipped, "agent")} (archived, or not running). ` +
    `Paseo cannot cancel an agent from a plugin, so each one stops itself once it reads the notice.`
  );
}

/**
 * `/bm-worker-stop-all`. The server picks the targets and sends the notices;
 * this only reports the counts it answers with.
 */
async function runWorkerStopAll(context: WorkspaceCommand): Promise<void> {
  const result = await context.rpc(agentsStopAllRpc, { workspaceId: context.workspace.id });
  // Paseo 0.8 gives a slash command no report channel: the only thing the
  // composer ever shows is a REJECTION, turned into an error toast. Reporting a
  // success that way would paint "Asked 2 Workers to stop" in the colour of a
  // failure. So the summary is posted to the Beads Manager surface, which draws
  // it as an ordinary notice. Staying silent is not an option either: the user
  // must learn the agents were ASKED, not killed (P4).
  launcherNotices.put(stopAllSummary(result));
  context.openSurface(LAUNCHER_SURFACE_ID);
}

/**
 * Client entry of the paseo-bm plugin (Technical Design §8).
 *
 * It registers the "Beads Manager" surface — Inbox · Missions · Settings,
 * Tools & skills being a section of Settings (ADR-053 decision 8) — with its
 * sidebar item and four
 * Command Center items: "Open Beads Manager" opens the workspace's Manager
 * through `manager.ensure` (WP-113), "Open Beads mission" opens the page of
 * the mission that owns the workspace, "Open Beads Inbox" opens the Inbox and
 * "New mission" the New mission form; plus a plugin settings screen for the
 * trace-store warning threshold. It also registers the read-only "Beads
 * agents" workspace panel (agent tree + role configuration).
 *
 * It also turns paseo-bm's messages into chat cards (cards v2, autonomy design
 * §A.12), registers the two slash commands of delta 20260917e §4.4, and adds
 * the "Beads" tab that Paseo lists in the "+" menu of every workspace (delta
 * 20260918e §4.1): the beads and requests of the workspace's mission.
 *
 * This entry must never import from `server/`: that is a compile error.
 *
 * Declared as a hoisted `export default function`, not `const` + `export
 * default`: Paseo 0.8 rewrites esbuild's export getters into eager copies
 * (makeHermesInteropEager), so a late-bound default export is copied while
 * still undefined and the daemon refuses the plugin ("must default export a
 * function"). Guarded by test/plugin-bundle-cjs.test.ts.
 */
export default function contribute(client: PluginClientContext): () => void {
  // Register the surface before the sidebar item that points at it.
  const removers = [
    client.addSurface(LAUNCHER_SURFACE_ID, ManagerLauncherSurface),
    registerBeadsManagerSidebarItem(client),
    client.addCommandCenterItem({
      id: "open-beads-manager",
      title: "Open Beads Manager",
      icon: LAUNCHER_ICON,
      keywords: ["beads", "manager", "paseo-bm"],
      context: "workspace",
      onSelect: (context) => selectFromCommandCenter(context),
    }),
    // ADR-053 decision 8: the page of the mission that owns this workspace (its requests and beads), else the Missions list.
    client.addCommandCenterItem({
      id: "open-beads-mission",
      title: "Open Beads mission",
      icon: "Target",
      keywords: ["beads", "mission", "requests", "paseo-bm"],
      context: "workspace",
      onSelect: (context) => selectMissionFromCommandCenter(context, LAUNCHER_SURFACE_ID),
    }),
    // Autonomy design §A.12: the surface opens on a section through a slot,
    // since a surface takes no parameter. From anywhere: the Inbox is global.
    client.addCommandCenterItem({
      id: "open-beads-inbox",
      title: "Open Beads Inbox",
      icon: "Inbox",
      keywords: ["beads", "inbox", "decisions", "alerts", "paseo-bm"],
      context: "global",
      onSelect: (context) => selectSectionFromCommandCenter(context, LAUNCHER_SURFACE_ID, "inbox"),
    }),
    // ADR-034 decision 4: the Missions section's New mission form, so the Main starts in the mission's own workspace. From anywhere: a mission spans repos.
    client.addCommandCenterItem({
      id: "new-beads-mission",
      title: "New mission",
      icon: "Target",
      keywords: ["beads", "mission", "main", "new", "paseo-bm"],
      context: "global",
      onSelect: (context) => openNewMissionFromCommandCenter(context, LAUNCHER_SURFACE_ID),
    }),
    client.addSlashCommand({
      name: "bm-worker-new",
      description: "Give Beads Manager a new request; it creates the Worker",
      argumentHint: "<what you want done>",
      context: "workspace",
      onSubmit: (context) => runWorkerNew(context),
    }),
    client.addSlashCommand({
      name: "bm-worker-stop-all",
      description: "Ask every running Beads Worker and Reviewer in this workspace to stop",
      argumentHint: "",
      context: "workspace",
      onSubmit: (context) => runWorkerStopAll(context),
    }),
    client.addSettingsScreen({
      id: SETTINGS_SCREEN_ID,
      title: "Beads Dashboard",
      icon: SETTINGS_ICON,
      Component: DashboardSettingsScreen,
    }),
    // paseo-bm's messages as cards v2 (autonomy design §A.12): decisions live
    // from the store, reports, verdicts, briefs, and notices as compact
    // lines. Only paseo-bm's own messages are changed; the retired
    // Orchestrator's blocks stay plain text (ADR-053 decision 1).
    client.addTimelineTransformer({
      id: "bm-chat-received",
      query: { itemType: "user_message" },
      transform: ({ item, phase }) => chatCardItems(item, phase),
    }),
    client.addTimelineTransformer({
      id: "bm-chat-sent",
      query: { itemType: "assistant_message" },
      transform: ({ item, phase }) => chatCardItems(item, phase),
    }),
    client.addTimelineRenderer({
      kind: CHAT_CARD_KIND,
      version: CHAT_CARD_VERSION,
      schema: chatCardSchema,
      Component: ChatCardView,
    }),
    client.addWorkspacePanel({
      id: "bm-chat-beads",
      title: "Beads in this chat",
      icon: "ListChecks",
      context: "agent",
      Component: ChatBeadsPanel,
    }),
    // Before "Beads agents", so it leads paseo-bm's entries in the "+" menu.
    // No `locations`: Paseo's default, ["workspace"], is the tab bar.
    client.addWorkspacePanel({
      id: BEADS_TAB_PANEL_ID,
      title: "Beads",
      icon: "ListChecks",
      context: "workspace",
      Component: BeadsTabPanel,
    }),
    // The same tab from a button on every workspace header: Paseo 0.8's mobile
    // app has no "+" menu (delta 20260918e §4.6).
    registerBeadsHeaderButtons(client),
    // And from a pill above every bm-* agent's composer: Paseo 0.12's mobile
    // header draws no plugin header buttons (owner decision 2026-10-25).
    registerBeadsComposerPills(client),
    client.addWorkspacePanel({
      id: AGENT_TREE_PANEL_ID,
      title: "Beads agents",
      icon: AGENT_TREE_ICON,
      context: "workspace",
      Component: AgentTreePanel,
    }),
  ];
  return () => {
    for (const remove of removers) void remove();
  };
}
