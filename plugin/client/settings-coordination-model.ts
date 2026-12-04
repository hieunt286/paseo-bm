/**
 * Settings → Coordination (autonomy design §G.7; ADR-053 decision 8): the
 * owner's three settings, each a card drawn as the approved mockup draws a
 * mechanism's, in the order the screen showed them before the others left:
 *
 * - **Rollover** (`rollover.contextTokens`; delivery line design §2.6;
 *   ADR-053 decision 6): no switch — rollover is always on — and one number
 *   field, the context a Worker's request rolls over at, read in its own units
 *   ("120 K") inside its bounds, kept a draft until Save.
 * - **Supervised line** (`line.supervised`; ADR-045, The switch): a switch,
 *   saved at once both ways.
 * - **Archive finished agents** (`cleanup.archive`; ADR-049, delivery line
 *   design §20.1): a switch, saved at once both ways; the days an agent is
 *   left alone first are a constant (`CLEANUP_IDLE_DAYS`).
 *
 * Every other coordination figure is a constant of the server (a Main's
 * compaction, the other rollover figures, the maintenance ceiling, CI, the
 * review settings): no card shows it. Review of Medium and Large work is
 * always on, not a setting.
 *
 * Pure: no React, no React Native, no `server/` import.
 */
import {
  CLEANUP_IDLE_DAYS,
  COORDINATION_BOUNDS,
  type CoordinationChange,
  type OwnerCoordinationSettings,
} from "../shared/coordination";
import type { Tone } from "./tone";

/** The cards, in the order the section shows them: rollover, the supervised line, archiving finished agents. */
export type CoordinationCard = "rollover" | "line" | "cleanup";
export const COORDINATION_CARDS: readonly CoordinationCard[] = ["rollover", "line", "cleanup"];

/** The one number a card edits: the rollover size. */
export type CoordinationNumberKey = keyof typeof COORDINATION_BOUNDS;

/** The rollover card's field. */
export const ROLLOVER_KEYS: readonly CoordinationNumberKey[] = ["rollover.contextTokens"];

/** The edited values not saved yet. */
export type ThresholdDraft = Partial<Record<CoordinationNumberKey, number>>;

/** The text of the fields being typed in, by setting; a field not in it shows its value. */
export type CoordinationInputs = Partial<Record<CoordinationNumberKey, string>>;

const FIELD_WORDS: Readonly<Record<CoordinationNumberKey, { label: string; spoken: string }>> = {
  "rollover.contextTokens": { label: "A Worker's context reaches", spoken: "Rollover context" },
};

