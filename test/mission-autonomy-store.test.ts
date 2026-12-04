import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_MISSION_LEVEL,
  MISSION_AUTONOMY_FILE_NAME,
  MISSION_CLASSES,
  MISSION_LEVEL_CLASSES,
  REPO_POLICY_DIR_NAME,
  REPO_POLICY_FILE_NAME,
  answerSwitchOfRepoPolicy,
  cellsOfLevel,
  createMissionAutonomyStore,
  levelOfCells,
  settleNewMissionSwitch,
  startNewMissionSwitch,
} from "../plugin/server/mission-autonomy-store";
import { MISSIONS_DIR_NAME } from "../plugin/server/mission-store";
import { ANSWER_SWITCHES, DEFAULT_ANSWER_SWITCH, answerSwitchOf, cellsOfAnswerSwitch, mainAnswersClass, type MissionAutonomy } from "../plugin/shared/autonomy";
import { DECISION_CLASSES } from "../plugin/shared/decisions";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { dataFolder, removeDataFolders } from "./helpers/data-folder";

/** The mission level (missions design §2.4) and the switch it keeps (ADR-053 decision 3). Temporary data folders only. */

const M1 = "mis-0000000001";
const T0 = new Date("2026-10-09T10:00:00.000Z");

afterEach(() => {
  clearJsonFileCache();
  removeDataFolders();
});

describe("the levels table (§2.4)", () => {
  it("delegates by level as the design's table says", () => {
    expect(MISSION_CLASSES).toEqual(["proceed", "staffing", "scope-repo", "answer-technical", "answer-effects", "split"]);
    expect(MISSION_LEVEL_CLASSES).toEqual({
      0: [],
      1: ["proceed"],
      2: ["proceed", "staffing"],
      3: ["proceed", "staffing", "answer-technical"],
      4: ["proceed", "staffing", "answer-technical", "answer-effects", "scope-repo", "split"],
    });
    expect(DEFAULT_MISSION_LEVEL).toBe(2);
  });

  it("reads the level as the highest whose cells all delegate", () => {
    for (const level of [0, 1, 2, 3, 4] as const) expect(levelOfCells(cellsOfLevel(level, ""))).toBe(level);
    const cells = cellsOfLevel(1, "");
    expect(levelOfCells({ ...cells, "answer-technical": { mode: "delegate", at: "" } })).toBe(1);
    expect(levelOfCells({ ...cells, proceed: { mode: "owner", at: "" }, staffing: { mode: "delegate", at: "" } })).toBe(0);
  });
});

