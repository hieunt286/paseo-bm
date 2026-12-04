import { z } from "zod";

/**
 * Settings → Coordination (autonomy design §G.7, ADR-021; ADR-053 decision 8):
 * the owner's switches over how the plugin coordinates a mission's agents —
 * the supervised line (`line.supervised`), archiving finished agents
 * (`cleanup.archive`) and the rollover size (`rollover.contextTokens`). Each
 * has its own member in `liveCoordinationChangeSchema`.
 *
 * Every other figure is a constant at the value it had as a setting's default
 * (`CONSTANT_COORDINATION_KEYS`, ADR-053 decision 8): a Main's compaction
 * (`main.*`), the review cap (`review.*`), the other rollover figures, the
 * maintenance ceiling, CI (off) and the days before archiving. The plugin's
 * own readers still read one `CoordinationSettings` (`DEFAULT_COORDINATION_SETTINGS`
 * with the owner's three switches in it); the owner's RPCs show only the
 * switches (`OwnerCoordinationSettings`).
 *
 * Kept in `<data folder>/coordination/settings.json`
 * (`server/coordination-store.ts`) and read and set by the owner's RPCs
 * `coordination.settings` and `coordination.set` (`server/coordination-rpc.ts`).
 * No agent tool writes them, and the owner's `set` is the one write.
 *
 * A rollback to 0.9.0 reads what the owner had (simplification plan §4 item 7):
 * a write carries every stored section it does not own through unchanged —
 * the constants' stored values among them, and the `advice`, `governor` and
 * `guard` sections only 0.9.0 reads — writes `compact.enabled` and
 * `handoff.enabled` false, and writes the rollover section in full at this
 * build's defaults (`coordinationBodyWith`).
 *
 * Also here, pure: a Main's crossing rule (`mainContextCrossingOf`).
 *
 * This module is `shared/`, so it stays free of Node and React Native imports.
 */

/** The file format this build reads and writes. */
export const COORDINATION_FILE_VERSION = 1;

/** A numeric setting's bounds and default. `whole`: a whole number, else any number in the bounds. */
export interface CoordinationBounds {
  readonly min: number;
  readonly max: number;
  readonly default: number;
  readonly whole: boolean;
}

// ── A Main's compaction (mission runtime design §3.2), constant ─────────────
/**
 * A Main's context (mission runtime design §3.2): compacted in place when its
 * real context — the turn's `contextUsed` — fills `MAIN_CONTEXT_SHARE` of its
 * window or reaches `MAIN_CONTEXT_TOKENS`, whichever comes first (delivery line
 * design §18.4); a new Main only when it stays at the hard figure after a
 * compaction (§3.5). Constants since ADR-053 decision 8 (`main.*`).
 */
export const MAIN_CONTEXT_SHARE = 0.6;
export const MAIN_CONTEXT_TOKENS = 150_000;
export const MAIN_HARD_SHARE = 0.85;

// ── The review cap (delivery line design §5.2, §5.3), constant ─────────────
/**
 * The re-reviews one batch may have while its blocking findings fall
 * (delivery line design §5.2), and the review calls one milestone batch is
 * paid for in the request's cap (§5.3: `reviewCapOf`). Constants since ADR-053
 * decision 8 (`review.*`): review of Medium and Large work is always on.
 */
export const REVIEW_MAX_REREVIEWS = 3;
export const REVIEW_CALLS_PER_BATCH = 3;

// ── Size rollover (delivery line design §2.6) ───────────────────────────────
// A request rolls over to a continuation at these figures; at
// `ROLLOVER_CEILING_FACTOR` × a figure the notice is `now`. Only the context
// figure is the owner's (ADR-053 decision 8); rollover is always on.

/** Beads closed in the request (constant, was `rollover.beads`). */
export const ROLLOVER_BEADS = 15;
/** The request's recorded Worker turns (constant, was `rollover.turns`). */
export const ROLLOVER_TURNS = 40;
/** The request's tokens read (constant, was `rollover.tokens`). */
export const ROLLOVER_TOKENS = 50_000_000;
/**
 * `rollover.contextTokens` (ADR-036, delivery line design §17.3): the Worker's
 * real context — at a recorded turn's end that turn's own `contextUsed`, never
 * a sum over turns; during a running turn the context Paseo shows for it
 * (ADR-053 decision 6). 120,000 since ADR-053 (180,000 before).
 */
