import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COORDINATION_DIR_NAME, COORDINATION_SETTINGS_FILE, agentCleanupOf, createCoordinationStore, lineSupervisedOf } from "../plugin/server/coordination-store";
import {
  handleCoordinationSet,
  handleCoordinationSettings,
  readCoordinationSettings,
  registerCoordinationRpcs,
  type CoordinationRpcDeps,
} from "../plugin/server/coordination-rpc";
import { CLEANUP_DELETES } from "../plugin/server/setup-machine";
import { AGENT_TOOLS, BOUND_SERVER_TOOLS, MANAGER_SERVER_TOOLS, WORKER_SERVER_TOOLS } from "../plugin/shared/bm-tools";
import { DASHBOARD_ERROR_CODES, DashboardError, coordinationSetRpc, coordinationSettingsRpc } from "../plugin/shared/contracts";
import {
  CLEANUP_IDLE_DAYS,
  COMPACTION_PROVIDERS,
  CONSTANT_COORDINATION_KEYS,
  CONSTANT_COORDINATION_VALUES,
  COORDINATION_BOUNDS,
  COORDINATION_FILE_VERSION,
  COORDINATION_KEYS,
  DEFAULT_COORDINATION_SETTINGS,
  MAINTENANCE_CEILING_FACTOR,
  RETIRED_COORDINATION_KEYS,
  RETIRED_GOVERNOR_KEYS,
  RETIRED_SWITCH_KEYS,
  REVIEW_CALLS_PER_BATCH,
  REVIEW_MAX_REREVIEWS,
  ROLLOVER_BEADS,
  ROLLOVER_CEILING_FACTOR,
  ROLLOVER_DEFAULTS_VERSION,
  ROLLOVER_FIRST_DEFAULTS,
  ROLLOVER_TOKENS,
  ROLLOVER_CONTEXT_TOKENS,
  ROLLOVER_TURNS,
  atMaintenanceCeiling,
  coordinationChangeSchema,
  coordinationRuleOf,
  coordinationSettingsOf,
  liveCoordinationChangeSchema,
  mainCompactionOnFor,
  ownerCoordinationOf,
  type CoordinationSettings,
  type OwnerCoordinationSettings,
} from "../plugin/shared/coordination";

/**
 * Settings → Coordination (autonomy design §G.7, ADR-021): the store
 * `<data>/coordination/settings.json` with the alerts store's file rules, and
 * the owner's RPCs `coordination.settings` / `coordination.set`. A temporary
 * data folder named by `PASEO_BM_HOME` only; never the real HOME.
 */

let root: string;
let home: string;
let logs: string[];
let deps: CoordinationRpcDeps;

const store = () => createCoordinationStore(home);
const file = () => join(home, COORDINATION_DIR_NAME, COORDINATION_SETTINGS_FILE);
const fileBytes = () => (existsSync(file()) ? readFileSync(file(), "utf8") : null);
const modeOf = (path: string) => statSync(path).mode & 0o777;
/** A change of `rollover.contextTokens` (100,000 to 900,000; 120,000 by default): the one number the owner sets. */
const size = (value: unknown) => ({ key: "rollover.contextTokens", value });
/** Every setting in effect at its default but the rollover size. */
const withSize = (contextTokens: number): CoordinationSettings => ({ ...DEFAULT_COORDINATION_SETTINGS, rollover: { ...DEFAULT_COORDINATION_SETTINGS.rollover, contextTokens } });
/** The owner's switches at their defaults (ADR-053 decision 8). */
const OWNER_DEFAULTS: OwnerCoordinationSettings = { line: { supervised: true }, cleanup: { archive: true }, rollover: { contextTokens: 120_000 } };
/** The owner's switches at their defaults but the rollover size. */
const ownerWithSize = (contextTokens: number): OwnerCoordinationSettings => ({ ...OWNER_DEFAULTS, rollover: { contextTokens } });

function writeFile(body: unknown): string {
  mkdirSync(join(home, COORDINATION_DIR_NAME), { recursive: true });
  const text = typeof body === "string" ? body : JSON.stringify(body);
  writeFileSync(file(), text);
  return text;
}

function codeOf(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof DashboardError ? error.code : `not a DashboardError: ${String(error)}`;
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-coordination-"));
  home = join(root, "data");
  logs = [];
  deps = { env: { PASEO_BM_HOME: home }, homedir: () => root, log: (message) => logs.push(message) };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});


/** The rollover section a write stores when the file held none: 0.9.0's figures at this build's values (plan §4 item 7). */
const writtenRollover = (contextTokens = 120_000) => ({ enabled: true, beads: 15, turns: 40, tokens: 50_000_000, contextTokens, ceilingFactor: 1.5, defaultsVersion: ROLLOVER_DEFAULTS_VERSION });

describe("the settings (autonomy design §G.7; ADR-053 decision 8)", () => {
  it("is version 1; the owner sets three switches, and a live setting is bounded", () => {
    expect(COORDINATION_FILE_VERSION).toBe(1);
    expect(DEFAULT_COORDINATION_SETTINGS).not.toHaveProperty("advice");
    expect(COORDINATION_KEYS).toEqual(["line.supervised", "cleanup.archive", "rollover.contextTokens"]);
    expect(liveCoordinationChangeSchema.safeParse({ key: "advice.everyFinished", value: 5 }).success).toBe(false);
    for (const value of [100_000, 120_000, 900_000]) expect(coordinationChangeSchema.safeParse(size(value)).success).toBe(true);
    for (const value of [99_999, 900_001, 150_000.5, "150000", null, Number.NaN]) expect(coordinationChangeSchema.safeParse(size(value)).success).toBe(false);
    // Change-008 C2 split the one threshold of the first design by role: the old key is no setting.
    expect(coordinationChangeSchema.safeParse({ key: "compact.tokensPerTurn", value: 390_000 }).success).toBe(false);
  });
});

