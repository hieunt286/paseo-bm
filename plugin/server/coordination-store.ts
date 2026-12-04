/**
 * Settings → Coordination (autonomy design §G.7, ADR-021; ADR-053 decision 8):
 * the store `<data folder>/coordination/settings.json`, version 1. This build
 * reads the owner's three switches from it — `line.supervised`,
 * `cleanup.archive` and `rollover.contextTokens` — and every other figure is
 * a constant (`shared/coordination.ts`). The owner's two RPCs over it,
 * `coordination.settings` and `coordination.set`, are in `coordination-rpc.ts`
 * (code review 2026-09-30 §3.2).
 *
 * One write: the owner's `set`, one switch at a time. The write keeps the file
 * a rollback to 0.9.0 can read as the owner had it (simplification plan §4
 * item 7, `coordinationBodyWith`): every stored section is carried through
 * unchanged — the stored values of the keys that became constants, and the
 * `governor`, `advice` and `guard` sections 0.9.0 wrote, among them — but
 * `compact` and `handoff`, always written `{ enabled: false }`, and
 * `rollover`, written in full at this build's figures (120,000 and 1.5 where
 * the file held 0.9.0's own defaults).
 *
 * The file rules are every store's (`data-files.ts` `createJsonFileStore`,
 * code review 2026-09-30 §3.1): the folder is created `0700` only by a write,
 * never by a read; the file is `0600` and replaced atomically; a symlink
 * anywhere below the data folder is refused (`E_TRACE_STORE_UNWRITABLE`, which
 * `coordination.set` answers as `E_COORDINATION_WRITE_FAILED`). A missing or
 * corrupt file reads as the defaults; each switch is read on its own, so one
 * that is missing or out of its bounds reads as its default and costs no
 * other. `set` refuses a key that became a constant, naming its value, and
 * every retired key (`E_COORDINATION_INVALID`); a file whose `version` is
 * newer than this build reads as the defaults and is never written
 * (`E_COORDINATION_WRITE_FAILED`). A refused change writes nothing.
 *
 * **No lock, on purpose:** every operation is synchronous and the plugin
 * server is one thread, so a read-modify-write cannot interleave.
 */
import { DashboardError } from "../shared/contracts";
import {
  CONSTANT_COORDINATION_VALUES,
  COORDINATION_FILE_VERSION,
  DEFAULT_COORDINATION_SETTINGS,
  coordinationBodyWith,
  coordinationRuleOf,
  coordinationSettingsOf,
  isConstantCoordinationKey,
  isRetiredCoordinationKey,
  liveCoordinationChangeSchema,
  type CoordinationSettings,
} from "../shared/coordination";
import { createJsonFileStore } from "./data-files";

/** The folder inside the data folder; cleanup deletes it whole. */
export const COORDINATION_DIR_NAME = "coordination";
export const COORDINATION_SETTINGS_FILE = "settings.json";

export interface CoordinationStore {
  /** `<data folder>/coordination/settings.json`. */
  readonly path: string;
  /** Every setting, each missing or out-of-bounds one at its default. Throws only on a symlink. */
  read(): CoordinationSettings;
  /**
   * Applies one change and returns every setting. Throws, writing nothing, on
   * an unknown or retired key or a value out of its bounds (`E_COORDINATION_INVALID`) and
   * on a file written by a newer paseo-bm (`E_COORDINATION_WRITE_FAILED`).
   */
  set(change: unknown): CoordinationSettings;
}

/** The refusal of a change that is not one known setting with a value in its bounds. */
export function invalidCoordinationChange(change: unknown): DashboardError {
  const key = (change as { key?: unknown } | null | undefined)?.key;
  // ADR-053 decision 8: the owner's switches are the supervised line, archiving finished agents and the rollover size.
  if (isConstantCoordinationKey(key)) {
    return new DashboardError(
      "E_COORDINATION_INVALID",
      `${key} is no longer a setting: it is fixed at ${JSON.stringify(CONSTANT_COORDINATION_VALUES[key])}, and only line.supervised, cleanup.archive and rollover.contextTokens are set; nothing was saved`,
    );
  }
  if (isRetiredCoordinationKey(key)) {
    const instead = key.startsWith("review.")
      ? "the review cap is fixed, and review of Medium and Large work is always on"
      : key.startsWith("compact.") || key.startsWith("handoff.")
        ? "a Worker's session is kept small by rollover"
        : "the Orchestrator and its governor are retired, and the mission's Main coordinates";
    return new DashboardError("E_COORDINATION_INVALID", `${key} no longer exists: ${instead}; nothing was saved`);
  }
  const rule = coordinationRuleOf(key);
  if (rule !== null) return new DashboardError("E_COORDINATION_INVALID", `${rule}; nothing was saved`);
  return new DashboardError("E_COORDINATION_INVALID", `${JSON.stringify(key ?? null)} is not a coordination setting; nothing was saved`);
}