export const ROLLOVER_CONTEXT_TOKENS: CoordinationBounds = { min: 100_000, max: 900_000, default: 120_000, whole: true };
/** Where the soft rollover becomes `now`: 1.5, so `now` comes at 180,000 of context (ADR-053 decision 6; constant, was `rollover.ceilingFactor`). */
export const ROLLOVER_CEILING_FACTOR = 1.5;
/**
 * `rollover.defaultsVersion`: the rollover defaults a file was written under,
 * always this build's when it writes; absent in a file an older build wrote,
 * which reads as 1. Not a setting: it only tells the owner's figures from the
 * plugin's.
 */
export const ROLLOVER_DEFAULTS_VERSION = 2;
/**
 * The defaults of `rollover.defaultsVersion` 1. The owner never changed the
 * coordination settings (simplification plan §2), so in a file written under
 * them a value equal to its old default was written by the plugin, not chosen:
 * it reads as this build's default. Any other stored value is kept.
 */
export const ROLLOVER_FIRST_DEFAULTS = { contextTokens: 180_000, ceilingFactor: 2 } as const;

// ── The maintenance ceiling (delivery line design §6.6), constant ──────────

/**
 * A Main's pending compaction whose figure reaches this × its threshold runs
 * at the next turn end without the quiet-queue check (`atMaintenanceCeiling`).
 * Constant since ADR-053 decision 8 (was `maintenance.ceilingFactor`).
 */
export const MAINTENANCE_CEILING_FACTOR = 2;

const MINUTE_MS = 60_000;

/**
 * The check window of each intervention kind (autonomy design §G.3), keyed as
 * `INTERVENTION_KINDS` of `interventions.ts`. `correct` waits for the next
 * report, at most an hour; `compact` for three turns, at most an hour from
 * its `/compact` (or from the entry, while that has not gone out). A pending
 * compaction waits for a safe point as long as its window
 * (`SAFE_POINT_WAIT_MS`).
 */
export const INTERVENTION_WINDOW_MS: Readonly<Record<"answer" | "unblock" | "correct" | "stop" | "compact" | "handoff" | "advice" | "govern", number>> = {
  answer: 10 * MINUTE_MS,
  unblock: 15 * MINUTE_MS,
  correct: 60 * MINUTE_MS,
  stop: 2 * MINUTE_MS,
  compact: 60 * MINUTE_MS,
  handoff: 60 * MINUTE_MS,
  advice: 7 * 24 * 60 * MINUTE_MS,
  // The governor's default window (`governor.windowMinutes`): it checks again then (missions design §9.3).
  govern: 30 * MINUTE_MS,
};

/**
 * Delivery line design §6.6: a pending compaction or handoff that has waited
 * this long — half its window, 30 minutes — runs at its target's next turn
 * end without the safe-point and quiet-queue checks. A `BM-ROLLOVER soft`
 * that has waited `rollover` (30 minutes) without the request rolling over
 * becomes `BM-ROLLOVER now` (§2.6, ADR-051 decision 2).
 */
export const MAINTENANCE_WAIT_MS: Readonly<Record<"compact" | "handoff" | "rollover", number>> = {
  compact: INTERVENTION_WINDOW_MS.compact / 2,
  handoff: INTERVENTION_WINDOW_MS.handoff / 2,
  rollover: 30 * MINUTE_MS,
};

// ── Archiving finished agents (ADR-049, delivery line design §20.1) ─────────

/**
 * The days a finished Worker or Reviewer must have been left alone — neither
 * its activity nor the owner's last message to it newer — before paseo-bm
 * archives it (`server/agent-cleanup.ts`). Constant since ADR-053 decision 8
 * (was `cleanup.idleDays`); `cleanup.archive` stays the owner's switch.
 */
export const CLEANUP_IDLE_DAYS = 3;

// ── CI (ADR-036, delivery line design §17.1), constant off ─────────────────

/**
 * `integration.ci`, off since ADR-053 decision 8: a pipeline is never
 * evidence nor shown, the report's `ci` is ignored, and verified is a check
 * paseo-bm detected. The `on` reading of ADR-035 decision 3 is still typed
 * for a stored mission state and for the modules that take the mode.
 */
export const INTEGRATION_CI_MODES = ["off", "on"] as const;
export type IntegrationCi = (typeof INTEGRATION_CI_MODES)[number];