/** Up to two decimals, without trailing zeros. */
function trimmed(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/** A token count in a few characters: 390k, 5.7M, 150M. */
export function tokenCountText(tokens: number): string {
  if (tokens >= 1_000_000) return `${trimmed(tokens / 1_000_000)}M`;
  if (tokens >= 1_000) return `${trimmed(tokens / 1_000)}k`;
  return String(tokens);
}

/** A field's value in words: "context 120k". */
export function thresholdValueText(_key: CoordinationNumberKey, value: number): string {
  return `context ${tokenCountText(value)}`;
}

/** A setting as its field shows it (the approved mockup): "120 K", "1 M". */
export function coordinationInputText(_key: CoordinationNumberKey, value: number): string {
  if (value >= 1_000_000) return `${trimmed(value / 1_000_000)} M`;
  if (value >= 1_000) return `${trimmed(value / 1_000)} K`;
  return String(value);
}

/**
 * A field's text as a value: a token count with an optional K or M ("150 K",
 * "1.2M", "150000"). Outside its bounds, or not a number, it says why, in the
 * field's own units.
 */
export function parseCoordinationInput(key: CoordinationNumberKey, text: string): { value: number; error: null } | { value: null; error: string } {
  const bounds = COORDINATION_BOUNDS[key];
  const range = `${coordinationInputText(key, bounds.min)} to ${coordinationInputText(key, bounds.max)}`;
  const refuse = { value: null, error: `${FIELD_WORDS[key].label}: a number from ${range}.` } as const;
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(text.trim());
  if (match === null) return refuse;
  const unit = match[2]?.toLowerCase();
  const value = Math.round(Number(match[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1));
  if (!(value >= bounds.min && value <= bounds.max)) return refuse;
  return { value, error: null };
}

/** The refusals of the fields being typed in, in the given order. */
export function inputErrorsOf(keys: readonly CoordinationNumberKey[], inputs: CoordinationInputs): string[] {
  return keys.flatMap((key) => {
    const text = inputs[key];
    if (text === undefined) return [];
    const parsed = parseCoordinationInput(key, text);
    return parsed.error === null ? [] : [parsed.error];
  });
}

/** 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8 per power of ten: a token figure's steps, about ten per decade. */
const TOKEN_LADDER = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8] as const;

function tokenStep(value: number, step: -1 | 1): number {
  const exponent = Math.floor(Math.log10(Math.max(value, 1)));
  const rungs = [exponent - 1, exponent, exponent + 1].flatMap((power) => TOKEN_LADDER.map((mantissa) => Math.round(mantissa * 10 ** power)));
  const next = step === 1 ? rungs.filter((rung) => rung > value).sort((a, b) => a - b)[0] : rungs.filter((rung) => rung < value).sort((a, b) => b - a)[0];
  return next ?? value;
}

/** The rollover size one step down or up along `TOKEN_LADDER` (120k → 150k or 100k), kept within its bounds. */
export function stepThreshold(key: CoordinationNumberKey, value: number, step: -1 | 1): number {
  const bounds = COORDINATION_BOUNDS[key];
  return Math.min(bounds.max, Math.max(bounds.min, tokenStep(value, step)));
}

/** Where each field's value is stored. */
const STORED: Readonly<Record<CoordinationNumberKey, (settings: OwnerCoordinationSettings) => number>> = {
  "rollover.contextTokens": (settings) => settings.rollover.contextTokens,
};

/** The stored value of a field. */
function storedValue(settings: OwnerCoordinationSettings, key: CoordinationNumberKey): number {
  return STORED[key](settings);
}

/** The value a card shows: the draft's, else the stored one. */
export function thresholdValueOf(settings: OwnerCoordinationSettings, draft: ThresholdDraft, key: CoordinationNumberKey): number {
  return draft[key] ?? storedValue(settings, key);
}

/** The draft's changes, in the card's order: what Save sends, one `coordination.set` each. */
export function changedThresholds(settings: OwnerCoordinationSettings, draft: ThresholdDraft): CoordinationChange[] {
  return ROLLOVER_KEYS.flatMap((key) => {
    const value = draft[key];
    return value === undefined || value === storedValue(settings, key) ? [] : [{ key, value }];
  });
}

/** The draft that shows the defaults (saved only by Save). */
export function defaultsDraft(defaults: OwnerCoordinationSettings): ThresholdDraft {
  return Object.fromEntries(ROLLOVER_KEYS.map((key) => [key, storedValue(defaults, key)]));
}

/** A button of a card: whether it can be pressed, its label, what a screen reader says. */
export interface StepButton {
  enabled: boolean;
  label: string;
  accessibilityLabel: string;
}

export interface ThresholdRowView {
  key: CoordinationNumberKey;
  label: string;
  valueText: string;
  /** The value as its field shows it: "120 K". */
  inputText: string;
  /** What a screen reader says for the field. */
  accessibilityLabel: string;
  decrease: StepButton;
  increase: StepButton;
}

export interface MechanismCardView {
  mechanism: CoordinationCard;
  title: string;
  meaning: string;
  /** How the setting is applied; null when there is nothing to add. */
  note: string | null;
  /** On or Off; null for a card with no switch (rollover's). */
  status: { text: string; tone: Tone } | null;
  /** Turn off or Turn on, at once; null for a card with no switch. */
  toggle: (StepButton & { turnsOn: boolean }) | null;
  rows: ThresholdRowView[];
  /** Enabled while a field differs from the stored value. */
  save: StepButton;
  /** Offered while a shown field is not at its default. */
  reset: StepButton | null;
}

/** One field's row of a card: the value shown (the draft's, else the stored one), its field's text and its − and + steps. */
function thresholdRowOf(key: CoordinationNumberKey, settings: OwnerCoordinationSettings, draft: ThresholdDraft, saving: boolean): ThresholdRowView {
  const value = thresholdValueOf(settings, draft, key);
  const lower = stepThreshold(key, value, -1);
  const higher = stepThreshold(key, value, 1);
  const spoken = FIELD_WORDS[key].spoken;
  return {
    key,
    label: FIELD_WORDS[key].label,
    valueText: thresholdValueText(key, value),
    inputText: coordinationInputText(key, value),
    accessibilityLabel: `${spoken}: ${thresholdValueText(key, value)}`,
    decrease: { enabled: !saving && lower !== value, label: "−", accessibilityLabel: `${spoken}: lower to ${thresholdValueText(key, lower)}` },
    increase: { enabled: !saving && higher !== value, label: "+", accessibilityLabel: `${spoken}: raise to ${thresholdValueText(key, higher)}` },
  };
}

// ── The rollover card (delivery line design §2.6; ADR-053 decision 6) ──────

/** The rollover card's words. */
export const ROLLOVER_CARD_WORDS = {
  title: "Rollover",
  meaning: "Finish a request whose Worker's context reaches this size, or that grew past paseo-bm's fixed figures, and go on in a fresh request with what remains.",
  note: "A running Worker's context is read each minute, and the notice is steered into its turn.",
} as const;

/** The rollover card: the rollover size as a field, a draft until Save; no switch. */
export function rolloverCardView(input: { settings: OwnerCoordinationSettings; defaults: OwnerCoordinationSettings; draft: ThresholdDraft; saving: boolean }): MechanismCardView {
  const { settings, defaults, draft, saving } = input;
  const changed = changedThresholds(settings, draft).length > 0;
  const atDefaults = ROLLOVER_KEYS.every((key) => thresholdValueOf(settings, draft, key) === storedValue(defaults, key));
  return {
    mechanism: "rollover",
    title: ROLLOVER_CARD_WORDS.title,
    meaning: ROLLOVER_CARD_WORDS.meaning,
    note: ROLLOVER_CARD_WORDS.note,
    status: null,
    toggle: null,
    rows: ROLLOVER_KEYS.map((key) => thresholdRowOf(key, settings, draft, saving)),
    save: { enabled: !saving && changed, label: saving ? "Saving…" : "Save", accessibilityLabel: "Save the rollover size" },
    reset: atDefaults ? null : { enabled: !saving, label: "Use the defaults", accessibilityLabel: "Set the rollover size back to its default" },
  };
}

// ── The switch cards ────────────────────────────────────────────────────────

/** A card that is only a switch, drawn with a mechanism card's controls: saved at once both ways (it lets nothing act without the owner), On or Off, no figures. */
function switchCardView(card: { mechanism: "line" | "cleanup"; title: string; meaning: string; spoken: string; setting: string }, on: boolean, saving: boolean): MechanismCardView {
  return {
    mechanism: card.mechanism,
    title: card.title,
    meaning: card.meaning,
    note: null,
    status: on ? { text: "On", tone: "success" } : { text: "Off", tone: "muted" },
    toggle: { turnsOn: !on, enabled: !saving, label: on ? "Turn off" : "Turn on", accessibilityLabel: `Turn ${card.spoken} ${on ? "off" : "on"} now` },
    rows: [],
    save: { enabled: false, label: "Save", accessibilityLabel: `Save the ${card.setting} setting` },
    reset: null,
  };
}

/** The supervised line card's words (ADR-045, The switch). */
export const LINE_CARD_WORDS = {
  title: "Supervised line",
  meaning: "One request at a time per mission, and held work starts on a passed finish gate. Off: on finished alone.",
} as const;

/** The supervised line's card (`line.supervised`). */
export const lineCardView = (settings: OwnerCoordinationSettings, saving: boolean): MechanismCardView =>
  switchCardView({ mechanism: "line", ...LINE_CARD_WORDS, spoken: "the supervised line", setting: "supervised line" }, settings.line.supervised, saving);

/** What the line card's switch saves: `line.supervised` the other way. */
export function lineToggleChange(settings: OwnerCoordinationSettings): CoordinationChange {
  return { key: "line.supervised", value: !settings.line.supervised };
}

/** The archive card's words (ADR-049, delivery line design §20.1): the days an agent is left alone first are a constant. */
export const CLEANUP_CARD_WORDS = {
  title: "Archive finished agents",
  meaning: `Archive Workers and Reviewers whose work is done and that nobody touched for ${CLEANUP_IDLE_DAYS} days. A message brings one back.`,
} as const;

/** The archive card (`cleanup.archive`): a switch, saved at once both ways — it only archives, and an archived agent comes back. */
export const cleanupCardView = (settings: OwnerCoordinationSettings, saving: boolean): MechanismCardView =>
  switchCardView({ mechanism: "cleanup", ...CLEANUP_CARD_WORDS, spoken: "archiving finished agents", setting: "archive" }, settings.cleanup.archive, saving);

/** What the archive card's switch saves: `cleanup.archive` the other way. */
export function cleanupToggleChange(settings: OwnerCoordinationSettings): CoordinationChange {
  return { key: "cleanup.archive", value: !settings.cleanup.archive };
}

// ---------------------------------------------------------------------------
// The Coordination group as a whole (change-014 outcome 5): open on the
// screen, under one line of what it is, ending with one reset.
// ---------------------------------------------------------------------------

/** What the Coordination group is, in one line under its title. */
export const COORDINATION_MEANING = "How a mission's line runs, when finished agents are archived, and when a request rolls over to a fresh Worker, for every project.";

/**
 * "Reset coordination to defaults": fills the rollover size with its default,
 * as the card's own "Use the defaults" does; nothing is saved until the
 * card's Save. The switches are left as they are.
 */
export function coordinationResetView(saving: boolean): StepButton {
  return {
    enabled: !saving,
    label: "Reset coordination to defaults",
    accessibilityLabel: "Fill the rollover size with its default; the card saves it with its own Save",
  };
}
