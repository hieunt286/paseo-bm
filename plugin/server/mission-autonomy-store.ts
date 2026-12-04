/**
 * The mission level store (missions design §2.4, §8; ADR-029), which now
 * keeps the mission's switch (ADR-053 decision 3): who answers its Workers'
 * questions — `owner`, `technical` or `effects` (`shared/autonomy.ts`).
 *
 * `<data folder>/missions/autonomy.json` =
 * `{ schemaVersion: 1, missions: { <missionId>: { level, cells: { <class>: { mode, at } } } }, newMissions?: { answers, source, at } }`,
 * the format 0.9.0 reads. The switch is read from it (`answerSwitchOf`: level
 * 4 or `answer-effects` → effects, level 2–3 or `answer-technical` →
 * technical, else owner) and written as cells 0.9.0 reads as a level
 * (`cellsOfAnswerSwitch`), only when it changes. A mission with no entry is
 * at `DEFAULT_MISSION_LEVEL` (2), which reads as `technical`.
 *
 * **Where a new mission starts** (ADR-053 decision 3): `newMissions`, written
 * once (`settleNewMissionSwitch`, at the plugin's load and at a mission's
 * creation) from the owner's 0.9.0 repo policy, `<data
 * folder>/autonomy/policy.json`, which is only read, never written
 * (`answerSwitchOfRepoPolicy`): `effects` when every repository it names
 * delegates all six effect classes, `owner` when it delegates nothing,
 * `technical` otherwise and with no policy (a fresh install). A new mission's
 * switch is written from it at creation (`startNewMissionSwitch`), unless the
 * owner chose another. 0.9.0 reads the file's `missions` only: it ignores
 * `newMissions` and drops it at its next write, after which this build reads
 * the policy again.
 *
 * What the Main may do (`isDelegated`) follows ADR-053, not every stored
 * cell: it creates Workers inside the line's rules whatever `staffing` says,
 * adding a repository stays the owner's card whatever `scope-repo` says, and
 * the answer cells follow the switch. `proceed` and `split` read as stored.
 *
 * A `createJsonFileStore` file (`0700` folder, `0600`, atomic, no symlink, a
 * newer `schemaVersion` read as empty and never written), never overwritten
 * when it cannot be used; each mission's entry is read on its own. Readers
 * never throw; a file that cannot be used reads as `owner` (the safe side).
 */
import { z } from "zod";
import { createJsonFileStore, keyedEntriesOf } from "./data-files";
import { MISSIONS_DIR_NAME, MISSIONS_VERSION, MISSION_ID_PATTERN } from "./mission-store";
import {
  DEFAULT_ANSWER_SWITCH,
  DEFAULT_MISSION_LEVEL,
  EFFECT_ANSWER_CLASSES,
  MISSION_CLASSES,
  MISSION_LEVELS,
  MISSION_LEVEL_CLASSES,
  answerSwitchOf,
  answerSwitchSchema,
  cellsOfAnswerSwitch,
  missionAutonomySchema as entrySchema,
  type AnswerSwitch,
  type MissionAutonomy,
  type MissionCell,
  type MissionClass,
  type MissionLevel,
} from "../shared/autonomy";
import { DECISION_CLASSES } from "../shared/decisions";

// The vocabulary lives in `shared/autonomy.ts`, so the RPC contracts and the client read it too.
export { DEFAULT_MISSION_LEVEL, MISSION_CLASSES, MISSION_LEVELS, MISSION_LEVEL_CLASSES, type MissionAutonomy, type MissionCell, type MissionClass, type MissionLevel };

export const MISSION_AUTONOMY_FILE_NAME = "autonomy.json";

/** The owner's retired 0.9.0 repo policy: `<data folder>/autonomy/policy.json`, read once, never written (ADR-053 decision 3). */
export const REPO_POLICY_DIR_NAME = "autonomy";
export const REPO_POLICY_FILE_NAME = "policy.json";
/** The policy file's format 0.9.0 wrote (`{ version: 1, projects, challenger, boundary? }`). */
const REPO_POLICY_VERSION = 1;
/** The modes a 0.9.0 policy cell held; only `delegate` let the Main decide. */
const REPO_POLICY_MODES: readonly unknown[] = ["owner", "shadow", "delegate"];

