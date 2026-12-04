/**
 * "Beads Manager" surface (WP-113): the screen behind the sidebar item and the
 * Command Center items. It only renders; the launch logic, texts and styles live
 * in `launch-manager.ts`, which is tested without a renderer.
 *
 * It is the section router of the management surface (autonomy design §A.12,
 * ADR-053 decision 8): it opens on the Inbox, and the shell header
 * (`shell-header.tsx`, the approved mockup's bar) switches Inbox · Missions ·
 * Settings, the Inbox tab carrying the count of what needs the owner.
 * Missions is `missions.tsx` (missions design §10): a mission's page lists
 * its requests and each repository's beads. Settings is
 * `settings-section.tsx`, built from the Setup screen's pieces, and holds
 * Tools & skills as a section (`tools-screen.tsx`'s pieces); a hand-off that
 * names the retired Tools & skills screen opens Settings on that section
 * (`openingOf`).
 *
 * A workspace's mission (the Beads header button and composer pill, the
 * Command Center's "Open Beads mission") arrives as a `missionRequests`
 * workspace; the surface resolves it (`missionOfWorkspace`) once the missions
 * and the workspaces are read, and hands the Missions section its page — or
 * the list when no mission owns the workspace.
 *
 * Client rules: React Native primitives only, every color from theme.colors,
 * no Node builtin imports.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginSurfaceProps, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { SettingsScreen } from "./settings-section";
import { useToolsQueries } from "./tools-screen";
import { InboxScreen, useInbox } from "./inbox";
import { MISSIONS_QUERY_KEYS, MissionsScreen } from "./missions";
import { inboxTab } from "./inbox-model";
import { missionProjectsOf, projectIndexOf, projectWorkspacesOf, type ListedWorkspaceEntry } from "./mission-projects";
import {
  SURFACE_HOME_VIEW,
  SURFACE_SECTIONS,
  launcherNotices,
  missionOfWorkspace,
  missionPageRequests,
  missionRequests,
  openingOf,
  sectionOf,
  sectionRequests,
  type SurfaceOpening,
} from "./surface-view";
import { ShellHeader } from "./shell-header";
import type { TextTab } from "./text-tabs";
import { toneColor } from "./tone";
import { managerEnsureRpc, missionsListRpc, tracesWorkspacesRpc } from "../shared/contracts";
import {
  launcherStatusLines,
  launcherStyles,
  launchRequests,
  managerLauncher,
  runPendingRequest,
  type StatusLine,
} from "./launch-manager";
import { useUpdateStatus } from "./update-status";

/** A listed workspace: its name, and its project's facts for the missions' project list. */
interface WorkspaceRow extends ListedWorkspaceEntry {
  id: string;
  label: string;
}

/** How long the missions' names on the Inbox's mission cards stay fresh: a name changes seldom. */
const MISSION_NAMES_STALE_MS = 60_000;

/**
 * The surface's status strip: a slash command's notice (tap to dismiss), a host
 * too old to open agents, and the state of the last Manager launch. Built once
 * by the surface and drawn on every section (delta 20260918e §4.2); the lines
 * come from `launcherStatusLines`.
 */
function LauncherStatus({
  lines,
  onDismiss,
  theme,
  styles,
}: {
  lines: readonly StatusLine[];
  onDismiss: () => void;
  theme: PluginTheme;
  styles: ReturnType<typeof launcherStyles>;
}) {
  return (
    <>
      {lines.map((line) =>
        line.dismissable ? (
          <Pressable
            key={line.key}
            accessibilityRole="button"
            accessibilityLabel={`${line.text}. Dismiss.`}
            onPress={onDismiss}
            style={styles.row}
          >
            <Text style={styles.rowSubtitle}>{line.text}</Text>
          </Pressable>
        ) : (
          <Text
            key={line.key}
            accessibilityLiveRegion="polite"
            style={[styles.notice, { color: toneColor(theme, line.tone) }]}
          >
            {line.text}
          </Text>
        ),
      )}
    </>
  );
}

