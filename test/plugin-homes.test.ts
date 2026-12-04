import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleTracesWorkspaces, handleWorkspacesOverview } from "../plugin/server/dashboard-rpc";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { ensureMissionsHome, missionsHomeDirOf, type MissionsPaseo } from "../plugin/server/missions-home";
import { orchestratorHomeOf } from "../plugin/server/data-home";
import { listedWorkspaces, type DashboardPaseo } from "../plugin/server/paseo-directory";
import { resolveProjectIn } from "../plugin/server/peer-links";
import { isPluginHome, isPluginHomeIn } from "../plugin/server/plugin-homes";
import { workspaceOfFolder } from "../plugin/server/role-hook";
import { appendRecord, clearTraceStoreCache, writeWorkspaceMeta } from "../plugin/server/trace-store";
import { projectWorkspacesOf } from "../plugin/client/mission-projects";
import { turn } from "./fixtures/orchestrator-traces";
import { fakePaseo } from "./helpers/fake-paseo";

/**
 * WP-104 (missions design §3.1; REQ-185 b): the Missions home and the
 * Orchestrator home are not projects. Every project view leaves them out;
 * `listedWorkspaces` and the creation hook's `workspaceOfFolder` still see
 * them. A temporary data folder named by `PASEO_BM_HOME`, a fake Paseo.
 */

const NOW = new Date("2026-09-26T12:00:00.000Z");
const PROJECT = "wks_project";
const ORCHESTRATOR_WS = "wks_orchestrator";

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-plugin-homes-"));
  home = join(root, ".paseo-bm");
  vi.stubEnv("HOME", root);
  vi.stubEnv("PASEO_BM_HOME", home);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  clearTraceStoreCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearJsonFileCache();
  clearTraceStoreCache();
  rmSync(root, { recursive: true, force: true });
});

const location = () => ({ tracesDir: join(home, "traces") });

/** Paseo lists a project, the Orchestrator home and (once opened) the Missions home `wks-own`. */
function daemon() {
  return fakePaseo<MissionsPaseo & DashboardPaseo>({
    workspaces: [
      { id: PROJECT, directory: "/repo/api" },
      { id: ORCHESTRATOR_WS, directory: orchestratorHomeOf(home) },
      { id: "wks-own", directory: missionsHomeDirOf(home) },
    ],
  });
}

/** Opens the Missions home, so its id `wks-own` is cached. */
async function withMissionsHome() {
  const fake = daemon();
  await ensureMissionsHome(fake.paseo, { home });
  return fake;
}

describe("isPluginHome", () => {
  it("knows both homes by id or folder, and the Orchestrator home's id by the folder the trace store saw it in", async () => {
    await withMissionsHome();
    expect(isPluginHome("wks-own", home)).toBe(true);
    expect(isPluginHome(missionsHomeDirOf(home), home)).toBe(true);
    expect(isPluginHome(`${orchestratorHomeOf(home)}/`, home)).toBe(true);
    expect(isPluginHome(ORCHESTRATOR_WS, home)).toBe(false);
    writeWorkspaceMeta(location(), ORCHESTRATOR_WS, { lastKnownName: "home", lastKnownDirectory: orchestratorHomeOf(home), lastSeenAt: NOW.toISOString() });
    expect(isPluginHome(ORCHESTRATOR_WS, home)).toBe(true);
    for (const other of [PROJECT, "/repo/api", "home", "../x", "", null, undefined]) expect(isPluginHome(other, home)).toBe(false);
    expect(isPluginHome("wks-own", null)).toBe(false);
  });

  it("isPluginHomeIn reads the directory a listing gives the workspace", async () => {
    const listed = await listedWorkspaces(daemon().paseo);
    expect(isPluginHomeIn(ORCHESTRATOR_WS, listed, home)).toBe(true);
    expect(isPluginHomeIn("wks-own", listed, home)).toBe(true);
    expect(isPluginHomeIn(PROJECT, listed, home)).toBe(false);
    expect(isPluginHomeIn(ORCHESTRATOR_WS, null, home)).toBe(false);
  });

  it("leaves listedWorkspaces raw: the creation hook still resolves the Missions home's folder", async () => {
    const fake = await withMissionsHome();
    expect((await listedWorkspaces(fake.paseo))?.map((entry) => entry.id)).toEqual([PROJECT, ORCHESTRATOR_WS, "wks-own"]);
    expect(await workspaceOfFolder(fake.paseo, missionsHomeDirOf(home))).toBe("wks-own");
  });
});

describe("the project views leave the homes out", () => {
  it("project resolution of a link refuses a home, by id or by a folder inside it", async () => {
    const listed = await listedWorkspaces(daemon().paseo);
    expect(resolveProjectIn(listed, ORCHESTRATOR_WS, PROJECT, home)).toEqual({ ok: false, reasons: [`project "${ORCHESTRATOR_WS}" is a paseo-bm home, not a project; ask another project`] });
    expect(resolveProjectIn(listed, join(missionsHomeDirOf(home), "notes"), PROJECT, home)).toMatchObject({ ok: false });
    expect(resolveProjectIn(listed, "/repo/api", ORCHESTRATOR_WS, home)).toMatchObject({ ok: true, workspaceId: PROJECT });
  });

  it("the overview counts and the stored workspaces leave them out, and traces.workspaces names the listed homes", async () => {
    const fake = await withMissionsHome();
    await appendRecord(location(), turn({ workspaceId: "wks-own", agentId: "main-1" }));
    await appendRecord(location(), turn({ workspaceId: PROJECT, agentId: "mgr-1" }));
    const overview = await handleWorkspacesOverview(fake.paseo, { home });
    expect(overview.workspaces.map((entry) => entry.workspaceId)).toEqual([PROJECT]);
    const stored = await handleTracesWorkspaces(fake.paseo, { homedir: () => root });
    expect(stored.workspaces.map((entry) => entry.workspaceId)).toEqual([PROJECT]);
    expect(stored.homes).toEqual([ORCHESTRATOR_WS, "wks-own"]);
  });

  it("the client's project lists leave out the homes traces.workspaces names, and wait for it", () => {
    const listed = [{ id: PROJECT }, { id: "wks-own" }];
    expect(projectWorkspacesOf(listed, undefined, false)).toBeUndefined();
    expect(projectWorkspacesOf(listed, { homes: ["wks-own"] }, false)).toEqual([{ id: PROJECT }]);
    expect(projectWorkspacesOf(listed, {}, false)).toEqual(listed);
    expect(projectWorkspacesOf(listed, undefined, true)).toEqual(listed);
    expect(projectWorkspacesOf(undefined, { homes: [] }, false)).toBeUndefined();
  });
});