/**
 * The providers the compaction spike passed (§G.5 Verified, bead `7gxw.8`):
 * Claude with a focus, Codex and OpenCode with a bare `/compact`. None needs
 * the fallback. A Main on one of these is compacted; any other provider never
 * compacts.
 */
export const COMPACTION_PROVIDERS = ["claude", "codex", "opencode"] as const;

function boundedSchema(bounds: CoordinationBounds) {
  const number = z.number().min(bounds.min).max(bounds.max);
  return bounds.whole ? number.int() : number;
}

/**
 * `compact` and `handoff` as this build reads and writes them: their switch
 * alone, always false (ADR-053 decision 6). Kept in the file so a rollback to
 * 0.9.0 reads them off rather than at its defaults, which were on.
 */
const RETIRED_MECHANISM = { enabled: false } as const;

/**
 * The settings in effect, as the plugin's own readers read them: the
 * constants of ADR-053 decision 8 and the owner's three switches
 * (`line.supervised`, `cleanup.archive`, `rollover.contextTokens`). Only
 * `coordinationSettingsOf` builds one.
 */
export interface CoordinationSettings {
  readonly compact: { readonly enabled: false };
  readonly handoff: { readonly enabled: false };
  readonly main: { readonly compact: true; readonly contextShare: number; readonly contextTokens: number; readonly hardShare: number };
  readonly review: { readonly maxRereviews: number; readonly callsPerBatch: number };
  readonly rollover: {
    readonly enabled: true;
    readonly beads: number;
    readonly turns: number;
    readonly tokens: number;
    readonly contextTokens: number;
    readonly ceilingFactor: number;
    readonly defaultsVersion: number;
  };
  readonly maintenance: { readonly ceilingFactor: number };
  readonly integration: { readonly ci: "off" };
  readonly line: { readonly supervised: boolean };
  readonly cleanup: { readonly archive: boolean; readonly idleDays: number };
}

/** What a missing file, or a missing or out-of-bounds switch, reads as: every constant, and each switch at its default. */
export const DEFAULT_COORDINATION_SETTINGS: CoordinationSettings = {
  compact: RETIRED_MECHANISM,
  handoff: RETIRED_MECHANISM,
  main: { compact: true, contextShare: MAIN_CONTEXT_SHARE, contextTokens: MAIN_CONTEXT_TOKENS, hardShare: MAIN_HARD_SHARE },
  review: { maxRereviews: REVIEW_MAX_REREVIEWS, callsPerBatch: REVIEW_CALLS_PER_BATCH },
  rollover: {
    enabled: true,
    beads: ROLLOVER_BEADS,
    turns: ROLLOVER_TURNS,
    tokens: ROLLOVER_TOKENS,
    contextTokens: ROLLOVER_CONTEXT_TOKENS.default,
    ceilingFactor: ROLLOVER_CEILING_FACTOR,
    defaultsVersion: ROLLOVER_DEFAULTS_VERSION,
  },
  maintenance: { ceilingFactor: MAINTENANCE_CEILING_FACTOR },
  integration: { ci: "off" },
  line: { supervised: true },
  cleanup: { archive: true, idleDays: CLEANUP_IDLE_DAYS },
};

/**
 * The owner's settings (ADR-053 decision 8), as `coordination.settings` and
 * `coordination.set` show them:
 *
 * - `line.supervised` (ADR-045, The switch; mission line plan §5.12): on by
 *   default. Off, for every mission: held entries start on `finished` alone,
 *   the sequential slot refuses nothing and reports are delivered normally.
 *   The gate is still recorded, and a local merge still needs its grant and a
 *   passed gate.
 * - `cleanup.archive` (ADR-049, delivery line design §20.1): on by default.
 *   On, at most once an hour, paseo-bm archives the Workers and Reviewers
 *   finished for good and left alone for `CLEANUP_IDLE_DAYS`; off, it
 *   archives nothing. Nothing is ever deleted.
 * - `rollover.contextTokens`: the rollover size, in `ROLLOVER_CONTEXT_TOKENS`.
 */
export const ownerCoordinationSettingsSchema = z.object({
  line: z.object({ supervised: z.boolean() }),
  cleanup: z.object({ archive: z.boolean() }),
  rollover: z.object({ contextTokens: boundedSchema(ROLLOVER_CONTEXT_TOKENS) }),
});
export type OwnerCoordinationSettings = z.infer<typeof ownerCoordinationSettingsSchema>;

