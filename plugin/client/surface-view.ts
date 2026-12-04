/**
 * Which view the Beads Manager surface shows, and the hand-offs that open it
 * on a section or on a workspace's mission (autonomy design §A.12; ADR-053
 * decision 8).
 *
 * A surface takes no parameter, and a Command Center context can open a
 * surface but cannot pass it anything, so the surface keeps its view as state
 * and every hand-off is a one-shot slot (`slot.ts`) — the same shape
 * `launch-manager.ts` uses for its own Command Center item.
 *
 * Pure: no React, no React Native, no JSX.
 */

import { createSlot, type Slot } from "./slot";

/**
 * The views of the Beads Manager surface (ADR-053 decision 8): the Inbox is
 * the home; `missions` is the Missions section (`missions.tsx`, missions
 * design §10.1), where a mission's page lists its requests and each
 * repository's beads; `settings` is Settings, which holds Tools & skills as
 * one of its sections.
 */
export type SurfaceView = "inbox" | "missions" | "settings";

/** Where the surface opens: the Inbox (experience concept §3). */
export const SURFACE_HOME_VIEW: SurfaceView = "inbox";

/** The sections, always in this order, with the view each one opens on. */
export const SURFACE_SECTIONS = [
  { key: "inbox", label: "Inbox", home: "inbox" },
  { key: "missions", label: "Missions", home: "missions" },
  { key: "settings", label: "Settings", home: "settings" },
] as const satisfies ReadonlyArray<{ key: string; label: string; home: SurfaceView }>;

export type SurfaceSection = (typeof SURFACE_SECTIONS)[number]["key"];

/** The section a view belongs to: the one its tab shows as selected. Every view is its section's own screen. */
export function sectionOf(view: SurfaceView): SurfaceSection {
  return view;
}

/** The view a section's tab opens. */
export function sectionHomeOf(section: SurfaceSection): SurfaceView {
  return SURFACE_SECTIONS.find((entry) => entry.key === section)!.home;
}

/** A section of Settings a hand-off can open Settings on: Tools & skills (`settings-section.tsx`). */
export type SettingsPart = "tools";

/**
 * What a hand-off may name: a section of today, or `tools`, the view of the
 * retired Tools & skills screen (ADR-053 decision 8), which a hand-off queued
 * before it went may still carry.
 */
export type SectionRequest = SurfaceSection | "tools";

/** Where the surface opens for a hand-off: its view, and the part of Settings to bring into sight. */
export interface SurfaceOpening {
  view: SurfaceView;
  settingsPart: SettingsPart | null;
}

/**
 * Where a hand-off or a tab opens the surface. A section opens on its own
 * view; the retired `tools` view opens Settings on its Tools & skills section
 * instead of breaking; any other name opens the home (the Inbox).
 */
export function openingOf(request: string): SurfaceOpening {
  if (request === "tools") return { view: "settings", settingsPart: "tools" };
  const section = SURFACE_SECTIONS.find((entry) => entry.key === request);
  return { view: section === undefined ? SURFACE_HOME_VIEW : section.home, settingsPart: null };
}

/** The section a Command Center item asked for; one per loaded client bundle. */
export const sectionRequests: Slot<SectionRequest> = createSlot<SectionRequest>();

/** Body of a Command Center item that opens the surface on one section (the Inbox). */
export function selectSectionFromCommandCenter(
  context: { openSurface(id: string): void },
  surfaceId: string,
  section: SectionRequest,
  requests: Slot<SectionRequest> = sectionRequests,
): void {
  requests.put(section);
  context.openSurface(surfaceId);
}

/** "New mission" from the Command Center (ADR-034 decision 4): the Missions section opens its New mission form. */
export const newMissionRequests: Slot<true> = createSlot<true>();

/** Queues the New mission form and opens the surface on the Missions section. */
export function openNewMissionFromCommandCenter(context: { openSurface(id: string): void }, surfaceId: string, requests: Slot<true> = newMissionRequests): void {
  requests.put(true);
  selectSectionFromCommandCenter(context, surfaceId, "missions");
}

/** How often the Inbox re-reads the per-workspace figures (`workspaces.overview`) while it is quiet. */
export const OVERVIEW_POLL_MS = 10_000;

