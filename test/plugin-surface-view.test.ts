import { describe, expect, it, vi } from "vitest";
import {
  BEADS_TAB_PANEL_ID,
  OVERVIEW_POLL_MS,
  SURFACE_HOME_VIEW,
  SURFACE_SECTIONS,
  missionOfWorkspace,
  missionRequests,
  openMissionOfWorkspace,
  openingOf,
  sectionHomeOf,
  sectionOf,
  sectionRequests,
  selectMissionFromCommandCenter,
  selectSectionFromCommandCenter,
  type MissionRequest,
  type SurfaceSection,
} from "../plugin/client/surface-view";
import { createSlot } from "../plugin/client/slot";

/**
 * The views of the Beads Manager surface and its hand-offs (autonomy design
 * §A.12; WP-211.2.1; ADR-053 decision 8).
 *
 * A workspace Command Center context can open a surface but cannot pass it
 * anything, so the workspace is queued here and the surface takes it — the same
 * shape `launchRequests` uses for the Manager.
 */

describe("hand-off slots", () => {
  it("queues a workspace, hands it over once, and notifies subscribers", () => {
    const requests = createSlot<string>();
    const seen: string[] = [];
    const unsubscribe = requests.subscribe(() => seen.push(requests.peek() ?? "none"));

    expect(requests.take()).toBeNull();
    requests.put("ws-1");
    expect(requests.peek()).toBe("ws-1");
    expect(requests.take()).toBe("ws-1");
    expect(requests.take()).toBeNull();
    // Told on the put, and again when the take cleared it (delta 20260918f §4.1).
    expect(seen).toEqual(["ws-1", "none"]);
    unsubscribe();
  });

  it("keeps only the latest request", () => {
    const requests = createSlot<string>();
    requests.put("ws-1");
    requests.put("ws-2");
    expect(requests.take()).toBe("ws-2");
  });

  it("stops notifying after unsubscribe", () => {
    const requests = createSlot<string>();
    const listener = vi.fn();
    requests.subscribe(listener)();
    requests.put("ws-1");
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("slash-command notices", () => {
  // Tapping a notice calls `take()`; the surface reads the notice through
  // `useSyncExternalStore`, so it only hides when `take()` tells its readers
  // (delta 20260918f F1).
  it("tells its readers when a take clears a notice, exactly once", () => {
    const notices = createSlot<string>();
    const listener = vi.fn();
    notices.subscribe(listener);
    notices.put("Asked 1 Worker to stop");
    listener.mockClear();

    expect(notices.take()).toBe("Asked 1 Worker to stop");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(notices.peek()).toBeNull();
  });

  it("stays silent when there is nothing to take", () => {
    const notices = createSlot<string>();
    const listener = vi.fn();
    notices.subscribe(listener);
    expect(notices.take()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
  });

  it("does not loop when a reader takes again while being told", () => {
    const notices = createSlot<string>();
    let calls = 0;
    notices.subscribe(() => {
      calls += 1;
      notices.take();
    });
    notices.put("hello");
    // `put` told the reader, which took the notice and was told once more.
    expect(calls).toBe(2);
    expect(notices.peek()).toBeNull();
  });
});

describe("a workspace's mission (ADR-053 decision 8)", () => {
  it("the Command Center item queues the workspace for its mission's whole page and opens the launcher surface", () => {
    const requests = createSlot<MissionRequest>();
    const openSurface = vi.fn();
    selectMissionFromCommandCenter({ workspace: { id: "ws-cc" }, openSurface }, "beads-manager", requests);
    expect(requests.take()).toEqual({ workspaceId: "ws-cc", part: null });
    expect(openSurface).toHaveBeenCalledWith("beads-manager");
  });

  it("a Beads button queues its workspace for the mission's beads, on the shared queue by default", () => {
    const openSurface = vi.fn();
    openMissionOfWorkspace({ openSurface }, "beads-manager", "ws-shared", "beads");
    expect(missionRequests.take()).toEqual({ workspaceId: "ws-shared", part: "beads" });
    expect(openSurface).toHaveBeenCalledWith("beads-manager");
  });

  const UI = { workspaceId: "ws-ui" };
  const BE = { workspaceId: "ws-be" };
  const missions = [
    { missionId: "mis-0000000002", state: "closed" as const, repos: [UI] },
    { missionId: "mis-0000000001", state: "open" as const, repos: [UI, BE] },
    { missionId: "mis-0000000003", state: "open" as const, repos: [BE] },
  ];

  it("finds the mission whose own workspace it is, by its folder (missions design §3.1)", () => {
    expect(missionOfWorkspace("ws-home", { missions, directory: "/home/me/.paseo-bm/missions/Mission-List/mis-0000000003" })).toBe("mis-0000000003");
    expect(missionOfWorkspace("ws-home", { missions, directory: "/home/me/.paseo-bm/missions/Mission-List/mis-0000000003/" })).toBe("mis-0000000003");
  });

  it("finds the mission of a repository, an open one first, then the list's order", () => {
    expect(missionOfWorkspace("ws-ui", { missions })).toBe("mis-0000000001");
    expect(missionOfWorkspace("ws-be", { missions })).toBe("mis-0000000001");
    expect(missionOfWorkspace("ws-ui", { missions: [missions[0]!] })).toBe("mis-0000000002");
  });

  it("finds the mission of a placement or a lane through the repository it nests under (delivery line design §3.1)", () => {
    expect(missionOfWorkspace("ws-lane-2", { missions: [missions[2]!], placements: { "ws-lane-2": "ws-be" } })).toBe("mis-0000000003");
  });

  it("finds none for a workspace no mission holds: the Missions list opens", () => {
    expect(missionOfWorkspace("ws-other", { missions, directory: "/work/other" })).toBeNull();
    expect(missionOfWorkspace("ws-other", { missions: [] })).toBeNull();
  });
});

describe("the Beads tab of a workspace (delta 20260918e; ADR-053 decision 8)", () => {
  it("keeps its panel id", () => {
    expect(BEADS_TAB_PANEL_ID).toBe("bm-beads");
  });
});

describe("the Beads Manager surface opens on the Inbox (autonomy design §A.12; ADR-053 decision 8)", () => {
  it("opens on the Inbox", () => {
    expect(SURFACE_HOME_VIEW).toBe("inbox");
  });

  it("has three sections — Inbox, Missions, Settings —, always in that order, each opening on its own view; no Projects, no Insights, no Tools & skills screen (ADR-053 decision 8)", () => {
    expect(SURFACE_SECTIONS.map((section) => [section.key, section.label, section.home])).toEqual([
      ["inbox", "Inbox", "inbox"],
      ["missions", "Missions", "missions"],
      ["settings", "Settings", "settings"],
    ]);
    for (const section of SURFACE_SECTIONS) {
      expect(sectionHomeOf(section.key)).toBe(section.home);
      expect(sectionOf(section.home)).toBe(section.key);
      expect(openingOf(section.key)).toEqual({ view: section.home, settingsPart: null });
    }
    expect(SURFACE_SECTIONS.map((section) => section.label)).not.toContain("Projects");
    expect(SURFACE_SECTIONS.map((section) => section.label)).not.toContain("Insights");
    expect(SURFACE_SECTIONS.map((section) => section.label)).not.toContain("Tools & skills");
  });

  it("opens Settings on its Tools & skills section for a hand-off naming the retired Tools & skills view, and the Inbox for any other unknown view, instead of breaking", () => {
    expect(openingOf("tools")).toEqual({ view: "settings", settingsPart: "tools" });
    for (const unknown of ["insights", "projects", "beads", ""]) expect(openingOf(unknown), unknown).toEqual({ view: SURFACE_HOME_VIEW, settingsPart: null });
    // A Command Center hand-off queued before the screen went still carries "tools": the surface takes it and opens Settings.
    const requests = createSlot<Parameters<typeof selectSectionFromCommandCenter>[2]>();
    const openSurface = vi.fn();
    selectSectionFromCommandCenter({ openSurface }, "beads-manager", "tools", requests);
    expect(openSurface).toHaveBeenCalledWith("beads-manager");
    expect(openingOf(requests.take()!)).toEqual({ view: "settings", settingsPart: "tools" });
  });

  it("opens a section from the Command Center through a one-shot slot", () => {
    const requests = createSlot<SurfaceSection>();
    const openSurface = vi.fn();
    selectSectionFromCommandCenter({ openSurface }, "beads-manager", "inbox", requests);
    expect(openSurface).toHaveBeenCalledWith("beads-manager");
    expect(requests.take()).toBe("inbox");
    expect(requests.take()).toBeNull();
    selectSectionFromCommandCenter({ openSurface }, "beads-manager", "inbox");
    expect(sectionRequests.take()).toBe("inbox");
  });

  it("re-reads the workspace figures of a quiet Inbox every 10 s", () => {
    expect(OVERVIEW_POLL_MS).toBe(10_000);
  });
});