/** The owner's switches of the settings in effect. Pure. */
export function ownerCoordinationOf(settings: CoordinationSettings): OwnerCoordinationSettings {
  return {
    line: { supervised: settings.line.supervised },
    cleanup: { archive: settings.cleanup.archive },
    rollover: { contextTokens: settings.rollover.contextTokens },
  };
}

/**
 * The keys that became constants (ADR-053 decision 8), each at the value its
 * default had. A stored file's values for them are not read; a write carries
 * them through unchanged, so a rollback to 0.9.0 reads what it had (plan §4
 * item 7); `coordination.set` refuses them, naming the constant, and a stored
 * prepared change on one still parses and applies nothing.
 */
export const CONSTANT_COORDINATION_VALUES = {
  "main.compact": true,
  "main.contextShare": MAIN_CONTEXT_SHARE,
  "main.contextTokens": MAIN_CONTEXT_TOKENS,
  "main.hardShare": MAIN_HARD_SHARE,
  "review.maxRereviews": REVIEW_MAX_REREVIEWS,
  "review.callsPerBatch": REVIEW_CALLS_PER_BATCH,
  "rollover.enabled": true,
  "rollover.beads": ROLLOVER_BEADS,
  "rollover.turns": ROLLOVER_TURNS,
  "rollover.tokens": ROLLOVER_TOKENS,
  "rollover.ceilingFactor": ROLLOVER_CEILING_FACTOR,
  "maintenance.ceilingFactor": MAINTENANCE_CEILING_FACTOR,
  "integration.ci": "off",
  "cleanup.idleDays": CLEANUP_IDLE_DAYS,
} as const satisfies Readonly<Record<string, number | boolean | IntegrationCi>>;
export type ConstantCoordinationKey = keyof typeof CONSTANT_COORDINATION_VALUES;
export const CONSTANT_COORDINATION_KEYS = Object.keys(CONSTANT_COORDINATION_VALUES) as readonly ConstantCoordinationKey[];

/** True when `key` names a setting that became a constant (ADR-053 decision 8). */
export function isConstantCoordinationKey(key: unknown): key is ConstantCoordinationKey {
  return typeof key === "string" && Object.prototype.hasOwnProperty.call(CONSTANT_COORDINATION_VALUES, key);
}

/**
 * The governor's settings this build no longer has (ADR-053 decision 1):
 * each figure's threshold, the age of a card that counted as stuck, the
 * budget share, the ladder's window and the command pools.
 */
export const RETIRED_GOVERNOR_KEYS = [
  "governor.writersPerFile",
  "governor.workersPerRepo",
  "governor.reAsks",
  "governor.dropped",
  "governor.processDocsPerCriterion",
  "governor.beadsPerRequest",
  "governor.tierRaised",
  "governor.reviewExhausted",
  "governor.openApprovals",
  "governor.mainTurnsSinceCriterion",
  "governor.finishedSinceCriterion",
  "governor.outsideCharter",
  "governor.cardAgeHours",
  "governor.uncommittedHours",
  "governor.unpushedHours",
  "governor.ciRedMinutes",
  "governor.behindCommits",
  "governor.budgetPercent",
  "governor.windowMinutes",
  "governor.windowTurns",
  "governor.quotaCodeNudge",
  "governor.quotaReplan",
  "governor.quotaArbitrate",
  "governor.quotaOther",
] as const;

/**
 * The settings retired before ADR-053 decision 8: the review budgets per tier
 * (delivery line design §5.6), the thresholds of Worker compaction and
 * handoff (ADR-053 decision 6), the Orchestrator's advice cadence and the
 * governor's settings (ADR-053 decision 1). A stored file's values for them
 * are ignored and carried through by a write; `coordination.set` refuses
 * them, and a stored prepared change on one still parses and applies nothing.
 */
export const RETIRED_COORDINATION_KEYS = [
  "review.smallBudget",
  "review.mediumBudget",
  "review.largeBudget",
  "compact.managerTokensPerTurn",
  "compact.workerTokensPerTurn",
  "compact.contextShare",
  "compact.maxPerAgent",
  "handoff.requestTokens",
  "handoff.maxPerRequest",
  "advice.everyFinished",
  ...RETIRED_GOVERNOR_KEYS,
] as const;
export type RetiredCoordinationKey = (typeof RETIRED_COORDINATION_KEYS)[number];