describe("the store", () => {
  it("reads the defaults and creates nothing, then a 0700 folder and a 0600 file on the first write; cleanup deletes the folder", () => {
    expect(store().read()).toEqual(DEFAULT_COORDINATION_SETTINGS);
    expect(existsSync(home)).toBe(false);
    expect(store().set(size(200_000))).toEqual(withSize(200_000));
    expect(modeOf(join(home, COORDINATION_DIR_NAME))).toBe(0o700);
    expect(modeOf(file())).toBe(0o600);
    expect(readdirSync(join(home, COORDINATION_DIR_NAME))).toEqual([COORDINATION_SETTINGS_FILE]);
    // The retired switches off, and rollover in full for a rollback; nothing else the file did not hold.
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ version: 1, compact: { enabled: false }, handoff: { enabled: false }, rollover: writtenRollover(200_000) });
    expect(store().read()).toEqual(withSize(200_000));
    expect(CLEANUP_DELETES).toContain(COORDINATION_DIR_NAME);
  });

  it("keeps false: a switch turned off is a value, not a missing one", () => {
    store().set({ key: "cleanup.archive", value: false });
    expect(store().read().cleanup.archive).toBe(false);
  });

  it("reads a value out of its bounds as the default, on its own, and ignores unknown keys", () => {
    writeFile({ version: 1, rollover: { contextTokens: 5_000_000, cadence: "daily" }, compact: { enabled: true }, extra: 1 });
    expect(store().read()).toEqual(DEFAULT_COORDINATION_SETTINGS);
    for (const value of [-1, 150_000.5, "200000", null]) {
      writeFile({ version: 1, rollover: { contextTokens: value } });
      expect(store().read()).toEqual(DEFAULT_COORDINATION_SETTINGS);
    }
    writeFile({ version: 1, rollover: { contextTokens: 300_000, cadence: "daily" }, unknown: { deep: true } });
    expect(store().read()).toEqual(withSize(300_000));
    // The next write keeps every section as stored but the one it changes; an unknown top-level section is carried
    // through as stored (simplification plan §4 item 7).
    store().set({ key: "line.supervised", value: false });
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({
      version: 1,
      compact: { enabled: false },
      handoff: { enabled: false },
      rollover: writtenRollover(300_000),
      line: { supervised: false },
      unknown: { deep: true },
    });
  });

  it("reads a corrupt file, one without a version and one of an older version as the defaults", () => {
    for (const body of ["{not json", "[]", JSON.stringify({ rollover: { contextTokens: 300_000 } }), JSON.stringify({ version: 0, rollover: { contextTokens: 300_000 } })]) {
      writeFile(body);
      expect(store().read()).toEqual(DEFAULT_COORDINATION_SETTINGS);
    }
  });

  it("reads a file from a newer paseo-bm as the defaults and never writes it", () => {
    const newer = writeFile({ version: 2, rollover: { contextTokens: 300_000 } });
    expect(store().read()).toEqual(DEFAULT_COORDINATION_SETTINGS);
    expect(codeOf(() => store().set(size(200_000)))).toBe("E_COORDINATION_WRITE_FAILED");
    expect(() => store().set(size(200_000))).toThrow(/newer paseo-bm/);
    expect(fileBytes()).toBe(newer);
  });

  it("refuses an unknown key, a key that became a constant or a value out of its bounds, writing nothing", () => {
    store().set(size(200_000));
    const before = fileBytes();
    for (const change of [size(-1), size(900_001), size(150_000.5), size("200000"), { key: "compact.enabled", value: "yes" }, { key: "compact.tokensPerTurn", value: 5 }, { key: "cleanup.idleDays", value: 4 }, { value: 3 }, null]) {
      expect(codeOf(() => store().set(change))).toBe("E_COORDINATION_INVALID");
    }
    expect(fileBytes()).toBe(before);
  });

  it("refuses a symlinked coordination folder and writes nothing through it", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(home);
    symlinkSync(elsewhere, join(home, COORDINATION_DIR_NAME));
    expect(() => store().read()).toThrow();
    expect(() => store().set(size(200_000))).toThrow();
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

describe("readCoordinationSettings, for the plugin's own readers", () => {
  it("reads the stored switches and every constant", () => {
    store().set(size(250_000));
    expect(readCoordinationSettings(deps)).toEqual(withSize(250_000));
  });

  it("reads the defaults, never throwing, with no usable data folder or an unreadable store (one log line)", () => {
    expect(readCoordinationSettings({ env: { PASEO_BM_HOME: "relative/path" }, homedir: () => root })).toEqual(DEFAULT_COORDINATION_SETTINGS);
    mkdirSync(home);
    symlinkSync(join(root), join(home, COORDINATION_DIR_NAME));
    expect(readCoordinationSettings(deps)).toEqual(DEFAULT_COORDINATION_SETTINGS);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/could not read the coordination settings/);
  });
});