/** Where the switch of new missions was taken from: the owner's 0.9.0 repo policy, or none (a fresh install, or a file that cannot be used). */
export const NEW_MISSION_SOURCES = ["repo-policy", "no-policy"] as const;
const newMissionSwitchSchema = z.object({ answers: answerSwitchSchema, source: z.enum(NEW_MISSION_SOURCES), at: z.string() });
/** The switch a new mission starts at (ADR-053 decision 3), where it came from, and when it was settled. */
export type NewMissionSwitch = z.infer<typeof newMissionSwitchSchema>;

interface MissionAutonomyFile {
  missions: Record<string, MissionAutonomy>;
  /** Absent until settled; 0.9.0 ignores it and drops it at its next write. */
  newMissions?: NewMissionSwitch;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The switch the owner's 0.9.0 repo policy implies for new missions (ADR-053
 * decision 3), from the policy file's parsed body, null for none. A
 * repository is named when it holds at least one cell of a known class and
 * mode, as 0.9.0 read it; only `delegate` counts as delegated (`shadow` left
 * the answer to the owner). `effects` when every named repository delegates
 * all six effect classes (`EFFECT_ANSWER_CLASSES`); `owner` when none
 * delegates any class; `technical` otherwise, and when no repository is
 * named. Pure.
 */
export function answerSwitchOfRepoPolicy(body: Record<string, unknown> | null): AnswerSwitch {
  const projects = body?.["projects"];
  const repos = (isRecord(projects) ? Object.values(projects) : []).flatMap((cells) => {
    const known = (isRecord(cells) ? Object.entries(cells) : []).filter(([name, cell]) => (DECISION_CLASSES as readonly string[]).includes(name) && isRecord(cell) && REPO_POLICY_MODES.includes(cell["mode"]));
    return known.length === 0 ? [] : [new Set(known.filter(([, cell]) => (cell as Record<string, unknown>)["mode"] === "delegate").map(([name]) => name))];
  });
  if (repos.length === 0) return DEFAULT_ANSWER_SWITCH;
  if (repos.every((delegated) => EFFECT_ANSWER_CLASSES.every((name) => delegated.has(name)))) return "effects";
  if (repos.every((delegated) => delegated.size === 0)) return "owner";
  return "technical";
}

/**
 * The owner's 0.9.0 repo policy as found now, read only: its parsed body, or
 * null for no file, a file that cannot be used or one a newer build wrote.
 * Never throws.
 */
export function readRepoPolicy(home: string): Record<string, unknown> | null {
  try {
    const found = createJsonFileStore<{ body: Record<string, unknown> | null }>({
      home,
      dir: REPO_POLICY_DIR_NAME,
      file: REPO_POLICY_FILE_NAME,
      version: REPO_POLICY_VERSION,
      parse: (body) => ({ body }),
      empty: () => ({ body: null }),
      codes: { unwritable: "E_TRACE_STORE_UNWRITABLE" },
      keepUnusable: true,
    }).inspect();
    return found.state === "ok" ? found.value.body : null;
  } catch {
    return null;
  }
}

/** Where new missions start, from what `readRepoPolicy` found. Never throws. */
function newMissionSwitchFromPolicy(home: string, at: string): NewMissionSwitch {
  const body = readRepoPolicy(home);
  return { answers: answerSwitchOfRepoPolicy(body), source: body === null ? "no-policy" : "repo-policy", at };
}

/** The cells of `level`, each set `at` (`""` for the default of a mission never set). Pure. */
export function cellsOfLevel(level: MissionLevel, at: string): MissionAutonomy["cells"] {
  const delegated = new Set(MISSION_LEVEL_CLASSES[level]);
  return Object.fromEntries(MISSION_CLASSES.map((name) => [name, { mode: delegated.has(name) ? "delegate" : "owner", at }])) as MissionAutonomy["cells"];
}