/** True when `key` names a setting this build no longer has. */
export function isRetiredCoordinationKey(key: unknown): key is RetiredCoordinationKey {
  return typeof key === "string" && (RETIRED_COORDINATION_KEYS as readonly string[]).includes(key);
}

/**
 * The retired switches (ADR-053 decision 6): they stay in the file, always
 * false. `coordination.set` takes them with false only, which changes nothing;
 * a stored prepared change that turns one on applies nothing.
 */
export const RETIRED_SWITCH_KEYS = ["compact.enabled", "handoff.enabled"] as const;
export type RetiredSwitchKey = (typeof RETIRED_SWITCH_KEYS)[number];

/** True when `key` is a retired switch (`RETIRED_SWITCH_KEYS`). */
export function isRetiredSwitchKey(key: unknown): key is RetiredSwitchKey {
  return typeof key === "string" && (RETIRED_SWITCH_KEYS as readonly string[]).includes(key);
}

/** The owner's settings, whose members differ between a live change and a stored one only for the retired switches. */
const settingChangeMembers = [
  z.object({ key: z.literal("line.supervised"), value: z.boolean() }),
  z.object({ key: z.literal("cleanup.archive"), value: z.boolean() }),
  z.object({ key: z.literal("rollover.contextTokens"), value: boundedSchema(ROLLOVER_CONTEXT_TOKENS) }),
] as const;

/**
 * One change of a setting the owner has: its key and its new value, in
 * bounds. This is what `coordination.set` applies. A retired switch takes
 * false only, which changes nothing.
 */
export const liveCoordinationChangeSchema = z.discriminatedUnion("key", [
  ...settingChangeMembers,
  // Typed as a switch, so a caller may still compare its value; only false parses.
  ...RETIRED_SWITCH_KEYS.map((key) => z.object({ key: z.literal(key), value: z.boolean().refine((value) => !value, { message: `${key} is retired and stays false` }) })),
]);
export type CoordinationChange = z.infer<typeof liveCoordinationChangeSchema>;
export type CoordinationKey = CoordinationChange["key"];

/**
 * A change as a decision's prepared change is stored (`shared/decisions.ts`)
 * and as the `coordination.set` RPC is called: a live change, a retired
 * switch with either value, one on a key that became a constant with the
 * value it could take, or one on a retired key with any number, so that a
 * decision stored before the key left still parses (delivery line design
 * §5.6, ADR-053 decisions 6 and 8). Only the live ones are ever applied:
 * `coordination.set` refuses the others, or a retired switch turned on, with
 * `E_COORDINATION_INVALID`, and such a prepared change applies nothing.
 */
export const coordinationChangeSchema = z.discriminatedUnion("key", [
  ...settingChangeMembers,
  ...RETIRED_SWITCH_KEYS.map((key) => z.object({ key: z.literal(key), value: z.boolean() })),
  ...CONSTANT_COORDINATION_KEYS.map((key) => z.object({ key: z.literal(key), value: z.union([z.boolean(), z.number(), z.enum(INTEGRATION_CI_MODES)]) })),
  ...RETIRED_COORDINATION_KEYS.map((key) => z.object({ key: z.literal(key), value: z.number() })),
]);

/** The owner's settings' keys (ADR-053 decision 8); the retired switches are none. The server relies on no order: Settings orders its own rows. */
export const COORDINATION_KEYS = ["line.supervised", "cleanup.archive", "rollover.contextTokens"] as const satisfies readonly CoordinationKey[];
export type OwnerCoordinationKey = (typeof COORDINATION_KEYS)[number];

/** The keys whose value is a number, with their bounds. */
export const COORDINATION_BOUNDS: Readonly<Record<"rollover.contextTokens", CoordinationBounds>> = {
  "rollover.contextTokens": ROLLOVER_CONTEXT_TOKENS,
};

function isOwnerCoordinationKey(key: unknown): key is OwnerCoordinationKey {
  return typeof key === "string" && (COORDINATION_KEYS as readonly string[]).includes(key);
}

