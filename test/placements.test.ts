import { afterEach, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deciderOf } from "../plugin/shared/authority";
import { authorityFactsOf } from "../plugin/server/authority-facts";
import { createMissionAutonomyStore } from "../plugin/server/mission-autonomy-store";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { createMemoryStore } from "../plugin/server/memory-store";
import { missionOfWorkspace } from "../plugin/server/mission-legacy";
import { createMissionRoster } from "../plugin/server/mission-roster";
import { MISSIONS_DIR_NAME, MISSION_INDEX_FILE_NAME, createMissionStore, type Mission, type Placement } from "../plugin/server/mission-store";
import { chainFor, createPeerLinkStore } from "../plugin/server/peer-links";
import { charterKeysOf, inCharter, placementEntryOf, placementOf, repoKeyOf } from "../plugin/server/placements";
import { creationProjectOf } from "../plugin/server/role-instructions";
import { projectWorkspacesOf } from "../plugin/client/mission-projects";
import { dataFolder, removeDataFolders } from "./helpers/data-folder";
import { makeDecision } from "./helpers/decisions";

/**
 * Placements and the repo key (delivery line design §3.1, §3.2; ADR-035
 * decision 2): with no placement every reader is as before; with one (a
 * fixture here — WP-8.2 creates them), memory, charter and links resolve
 * through its repo, and Settings never lists it as a project. The autonomy
 * policy and precedents that also resolved through it are retired (ADR-053
 * decisions 1 and 3).
 * Temporary data folders only.
 */

const NOW = new Date("2026-10-21T10:00:00.000Z");
const REPO = "wks_repo";
const OTHER = "wks_other";
const PLACE = "wks_place";

afterEach(() => {
  clearJsonFileCache();
  removeDataFolders();
});

function placement(over: Partial<Placement> = {}): Placement {
  return {
    repo: REPO,
    workspaceId: PLACE,
    directory: "/tmp/worktrees/m-abc-repo",
    branch: "m/ABC/repo",
    target: "develop",
    base: "origin/develop",
    worktreeSlug: "m-abc-repo",
    state: "ready",
    requestKey: "bm-place-mis-0000000001-wks_repo",
    createdAt: NOW.toISOString(),
    deps: { cloned: [], at: null, note: null },
    integration: null,
    ...over,
  };
}

/** A mission of `REPO` and `OTHER`, with `placements` when given. */
function missionIn(home: string, placements?: Placement[]): Mission {
  const store = createMissionStore(home, { now: () => NOW });
  const made = store.create({ code: "ABC", name: "Alpha", goal: "Ship it.", repos: [REPO, OTHER], createdBy: "owner", mainId: "main-1" });
  if (!made.ok) throw new Error(made.reasons.join("\n"));
  if (placements === undefined) return made.mission;
  const updated = store.update(made.mission.missionId, (mission) => ({ ...mission, placements }));
  if (!updated.ok) throw new Error(updated.reasons.join("\n"));
  return updated.mission;
}

describe("the record and the index (§3.2)", () => {
  it("stores placements on the mission and maps them in the index; an older index reads as none", () => {
    const home = dataFolder();
    const mission = missionIn(home, [placement(), placement({ repo: OTHER, workspaceId: null, state: "creating" })]);
    expect(createMissionStore(home).get(mission.missionId)?.placements).toHaveLength(2);
    const indexPath = join(home, MISSIONS_DIR_NAME, MISSION_INDEX_FILE_NAME);
    const index = JSON.parse(readFileSync(indexPath, "utf8")) as { placements: unknown };
    // Only a placement with a workspace is mapped.
    expect(index.placements).toEqual({ [PLACE]: { missionId: mission.missionId, repo: REPO } });
    expect(placementOf(home, mission.missionId, REPO)?.workspaceId).toBe(PLACE);
    expect(placementOf(home, mission.missionId, "wks_none")).toBeNull();

    // An index an older build wrote has no map: a mission without placements reads as before.
    const plain = dataFolder();
    const old = missionIn(plain);
    const oldIndex = join(plain, MISSIONS_DIR_NAME, MISSION_INDEX_FILE_NAME);
    const body = JSON.parse(readFileSync(oldIndex, "utf8")) as Record<string, unknown>;
    delete body["placements"];
    writeFileSync(oldIndex, JSON.stringify(body));
    expect(createMissionStore(plain).placements()).toEqual({});
    expect(createMissionStore(plain).list().map((entry) => entry.missionId)).toEqual([old.missionId]);
    expect(createMissionStore(plain).get(old.missionId)?.placements).toBeUndefined();
  });

  it("resolves a placement to its repo and everything else to itself, following the index as it changes", () => {
    const home = dataFolder();
    expect(repoKeyOf(home, PLACE)).toBe(PLACE);
    expect(repoKeyOf(null, PLACE)).toBe(PLACE);
    const mission = missionIn(home);
    expect(repoKeyOf(home, PLACE)).toBe(PLACE);
    createMissionStore(home).update(mission.missionId, (current) => ({ ...current, placements: [placement()] }));
    expect(repoKeyOf(home, PLACE)).toBe(REPO);
    expect(repoKeyOf(home, REPO)).toBe(REPO);
    expect(repoKeyOf(home, OTHER)).toBe(OTHER);
    expect(placementEntryOf(home, PLACE)).toEqual({ missionId: mission.missionId, repo: REPO });
    expect(placementEntryOf(home, REPO)).toBeNull();
  });
});