describe("the switch's conversion (ADR-053 decision 3)", () => {
  const atLevel = (level: 0 | 1 | 2 | 3 | 4, delegate: readonly string[] = []): MissionAutonomy => {
    const cells = cellsOfLevel(level, "");
    for (const name of delegate) cells[name as keyof typeof cells] = { mode: "delegate", at: "" };
    return { level, cells };
  };

  it("reads level 4 or answer-effects as effects, level 2–3 or answer-technical as technical, 0–1 as owner", () => {
    expect(answerSwitchOf(atLevel(4))).toBe("effects");
    expect(answerSwitchOf(atLevel(2, ["answer-effects"]))).toBe("effects");
    expect(answerSwitchOf(atLevel(0, ["answer-effects"]))).toBe("effects");
    expect(answerSwitchOf(atLevel(3))).toBe("technical");
    expect(answerSwitchOf(atLevel(2))).toBe("technical");
    // A level 0 or 1 mission whose owner delegated answer-technical keeps what it has.
    expect(answerSwitchOf(atLevel(1, ["answer-technical"]))).toBe("technical");
    expect(answerSwitchOf(atLevel(1))).toBe("owner");
    expect(answerSwitchOf(atLevel(0))).toBe("owner");
    expect(DEFAULT_ANSWER_SWITCH).toBe("technical");
  });

  it("stores each position as cells 0.9.0 reads as a level, and reads them back as the same position", () => {
    expect(levelOfCells(cellsOfAnswerSwitch("owner", ""))).toBe(0);
    expect(levelOfCells(cellsOfAnswerSwitch("technical", ""))).toBe(3);
    expect(levelOfCells(cellsOfAnswerSwitch("effects", ""))).toBe(4);
    const delegated = (answers: (typeof ANSWER_SWITCHES)[number]) => MISSION_CLASSES.filter((name) => cellsOfAnswerSwitch(answers, "")[name].mode === "delegate");
    // Staffing at every position, so 0.9.0 still lets the Main create Workers after a rollback.
    expect(delegated("owner")).toEqual(["staffing"]);
    expect(delegated("technical")).toEqual(["proceed", "staffing", "answer-technical"]);
    // effects writes 0.9.0's level 4 cells whole.
    expect(delegated("effects")).toEqual(["proceed", "staffing", "scope-repo", "answer-technical", "answer-effects", "split"]);
    expect(cellsOfAnswerSwitch("effects", "x")).toEqual(cellsOfLevel(4, "x"));
    for (const answers of ANSWER_SWITCHES) {
      const cells = cellsOfAnswerSwitch(answers, "");
      expect(answerSwitchOf({ level: levelOfCells(cells), cells })).toBe(answers);
    }
  });

  it("gives the Main the technical classes at technical, every class at effects, none at owner", () => {
    expect(mainAnswersClass("owner", "scope")).toBe(false);
    expect(mainAnswersClass("technical", "preference")).toBe(true);
    expect(mainAnswersClass("technical", "dependency")).toBe(false);
    expect(mainAnswersClass("effects", "security")).toBe(true);
  });
});