/** The highest level whose classes all delegate in `cells`. Pure. */
export function levelOfCells(cells: MissionAutonomy["cells"]): MissionLevel {
  return [...MISSION_LEVELS].reverse().find((level) => MISSION_LEVEL_CLASSES[level].every((name) => cells[name].mode === "delegate")) ?? 0;
}

export interface MissionAutonomyStore {
  /** The mission's level and cells as stored; the default level's for a mission never set. Never throws. */
  get(missionId: string): MissionAutonomy;
  /** The mission's switch (ADR-053 decision 3); `owner` when the file cannot be used. Never throws. */
  switchOf(missionId: string): AnswerSwitch;
  /** What the Main may do on its own now (ADR-053 decision 3; see the module comment). Never throws. */
  isDelegated(missionId: string, name: MissionClass): boolean;
  /** Sets the switch; writes only when it changes (`changed`). Throws when the file cannot be written. */
  setSwitch(missionId: string, answers: AnswerSwitch): { autonomy: MissionAutonomy; changed: boolean };
  /** Sets every cell to `level`'s. Throws when the file cannot be written. */
  setLevel(missionId: string, level: MissionLevel): MissionAutonomy;
  /** Sets one cell; the level follows the cells. Throws when the file cannot be written. */
  setCell(missionId: string, name: MissionClass, mode: MissionCell["mode"]): MissionAutonomy;
  /**
   * Where a new mission starts (ADR-053 decision 3): as settled, else as the
   * owner's 0.9.0 repo policy implies now (nothing is written). Never throws.
   */
  newMissionSwitch(): NewMissionSwitch;
  /**
   * `newMissionSwitch`, written once when it is not settled yet; the policy
   * file is only read. Throws, writing nothing, when the file cannot be written.
   */
  settleNewMissionSwitch(): NewMissionSwitch;
}