describe("projects and creation (§3.1)", () => {
  it("Settings never lists a placement as a project; with no placement it lists every workspace", () => {
    expect(projectWorkspacesOf([{ id: REPO }, { id: PLACE }, { id: OTHER }], { homes: [], placements: { [PLACE]: REPO } }, false)?.map((entry) => entry.id)).toEqual([REPO, OTHER]);
    expect(projectWorkspacesOf([{ id: REPO }, { id: PLACE }], { homes: [] }, false)?.map((entry) => entry.id)).toEqual([REPO, PLACE]);
  });

  it("gives a creation in a placement its repo key (ADR-053 decision 4: no boundary switch)", async () => {
    const home = dataFolder();
    missionIn(home, [placement()]);
    const lookup = { repoKeyOf: (id: string) => repoKeyOf(home, id) };
    expect(await creationProjectOf(undefined, { ...lookup, workspaceId: PLACE })).toEqual({ workspaceId: PLACE, repoKey: REPO });
    expect(await creationProjectOf(undefined, { ...lookup, workspaceId: OTHER })).toEqual({ workspaceId: OTHER, repoKey: OTHER });
    expect(await creationProjectOf(undefined, lookup)).toEqual({ workspaceId: null, repoKey: null });
  });
});

describe("memory (§3.1)", () => {
  it("reads and adds to the repo's memory from a placement", () => {
    const home = dataFolder();
    missionIn(home, [placement()]);
    const memory = createMemoryStore(home, { now: () => NOW });
    const added = memory.add(PLACE, { kind: "fact", text: "The API listens on 8080.", source: "README.md", by: { role: "main", agentId: "main-1", missionId: null } });
    expect(added.ok).toBe(true);
    expect(memory.active(REPO).map((entry) => entry.text)).toEqual(["The API listens on 8080."]);
    expect(memory.active(PLACE)).toEqual(memory.active(REPO));
    expect(memory.active(OTHER)).toEqual([]);
  });
});

describe("who decides (§3.1)", () => {
  it("decides a q: opened in a placement by its mission's switch (ADR-053 decision 3), not its repo's cells", () => {
    const home = dataFolder();
    const mission = missionIn(home, [placement()]);
    createMissionRoster(home).add(mission.missionId, { requestId: "req-20261021T100000Z", workspaceId: PLACE, topic: "inside" });
    const asked = makeDecision({
      requestId: "req-20261021T100000Z",
      workspaceId: PLACE,
      class: "dependency",
      options: [
        { key: "a", label: "SQLite", recommended: true, effects: ["none"] },
        { key: "b", label: "Postgres", recommended: false, effects: ["none"] },
      ],
    });
    // No repo cell decides it any more: at technical, a dependency question is the owner's.
    expect(deciderOf(asked, authorityFactsOf(home))).toMatchObject({ decider: "owner", rule: "owner" });
    createMissionAutonomyStore(home).setSwitch(mission.missionId, "effects");
    expect(deciderOf(asked, authorityFactsOf(home))).toMatchObject({ decider: "main", rule: "mission-switch" });
  });
});

describe("charter membership and links (§3.1)", () => {
  it("counts a placement's request inside the charter, and names the repo of one outside", () => {
    const home = dataFolder();
    const mission = missionIn(home, [placement(), placement({ repo: "wks_far", workspaceId: "wks_far_place" })]);
    expect(inCharter(home, mission, PLACE)).toBe(true);
    expect(inCharter(home, mission, REPO)).toBe(true);
    expect(inCharter(home, mission, "wks_far_place")).toBe(false);
    // The governor's mission.scope event is retired (ADR-053 decision 1); the repo of a placement outside is still its key.
    expect(repoKeyOf(home, "wks_far_place")).toBe("wks_far");
    expect(charterKeysOf(home, mission)).toEqual([REPO, OTHER]);
  });

  it("finds the mission of a placement exactly, so no legacy mission is made there", () => {
    const home = dataFolder();
    const mission = missionIn(home, [placement()]);
    expect(missionOfWorkspace(home, PLACE)?.missionId).toBe(mission.missionId);
    expect(missionOfWorkspace(home, REPO)?.missionId).toBe(mission.missionId);
    expect(missionOfWorkspace(home, "wks_unknown")).toBeNull();
  });

  it("writes a link's target as the repo key and refuses a placement asking its own repo", () => {
    const home = dataFolder();
    missionIn(home, [placement()]);
    const keyOf = (id: string) => repoKeyOf(home, id);
    const from = { workspaceId: PLACE, requestId: "req-20261021T100000Z" };
    expect(chainFor([], from, REPO, "project", keyOf)).toEqual({ ok: false, reasons: ["a project cannot ask itself; ask another project"] });
    expect(chainFor([], from, REPO)).toEqual({ ok: true, chain: { workspaces: [PLACE], depth: 1 } });
    const links = createPeerLinkStore(home, { now: () => NOW, onEvent: () => undefined });
    const asked = links.createLink({ kind: "question", from: { workspaceId: OTHER, requestId: "req-20261021T100200Z", agentId: "worker-1", role: "worker" }, to: { workspaceId: PLACE, managerId: "manager-1" }, text: "Which port?" });
    if (!asked.ok) throw new Error(asked.reasons.join("\n"));
    expect(asked.link.to.workspaceId).toBe(REPO);
    // A Worker of the placement takes it, and is found on the answering side.
    expect(links.takeLink(asked.link.linkId, { workspaceId: PLACE, requestId: "req-20261021T100300Z", workerId: "worker-2" }).ok).toBe(true);
    expect(links.linksOfRequest(PLACE, "req-20261021T100300Z", "answerer").map((link) => link.linkId)).toEqual([asked.link.linkId]);
  });
});
