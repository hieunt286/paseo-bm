import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * What the client views are wired to and how they are laid out, read from
 * their source — every such check in one file (bead 81y2.16, code review
 * 2026-09-30 §7).
 *
 * The repo has no React renderer: test/helpers/element-tree.ts expands only
 * hook-free views, and these ones hold their state in hooks (`useRpc`,
 * `useQuery`, `useState`), so which RPC they call and which piece they draw
 * where is checked on the text. A view that becomes hook-free moves to a
 * render test beside its model; the hook-free pieces these screens draw are
 * rendered there already. Retired names are proven gone in
 * retired-names.test.ts; the structure rules (no color literal, no web-only
 * construct, no native driver) stay beside their files.
 */

const source = (file: string) => readFileSync(fileURLToPath(new URL(`../plugin/client/${file}`, import.meta.url)), "utf8");

describe("launcher.tsx: the Beads Manager surface", () => {
  const launcher = source("launcher.tsx");

  it("draws every section under the shell header, with no button-styled tabs", () => {
    expect(launcher.match(/<ShellHeader\b/g)).toHaveLength(1);
    expect(launcher).not.toMatch(/StatusTabs/);
    const header = source("shell-header.tsx");
    expect(header).toMatch(/<TextTabs\b[^>]*height=\{SHELL_HEADER_HEIGHT\}/);
    // ADR-053 decision 1: no Orchestrator status, so the header reads nothing.
    expect(header).not.toMatch(/useOrchestratorActions|HEADER_STATE_POLL_MS|useRpc\(|useQuery\(/);
  });

  it("builds the status strip once and places it on every section", () => {
    expect(launcher.match(/<LauncherStatus\b/g)).toHaveLength(1);
    expect(launcher).toMatch(/<InboxScreen\b.*\bstatus=\{status\}/);
    expect(launcher).toMatch(/<SettingsScreen\b.*\bstatus=\{status\}/);
    expect(launcher).toMatch(/<MissionsScreen\b.*\bstatus=\{status\}/);
  });

  it("has no Projects screen (ADR-053 decision 8): no WorkScreen, no project page, no workspace figures read; the empty Inbox leads to Missions", () => {
    expect(launcher).not.toMatch(/<WorkScreen\b|<ProjectPage\b|workspacesOverviewRpc|overviewPolling|projectRequests/);
    expect(launcher).toMatch(/<InboxScreen \{\.\.\.props\} data=\{inbox\} status=\{status\} onOpenWork=\{\(\) => setView\("missions"\)\} \/>/);
  });

  it("resolves a queued workspace's mission once the missions, the workspaces and the stored history are read, and hands Missions its page (ADR-053 decision 8)", () => {
    const effect = launcher.slice(launcher.indexOf("const missionsSettled"), launcher.indexOf("return missionRequests.subscribe(run);"));
    expect(effect).toMatch(/if \(missionRequests\.peek\(\) === null \|\| !missionsSettled \|\| !workspacesSettled \|\| !storedSettled\) return;/);
    expect(effect).toMatch(/missionOfWorkspace\(request\.workspaceId, \{/);
    expect(effect).toMatch(/placements: stored\.data\.placements/);
    expect(effect).toMatch(/directory: workspaces\.data\?\.find\(\(workspace\) => workspace\.id === request\.workspaceId\)\?\.workspaceDirectory \?\? null/);
    expect(effect).toMatch(/missionPageRequests\.put\(\{ missionId, part: missionId === null \? null : request\.part \}\);\s*setView\("missions"\);/);
  });

  it("routes the Missions section to its screen, with one row per Paseo project (missions design §10.1; mission-projects.html)", () => {
    expect(launcher).toMatch(/if \(view === "missions"\) \{\s*\/\/[^\n]*\n\s*return framed\(\s*<MissionsScreen \{\.\.\.props\} projects=\{missionProjects\} repoIndex=\{repoIndex\}/);
    // Built from the same `workspaces.list` read, the plugin homes and placements left out, the root workspace a mission uses first.
    expect(launcher).toMatch(/missionProjectsOf\(workspaces\.data, stored\.data, stored\.isError, missionRepos\)/);
    // Settings and Tools take no project list: no per-project autonomy (ADR-053 decision 3).
    expect(launcher).not.toMatch(/projectNames|insightsProjects/);
    // The Inbox names its mission cards from the same missions.list entry, read at most once a minute (no 5 s poll).
    expect(launcher).toMatch(/queryKey: MISSIONS_QUERY_KEYS\.list, queryFn: \(\) => listMissions\(\{\}\), staleTime: MISSION_NAMES_STALE_MS, refetchInterval: view === "inbox" \? MISSION_NAMES_STALE_MS : false/);
    expect(launcher).toMatch(/const MISSION_NAMES_STALE_MS = 60_000;/);
    const missions = source("missions.tsx");
    for (const rpc of ["missionsListRpc", "missionGetRpc", "missionChangeRpc", "missionEnsureRpc", "missionsCreateRpc", "missionAnswerSwitchRpc", "memoryListRpc", "missionIntegrationRevokeRpc", "missionIntegrationAskRpc", "beadsListRpc"]) {
      expect(missions).toMatch(new RegExp(`useRpc\\(${rpc}\\)`));
    }
    // The list and the page are read every WORK_POLL_MS while they show (§10.1).
    expect(missions).toMatch(/queryKey: MISSIONS_QUERY_KEYS\.list, queryFn: \(\) => listMissions\(\{\}\), \.\.\.pollWhile\(place\.view === "list"\)/);
    expect(missions).toMatch(/queryKey: MISSIONS_QUERY_KEYS\.page\(missionId\), queryFn: \(\) => getMission\(\{ missionId \}\), \.\.\.pollWhile\(place\.view === "page"\)/);
    // New mission opens empty every time: New, Cancel and a made mission each reset the one form state (review U1).
    expect(missions).toMatch(/const NEW_FORM_IDLE: NewForm = \{ draft: EMPTY_MISSION_DRAFT, tried: false, confirming: null, creating: false, error: null, filter: "" \};/);
    expect(missions).toMatch(/onNew=\{\(\) => \{\s*setForm\(NEW_FORM_IDLE\);\s*setPlace\(\{ view: "new" \}\);/);
    expect(missions).toMatch(/onCancel=\{\(\) => \{\s*setForm\(NEW_FORM_IDLE\);\s*setPlace\(\{ view: "list" \}\);/);
    expect(missions).toMatch(/setForm\(NEW_FORM_IDLE\);\s*openPage\(id,/);
  });

  it("reads a mission's repositories' beads only while its page shows, at most once a minute; its requests come with mission.get, no traces.list (ADR-053 decision 8)", () => {
    const missions = source("missions.tsx");
    const hook = missions.slice(missions.indexOf("export function useMissionBeads("), missions.indexOf("export function MissionBeadsPanel("));
    expect(hook).toMatch(/const poll = \{ enabled: visible, refetchInterval: visible \? MISSION_WORK_POLL_MS : \(false as const\), staleTime: MISSION_WORK_POLL_MS \};/);
    expect(hook).toMatch(/queryKey: MISSIONS_QUERY_KEYS\.beads\(source\.workspaceId\), queryFn: \(\) => listBeads\(\{ workspaceId: source\.workspaceId \}\), \.\.\.poll/);
    expect(missions).toMatch(/export const MISSION_WORK_POLL_MS = 60_000;/);
    expect(missions).not.toMatch(/tracesListRpc|listTraces/);
    expect(missions).toMatch(/const beads = useMissionBeads\(place\.view === "page" \? page\.data : undefined, place\.view === "page"\);/);
    // A request from the surface opens the page on its part, or the list.
    expect(missions).toMatch(/const request = missionPageRequests\.take\(\);/);
    expect(missions).toMatch(/setUi\(\{ \.\.\.PAGE_UI_IDLE, part: request\.part \}\);\s*setPlace\(\{ view: "page", missionId: request\.missionId \}\);/);
  });

  it("draws the Beads tab as the beads and requests of the workspace's mission, under the /bm-worker-new notice", () => {
    expect(source("beads-tab.tsx")).toMatch(/return <MissionBeadsPanel \{\.\.\.props\} status=\{status\} \/>;/);
    const panel = source("missions.tsx").slice(source("missions.tsx").indexOf("export function MissionBeadsPanel("));
    expect(panel).toMatch(/missionOfWorkspace\(workspaceId, \{/);
    expect(panel).toMatch(/<BeadsCard beads=\{beads\}/);
    expect(panel).toMatch(/<RequestsCard requests=\{view\.requests\}/);
  });

  it("shows Settings with the strip and the opening that brought it up, and no Setup, Insights or Tools & skills screen (ADR-053 decision 8)", () => {
    expect(launcher).toMatch(/<SettingsScreen \{\.\.\.props\} status=\{status\} updates=\{updates\} opening=\{opening\} \/>/);
    expect(launcher).not.toMatch(/<ToolsScreen\b|ToolsScreen/);
    expect(launcher).not.toMatch(/<SetupScreen\b/);
    expect(launcher).not.toMatch(/<InsightsScreen\b|"insights"/);
  });

  it("opens a tab or a queued section through openingOf, so the retired Tools & skills view opens Settings on that section (ADR-053 decision 8)", () => {
    expect(launcher).toMatch(/onSelect=\{\(key\) => setOpening\(openingOf\(key\)\)\}/);
    expect(launcher).toMatch(/const section = sectionRequests\.take\(\);\s*if \(section !== null\) setOpening\(openingOf\(section\)\);/);
    expect(launcher).toMatch(/const \[opening, setOpening\] = useState<SurfaceOpening>\(\(\) => openingOf\(SURFACE_HOME_VIEW\)\);/);
    expect(launcher).not.toMatch(/sectionHomeOf/);
  });

  it("checks updates on surface mount, shows the Settings indicator, and gives Settings the shared result", () => {
    expect(launcher).toMatch(/const updates = useUpdateStatus\(\)/);
    expect(launcher).toMatch(/indicatorIcon: updates\.data\?\.updateAvailable === true \? "Download" : null/);
    expect(source("update-status.ts")).toMatch(/queryFn: \(\) => check\(\{ force: false \}\)/);
    expect(source("update-status.ts")).toMatch(/mutationFn: \(\) => check\(\{ force: true \}\)/);
  });

  it("reads workspaces.data most recent activity first, and names projects without the plugin homes (delta 20260918f §4.5)", () => {
    expect(launcher).toMatch(/sort: \[\{ key: "activity_at", direction: "desc" \}\]/);
    expect(launcher).toMatch(/projectWorkspacesOf\(workspaces\.data, /);
  });
});

describe("settings-section.tsx: the Settings screen", () => {
  const section = source("settings-section.tsx");
  const code = section.replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("builds More's groups from the Setup screen's pieces", () => {
    for (const piece of ["<RolesSection", "<AgentToolsBlockView", "<CleanupBlock", "<TraceActions", "signInRows(data)"]) {
      expect(code).toContain(piece);
    }
    // The command-line tools and the skills are Tools & skills' (its section below), not More's.
    const more = code.slice(code.indexOf("const agents = ("), code.indexOf("const coordinationGroup ="));
    expect(more.length).toBeGreaterThan(0);
    for (const gone of ["<ToolCard", "<SkillsInstallBlock", "SkillsBlock", "<SkillsSection"]) expect(more).not.toContain(gone);
    for (const gone of ["<SkillsInstallBlock", "SkillsBlock"]) expect(code).not.toContain(gone);
  });

  it("draws Coordination, then Tools & skills, then More, in that order (change-014 outcome 5; no Autonomy group, ADR-053 decisions 3 and 8)", () => {
    const at = (needle: string) => code.indexOf(needle);
    expect(at('title="Autonomy"')).toBe(-1);
    const screen = code.slice(code.indexOf("export function SettingsScreen("));
    const inScreen = (needle: string) => screen.indexOf(needle);
    expect(inScreen('title="Coordination"')).toBeGreaterThan(0);
    expect(inScreen('title="Coordination"')).toBeLessThan(inScreen("<ToolsSkillsSection"));
    expect(inScreen("<ToolsSkillsSection")).toBeLessThan(inScreen('title="More"'));
    expect(inScreen('title="More"')).toBeLessThan(inScreen("SETTINGS_GROUPS.map("));
  });

  it("shows exactly the three owner settings in Coordination — rollover, the supervised line, archiving — saving one key through coordination.set, and resets the rollover draft to its default (ADR-053 decision 8)", () => {
    // The advice cadence's card is retired (ADR-029 decision 9).
    expect(section).not.toContain("AdviceCadenceRow");
    expect(section).not.toContain("advice.everyFinished");
    expect(section).toMatch(/useRpc\(coordinationSettingsRpc\)/);
    expect(section).toMatch(/const output = await save\(change\);/);
    expect(section).toContain("<CoordinationGroup");
    const group = code.slice(code.indexOf("function CoordinationGroup("), code.indexOf("export const TOOLS_MEANING"));
    expect(group.match(/<RolloverGroup\b/g)).toHaveLength(1);
    expect(group.match(/<SwitchGroup\b/g)).toHaveLength(2);
    expect(group).toMatch(/<SwitchGroup viewOf=\{lineCardView\} changeOf=\{lineToggleChange\}/);
    expect(group).toMatch(/<SwitchGroup viewOf=\{cleanupCardView\} changeOf=\{cleanupToggleChange\}/);
    expect(group).toMatch(/COORDINATION_CARDS\.map\(/);
    // The constants have no card: no compaction, CI, review or archive-window card, no turn-on confirmation.
    expect(code).not.toMatch(/MechanismGroup|ReviewGroup|ReviewCard|CleanupGroup|ciCardView|turnOnDialog|mechanismCardView|reviewCardView|coordinationDefaultsDraft/);
    expect(group).toMatch(/onPress=\{\(\) => \{\s+setThresholds\(defaultsDraft\(data\.defaults\)\);\s+setInputs\(\{\}\);/);
  });

  it("holds Tools & skills as a section: Skills, Agent tools by role, Command-line tools, with Check again reading the tools anew (ADR-053 decision 8)", () => {
    const tools = code.slice(code.indexOf("function ToolsSkillsSection("), code.indexOf("export function useSetupStatus("));
    expect(tools).toContain('title="Tools & skills"');
    const order = ["<SkillsSection", 'title="Agent tools by role"', "<AgentToolsTable", 'title="Command-line tools"', "BEADS_TOOL_IDS.has(tool.id)", "<ToolCard"];
    const positions = order.map((text) => tools.indexOf(text));
    expect(positions.every((position) => position > 0), String(positions)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(tools).toMatch(/const queries = useToolsQueries\(\);/);
    expect(tools).toMatch(/queryFn: \(\) => queries\.read\(true\)/);
    // No roles step before it (Settings' useSetupStatus): Tools & skills only shows the machine.
    expect(tools).not.toMatch(/useSetupStatus\(/);
  });

  it("brings Tools & skills into sight when a hand-off for the retired screen opened Settings, until the owner scrolls", () => {
    expect(code).toMatch(/if \(opening\?\.settingsPart !== "tools"\) \{/);
    expect(code).toMatch(/<View onLayout=\{\(event\) => onToolsLayout\(event\.nativeEvent\.layout\.y\)\}>\s*<ToolsSkillsSection /);
    expect(code).toMatch(/scroll\.current\?\.scrollTo\(\{ y, animated: false \}\)/);
    expect(code).toMatch(/onScrollBeginDrag=\{\(\) => \{\s+followUntil\.current = 0;/);
  });

  it("reads no autonomy policy and no precedents, and draws neither group (ADR-053 decision 3)", () => {
    for (const gone of ["autonomyPolicyRpc", "<AutonomyGroup", "PRECEDENTS_QUERY_KEY", "listPrecedents", "precedentsGroupState", "<PrecedentsBlock"]) expect(code).not.toContain(gone);
  });
});

describe("tools-screen.tsx: the pieces of Settings' Tools & skills section", () => {
  const screen = source("tools-screen.tsx");

  it("is no screen any more, imports nothing from Settings (no import cycle), and reads setup.status alone, kept", () => {
    expect(screen).not.toMatch(/export function ToolsScreen\b|SettingsScreenProps/);
    expect(screen).not.toMatch(/from "\.\/settings-section"/);
    // No roles step before it (Settings' useSetupStatus): Tools only shows the machine.
    expect(screen).not.toMatch(/useSetupStatus\(/);
    expect(screen).toMatch(/staleTime: TOOLS_STALE_MS/);
    // The surface reads it ahead when it opens.
    expect(source("launcher.tsx")).toMatch(/queryClient\.prefetchQuery\(toolsQueries\.status\)/);
  });

  it("reads skills.usage over 30 days of every project, and draws the skills with the Setup screen's pieces", () => {
    expect(screen).toMatch(/useRpc\(skillsUsageRpc\)/);
    expect(screen).toMatch(/readUsage\(\{ sinceDays: SKILLS_USAGE_DAYS \}\)/);
    expect(screen).not.toMatch(/readUsage\(\{[^}]*workspaceId/);
    for (const piece of ["<SkillsInstallBlock", "<SkillsTable", "export function SkillsSection(", "export function AgentToolsTable("]) expect(screen).toContain(piece);
  });
});

describe("settings-blocks.tsx and dashboard-actions.tsx: the confirmations", () => {
  it("draws a ConfirmBlock for each grant, and the data question as its own view", () => {
    const blocks = source("settings-blocks.tsx");
    for (const piece of ["dialog={installDialog(tool)}", "dialog={AGENT_TOOLS_DIALOG}", "dialog={skillsDialog(command)}", "cleanupWarningDialog(status)", "<CleanupDataView"]) {
      expect(blocks).toContain(piece);
    }
  });

  it("writes the role fields once, for the role's form and a fallback entry's", () => {
    const blocks = source("settings-blocks.tsx");
    expect(blocks.match(/title="Provider"/g)).toHaveLength(1);
    expect(blocks.match(/<RoleFields \{\.\.\.form\}/g)).toHaveLength(2);
  });

  it("puts No, keep them first in the traces' own confirmation, drawn by TraceActions", () => {
    const actions = source("dashboard-actions.tsx");
    const keep = actions.indexOf("No, keep them");
    expect(keep).toBeGreaterThan(0);
    expect(actions.indexOf('label={busy ? "Working…" : described.confirmLabel}', keep)).toBeGreaterThan(keep);
  });
});

describe("chat-card.tsx: the decision card in the chat", () => {
  const card = source("chat-card.tsx");

  it("answers only through decisions.answer and decisions.confirm, as the chat card", () => {
    expect(card).toContain("useRpc(decisionsAnswerRpc)");
    expect(card).toContain("useRpc(decisionsConfirmRpc)");
    expect(card).toContain('via="chat-card"');
    expect(card).not.toMatch(/agents\.ref\([^)]*\)\.send/);
  });

  it("neither saves nor reads precedents on the card (ADR-053 decision 3)", () => {
    expect(card).not.toMatch(/precedentsSaveRpc|precedentsListRpc|chat-card-precedent/);
  });
});

describe("chat-beads-panel.tsx: the chat's bead panel", () => {
  const panel = source("chat-beads-panel.tsx");

  it("keeps the bead detail's reads and actions, its own row and the detail under it; the Beads board is retired (ADR-053 decision 8)", () => {
    expect(panel.match(/useBeadAction\(workspaceId, bead\)/g)).toHaveLength(1);
    expect(panel).toMatch(/<BeadRowCard/);
    expect(panel).toMatch(/<BeadDetailPanel/);
    expect(panel).not.toMatch(/from "\.\/beads-screen"|from "\.\/beads-model"/);
  });
});
