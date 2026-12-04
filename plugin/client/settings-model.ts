/**
 * What the Settings section of the management surface says (experience
 * concept §4.4, autonomy design §A.12, §G.7; change-014 outcome 5):
 * Coordination open on the screen, then **More** — Agents and Data — each
 * folded to one line with its state. Who answers a mission's questions is
 * set on its mission page (ADR-053 decision 3), not here.
 *
 * The groups reuse the Setup screen's pieces and wording
 * (`settings-roles-model.ts`, `settings-machine-model.ts`); this file only decides the one-line state of each folded group, the Data group's
 * storage rows, and which groups are open; the Coordination group's cards
 * are `settings-coordination-model.ts`, and the Tools & skills section's
 * words are `tools-screen-model.ts`.
 * The rest of the old Setup screen is retired (autonomy design §A.14): no
 * screen edits a role's additional instructions.
 *
 * Pure: no React, no React Native, no `server/` import.
 */
import type { SetupStatus, StoreSize, WorkspaceState } from "../shared/contracts";
import { formatBytes } from "./format";
import { storageView } from "./history-model";
import type { Badge, Tone } from "./tone";
import { SETUP_ROLES, providerLabel } from "./settings-roles-model";

/** The folded groups under More. */
export type SettingsGroupKey = "agents" | "data";

/**
 * The groups under More, in the mockup's order (change-014 outcome 5). A
 * group with `opens: false` would be one line that does not open; every group
 * opens today.
 */
export const SETTINGS_GROUPS: ReadonlyArray<{ key: SettingsGroupKey; title: string; hint: string; opens: boolean }> = [
  { key: "agents", title: "Agents", hint: "Manager, Worker, Reviewer — provider, model, mode", opens: true },
  { key: "data", title: "Data", hint: "data folder, trace storage, remove settings", opens: true },
];

/** Where More opens: every group folded, so the states read at a glance. */
export const DEFAULT_OPEN_GROUPS: ReadonlySet<SettingsGroupKey> = new Set();

/** The set of open groups after a press on `key`; a group that does not open stays closed. */
export function toggleGroup(open: ReadonlySet<SettingsGroupKey>, key: SettingsGroupKey): Set<SettingsGroupKey> {
  const next = new Set(open);
  if (next.has(key)) next.delete(key);
  else if (SETTINGS_GROUPS.find((group) => group.key === key)?.opens === true) next.add(key);
  return next;
}

/** One group's folded line: its state in words and the tone it is drawn in. */
export interface GroupState {
  text: string;
  tone: Tone;
}

const TONE_RANK: Readonly<Record<Tone, number>> = { danger: 3, warning: 2, info: 1, success: 0, muted: 0, plain: 0 };

/** The problems of a group, worst first, as one line; `ok` when there are none. */
function stateOf(problems: readonly Badge[], ok: GroupState): GroupState {
  if (problems.length === 0) return ok;
  const sorted = [...problems].sort((a, b) => TONE_RANK[b.tone] - TONE_RANK[a.tone]);
  return { text: sorted.map((problem) => problem.text).join(" · "), tone: sorted[0]!.tone };
}

const roleName = (role: string): string => SETUP_ROLES.find((entry) => entry.role === role)?.label ?? role;

/** A role Settings shows: a retired one an older server still reports (the Orchestrator) is left out. */
const isShownRole = (role: string): boolean => SETUP_ROLES.some((entry) => entry.role === role);

/** What the header of a group says while `setup.status` has not answered. */
export const GROUP_LOADING: GroupState = { text: "Checking…", tone: "muted" };

/**
 * The Agents group's line: roles not created, the settings removed, Paseo's
 * agent tools off, a provider signed out, a role's last agent without Paseo
 * tools. Nothing wrong: how many roles are ready.
 */
export function agentsGroupState(
  status: SetupStatus | undefined,
  roles: { error: string | null; cleanedUp: boolean } = { error: null, cleanedUp: false },
): GroupState {
  if (status === undefined) return GROUP_LOADING;
  const setup = status.setup;
  const problems: Badge[] = [];
  if (roles.cleanedUp) problems.push({ text: "paseo-bm's settings were removed", tone: "warning" });
  else if (roles.error !== null) problems.push({ text: "The roles could not be set up", tone: "danger" });
  const missing = setup?.roles.missing.filter(isShownRole) ?? [];
  if (setup !== undefined && !roles.cleanedUp && missing.length > 0) {
    problems.push({ text: `Not created: ${missing.map(roleName).join(", ")}`, tone: "danger" });
  }
  if (setup?.agentTools.injectIntoAgents === false) problems.push({ text: "Agent tools off", tone: "warning" });
  if (setup?.agentTools.injectIntoAgents === null) problems.push({ text: "Agent tools unknown", tone: "warning" });
  for (const login of setup?.logins ?? []) {
    if (login.state === "logged-out") problems.push({ text: `${providerLabel(login.provider)} not signed in`, tone: "warning" });
  }
  for (const role of ["manager", "worker"] as const) {
    if (status.paseoTools?.[role]?.state === "missing") {
      problems.push({ text: `Last ${roleName(role)} had no Paseo tools`, tone: "warning" });
    }
  }
  if (setup === undefined) return stateOf(problems, { text: "Roles, models and fallbacks", tone: "muted" });
  const present = setup.roles.present.filter(isShownRole).length;
  const signedIn = setup.logins.length > 0 && setup.logins.every((login) => login.state === "logged-in");
  return stateOf(problems, {
    text: [`${present} role${present === 1 ? "" : "s"} ready`, "agent tools on", ...(signedIn ? ["signed in"] : [])].join(" · "),
    tone: "success",
  });
}