// ---------------------------------------------------------------------------
// A workspace's mission (ADR-053 decision 8): the Beads header button, the
// Beads composer pill and the Command Center's "Open Beads mission" open the
// mission page of the mission that owns the workspace — on its beads, for the
// first two —, or the Missions list when no mission does.
// ---------------------------------------------------------------------------

/** Which part of a mission's page a hand-off opens: its beads (and requests), or the whole page. */
export type MissionPart = "beads" | null;

/** A workspace whose mission was asked for. */
export interface MissionRequest {
  workspaceId: string;
  part: MissionPart;
}

/** The workspace whose mission a header button, a pill or a Command Center item asked for; one per loaded client bundle. */
export const missionRequests: Slot<MissionRequest> = createSlot<MissionRequest>();

/** Queues a workspace's mission and opens the Beads Manager surface, which resolves it (`missionOfWorkspace`). */
export function openMissionOfWorkspace(
  context: { openSurface(id: string): void },
  surfaceId: string,
  workspaceId: string,
  part: MissionPart,
  requests: Slot<MissionRequest> = missionRequests,
): void {
  requests.put({ workspaceId, part });
  context.openSurface(surfaceId);
}

/** Body of the workspace Command Center item "Open Beads mission": the mission page of the workspace's mission. */
export function selectMissionFromCommandCenter(
  context: { workspace: { id: string }; openSurface(id: string): void },
  surfaceId: string,
  requests: Slot<MissionRequest> = missionRequests,
): void {
  openMissionOfWorkspace(context, surfaceId, context.workspace.id, null, requests);
}

/**
 * What the Missions section opens once the surface resolved a request: a
 * mission's page (on `part`), or the list when `missionId` is null. One per
 * loaded client bundle; `missions.tsx` takes it, like `newMissionRequests`.
 */
export const missionPageRequests: Slot<{ missionId: string | null; part: MissionPart }> = createSlot<{ missionId: string | null; part: MissionPart }>();

/** A mission as `missionOfWorkspace` reads it: `missions.list`'s summary, in the list's order. */
export interface MissionOwner {
  missionId: string;
  state: "open" | "closed";
  repos: ReadonlyArray<{ workspaceId: string }>;
}

/**
 * The mission that owns a workspace; null when none does. In order:
 * the mission's own workspace (its folder is `…/Mission-List/<missionId>`,
 * missions design §3.1, ADR-034); then a mission whose repositories hold the
 * workspace, or the repository a placement or lane nests under
 * (`traces.workspaces`'s `placements`, delivery line design §3.1). An open
 * mission comes before a closed one; among each, the list's order (newest
 * first) decides. Pure.
 */
export function missionOfWorkspace(
  workspaceId: string,
  input: { missions: readonly MissionOwner[]; placements?: Readonly<Record<string, string>>; directory?: string | null },
): string | null {
  const folder = input.directory?.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  const own = input.missions.find((mission) => mission.missionId === folder);
  if (own !== undefined) return own.missionId;
  const repo = input.placements?.[workspaceId] ?? workspaceId;
  const holding = input.missions.filter((mission) => mission.repos.some((entry) => entry.workspaceId === repo || entry.workspaceId === workspaceId));
  return (holding.find((mission) => mission.state === "open") ?? holding[0])?.missionId ?? null;
}

/**
 * How a slash command says something back to the user.
 *
 * Paseo 0.8 gives a plugin slash command NO report channel: its context carries
 * only `paseo`, `rpc`, `openSurface`, `openSettings` and `openPanel`, and the
 * composer shows nothing unless `onSubmit` REJECTS — in which case the message
 * lands in an error toast. Reporting a success by throwing would paint
 * "Asked 2 Workers to stop" in the colour of a failure, which is a lie about
 * what happened.
 *
 * So a command puts its line here and opens the Beads Manager surface, which
 * draws it as an ordinary notice; tapping it takes it, which hides it.
 */
export const launcherNotices: Slot<string> = createSlot<string>();

// ---------------------------------------------------------------------------
// The "Beads" tab of a workspace (delta 20260918e §4.1): one entry in the "+"
// menu of the tab bar. It shows the beads and requests of the workspace's
// mission (ADR-053 decision 8), since a workspace panel cannot open the
// surface.
// ---------------------------------------------------------------------------

/** Workspace panel id; Paseo lists every workspace panel in the "+" menu. */
export const BEADS_TAB_PANEL_ID = "bm-beads";