/** The mission level store of the data folder `home`. Creating it touches nothing on disk. */
export function createMissionAutonomyStore(home: string, deps: { now?: () => Date } = {}): MissionAutonomyStore {
  const now = deps.now ?? (() => new Date());
  const file = createJsonFileStore<MissionAutonomyFile>({
    home,
    dir: MISSIONS_DIR_NAME,
    file: MISSION_AUTONOMY_FILE_NAME,
    version: MISSIONS_VERSION,
    versionKey: "schemaVersion",
    parse: (body) => {
      const settled = newMissionSwitchSchema.safeParse(body["newMissions"]);
      return { missions: keyedEntriesOf(entrySchema, body["missions"], (missionId) => MISSION_ID_PATTERN.test(missionId)), ...(settled.success ? { newMissions: settled.data } : {}) };
    },
    empty: () => ({ missions: {} }),
    codes: { unwritable: "E_TRACE_STORE_UNWRITABLE" },
    // The owner's choices: a file that cannot be read is fixed or deleted by hand, never replaced.
    keepUnusable: true,
    cached: true,
  });

  const defaults = (): MissionAutonomy => ({ level: DEFAULT_MISSION_LEVEL, cells: cellsOfLevel(DEFAULT_MISSION_LEVEL, "") });

  const get = (missionId: string): MissionAutonomy => {
    try {
      return file.read().missions[missionId] ?? defaults();
    } catch {
      return defaults();
    }
  };

  const switchOf = (missionId: string): AnswerSwitch => {
    try {
      const found = file.inspect();
      if (found.state === "unusable" || found.state === "too-new") return "owner";
      const entry = found.value.missions[missionId];
      return entry === undefined ? DEFAULT_ANSWER_SWITCH : answerSwitchOf(entry);
    } catch {
      return "owner";
    }
  };

  const set = (missionId: string, change: (current: MissionAutonomy, at: string) => MissionAutonomy["cells"] | null): { autonomy: MissionAutonomy; changed: boolean } => {
    if (!MISSION_ID_PATTERN.test(missionId)) throw new Error(`not a mission id: ${JSON.stringify(missionId)}`);
    let next = defaults();
    let changed = false;
    file.update((current) => {
      next = current.missions[missionId] ?? defaults();
      const cells = change(next, now().toISOString());
      if (cells === null) return null;
      next = { level: levelOfCells(cells), cells };
      changed = true;
      return { ...current, missions: { ...current.missions, [missionId]: next } };
    });
    return { autonomy: next, changed };
  };

  const newMissionSwitch = (): NewMissionSwitch => {
    try {
      const settled = file.read().newMissions;
      if (settled !== undefined) return settled;
    } catch {
      // Read from the policy below.
    }
    return newMissionSwitchFromPolicy(home, now().toISOString());
  };

  return {
    get,
    switchOf,
    isDelegated: (missionId, name) => {
      // ADR-053 decision 3: the Main creates Workers inside the line's rules; adding a repository is the owner's card.
      if (name === "staffing") return true;
      if (name === "scope-repo") return false;
      if (name === "answer-technical") return switchOf(missionId) !== "owner";
      if (name === "answer-effects") return switchOf(missionId) === "effects";
      return get(missionId).cells[name].mode === "delegate";
    },
    setSwitch: (missionId, answers) => set(missionId, (current, at) => (answerSwitchOf(current) === answers ? null : cellsOfAnswerSwitch(answers, at))),
    setLevel: (missionId, level) => set(missionId, (_, at) => cellsOfLevel(level, at)).autonomy,
    setCell: (missionId, name, mode) => set(missionId, (current, at) => ({ ...current.cells, [name]: { mode, at } })).autonomy,
    newMissionSwitch,
    settleNewMissionSwitch: () => {
      let settled: NewMissionSwitch | null = null;
      file.update((current) => {
        if (current.newMissions !== undefined) {
          settled = current.newMissions;
          return null;
        }
        settled = newMissionSwitchFromPolicy(home, now().toISOString());
        return { ...current, newMissions: settled };
      });
      return settled!;
    },
  };
}

/**
 * Settles where new missions start, once (ADR-053 decision 3, at the plugin's
 * load: the upgrade from 0.9.0): read from the owner's repo policy, written
 * into the missions autonomy file. A file that cannot be written costs one
 * log line, and the policy is read again next time. Returns the switch. Never
 * throws.
 */
export function settleNewMissionSwitch(home: string | null, deps: { now?: () => Date; log?: (message: string) => void } = {}): AnswerSwitch {
  if (home === null) return DEFAULT_ANSWER_SWITCH;
  const store = createMissionAutonomyStore(home, deps.now === undefined ? {} : { now: deps.now });
  try {
    return store.settleNewMissionSwitch().answers;
  } catch (error) {
    (deps.log ?? ((message: string) => console.warn(message)))(`[paseo-bm] could not keep where new missions start: ${error instanceof Error ? error.message : String(error)}`);
    return store.newMissionSwitch().answers;
  }
}

/**
 * A mission just created starts at `answers` when the owner chose it, else at
 * where new missions start (`settleNewMissionSwitch`); written only when that
 * is not `technical`, which a mission with no entry reads as. Returns the
 * switch the mission is at. Never throws: a failed write is one log line and
 * the mission stays at `technical`.
 */
export function startNewMissionSwitch(home: string, missionId: string, answers: AnswerSwitch | undefined, deps: { now?: () => Date; log?: (message: string) => void } = {}): AnswerSwitch {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const start = answers ?? settleNewMissionSwitch(home, deps);
  const store = createMissionAutonomyStore(home, deps.now === undefined ? {} : { now: deps.now });
  try {
    store.setSwitch(missionId, start);
    return start;
  } catch (error) {
    log(`[paseo-bm] mission ${missionId} could not start at ${start}: ${error instanceof Error ? error.message : String(error)}`);
    return store.switchOf(missionId);
  }
}