/** One workspace with trace history, as `traces.workspaces` reports it. */
export interface StoredWorkspaceBytes {
  workspaceId: string;
  state: WorkspaceState;
  lastKnownName: string | null;
  lastKnownDirectory: string | null;
  lastSeenAt: string | null;
  bytes: number;
}

export interface StorageRow {
  workspaceId: string;
  /** The workspace's last known name; never its id. */
  label: string;
  detail: string;
  state: WorkspaceState;
}

export interface StorageSummary {
  totalBytes: number;
  summary: string;
  /** The trace store is over the machine-wide threshold (`storageView`). */
  warning: Badge | null;
  /** Largest first: the rows worth cleaning up are on top. */
  rows: StorageRow[];
}

const STATE_WORDS: Readonly<Record<WorkspaceState, string | null>> = {
  live: "open in Paseo",
  archived: "archived",
  orphaned: "no longer in Paseo",
  unknown: null,
};

/** The Data group's storage: the total against the threshold, then one row per workspace. */
export function storageSummary(workspaces: readonly StoredWorkspaceBytes[], warnAboveBytes: number): StorageSummary {
  const totalBytes = workspaces.reduce((sum, entry) => sum + entry.bytes, 0);
  const store: StoreSize = { bytes: totalBytes, workspaceBytes: totalBytes };
  const count = workspaces.length;
  const rows = [...workspaces]
    .sort((a, b) => b.bytes - a.bytes || (a.lastSeenAt ?? "").localeCompare(b.lastSeenAt ?? ""))
    .map((entry) => ({
      workspaceId: entry.workspaceId,
      label: entry.lastKnownName ?? entry.lastKnownDirectory ?? "Unnamed workspace",
      detail: [
        formatBytes(entry.bytes),
        STATE_WORDS[entry.state],
        entry.lastSeenAt === null ? null : `last active ${entry.lastSeenAt.slice(0, 10)}`,
      ]
        .filter((part) => part !== null)
        .join(" · "),
      state: entry.state,
    }));
  return {
    totalBytes,
    summary:
      count === 0
        ? "No traces recorded yet."
        : `${formatBytes(totalBytes)} of traces in ${count} workspace${count === 1 ? "" : "s"}. Warns above ${formatBytes(warnAboveBytes)}.`,
    warning: storageView(store, warnAboveBytes).warning,
    rows,
  };
}

/** Where the threshold is changed: Paseo's own settings screen for the plugin. */
export const THRESHOLD_NOTE = "Change the warning size in Paseo's settings, under Beads Dashboard.";

/**
 * The Data group's line: the data folder unusable, the settings removed, the
 * trace store over its threshold. Nothing wrong: how much the traces take.
 */
export function dataGroupState(
  status: SetupStatus | undefined,
  storage: StorageSummary | null,
  cleanedUp = false,
): GroupState {
  if (status === undefined) return GROUP_LOADING;
  const problems: Badge[] = [];
  if (status.setup?.dataHome.path === null) problems.push({ text: "The data folder cannot be used", tone: "danger" });
  if (cleanedUp) problems.push({ text: "Settings removed", tone: "warning" });
  if (storage !== null && storage.warning !== null) {
    problems.push({ text: `Traces ${formatBytes(storage.totalBytes)}, over the warning size`, tone: "warning" });
  }
  const ok =
    storage === null
      ? { text: "Data folder, traces and cleanup", tone: "muted" as const }
      : { text: storage.rows.length === 0 ? "No traces yet" : `${formatBytes(storage.totalBytes)} of traces`, tone: "muted" as const };
  return stateOf(problems, ok);
}

/** The header of a group: what it shows and what a screen reader says. */
export interface GroupHeaderView {
  title: string;
  /** What the group holds, after its title in muted text. */
  hint: string;
  marker: "▸" | "▾" | null;
  state: GroupState;
  accessibilityLabel: string;
}

export function groupHeaderView(key: SettingsGroupKey, state: GroupState, expanded: boolean): GroupHeaderView {
  const group = SETTINGS_GROUPS.find((entry) => entry.key === key)!;
  if (!group.opens) {
    return { title: group.title, hint: group.hint, marker: null, state, accessibilityLabel: `${group.title}: ${state.text}` };
  }
  return {
    title: group.title,
    hint: group.hint,
    marker: expanded ? "▾" : "▸",
    state,
    accessibilityLabel: `${group.title}, ${group.hint}: ${state.text}. ${expanded ? "Collapse" : "Expand"}.`,
  };
}