/** The store rooted at the data folder `home`. Creating it touches nothing on disk. */
export function createCoordinationStore(home: string): CoordinationStore {
  const location = {
    home,
    dir: COORDINATION_DIR_NAME,
    file: COORDINATION_SETTINGS_FILE,
    version: COORDINATION_FILE_VERSION,
    // A failed write keeps the code it has always had; `coordination.set` answers its own (rpc-kit `coded`).
    codes: { unwritable: "E_TRACE_STORE_UNWRITABLE", tooNew: "E_COORDINATION_WRITE_FAILED" },
  } as const;
  const file = createJsonFileStore<CoordinationSettings>({ ...location, parse: coordinationSettingsOf, empty: () => DEFAULT_COORDINATION_SETTINGS });
  // The same file as stored, for the write: what it does not change is carried through (plan §4 item 7).
  const stored = createJsonFileStore<Record<string, unknown>>({ ...location, parse: (body) => body, empty: () => ({}) });

  return {
    path: file.path,

    read() {
      return file.read();
    },

    set(change) {
      const valid = liveCoordinationChangeSchema.safeParse(change);
      if (!valid.success) throw invalidCoordinationChange(change);
      let settings: CoordinationSettings = DEFAULT_COORDINATION_SETTINGS;
      stored.update((body) => {
        const next = coordinationBodyWith(body, valid.data);
        settings = coordinationSettingsOf(next);
        return next;
      });
      return settings;
    },
  };
}

/** The owner's `line.supervised` (ADR-045, The switch): its default, on, when the settings cannot be read. Never throws. */
export function lineSupervisedOf(home: string): boolean {
  try {
    return createCoordinationStore(home).read().line.supervised;
  } catch {
    return DEFAULT_COORDINATION_SETTINGS.line.supervised;
  }
}

/**
 * The owner's `cleanup.archive` (ADR-049, delivery line design §20.1) with the
 * constant `cleanup.idleDays` (ADR-053 decision 8), read from the file's own
 * state so that archiving never runs against the owner's switch — unlike
 * `read()`, which reads a file it cannot use as the defaults (and stays so
 * for every other reader):
 *
 * - no file → the defaults;
 * - a usable file → its `archive`, on when absent (a file an older build
 *   wrote has no `cleanup`); a stored `archive` that is not true or false →
 *   off; a stored `idleDays` is not read;
 * - a file that is not usable, was written by a newer paseo-bm or lies behind
 *   a symlink, or a `cleanup` that is not an object → null.
 *
 * Null archives nothing. Never throws.
 */
export function agentCleanupOf(home: string): CoordinationSettings["cleanup"] | null {
  try {
    const found = createJsonFileStore<Record<string, unknown>>({
      home,
      dir: COORDINATION_DIR_NAME,
      file: COORDINATION_SETTINGS_FILE,
      version: COORDINATION_FILE_VERSION,
      parse: (body) => body,
      empty: () => ({}),
      codes: { unwritable: "E_TRACE_STORE_UNWRITABLE" },
    }).inspect();
    const defaults = DEFAULT_COORDINATION_SETTINGS.cleanup;
    if (found.state === "missing") return defaults;
    if (found.state !== "ok") return null;
    const stored = found.value["cleanup"];
    if (stored === undefined) return defaults;
    if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return null;
    const { archive } = stored as Record<string, unknown>;
    return { archive: archive === undefined ? defaults.archive : archive === true, idleDays: defaults.idleDays };
  } catch {
    return null;
  }
}