describe("the store", () => {
  it("reads a mission never set at level 2, the switch at technical, and creates nothing", () => {
    const home = dataFolder();
    const store = createMissionAutonomyStore(home);
    expect(store.get(M1)).toEqual({ level: 2, cells: cellsOfLevel(2, "") });
    expect(store.switchOf(M1)).toBe("technical");
    expect(store.isDelegated(M1, "answer-technical")).toBe(true);
    expect(store.isDelegated(M1, "answer-effects")).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  });

  it("the Main creates Workers and the owner adds repositories, whatever the stored staffing and scope-repo cells (ADR-053)", () => {
    const home = dataFolder();
    const store = createMissionAutonomyStore(home, { now: () => T0 });
    store.setLevel(M1, 0);
    expect(store.isDelegated(M1, "staffing")).toBe(true);
    store.setLevel(M1, 4);
    expect(store.isDelegated(M1, "scope-repo")).toBe(false);
    // proceed and split read as stored.
    expect(store.isDelegated(M1, "split")).toBe(true);
    store.setLevel(M1, 0);
    expect(store.isDelegated(M1, "split")).toBe(false);
    expect(store.isDelegated(M1, "proceed")).toBe(false);
  });

  it("converts at read time without writing, and writes the switch only when it changes", () => {
    const home = dataFolder();
    const store = createMissionAutonomyStore(home, { now: () => T0 });
    const path = join(home, MISSIONS_DIR_NAME, MISSION_AUTONOMY_FILE_NAME);
    expect(store.setSwitch(M1, "technical")).toEqual({ autonomy: { level: 2, cells: cellsOfLevel(2, "") }, changed: false });
    expect(existsSync(path)).toBe(false);
    store.setLevel(M1, 4);
    expect(store.switchOf(M1)).toBe("effects");
    const before = readFileSync(path, "utf8");
    expect(store.setSwitch(M1, "effects").changed).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
    const written = store.setSwitch(M1, "technical");
    expect(written).toEqual({ autonomy: { level: 3, cells: cellsOfAnswerSwitch("technical", T0.toISOString()) }, changed: true });
    expect(store.switchOf(M1)).toBe("technical");
    expect(store.setSwitch(M1, "owner").autonomy).toMatchObject({ level: 0, cells: { staffing: { mode: "delegate" }, "answer-technical": { mode: "owner" } } });
    expect(store.switchOf(M1)).toBe("owner");
    expect(store.isDelegated(M1, "answer-technical")).toBe(false);
    expect(() => store.setSwitch("wks_a", "owner")).toThrow();
  });

  it("a level 4 mission moved off effects and back reads in 0.9.0 as level 4 again, and this build decides nothing new from it (rollback)", () => {
    const home = dataFolder();
    const store = createMissionAutonomyStore(home, { now: () => T0 });
    store.setLevel(M1, 4);
    expect(store.setSwitch(M1, "technical").autonomy.level).toBe(3);
    expect(store.isDelegated(M1, "split")).toBe(false);
    const back = store.setSwitch(M1, "effects");
    expect(back).toEqual({ autonomy: { level: 4, cells: cellsOfLevel(4, T0.toISOString()) }, changed: true });
    // What 0.9.0 reads after a rollback: the file's level 4 cells.
    const path = join(home, MISSIONS_DIR_NAME, MISSION_AUTONOMY_FILE_NAME);
    const body = JSON.parse(readFileSync(path, "utf8")) as { missions: Record<string, MissionAutonomy> };
    expect(levelOfCells(body.missions[M1]!.cells)).toBe(4);
    expect(body.missions[M1]!.level).toBe(4);
    // This build: a repository stays the owner's card, split reads as stored as it did at level 4.
    expect(store.isDelegated(M1, "scope-repo")).toBe(false);
    expect(store.isDelegated(M1, "split")).toBe(true);
    expect(store.switchOf(M1)).toBe("effects");
  });

  it("sets a level, then one cell, the level following the cells", () => {
    const home = dataFolder();
    const store = createMissionAutonomyStore(home, { now: () => T0 });
    expect(store.setLevel(M1, 3).level).toBe(3);
    expect(store.get(M1).cells["answer-technical"]).toEqual({ mode: "delegate", at: T0.toISOString() });
    expect(store.setCell(M1, "staffing", "owner").level).toBe(1);
    expect(store.setCell(M1, "staffing", "delegate").level).toBe(3);
    const path = join(home, MISSIONS_DIR_NAME, MISSION_AUTONOMY_FILE_NAME);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const body = JSON.parse(readFileSync(path, "utf8")) as { schemaVersion: number; missions: Record<string, { level: number }> };
    expect(body.schemaVersion).toBe(1);
    expect(body.missions[M1]?.level).toBe(3);
    expect(() => store.setLevel("wks_a", 1)).toThrow();
  });

  it("skips a malformed mission on its own and never overwrites a file that cannot be used", () => {
    const home = dataFolder();
    const store = createMissionAutonomyStore(home, { now: () => T0 });
    store.setLevel(M1, 4);
    const path = join(home, MISSIONS_DIR_NAME, MISSION_AUTONOMY_FILE_NAME);
    const body = JSON.parse(readFileSync(path, "utf8")) as { missions: Record<string, unknown> };
    writeFileSync(path, JSON.stringify({ ...body, missions: { ...body.missions, "mis-0000000002": { level: 9 } } }));
    clearJsonFileCache();
    expect(store.get(M1).level).toBe(4);
    expect(store.get("mis-0000000002").level).toBe(2);
    writeFileSync(path, "{ broken");
    expect(store.get(M1).level).toBe(2);
    // The safe side: a file that cannot be used reads as the owner answering all.
    expect(store.switchOf(M1)).toBe("owner");
    expect(store.isDelegated(M1, "answer-technical")).toBe(false);
    expect(() => store.setLevel(M1, 1)).toThrow();
    expect(readFileSync(path, "utf8")).toBe("{ broken");
  });
});