describe("coordination.settings and coordination.set (the owner's RPCs)", () => {
  it("coordination.settings reads the owner's switches and their defaults, and writes nothing", () => {
    const output = handleCoordinationSettings(deps);
    expect(coordinationSettingsRpc.output.parse(output)).toEqual({ settings: OWNER_DEFAULTS, defaults: OWNER_DEFAULTS });
    expect(existsSync(home)).toBe(false);
    store().set(size(100_000));
    expect(handleCoordinationSettings(deps).settings).toEqual(ownerWithSize(100_000));
  });

  it("coordination.set saves one switch and returns the owner's switches, never a constant", () => {
    const output = handleCoordinationSet(size(400_000), deps);
    expect(coordinationSetRpc.output.parse(output)).toEqual({ settings: ownerWithSize(400_000) });
    expect(output.settings).toEqual(ownerCoordinationOf(withSize(400_000)));
    expect(store().read()).toEqual(withSize(400_000));
    expect(handleCoordinationSet(size(100_000), deps).settings.rollover.contextTokens).toBe(100_000);
    for (const section of ["main", "review", "maintenance", "integration", "compact", "handoff"]) expect(output.settings, section).not.toHaveProperty(section);
  });

  it("refuses an out-of-range value or an unknown setting with E_COORDINATION_INVALID, writing nothing", () => {
    handleCoordinationSet(size(200_000), deps);
    const before = fileBytes();
    for (const input of [size(-1), size(900_001), size(1e9), size(150_000.5), size("200000"), { key: "handoff.enabled", value: 0 }, { key: "guard.compact", value: null }, {}]) {
      expect(coordinationSetRpc.input.safeParse(input).success).toBe(false);
      expect(codeOf(() => handleCoordinationSet(input, deps))).toBe("E_COORDINATION_INVALID");
    }
    expect(fileBytes()).toBe(before);
    expect(() => handleCoordinationSet(size(900_001), deps)).toThrow(/from 100000 to 900000; nothing was saved/);
  });

  it("checks the change before the data folder, and refuses without one (E_DATA_HOME_UNAVAILABLE)", () => {
    const unusable = { env: { PASEO_BM_HOME: "relative/path" }, homedir: () => root };
    expect(codeOf(() => handleCoordinationSet(size(99), unusable))).toBe("E_COORDINATION_INVALID");
    expect(codeOf(() => handleCoordinationSet(size(200_000), unusable))).toBe("E_DATA_HOME_UNAVAILABLE");
    expect(existsSync(home)).toBe(false);
  });

  it("refuses a store from a newer paseo-bm with E_COORDINATION_WRITE_FAILED, leaving it as it is", () => {
    const newer = writeFile({ version: 2, rollover: { contextTokens: 300_000 } });
    expect(codeOf(() => handleCoordinationSet(size(200_000), deps))).toBe("E_COORDINATION_WRITE_FAILED");
    expect(fileBytes()).toBe(newer);
  });

  it("answers an unwritable store with its own code, not the trace store's (code review 2026-09-30 §3.2)", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(home);
    symlinkSync(elsewhere, join(home, COORDINATION_DIR_NAME));
    expect(codeOf(() => handleCoordinationSet(size(200_000), deps))).toBe("E_COORDINATION_WRITE_FAILED");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("answers a data folder that cannot be created with E_DATA_HOME_UNAVAILABLE", () => {
    writeFileSync(join(root, "plain-file"), "");
    const uncreatable = { ...deps, env: { PASEO_BM_HOME: join(root, "plain-file", "data") } };
    expect(codeOf(() => handleCoordinationSet(size(200_000), uncreatable))).toBe("E_DATA_HOME_UNAVAILABLE");
  });

  it("registers both RPCs, and their codes are in the registry", () => {
    const handle = vi.fn();
    registerCoordinationRpcs({ handle } as unknown as Parameters<typeof registerCoordinationRpcs>[0], deps);
    expect(handle.mock.calls.map(([contract]) => (contract as { name: string }).name)).toEqual(["coordination.settings", "coordination.set"]);
    const set = handle.mock.calls.find(([contract]) => contract === coordinationSetRpc)![1] as (input: unknown) => unknown;
    expect(set(size(200_000))).toEqual({ settings: ownerWithSize(200_000) });
    const read = handle.mock.calls.find(([contract]) => contract === coordinationSettingsRpc)![1] as (input: unknown) => unknown;
    expect(read({})).toEqual({ settings: ownerWithSize(200_000), defaults: OWNER_DEFAULTS });
    expect(DASHBOARD_ERROR_CODES).toContain("E_COORDINATION_INVALID");
    expect(DASHBOARD_ERROR_CODES).toContain("E_COORDINATION_WRITE_FAILED");
  });

  it("are the owner's only: no agent tool sets these settings (PRD REQ-136 c)", () => {
    const names = [...MANAGER_SERVER_TOOLS, ...WORKER_SERVER_TOOLS, ...BOUND_SERVER_TOOLS, ...AGENT_TOOLS].map((tool) => tool.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => /coordination|cadence|settings/i.test(name))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ADR-053 decision 8: every key but the owner's switches is a constant.
// ---------------------------------------------------------------------------

const NOW = new Date("2026-09-30T12:00:00.000Z");

/** The Worker compaction and handoff thresholds ADR-053 decision 6 retired. */
const RETIRED_MECHANISM_KEYS = ["compact.managerTokensPerTurn", "compact.workerTokensPerTurn", "compact.contextShare", "compact.maxPerAgent", "handoff.requestTokens", "handoff.maxPerRequest"];

/** A file 0.9.0 wrote with every key of its Coordination settings, none at its default. */
const EVERY_OLD_KEY = {
  version: 1,
  compact: { enabled: true, workerTokensPerTurn: 6_000_000 },
  handoff: { enabled: true, maxPerRequest: 2 },
  main: { compact: false, contextShare: 0.7, contextTokens: 200_000, hardShare: 0.9 },
  review: { maxRereviews: 5, callsPerBatch: 4, largeBudget: 8 },
  rollover: { enabled: false, beads: 20, turns: 60, tokens: 80_000_000, contextTokens: 300_000, ceilingFactor: 2.5, defaultsVersion: 2 },
  maintenance: { ceilingFactor: 3 },
  integration: { ci: "on" },
  line: { supervised: false },
  cleanup: { archive: false, idleDays: 7 },
  advice: { everyFinished: 5 },
  governor: { windowMinutes: 30, quotaOther: 2 },
  guard: { compact: { countsFrom: NOW.toISOString(), switchedOff: null }, handoff: { countsFrom: null, switchedOff: null } },
};

describe("the constants and the migration from 0.9.0's settings (ADR-053 decision 8, simplification plan §4 item 7)", () => {
  it("every constant is the default its setting had, and the settings in effect hold them", () => {
    expect(CONSTANT_COORDINATION_VALUES).toEqual({
      "main.compact": true,
      "main.contextShare": 0.6,
      "main.contextTokens": 150_000,
      "main.hardShare": 0.85,
      "review.maxRereviews": 3,
      "review.callsPerBatch": 3,
      "rollover.enabled": true,
      "rollover.beads": 15,
      "rollover.turns": 40,
      "rollover.tokens": 50_000_000,
      "rollover.ceilingFactor": 1.5,
      "maintenance.ceilingFactor": 2,
      "integration.ci": "off",
      "cleanup.idleDays": 3,
    });
    expect([REVIEW_MAX_REREVIEWS, REVIEW_CALLS_PER_BATCH, ROLLOVER_BEADS, ROLLOVER_TURNS, ROLLOVER_TOKENS, ROLLOVER_CEILING_FACTOR, MAINTENANCE_CEILING_FACTOR, CLEANUP_IDLE_DAYS]).toEqual([3, 3, 15, 40, 50_000_000, 1.5, 2, 3]);
    expect(DEFAULT_COORDINATION_SETTINGS).toEqual({
      compact: { enabled: false },
      handoff: { enabled: false },
      main: { compact: true, contextShare: 0.6, contextTokens: 150_000, hardShare: 0.85 },
      review: { maxRereviews: 3, callsPerBatch: 3 },
      rollover: { enabled: true, beads: 15, turns: 40, tokens: 50_000_000, contextTokens: 120_000, ceilingFactor: 1.5, defaultsVersion: ROLLOVER_DEFAULTS_VERSION },
      maintenance: { ceilingFactor: 2 },
      integration: { ci: "off" },
      line: { supervised: true },
      cleanup: { archive: true, idleDays: 3 },
    });
    for (const key of CONSTANT_COORDINATION_KEYS) {
      const [group, field] = key.split(".") as [keyof CoordinationSettings, string];
      expect((DEFAULT_COORDINATION_SETTINGS[group] as Record<string, unknown>)[field], key).toBe(CONSTANT_COORDINATION_VALUES[key]);
      expect(COORDINATION_KEYS as readonly string[], key).not.toContain(key);
    }
    // `now` comes at 180,000 of context.
    expect(ROLLOVER_CONTEXT_TOKENS).toEqual({ min: 100_000, max: 900_000, default: 120_000, whole: true });
    expect(ROLLOVER_CONTEXT_TOKENS.default * ROLLOVER_CEILING_FACTOR).toBe(180_000);
    expect(COORDINATION_BOUNDS).toEqual({ "rollover.contextTokens": ROLLOVER_CONTEXT_TOKENS });
    // A Main is compacted, on the providers the compaction spike passed (§G.5 Verified); any other provider never compacts.
    expect(COMPACTION_PROVIDERS).toEqual(["claude", "codex", "opencode"]);
    for (const provider of COMPACTION_PROVIDERS) expect(mainCompactionOnFor(provider)).toBe(true);
    for (const provider of ["pi", "copilot", "unknown", null]) expect(mainCompactionOnFor(provider)).toBe(false);
    // The maintenance ceiling is judged against a crossing at its constant factor.
    expect(atMaintenanceCeiling({ figure: "contextTokens", value: 299_999, threshold: 150_000 }, DEFAULT_COORDINATION_SETTINGS)).toBe(false);
    expect(atMaintenanceCeiling({ figure: "contextTokens", value: 300_000, threshold: 150_000 }, DEFAULT_COORDINATION_SETTINGS)).toBe(true);
    expect(atMaintenanceCeiling(null, DEFAULT_COORDINATION_SETTINGS)).toBe(false);
  });

  it("a file holding every old key loads: the owner's switches are read, every constant is used whatever the file stores", () => {
    writeFile(EVERY_OLD_KEY);
    const read = store().read();
    expect(read).toEqual({
      ...DEFAULT_COORDINATION_SETTINGS,
      rollover: { ...DEFAULT_COORDINATION_SETTINGS.rollover, contextTokens: 300_000 },
      line: { supervised: false },
      cleanup: { archive: false, idleDays: 3 },
    });
    expect(readCoordinationSettings(deps)).toEqual(read);
    expect(handleCoordinationSettings(deps).settings).toEqual({ line: { supervised: false }, cleanup: { archive: false }, rollover: { contextTokens: 300_000 } });
    // The retired sections are not read either (ADR-053 decision 1).
    expect(read).not.toHaveProperty("guard");
    expect(read).not.toHaveProperty("governor");
    expect(coordinationSettingsOf({ version: 1, advice: { everyFinished: 9 } })).toEqual(DEFAULT_COORDINATION_SETTINGS);
  });

  it("a write keeps the stored values of every key that became a constant, and every section only 0.9.0 reads, unchanged; compaction and handoff are written off", () => {
    writeFile(EVERY_OLD_KEY);
    const changes = [
      { key: "line.supervised", value: true },
      { key: "cleanup.archive", value: true },
      { key: "rollover.contextTokens", value: 250_000 },
      { key: "compact.enabled", value: false },
      { key: "handoff.enabled", value: false },
    ];
    for (const change of changes) {
      handleCoordinationSet(change, deps);
      const body = JSON.parse(readFileSync(file(), "utf8")) as Record<string, unknown>;
      expect(body["version"], change.key).toBe(1);
      // ADR-053 decision 6: 0.9.0 reads them off, not at its defaults (on); their thresholds are dropped.
      expect(body["compact"], change.key).toEqual({ enabled: false });
      expect(body["handoff"], change.key).toEqual({ enabled: false });
      // A rollback to 0.9.0 reads what the owner had, not its defaults.
      for (const section of ["main", "review", "maintenance", "integration", "advice", "governor", "guard"] as const) {
        expect(JSON.stringify(body[section]), `${change.key} ${section}`).toBe(JSON.stringify(EVERY_OLD_KEY[section]));
      }
      expect(body["rollover"], change.key).toMatchObject({ enabled: false, beads: 20, turns: 60, tokens: 80_000_000, ceilingFactor: 2.5, defaultsVersion: 2 });
      expect((body["cleanup"] as Record<string, unknown>)["idleDays"], change.key).toBe(7);
    }
    const body = JSON.parse(readFileSync(file(), "utf8")) as Record<string, unknown>;
    expect(body).toMatchObject({ line: { supervised: true }, cleanup: { archive: true, idleDays: 7 }, rollover: { contextTokens: 250_000 } });
    // The constants are still used.
    expect(readCoordinationSettings(deps)).toEqual({ ...withSize(250_000) });
  });

  it("coordination.set refuses every key that became a constant with a clear error naming its value, writing nothing; a stored decision on one still parses", () => {
    expect(CONSTANT_COORDINATION_KEYS).toHaveLength(14);
    const stored = { "integration.ci": "on" } as Record<string, unknown>;
    for (const key of CONSTANT_COORDINATION_KEYS) {
      const value = stored[key] ?? (typeof CONSTANT_COORDINATION_VALUES[key] === "boolean" ? false : 4);
      expect(coordinationRuleOf(key), key).toBeNull();
      expect(liveCoordinationChangeSchema.safeParse({ key, value }).success, key).toBe(false);
      expect(coordinationChangeSchema.safeParse({ key, value }).success, key).toBe(true);
      expect(coordinationSetRpc.input.safeParse({ key, value }).success, key).toBe(true);
      expect(codeOf(() => handleCoordinationSet({ key, value }, deps)), key).toBe("E_COORDINATION_INVALID");
      expect(codeOf(() => store().set({ key, value })), key).toBe("E_COORDINATION_INVALID");
      expect(() => handleCoordinationSet({ key, value }, deps)).toThrow(
        `${key} is no longer a setting: it is fixed at ${JSON.stringify(CONSTANT_COORDINATION_VALUES[key])}, and only line.supervised, cleanup.archive and rollover.contextTokens are set; nothing was saved`,
      );
    }
    expect(existsSync(file())).toBe(false);
    writeFile(EVERY_OLD_KEY);
    const before = fileBytes();
    expect(codeOf(() => handleCoordinationSet({ key: "review.maxRereviews", value: 4 }, deps))).toBe("E_COORDINATION_INVALID");
    expect(fileBytes()).toBe(before);
  });

  it("the retired thresholds are retired keys: no rule, refused by coordination.set, a stored decision on one still parses", () => {
    expect(RETIRED_COORDINATION_KEYS).toEqual(expect.arrayContaining(RETIRED_MECHANISM_KEYS));
    for (const key of RETIRED_MECHANISM_KEYS) {
      expect(coordinationRuleOf(key), key).toBeNull();
      expect(liveCoordinationChangeSchema.safeParse({ key, value: 3 }).success, key).toBe(false);
      expect(coordinationChangeSchema.safeParse({ key, value: 3 }).success, key).toBe(true);
      expect(codeOf(() => handleCoordinationSet({ key, value: 3 }, deps)), key).toBe("E_COORDINATION_INVALID");
      expect(() => handleCoordinationSet({ key, value: 3 }, deps)).toThrow(`${key} no longer exists`);
    }
    expect(existsSync(file())).toBe(false);
  });

  it("refuses an old review.*Budget key with E_COORDINATION_INVALID, whatever its value, and writes nothing", () => {
    expect(RETIRED_COORDINATION_KEYS.slice(0, 3)).toEqual(["review.smallBudget", "review.mediumBudget", "review.largeBudget"]);
    for (const key of RETIRED_COORDINATION_KEYS.filter((retired) => retired.startsWith("review."))) {
      for (const value of [2, 4, 8]) {
        expect(codeOf(() => handleCoordinationSet({ key, value }, deps)), `${key} ${value}`).toBe("E_COORDINATION_INVALID");
        expect(codeOf(() => store().set({ key, value })), `${key} ${value}`).toBe("E_COORDINATION_INVALID");
      }
      expect(() => handleCoordinationSet({ key, value: 4 }, deps)).toThrow(
        `${key} no longer exists: the review cap is fixed, and review of Medium and Large work is always on; nothing was saved`,
      );
    }
    expect(existsSync(file())).toBe(false);
    // A decision stored with one still parses (shared/decisions.ts reads the wide schema); only a live change is ever applied.
    expect(coordinationChangeSchema.safeParse({ key: "review.largeBudget", value: 6 }).success).toBe(true);
    expect(liveCoordinationChangeSchema.safeParse({ key: "review.largeBudget", value: 6 }).success).toBe(false);
  });

  it("the retired switches take false only, which changes nothing, and refuse true with why", () => {
    expect(RETIRED_SWITCH_KEYS).toEqual(["compact.enabled", "handoff.enabled"]);
    for (const key of RETIRED_SWITCH_KEYS) {
      expect(liveCoordinationChangeSchema.safeParse({ key, value: false }).success, key).toBe(true);
      for (const value of [true, 1, 0, "false", null]) expect(liveCoordinationChangeSchema.safeParse({ key, value }).success, `${key} ${String(value)}`).toBe(false);
      // A decision stored with either value still parses; only false is ever applied.
      for (const value of [true, false]) expect(coordinationChangeSchema.safeParse({ key, value }).success, `${key} ${String(value)}`).toBe(true);
      expect(coordinationRuleOf(key)).toBe(`${key} is retired and stays false (off): a Worker's session is kept small by rollover`);
      expect(() => handleCoordinationSet({ key, value: true }, deps)).toThrow(`${key} is retired and stays false (off): a Worker's session is kept small by rollover; nothing was saved`);
    }
    expect(existsSync(file())).toBe(false);
    expect(handleCoordinationSet({ key: "compact.enabled", value: false }, deps).settings).toEqual(OWNER_DEFAULTS);
    expect(handleCoordinationSet({ key: "handoff.enabled", value: false }, deps).settings).toEqual(OWNER_DEFAULTS);
  });
});

// Delivery line design §2.6: the rollover size, the one number the owner sets.
describe("the rollover size (delivery line design §2.6, ADR-053 decisions 6 and 8)", () => {
  it("is a whole number from 100,000 to 900,000, 120,000 by default; one step outside is refused", () => {
    const { min, max, default: fallback, whole } = COORDINATION_BOUNDS["rollover.contextTokens"];
    expect(whole).toBe(true);
    const ok = (value: unknown) => liveCoordinationChangeSchema.safeParse(size(value)).success;
    for (const value of [min, fallback, max]) expect(ok(value), String(value)).toBe(true);
    for (const value of [min - 1, max + 1, String(fallback), null, true, Number.NaN, Number.POSITIVE_INFINITY, min + 0.5]) expect(ok(value), String(value)).toBe(false);
    expect(coordinationRuleOf("rollover.contextTokens")).toBe("rollover.contextTokens must be a whole number from 100000 to 900000");
  });

  it("reads a file an older build wrote at its default, and out of its bounds at its default", () => {
    writeFile({ version: 1, review: { maxRereviews: 2 } });
    expect(store().read().rollover).toEqual(DEFAULT_COORDINATION_SETTINGS.rollover);
    for (const value of [99_999, 900_001]) expect(codeOf(() => handleCoordinationSet(size(value), deps))).toBe("E_COORDINATION_INVALID");
    writeFile({ version: 1, rollover: { contextTokens: 50_000 } });
    expect(store().read().rollover.contextTokens).toBe(120_000);
    writeFile({ version: 1, rollover: { contextTokens: 400_000 } });
    expect(store().read().rollover.contextTokens).toBe(400_000);
    // ADR-045 decision 10: a file that holds the figure keeps it, an older default (250k) included.
    writeFile({ version: 1, rollover: { contextTokens: 250_000 } });
    expect(store().read().rollover.contextTokens).toBe(250_000);
  });

  it("ADR-053 decision 6: a file written under the first defaults reads its 180,000 as 120,000, and the next write stores 120,000 and 1.5 for a rollback; any other value is kept", () => {
    expect(ROLLOVER_FIRST_DEFAULTS).toEqual({ contextTokens: 180_000, ceilingFactor: 2 });
    // Written by an older build at its defaults (the owner never changed them): the new defaults.
    writeFile({ version: 1, line: { supervised: true }, rollover: { enabled: true, beads: 15, turns: 40, tokens: 50_000_000, contextTokens: 180_000, ceilingFactor: 2 } });
    expect(store().read().rollover).toEqual(DEFAULT_COORDINATION_SETTINGS.rollover);
    store().set({ key: "line.supervised", value: false });
    expect((JSON.parse(fileBytes()!) as { rollover: unknown }).rollover).toEqual(writtenRollover());
    writeFile({ version: 1, rollover: { contextTokens: 180_000, ceilingFactor: 2, defaultsVersion: 1 } });
    expect(store().read().rollover.contextTokens).toBe(120_000);
    // Any other stored value is the owner's and is kept, in the file too.
    writeFile({ version: 1, rollover: { contextTokens: 200_000, ceilingFactor: 2.5 } });
    expect(store().read().rollover.contextTokens).toBe(200_000);
    writeFile({ version: 1, rollover: { contextTokens: 180_000, ceilingFactor: 3 } });
    expect(store().read().rollover.contextTokens).toBe(120_000);
    store().set({ key: "cleanup.archive", value: false });
    const body = JSON.parse(fileBytes()!) as { rollover: Record<string, unknown> };
    expect(body.rollover).toMatchObject({ contextTokens: 120_000, ceilingFactor: 3, defaultsVersion: ROLLOVER_DEFAULTS_VERSION });
  });

  it("the owner's own 180,000, set under this build, is kept: the file says which defaults it was written under", () => {
    handleCoordinationSet(size(180_000), deps);
    expect(readCoordinationSettings(deps).rollover).toMatchObject({ contextTokens: 180_000, ceilingFactor: 1.5, defaultsVersion: ROLLOVER_DEFAULTS_VERSION });
    expect((JSON.parse(fileBytes()!) as { rollover: Record<string, unknown> }).rollover).toMatchObject({ contextTokens: 180_000, ceilingFactor: 1.5, defaultsVersion: 2 });
    // A file a newer build wrote, under later defaults, is read as written.
    writeFile({ version: 1, rollover: { contextTokens: 180_000, ceilingFactor: 2, defaultsVersion: 3 } });
    expect(store().read().rollover.contextTokens).toBe(180_000);
  });
});

describe("the owner's switches in the store and the RPCs", () => {
  const values: Record<string, { value: number | boolean; read: (settings: OwnerCoordinationSettings) => unknown }> = {
    "line.supervised": { value: false, read: (settings) => settings.line.supervised },
    "cleanup.archive": { value: false, read: (settings) => settings.cleanup.archive },
    "rollover.contextTokens": { value: 300_000, read: (settings) => settings.rollover.contextTokens },
  };

  it("coordination.set saves each switch on its own and coordination.settings reads it back; nothing else changes", () => {
    expect(Object.keys(values)).toEqual([...COORDINATION_KEYS]);
    for (const [key, { value, read }] of Object.entries(values)) {
      rmSync(home, { recursive: true, force: true });
      const output = handleCoordinationSet({ key, value }, deps);
      expect(read(coordinationSetRpc.output.parse(output).settings), key).toBe(value);
      expect(read(handleCoordinationSettings(deps).settings), key).toBe(value);
      // Only the one switch: every other reads as its default.
      const others = Object.entries(values).filter(([other]) => other !== key);
      for (const [other, { read: readOther }] of others) expect(readOther(output.settings), `${key} → ${other}`).toBe(readOther(OWNER_DEFAULTS));
    }
  });

  it("line.supervised (ADR-045, The switch): on by default and in a file without it; true or false only, refused otherwise with its rule", () => {
    expect(handleCoordinationSettings(deps).settings.line).toEqual({ supervised: true });
    expect(coordinationSettingsOf({ version: 1 }).line).toEqual({ supervised: true });
    expect(coordinationSettingsOf({ version: 1, line: { supervised: "off" } }).line).toEqual({ supervised: true });
    expect(coordinationSettingsOf({ version: 1, line: { supervised: false } }).line).toEqual({ supervised: false });
    expect(lineSupervisedOf(home)).toBe(true);
    expect(handleCoordinationSet({ key: "line.supervised", value: false }, deps).settings.line).toEqual({ supervised: false });
    expect(lineSupervisedOf(home)).toBe(false);
    expect(handleCoordinationSet({ key: "line.supervised", value: true }, deps).settings.line).toEqual({ supervised: true });
    const before = fileBytes();
    for (const value of ["off", 0, null]) {
      expect(coordinationSetRpc.input.safeParse({ key: "line.supervised", value }).success, String(value)).toBe(false);
      expect(() => handleCoordinationSet({ key: "line.supervised", value }, deps)).toThrow("line.supervised must be true (on) or false (off); nothing was saved");
    }
    expect(fileBytes()).toBe(before);
  });

  it("cleanup.archive (ADR-049): on by default and in a file without it; a switch, refused otherwise with its rule; the days are the constant 3", () => {
    expect(handleCoordinationSettings(deps).settings.cleanup).toEqual({ archive: true });
    expect(handleCoordinationSettings(deps).defaults.cleanup).toEqual({ archive: true });
    // A file an older build wrote has no cleanup group: it reads at its default.
    expect(coordinationSettingsOf({ version: 1, line: { supervised: false } }).cleanup).toEqual({ archive: true, idleDays: 3 });
    // A switch of the wrong kind reads as its default; the stored days are never read.
    expect(coordinationSettingsOf({ version: 1, cleanup: { archive: "off", idleDays: 9 } }).cleanup).toEqual({ archive: true, idleDays: 3 });
    expect(coordinationSettingsOf({ version: 1, cleanup: { archive: false, idleDays: 31 } }).cleanup).toEqual({ archive: false, idleDays: 3 });
    expect(coordinationSettingsOf({ version: 1, cleanup: "on" }).cleanup).toEqual({ archive: true, idleDays: 3 });
    expect(coordinationRuleOf("cleanup.archive")).toBe("cleanup.archive must be true (on) or false (off)");
    expect(agentCleanupOf(home)).toEqual({ archive: true, idleDays: 3 });
    expect(handleCoordinationSet({ key: "cleanup.archive", value: false }, deps).settings.cleanup).toEqual({ archive: false });
    expect(agentCleanupOf(home)).toEqual({ archive: false, idleDays: 3 });
    const before = fileBytes();
    for (const value of ["off", 0, null]) {
      expect(coordinationSetRpc.input.safeParse({ key: "cleanup.archive", value }).success, String(value)).toBe(false);
      expect(() => handleCoordinationSet({ key: "cleanup.archive", value }, deps)).toThrow("cleanup.archive must be true (on) or false (off); nothing was saved");
    }
    expect(fileBytes()).toBe(before);
  });

  it("agentCleanupOf (ADR-049) reads null, never throwing, when the settings cannot be read, so the pass archives nothing", () => {
    mkdirSync(home);
    symlinkSync(join(root), join(home, COORDINATION_DIR_NAME));
    expect(agentCleanupOf(home)).toBeNull();
  });

  it("agentCleanupOf (ADR-049) reads the file's own state, with the constant days; the other readers still read an unusable file as the defaults", () => {
    const defaults = { archive: true, idleDays: 3 };
    expect(agentCleanupOf(home)).toEqual(defaults);
    const cases: Array<[unknown, { archive: boolean; idleDays: number } | null]> = [
      ["{ not json", null],
      ["[]", null],
      [{ version: 2, cleanup: { archive: true, idleDays: 3 } }, null],
      [{ cleanup: { archive: true, idleDays: 3 } }, null],
      [{ version: 1 }, defaults],
      [{ version: 1, line: { supervised: false } }, defaults],
      [{ version: 1, cleanup: { archive: false, idleDays: 9 } }, { archive: false, idleDays: 3 }],
      [{ version: 1, cleanup: { archive: true } }, defaults],
      [{ version: 1, cleanup: { idleDays: 5 } }, defaults],
      // A switch that is not true or false is off; a group that is no object is unreadable; the stored days are not read.
      [{ version: 1, cleanup: { archive: "false", idleDays: 3 } }, { archive: false, idleDays: 3 }],
      [{ version: 1, cleanup: { archive: 1, idleDays: 3 } }, { archive: false, idleDays: 3 }],
      [{ version: 1, cleanup: { archive: true, idleDays: 0 } }, defaults],
      [{ version: 1, cleanup: "on" }, null],
      [{ version: 1, cleanup: null }, null],
    ];
    for (const [body, expected] of cases) {
      writeFile(body);
      expect(agentCleanupOf(home), JSON.stringify(body)).toEqual(expected);
    }
    // Every other reader is as it was: a corrupt or newer file reads as the defaults.
    writeFile("{ not json");
    expect(store().read().cleanup).toEqual(defaults);
    writeFile({ version: 2, cleanup: { archive: false, idleDays: 9 } });
    expect(store().read().cleanup).toEqual(defaults);
  });
});

// Simplification plan §4.7 (ADR-053 decision 1): the Orchestrator's advice cadence and the governor are retired.
describe("the retired advice and governor keys, and the rollback guarantee (simplification plan §4.7)", () => {
  const ORCHESTRATOR_KEYS = ["advice.everyFinished", ...RETIRED_GOVERNOR_KEYS];

  it("reads compaction and handoff off whatever a file stores, ignores the retired guard's record, and carries it through a write", () => {
    const guard = { compact: { countsFrom: NOW.toISOString(), switchedOff: { at: NOW.toISOString(), met: 6, checked: 10 } }, handoff: { countsFrom: null, switchedOff: { at: NOW.toISOString(), met: 1, checked: 10 } } };
    writeFile({
      version: 1,
      compact: { enabled: true, managerTokensPerTurn: 500_000, workerTokensPerTurn: 6_000_000, contextShare: 0.4, maxPerAgent: 3 },
      handoff: { enabled: true, requestTokens: 120_000_000, maxPerRequest: 1 },
      guard,
    });
    expect(store().read()).toMatchObject({ compact: { enabled: false }, handoff: { enabled: false } });
    expect(store().read()).not.toHaveProperty("guard");
    store().set({ key: "line.supervised", value: false });
    const body = JSON.parse(fileBytes()!) as Record<string, unknown>;
    expect(body["compact"]).toEqual({ enabled: false });
    expect(body["handoff"]).toEqual({ enabled: false });
    expect(body["guard"]).toEqual(guard);
    // The owner's RPC answers the switches only, never a carried section.
    expect(handleCoordinationSettings(deps).settings).not.toHaveProperty("guard");
  });

  it("refuses advice.everyFinished and every governor.* key with E_COORDINATION_INVALID and why, writing nothing; a stored decision on one still parses", () => {
    expect(RETIRED_COORDINATION_KEYS).toEqual(expect.arrayContaining(ORCHESTRATOR_KEYS));
    expect(RETIRED_GOVERNOR_KEYS.length).toBeGreaterThan(0);
    for (const key of RETIRED_GOVERNOR_KEYS) expect(key).toMatch(/^governor\./);
    for (const key of ORCHESTRATOR_KEYS) {
      expect(coordinationRuleOf(key), key).toBeNull();
      expect(COORDINATION_KEYS as readonly string[], key).not.toContain(key);
      expect(liveCoordinationChangeSchema.safeParse({ key, value: 5 }).success, key).toBe(false);
      expect(coordinationChangeSchema.safeParse({ key, value: 5 }).success, key).toBe(true);
      expect(codeOf(() => handleCoordinationSet({ key, value: 5 }, deps)), key).toBe("E_COORDINATION_INVALID");
      expect(() => handleCoordinationSet({ key, value: 5 }, deps)).toThrow(
        `${key} no longer exists: the Orchestrator and its governor are retired, and the mission's Main coordinates; nothing was saved`,
      );
    }
    // With no file, none is created.
    expect(existsSync(file())).toBe(false);
    // With a file, its bytes stay as they are.
    handleCoordinationSet(size(200_000), deps);
    const before = fileBytes();
    for (const key of ORCHESTRATOR_KEYS) {
      for (const value of [0, 5, 30]) {
        expect(codeOf(() => handleCoordinationSet({ key, value }, deps)), `${key} ${value}`).toBe("E_COORDINATION_INVALID");
        expect(codeOf(() => store().set({ key, value })), `${key} ${value}`).toBe("E_COORDINATION_INVALID");
      }
    }
    expect(fileBytes()).toBe(before);
    expect(JSON.parse(before!)).toMatchObject({ version: 1, compact: { enabled: false }, handoff: { enabled: false } });
  });
});