export function ManagerLauncherSurface(props: PluginSurfaceProps) {
  const { theme, layout, navigation } = props;
  const paseo = usePaseo();
  // Every section shares this surface (Q-036), so the view is state here and
  // each Command Center hand-off is a queue, exactly like the launch request
  // below. It opens on the Inbox (autonomy design §A.12). A tab or a
  // hand-off sets a new opening, so Settings brings its asked part into sight
  // once per hand-off (`openingOf`).
  const [opening, setOpening] = useState<SurfaceOpening>(() => openingOf(SURFACE_HOME_VIEW));
  const view = opening.view;
  const setView = (next: SurfaceOpening["view"]) => setOpening({ view: next, settingsPart: null });
  const ensure = useRpc(managerEnsureRpc);
  const listStored = useRpc(tracesWorkspacesRpc);
  const stored = useQuery({
    queryKey: ["paseo-bm", "launcher", "stored-workspaces"],
    queryFn: () => listStored({}),
  });
  const listMissions = useRpc(missionsListRpc);
  const openAgent = navigation?.openAgent;
  const state = useSyncExternalStore(
    managerLauncher.subscribe,
    managerLauncher.getState,
    managerLauncher.getState,
  );
  // What a slash command had to say. It has no channel of its own except an
  // error toast, which would paint a success red (surface-view.ts).
  const commandNotice = useSyncExternalStore(
    launcherNotices.subscribe,
    launcherNotices.peek,
    launcherNotices.peek,
  );
  const styles = useMemo(() => launcherStyles(theme, layout.compact), [theme, layout.compact]);

  // Settings' Tools & skills reads the machine (three `--version` runs) and the skills' use: read
  // both ahead when the surface opens, so the section shows at once when Settings is opened.
  const toolsQueries = useToolsQueries();
  const queryClient = useQueryClient();
  useEffect(() => {
    void queryClient.prefetchQuery(toolsQueries.status);
    void queryClient.prefetchQuery(toolsQueries.usage);
  }, [queryClient, toolsQueries]);

  const workspaces = useQuery({
    queryKey: ["paseo-bm", "launcher", "workspaces"],
    queryFn: async (): Promise<WorkspaceRow[]> => {
      const result = await paseo.workspaces.list({
        sort: [{ key: "activity_at", direction: "desc" }],
      });
      return result.entries
        .filter((workspace) => !workspace.archivingAt)
        .map((workspace) => ({
          id: workspace.id,
          label: workspace.title || workspace.name,
          projectId: workspace.projectId,
          projectDisplayName: workspace.projectDisplayName,
          projectCustomName: workspace.projectCustomName ?? null,
          projectRootPath: workspace.projectRootPath,
          ...(workspace.workspaceDirectory === undefined ? {} : { workspaceDirectory: workspace.workspaceDirectory }),
          workspaceKind: workspace.workspaceKind,
          activityAt: workspace.activityAt,
        }));
    },
  });

  // Every project list leaves the plugin's own homes out (missions design §3.1).
  const projectWorkspaces = useMemo(() => projectWorkspacesOf(workspaces.data, stored.data, stored.isError), [workspaces.data, stored.data, stored.isError]);
  // The missions name the Inbox's mission cards (an `m:` card's workspace is its mission, missions design §4.1).
  // Names change seldom: read at most once a minute while the Inbox shows; the Missions screen polls the same entry itself.
  const missions = useQuery({ queryKey: MISSIONS_QUERY_KEYS.list, queryFn: () => listMissions({}), staleTime: MISSION_NAMES_STALE_MS, refetchInterval: view === "inbox" ? MISSION_NAMES_STALE_MS : false });
  // Missions choose Paseo projects, not workspaces (`mission-projects.html`): one row per project, its root
  // workspace the one a mission already uses, and every workspace's repository named by its project.
  const missionRepos = useMemo(() => new Set((missions.data?.missions ?? []).flatMap((mission) => mission.repos.map((repo) => repo.workspaceId))), [missions.data]);
  const missionProjects = useMemo(
    () => missionProjectsOf(workspaces.data, stored.data, stored.isError, missionRepos) ?? [],
    [workspaces.data, stored.data, stored.isError, missionRepos],
  );
  const repoIndex = useMemo(() => projectIndexOf(workspaces.data), [workspaces.data]);
  // A project's name for the Inbox: open workspaces first, then the history of closed ones, then the missions.
  const projectOf = useMemo(() => {
    const names = new Map<string, string>();
    for (const mission of missions.data?.missions ?? []) names.set(mission.missionId, `Mission ${mission.code} · ${mission.name}`);
    for (const closed of stored.data?.workspaces ?? []) {
      if (closed.lastKnownName !== null) names.set(closed.workspaceId, closed.lastKnownName);
    }
    // The project's own name, as the mockup's group headings show it (change-014).
    for (const workspace of projectWorkspaces ?? []) names.set(workspace.id, workspace.label);
    return (workspaceId: string) => names.get(workspaceId) ?? null;
  }, [stored.data, projectWorkspaces, missions.data]);
  // Read every INBOX_POLL_MS while the Inbox shows, kept otherwise for the tab's count.
  const inbox = useInbox({
    visible: view === "inbox",
    projectOf,
    can: { openAgent: openAgent !== undefined, openWorkspace: navigation?.openWorkspace !== undefined },
  });
  // Mounting this surface performs one cached automatic check. The provider,
  // not the view, enforces the same-local-day network limit.
  const updates = useUpdateStatus();

  // Open a section when a Command Center item queued one; the retired Tools & skills view opens Settings on that section.
  useEffect(() => {
    const run = () => {
      const section = sectionRequests.take();
      if (section !== null) setOpening(openingOf(section));
    };
    run();
    return sectionRequests.subscribe(run);
  }, []);

  // Open a workspace's mission when a Beads button or the Command Center queued one (ADR-053 decision 8):
  // taken once the missions and the workspaces are read, so a surface that just opened resolves it too.
  const missionsSettled = missions.data !== undefined || missions.isError;
  const workspacesSettled = workspaces.data !== undefined || workspaces.isError;
  const storedSettled = stored.data !== undefined || stored.isError;
  useEffect(() => {
    const run = () => {
      if (missionRequests.peek() === null || !missionsSettled || !workspacesSettled || !storedSettled) return;
      const request = missionRequests.take()!;
      const missionId = missionOfWorkspace(request.workspaceId, {
        missions: missions.data?.missions ?? [],
        ...(stored.data?.placements === undefined ? {} : { placements: stored.data.placements }),
        directory: workspaces.data?.find((workspace) => workspace.id === request.workspaceId)?.workspaceDirectory ?? null,
      });
      missionPageRequests.put({ missionId, part: missionId === null ? null : request.part });
      setView("missions");
    };
    run();
    return missionRequests.subscribe(run);
  }, [missionsSettled, workspacesSettled, storedSettled, missions.data, workspaces.data, stored.data]);

  // Run a launch queued by the Command Center item, now, whenever one arrives,
  // and when a pending launch ends (a request that came meanwhile waited).
  useEffect(() => {
    const run = () => {
      void runPendingRequest(launchRequests, managerLauncher, { ensure, openAgent });
    };
    run();
    const stopRequests = launchRequests.subscribe(run);
    const stopLauncher = managerLauncher.subscribe(run);
    return () => {
      stopRequests();
      stopLauncher();
    };
  }, [ensure, openAgent]);


  // The section tabs, above every view: Inbox (with its count) · Missions · Settings.
  const tabs: TextTab[] = SURFACE_SECTIONS.map((section) => {
    if (section.key === "settings") {
      return { key: section.key, label: section.label, indicatorIcon: updates.data?.updateAvailable === true ? "Download" : null };
    }
    if (section.key !== "inbox") return { key: section.key, label: section.label };
    const tab = inboxTab(inbox.view?.count ?? null);
    return {
      key: tab.key,
      label: tab.label,
      badge: tab.count ?? null,
      accessibilityLabel: tab.hint === undefined ? tab.label : `${tab.label}: ${tab.hint}`,
    };
  });
  // The shell (the mockup's header): the brand and the section nav in one
  // bar, the section's own screen below it.
  const framed = (screen: ReactNode) => (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ShellHeader
        tabs={tabs}
        selected={sectionOf(view)}
        onSelect={(key) => setOpening(openingOf(key))}
        theme={theme}
        compact={layout.compact}
      />
      <View style={{ flex: 1 }}>{screen}</View>
    </View>
  );

  // Built ONCE and placed on every view of the surface (the Inbox, Missions,
  // Settings), so a slash command's notice and a launch error are seen
  // wherever the surface is.
  const status = (
    <LauncherStatus
      lines={launcherStatusLines({ commandNotice, canOpenAgents: openAgent !== undefined, state })}
      onDismiss={() => launcherNotices.take()}
      theme={theme}
      styles={styles}
    />
  );

  if (view === "inbox") {
    return framed(<InboxScreen {...props} data={inbox} status={status} onOpenWork={() => setView("missions")} />);
  }

  if (view === "missions") {
    // Missions (missions design §10): one row per Paseo project (`mission-projects.html`), plugin homes left out.
    return framed(
      <MissionsScreen {...props} projects={missionProjects} repoIndex={repoIndex} status={status} onOpenInbox={() => setView("inbox")} />,
    );
  }

  // Settings (experience concept §4.4, change-014 outcome 5), with Tools & skills as a section.
  return framed(<SettingsScreen {...props} status={status} updates={updates} opening={opening} />);
}