describe("where new missions start (ADR-053 decision 3)", () => {
  const AT = "2026-11-01T00:00:00.000Z";
  /** A 0.9.0 policy cell per class: `delegate` for `delegated`, else `mode`. */
  const repo = (delegated: readonly string[], mode: "owner" | "shadow" = "shadow") =>
    Object.fromEntries(DECISION_CLASSES.map((name) => [name, { mode: delegated.includes(name) ? "delegate" : mode, at: AT }]));
  // 0.9.0's levels (ADR-025): Hands-on, Co-pilot, Cruise, Turbo, Full auto.
  const HANDS_ON = repo([], "owner");
  const CO_PILOT = repo([]);
  const CRUISE = repo(["reversible-technical", "preference", "scope", "environment", "dependency"]);
  const TURBO = repo(["reversible-technical", "preference", "scope", "environment", "dependency", "cost", "release", "data"]);
  const FULL_AUTO = repo(DECISION_CLASSES);
  const policyOf = (projects: Record<string, unknown>) => ({ version: 1, projects, challenger: {} });
  const writePolicy = (home: string, body: unknown): string => {
    mkdirSync(join(home, REPO_POLICY_DIR_NAME), { recursive: true });
    const path = join(home, REPO_POLICY_DIR_NAME, REPO_POLICY_FILE_NAME);
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body, null, 2));
    return path;
  };

  it("derives effects when every repository named delegates all six effect classes, owner when none delegates anything, technical otherwise and with no policy", () => {
    expect(answerSwitchOfRepoPolicy(null)).toBe("technical");
    expect(answerSwitchOfRepoPolicy(policyOf({}))).toBe("technical");
    expect(answerSwitchOfRepoPolicy(policyOf({ wks_a: FULL_AUTO, wks_b: FULL_AUTO }))).toBe("effects");
    // The six effect classes alone are enough.
    expect(answerSwitchOfRepoPolicy(policyOf({ wks_a: repo(["security", "data", "release", "cost", "dependency", "environment"]) }))).toBe("effects");
    expect(answerSwitchOfRepoPolicy(policyOf({ wks_a: FULL_AUTO, wks_b: TURBO }))).toBe("technical");
    expect(answerSwitchOfRepoPolicy(policyOf({ wks_a: CRUISE }))).toBe("technical");
    expect(answerSwitchOfRepoPolicy(policyOf({ wks_a: CO_PILOT, wks_b: repo(["scope"]) }))).toBe("technical");
    // Co-pilot's shadow cells left every answer to the owner.
    expect(answerSwitchOfRepoPolicy(policyOf({ wks_a: HANDS_ON, wks_b: CO_PILOT }))).toBe("owner");
    // A cell of an unknown class or mode is skipped, as 0.9.0 read it; a repository with no known cell is not named.
    expect(answerSwitchOfRepoPolicy(policyOf({ wks_a: FULL_AUTO, wks_b: { bogus: { mode: "delegate", at: AT }, scope: { mode: "maybe", at: AT } } }))).toBe("effects");
    expect(answerSwitchOfRepoPolicy({ version: 1, projects: "x" })).toBe("technical");
  });

  it("the owner's shape — five repositories at Full auto — settles new missions at effects once, reading the policy and never writing it", () => {
    const home = dataFolder();
    const projects = Object.fromEntries(["wks_api", "wks_web", "wks_app", "wks_ops", "wks_docs"].map((id) => [id, FULL_AUTO]));
    const path = writePolicy(home, { ...policyOf(projects), challenger: { wks_api: true }, boundary: { wks_web: { enabled: true, at: AT } } });
    const before = readFileSync(path, "utf8");
    const store = createMissionAutonomyStore(home, { now: () => T0 });
    // Before it is settled it is read, and nothing is written.
    expect(store.newMissionSwitch()).toEqual({ answers: "effects", source: "repo-policy", at: T0.toISOString() });
    expect(existsSync(join(home, MISSIONS_DIR_NAME))).toBe(false);
    expect(settleNewMissionSwitch(home, { now: () => T0 })).toBe("effects");
    const file = join(home, MISSIONS_DIR_NAME, MISSION_AUTONOMY_FILE_NAME);
    // 0.9.0 reads the file's schemaVersion and missions; it ignores newMissions.
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ schemaVersion: 1, missions: {}, newMissions: { answers: "effects", source: "repo-policy", at: T0.toISOString() } });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readdirSync(join(home, REPO_POLICY_DIR_NAME))).toEqual([REPO_POLICY_FILE_NAME]);
  });

  it("is written once: a later change to the policy moves nothing, and a mission's own writes keep it", () => {
    const home = dataFolder();
    writePolicy(home, policyOf({ wks_a: HANDS_ON }));
    expect(settleNewMissionSwitch(home, { now: () => T0 })).toBe("owner");
    writePolicy(home, policyOf({ wks_a: FULL_AUTO }));
    clearJsonFileCache();
    expect(settleNewMissionSwitch(home)).toBe("owner");
    const store = createMissionAutonomyStore(home, { now: () => T0 });
    expect(store.newMissionSwitch()).toEqual({ answers: "owner", source: "repo-policy", at: T0.toISOString() });
    store.setSwitch(M1, "effects");
    expect(store.newMissionSwitch().answers).toBe("owner");
    // 0.9.0 drops the field at its next write; this build reads the policy again.
    const file = join(home, MISSIONS_DIR_NAME, MISSION_AUTONOMY_FILE_NAME);
    const body = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, missions: body["missions"] }));
    clearJsonFileCache();
    expect(store.newMissionSwitch().answers).toBe("effects");
    expect(store.switchOf(M1)).toBe("effects");
  });

  it("a fresh install, and a policy that cannot be used or a newer build wrote, start new missions at technical", () => {
    const home = dataFolder();
    expect(settleNewMissionSwitch(home, { now: () => T0 })).toBe("technical");
    expect(createMissionAutonomyStore(home).newMissionSwitch()).toEqual({ answers: "technical", source: "no-policy", at: T0.toISOString() });
    for (const body of ["{ broken", { version: 2, projects: { wks_a: FULL_AUTO } }, { version: 0, projects: { wks_a: FULL_AUTO } }]) {
      const other = dataFolder();
      writePolicy(other, body);
      expect(createMissionAutonomyStore(other).newMissionSwitch()).toMatchObject({ answers: "technical", source: "no-policy" });
    }
    expect(settleNewMissionSwitch(null)).toBe("technical");
  });

  it("a mission just created starts there unless the owner chose another, written only off technical", () => {
    const home = dataFolder();
    writePolicy(home, policyOf({ wks_a: FULL_AUTO }));
    const store = createMissionAutonomyStore(home, { now: () => T0 });
    expect(startNewMissionSwitch(home, M1, undefined, { now: () => T0 })).toBe("effects");
    expect(store.get(M1)).toEqual({ level: 4, cells: cellsOfLevel(4, T0.toISOString()) });
    expect(startNewMissionSwitch(home, "mis-0000000002", "owner", { now: () => T0 })).toBe("owner");
    expect(store.switchOf("mis-0000000002")).toBe("owner");
    expect(startNewMissionSwitch(home, "mis-0000000003", "technical", { now: () => T0 })).toBe("technical");
    const body = JSON.parse(readFileSync(join(home, MISSIONS_DIR_NAME, MISSION_AUTONOMY_FILE_NAME), "utf8")) as { missions: Record<string, unknown> };
    expect(Object.keys(body.missions)).toEqual([M1, "mis-0000000002"]);
    // A file that cannot be written: one log line, the mission at what it reads as.
    const broken = dataFolder();
    mkdirSync(join(broken, MISSIONS_DIR_NAME));
    writeFileSync(join(broken, MISSIONS_DIR_NAME, MISSION_AUTONOMY_FILE_NAME), "{ broken");
    const lines: string[] = [];
    expect(startNewMissionSwitch(broken, M1, "effects", { log: (line) => lines.push(line) })).toBe("owner");
    expect(lines).toEqual([expect.stringContaining(`mission ${M1} could not start at effects`)]);
  });
});