/**
 * What a key's value must be, as one sentence without a full stop:
 * `rollover.contextTokens must be a whole number from 100000 to 900000`. Null
 * for a key that is not a setting — a constant or a retired key among them.
 * The refusals of `coordination.set` say it.
 */
export function coordinationRuleOf(key: unknown): string | null {
  // ADR-053 decision 6: rollover is the one way a Worker's session stays small.
  if (isRetiredSwitchKey(key)) return `${key} is retired and stays false (off): a Worker's session is kept small by rollover`;
  if (!isOwnerCoordinationKey(key)) return null;
  if (key !== "rollover.contextTokens") return `${key} must be true (on) or false (off)`;
  const bounds = COORDINATION_BOUNDS[key];
  const kind = bounds.whole ? "a whole number" : "a number";
  return `${key} must be ${kind} from ${bounds.min} to ${bounds.max}`;
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function valueOr<T>(schema: z.ZodType<T>, value: unknown, fallback: T): T {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

/** Each stored rollover figure as 0.9.0 bounded it, so a write keeps only what 0.9.0 can read. */
const STORED_ROLLOVER_FIELDS = {
  enabled: z.boolean(),
  beads: z.number().int().min(3).max(100),
  turns: z.number().int().min(10).max(500),
  tokens: z.number().int().min(10_000_000).max(1_000_000_000),
  contextTokens: boundedSchema(ROLLOVER_CONTEXT_TOKENS),
  ceilingFactor: z.number().min(1.5).max(5),
} as const;
type StoredRollover = { [K in keyof typeof STORED_ROLLOVER_FIELDS]: z.infer<(typeof STORED_ROLLOVER_FIELDS)[K]> } & { defaultsVersion: number };

/**
 * The rollover section a file holds, as a write keeps it (delivery line design
 * §2.6, simplification plan §4 item 7): each figure in its old bounds kept,
 * else at this build's value. In a file written under the first rollover
 * defaults (`defaultsVersion` absent or 1), a value equal to its old default
 * reads as this build's (ADR-053 decision 6), so 0.9.0 reads 120,000 and 1.5
 * after a rollback, not its own 180,000 and 2; every other value is the
 * owner's and is kept. `defaultsVersion` is always this build's. Pure.
 */
export function storedRolloverOf(stored: Readonly<Record<string, unknown>> | null): StoredRollover {
  const defaults = DEFAULT_COORDINATION_SETTINGS.rollover;
  const read = Object.fromEntries(
    (Object.keys(STORED_ROLLOVER_FIELDS) as Array<keyof typeof STORED_ROLLOVER_FIELDS>).map((name) => [name, valueOr(STORED_ROLLOVER_FIELDS[name] as z.ZodType<unknown>, stored?.[name], defaults[name])]),
  ) as Omit<StoredRollover, "defaultsVersion">;
  const version = stored?.["defaultsVersion"];
  const firstDefaults = !(typeof version === "number" && version >= ROLLOVER_DEFAULTS_VERSION);
  return {
    ...read,
    ...(firstDefaults && read.contextTokens === ROLLOVER_FIRST_DEFAULTS.contextTokens ? { contextTokens: defaults.contextTokens } : {}),
    ...(firstDefaults && read.ceilingFactor === ROLLOVER_FIRST_DEFAULTS.ceilingFactor ? { ceilingFactor: defaults.ceilingFactor } : {}),
    defaultsVersion: ROLLOVER_DEFAULTS_VERSION,
  };
}

/**
 * The settings in effect for a parsed file body (ADR-053 decision 8): every
 * constant, and the owner's three switches, each read on its own — one that
 * is missing or out of its bounds reads as its default and costs no other.
 * Every other stored value, of a constant or a retired key, is not read. The
 * `version` is the caller's to check. Pure.
 */
export function coordinationSettingsOf(body: unknown): CoordinationSettings {
  const root = objectOf(body);
  const defaults = DEFAULT_COORDINATION_SETTINGS;
  const line = objectOf(root?.["line"]);
  const cleanup = objectOf(root?.["cleanup"]);
  return {
    ...defaults,
    // Delivery line design §2.6: absent from a file an older build wrote, so at its default; ADR-053: the old default follows the new.
    rollover: { ...defaults.rollover, contextTokens: storedRolloverOf(objectOf(root?.["rollover"])).contextTokens },
    // ADR-045, The switch: absent from a file an older build wrote, so on.
    line: { supervised: valueOr(z.boolean(), line?.["supervised"], defaults.line.supervised) },
    // ADR-049: absent from a file an older build wrote, so on.
    cleanup: { archive: valueOr(z.boolean(), cleanup?.["archive"], defaults.cleanup.archive), idleDays: CLEANUP_IDLE_DAYS },
  };
}

/**
 * The file body a write of one owner's `change` stores over `body`, the file
 * as it is (simplification plan §4 item 7): every stored section carried
 * through unchanged — the constants' values and the `advice`, `governor` and
 * `guard` sections only 0.9.0 reads among them — but `compact` and `handoff`,
 * written `{ enabled: false }`, and `rollover`, written in full
 * (`storedRolloverOf`); then the change, in its own section, beside the
 * section's other stored keys. Without `version`: the store writes it. Pure.
 */
export function coordinationBodyWith(body: Readonly<Record<string, unknown>>, change: CoordinationChange): Record<string, unknown> {
  const { version: _version, ...kept } = body;
  void _version;
  const next: Record<string, unknown> = { ...kept, compact: RETIRED_MECHANISM, handoff: RETIRED_MECHANISM, rollover: storedRolloverOf(objectOf(body["rollover"])) };
  const section = (name: string, field: string, value: unknown): void => {
    next[name] = { ...(objectOf(next[name]) ?? {}), [field]: value };
  };
  switch (change.key) {
    case "compact.enabled":
    case "handoff.enabled":
      // ADR-053 decision 6: a retired switch takes false only, and it is written false already.
      break;
    case "line.supervised":
      section("line", "supervised", change.value);
      break;
    case "cleanup.archive":
      section("cleanup", "archive", change.value);
      break;
    case "rollover.contextTokens":
      section("rollover", "contextTokens", change.value);
      break;
  }
  return next;
}

// ── The crossing rule (change-008 C1, C2) ───────────────────────────────────

/** Which figure crossed (the `figure` of a `threshold.crossed` event). */
export const THRESHOLD_FIGURES = ["tokensPerTurn", "contextShare", "requestTokens", "contextTokens"] as const;
export type ThresholdFigure = (typeof THRESHOLD_FIGURES)[number];

export interface ThresholdCrossing {
  figure: ThresholdFigure;
  value: number;
  threshold: number;
}

/** A turn's context, as `turnTokensOf` reads it (mission runtime design §3.1): the tokens of its context and their share of the window. */
export interface MainTurnContext {
  context: { tokens: number } | null;
  contextShare: number | null;
}

/**
 * Whether a Main's turn crosses its context threshold (mission runtime design
 * §3.1, §3.2; delivery line design §18.4): its real context's share of the
 * window at `MAIN_CONTEXT_SHARE`, or its context tokens at `MAIN_CONTEXT_TOKENS`,
 * whichever holds first — so a big window cannot let a Main's context grow
 * past the token figure. The figure named is the one that crossed: the share
 * when both hold, the tokens when only they do. With no window reported, the
 * tokens alone decide. The per-turn token sum is never a Main's figure. Pure.
 */
export function mainContextCrossingOf(turn: MainTurnContext, settings: Pick<CoordinationSettings, "main">): ThresholdCrossing | null {
  const { contextShare, contextTokens } = settings.main;
  if (turn.contextShare !== null && Number.isFinite(turn.contextShare) && turn.contextShare >= contextShare) {
    return { figure: "contextShare", value: turn.contextShare, threshold: contextShare };
  }
  if (turn.context !== null && turn.context.tokens >= contextTokens) return { figure: "contextTokens", value: turn.context.tokens, threshold: contextTokens };
  return null;
}

/** Whether a Main on this provider is compacted in place (mission runtime design §3.3): a provider that compacts; `main.compact` is always on (ADR-053 decision 8). Pure. */
export function mainCompactionOnFor(provider: string | null): boolean {
  return provider !== null && (COMPACTION_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * Whether a Main's pending compaction's figure is at the maintenance ceiling
 * (delivery line design §6.6): at least `maintenance.ceilingFactor` × its
 * threshold. False with no crossing. Pure.
 */
export function atMaintenanceCeiling(crossing: ThresholdCrossing | null, settings: Pick<CoordinationSettings, "maintenance">): boolean {
  return crossing !== null && crossing.value >= settings.maintenance.ceilingFactor * crossing.threshold;
}
