import { describe, expect, it, vi } from "vitest";
import {
  COORDINATION_CARDS,
  COORDINATION_MEANING,
  CLEANUP_CARD_WORDS,
  LINE_CARD_WORDS,
  ROLLOVER_CARD_WORDS,
  ROLLOVER_KEYS,
  changedThresholds,
  cleanupCardView,
  cleanupToggleChange,
  lineCardView,
  lineToggleChange,
  coordinationInputText,
  inputErrorsOf,
  parseCoordinationInput,
  coordinationResetView,
  defaultsDraft,
  rolloverCardView,
  stepThreshold,
  thresholdValueText,
  tokenCountText,
} from "../plugin/client/settings-coordination-model";
import { SETTINGS_GROUPS } from "../plugin/client/settings-model";
import { COORDINATION_KEYS, DEFAULT_COORDINATION_SETTINGS, ownerCoordinationOf, type OwnerCoordinationSettings } from "../plugin/shared/coordination";
import { allNodes, pressables, renderTree, texts } from "./helpers/element-tree";

/**
 * Settings → Coordination's cards (autonomy design §G.7; ADR-053 decision 8):
 * the owner's three settings — the rollover size, the supervised line and
 * archiving finished agents — the pure model, and the hook-free card expanded
 * with the element-tree helper (`react-native` and the SDK being named
 * stand-ins). Every other coordination figure is a constant of the server.
 */

// The root tsconfig has no `jsx`, so the .tsx module loads through a non-literal specifier.
const cardPath = "../plugin/client/settings-coordination.tsx";
type Component = (props: Record<string, unknown>) => unknown;
const { MechanismCard } = (await import(cardPath)) as { MechanismCard: Component };

const styles = new Proxy({}, { get: (_target, key) => ({ name: String(key) }) });
const theme = { colors: new Proxy({}, { get: (_target, key) => `#${String(key)}` }) };
const noop = () => undefined;

const D: OwnerCoordinationSettings = ownerCoordinationOf(DEFAULT_COORDINATION_SETTINGS);
const rollover = (over: Partial<Parameters<typeof rolloverCardView>[0]> = {}) => rolloverCardView({ settings: D, defaults: D, draft: {}, saving: false, ...over });

describe("Coordination shows exactly the owner's three settings (ADR-053 decision 8)", () => {
  it("draws three cards — rollover, the supervised line, archiving finished agents — and each saves one of the three owner keys", () => {
    expect(COORDINATION_CARDS).toEqual(["rollover", "line", "cleanup"]);
    const saved = [
      ...changedThresholds(D, { "rollover.contextTokens": 150_000 }).map((change) => change.key),
      lineToggleChange(D).key,
      cleanupToggleChange(D).key,
    ];
    expect([...saved].sort()).toEqual([...COORDINATION_KEYS].sort());
    expect(ROLLOVER_KEYS).toEqual(["rollover.contextTokens"]);
  });

  it("no card shows a constant: no compaction, handoff, CI or review card, and rollover's only field is its context size", () => {
    const cards = [rollover(), lineCardView(D, false), cleanupCardView(D, false)];
    expect(cards.map((card) => card.title)).toEqual(["Rollover", "Supervised line", "Archive finished agents"]);
    expect(cards.flatMap((card) => card.rows.map((row) => row.key))).toEqual(["rollover.contextTokens"]);
    // Coordination is open on the screen (change-014): not one of More's folded groups.
    expect(SETTINGS_GROUPS.map((group) => group.key)).not.toContain("coordination");
    expect(COORDINATION_MEANING.split("\n")).toHaveLength(1);
    expect(COORDINATION_MEANING).not.toMatch(/compact|handoff|review|CI\b/i);
  });
});

describe("the rollover size's words and steps", () => {
  it("writes token counts in a few characters and the size in words", () => {
    expect([390_000, 5_700_000, 150_000_000, 1_250_000, 50_000, 999].map(tokenCountText)).toEqual(["390k", "5.7M", "150M", "1.25M", "50k", "999"]);
    expect(thresholdValueText("rollover.contextTokens", 120_000)).toBe("context 120k");
  });

  it("steps along 1-1.2-1.5-2-2.5-3-4-5-6-8 per decade, within 100 K to 900 K", () => {
    expect([stepThreshold("rollover.contextTokens", 120_000, 1), stepThreshold("rollover.contextTokens", 120_000, -1)]).toEqual([150_000, 100_000]);
    expect(stepThreshold("rollover.contextTokens", 250_000, 1)).toBe(300_000);
    // The bounds hold.
    expect(stepThreshold("rollover.contextTokens", 100_000, -1)).toBe(100_000);
    expect(stepThreshold("rollover.contextTokens", 900_000, 1)).toBe(900_000);
  });

  it("shows the field with K or M, reads typed text in the same units, and refuses what is not a number or is out of bounds, in the field's own words", () => {
    expect(coordinationInputText("rollover.contextTokens", 120_000)).toBe("120 K");
    expect(parseCoordinationInput("rollover.contextTokens", "300 K")).toEqual({ value: 300_000, error: null });
    expect(parseCoordinationInput("rollover.contextTokens", " 0.4 M ")).toEqual({ value: 400_000, error: null });
    expect(parseCoordinationInput("rollover.contextTokens", "390000")).toEqual({ value: 390_000, error: null });
    const refusal = "A Worker's context reaches: a number from 100 K to 900 K.";
    for (const text of ["1M", "90k", "lots", ""]) expect(parseCoordinationInput("rollover.contextTokens", text), text).toEqual({ value: null, error: refusal });
    expect(inputErrorsOf(["rollover.contextTokens"], { "rollover.contextTokens": "x" })).toEqual([refusal]);
    expect(inputErrorsOf(["rollover.contextTokens"], { "rollover.contextTokens": "200k" })).toEqual([]);
  });
});

describe("the rollover card (delivery line design §2.6; ADR-053 decision 6)", () => {
  it("at the default: no switch — rollover is always on —, its one field at 120 K with − and +, nothing to save, no defaults to restore", () => {
    const card = rollover();
    expect(card).toMatchObject({ mechanism: "rollover", title: "Rollover", meaning: ROLLOVER_CARD_WORDS.meaning, status: null, toggle: null, reset: null });
    expect(card.save).toEqual({ enabled: false, label: "Save", accessibilityLabel: "Save the rollover size" });
    expect(card.rows.map((row) => [row.key, row.label, row.inputText, row.valueText])).toEqual([["rollover.contextTokens", "A Worker's context reaches", "120 K", "context 120k"]]);
    expect(card.rows[0]!.accessibilityLabel).toBe("Rollover context: context 120k");
    expect(card.rows[0]!.decrease).toEqual({ enabled: true, label: "−", accessibilityLabel: "Rollover context: lower to context 100k" });
    expect(card.rows[0]!.increase).toEqual({ enabled: true, label: "+", accessibilityLabel: "Rollover context: raise to context 150k" });
    // The context is read during a running turn too, and the notice steered into it.
    expect(card.note).toContain("steered into its turn");
  });

  it("offers Save for a changed size and the default away from it; Save sends one change", () => {
    const draft = { "rollover.contextTokens": 200_000 };
    const card = rollover({ draft });
    expect(card.rows[0]).toMatchObject({ valueText: "context 200k", inputText: "200 K" });
    expect(card.save).toMatchObject({ enabled: true, label: "Save" });
    expect(card.reset).toEqual({ enabled: true, label: "Use the defaults", accessibilityLabel: "Set the rollover size back to its default" });
    expect(changedThresholds(D, draft)).toEqual([{ key: "rollover.contextTokens", value: 200_000 }]);
    // A draft back at the stored value changes nothing.
    expect(changedThresholds(D, { "rollover.contextTokens": 120_000 })).toEqual([]);
    // Stored away from the default: "Use the defaults" puts it in the draft, which Save sends.
    const stored: OwnerCoordinationSettings = { ...D, rollover: { contextTokens: 300_000 } };
    expect(rollover({ settings: stored })).toMatchObject({ save: { enabled: false }, reset: { enabled: true } });
    expect(defaultsDraft(D)).toEqual({ "rollover.contextTokens": 120_000 });
    expect(changedThresholds(stored, defaultsDraft(D))).toEqual([{ key: "rollover.contextTokens", value: 120_000 }]);
  });

  it("disables everything while saving", () => {
    const card = rollover({ draft: { "rollover.contextTokens": 200_000 }, saving: true });
    expect(card.save).toMatchObject({ enabled: false, label: "Saving…" });
    expect([card.reset?.enabled, ...card.rows.flatMap((row) => [row.decrease.enabled, row.increase.enabled])].every((enabled) => enabled === false)).toBe(true);
  });
});

describe("Reset coordination to defaults (change-014 outcome 5)", () => {
  it("fills the rollover size with its default and saves nothing itself; the switches are left as they are", () => {
    const drafts = defaultsDraft(D);
    expect(Object.keys(drafts)).toEqual([...ROLLOVER_KEYS]);
    // Against stored defaults the draft changes nothing; the card's Save sends only what differs.
    expect(changedThresholds(D, drafts)).toEqual([]);
    expect(coordinationResetView(false)).toEqual({
      enabled: true,
      label: "Reset coordination to defaults",
      accessibilityLabel: "Fill the rollover size with its default; the card saves it with its own Save",
    });
    expect(coordinationResetView(true).enabled).toBe(false);
  });
});

describe("the supervised line's card (ADR-045, The switch)", () => {
  const off: OwnerCoordinationSettings = { ...D, line: { supervised: false } };

  it("is on by default: On, Turn off at once; off: Off, Turn on at once; no figures, no Save, no reset", () => {
    expect(lineCardView(D, false)).toEqual({
      mechanism: "line",
      title: "Supervised line",
      meaning: LINE_CARD_WORDS.meaning,
      note: null,
      status: { text: "On", tone: "success" },
      toggle: { turnsOn: false, enabled: true, label: "Turn off", accessibilityLabel: "Turn the supervised line off now" },
      rows: [],
      save: { enabled: false, label: "Save", accessibilityLabel: "Save the supervised line setting" },
      reset: null,
    });
    expect(lineCardView(off, false)).toMatchObject({ status: { text: "Off", tone: "muted" }, toggle: { turnsOn: true, enabled: true, label: "Turn on", accessibilityLabel: "Turn the supervised line on now" } });
    expect(lineCardView(D, true).toggle!.enabled).toBe(false);
  });

  it("its switch saves line.supervised the other way", () => {
    expect(lineToggleChange(D)).toEqual({ key: "line.supervised", value: false });
    expect(lineToggleChange(off)).toEqual({ key: "line.supervised", value: true });
  });

  it("MechanismCard draws it with its title, what it means and its switch, and no foot", () => {
    const onToggle = vi.fn();
    const nodes = renderTree(MechanismCard({ view: lineCardView(D, false), inputs: {}, busy: false, error: null, onToggle, onInput: noop, onSave: noop, styles, theme }));
    expect(texts(nodes)).toEqual(["Supervised line", LINE_CARD_WORDS.meaning]);
    const toggle = allNodes(nodes).find((node) => node.props["accessibilityLabel"] === "Turn the supervised line off now");
    expect(toggle).toBeDefined();
    (toggle!.props["onPress"] as () => void)();
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

describe("the archive card (ADR-049, delivery line design §20.1)", () => {
  const off: OwnerCoordinationSettings = { ...D, cleanup: { archive: false } };

  it("is on by default: On, Turn off at once; off: Off, Turn on at once, no confirmation; the 3 days a constant, so no field, no Save, no reset", () => {
    expect(cleanupCardView(D, false)).toEqual({
      mechanism: "cleanup",
      title: "Archive finished agents",
      meaning: CLEANUP_CARD_WORDS.meaning,
      note: null,
      status: { text: "On", tone: "success" },
      toggle: { turnsOn: false, enabled: true, label: "Turn off", accessibilityLabel: "Turn archiving finished agents off now" },
      rows: [],
      save: { enabled: false, label: "Save", accessibilityLabel: "Save the archive setting" },
      reset: null,
    });
    expect(CLEANUP_CARD_WORDS.meaning).toContain("for 3 days");
    expect(CLEANUP_CARD_WORDS.meaning.split("\n")).toHaveLength(1);
    expect(cleanupCardView(off, false)).toMatchObject({ status: { text: "Off", tone: "muted" }, toggle: { turnsOn: true, enabled: true, label: "Turn on", accessibilityLabel: "Turn archiving finished agents on now" } });
    expect(cleanupCardView(D, true).toggle!.enabled).toBe(false);
  });

  it("its switch saves cleanup.archive the other way", () => {
    expect(cleanupToggleChange(D)).toEqual({ key: "cleanup.archive", value: false });
    expect(cleanupToggleChange(off)).toEqual({ key: "cleanup.archive", value: true });
  });

  it("MechanismCard draws its title, what it means and its switch, and no field", () => {
    const onToggle = vi.fn();
    const nodes = renderTree(MechanismCard({ view: cleanupCardView(D, false), inputs: {}, busy: false, error: null, onToggle, onInput: noop, onSave: noop, styles, theme }));
    expect(texts(nodes)).toEqual(["Archive finished agents", CLEANUP_CARD_WORDS.meaning]);
    expect(allNodes(nodes).filter((node) => node.type === "TextInput")).toHaveLength(0);
    const [toggle] = pressables(nodes);
    expect(toggle!.props).toMatchObject({ accessibilityRole: "switch", accessibilityLabel: "Turn archiving finished agents off now", accessibilityState: { checked: true, disabled: false } });
    (toggle!.props.onPress as () => void)();
    expect(onToggle).toHaveBeenCalledOnce();
    expect(pressables(nodes)).toHaveLength(1);
  });
});

describe("MechanismCard (hook-free)", () => {
  const draw = (props: Record<string, unknown>) =>
    renderTree(
      MechanismCard({
        inputs: {},
        busy: false,
        error: null,
        onToggle: noop,
        onInput: noop,
        onSave: noop,
        styles,
        theme,
        ...props,
      }),
    );
  const inputsOf = (nodes: ReturnType<typeof draw>) => allNodes(nodes).filter((node) => node.type === "TextInput");

  it("draws rollover's title, what it does and its field, with no switch; Save only once the field changed", () => {
    const atRest = draw({ view: rollover() });
    expect(texts(atRest)).toEqual(["Rollover", rollover().meaning, "A Worker's context reaches"]);
    expect(inputsOf(atRest).map((input) => input.props.value)).toEqual(["120 K"]);
    expect(inputsOf(atRest).map((input) => input.props.accessibilityLabel)).toEqual(rollover().rows.map((row) => row.accessibilityLabel));
    expect(pressables(atRest)).toHaveLength(0);

    const onInput = vi.fn();
    const onSave = vi.fn();
    const card = rollover({ draft: { "rollover.contextTokens": 200_000 } });
    const nodes = draw({ view: card, inputs: { "rollover.contextTokens": "200K" }, onInput, onSave });
    expect(inputsOf(nodes).map((input) => input.props.value)).toEqual(["200K"]);
    (inputsOf(nodes)[0]!.props.onChangeText as (text: string) => void)("250k");
    expect(onInput.mock.calls).toEqual([["rollover.contextTokens", "250k"]]);
    const buttons = pressables(nodes);
    expect(buttons.map((button) => button.props.accessibilityRole)).toEqual(["button"]);
    expect(buttons[0]!.props.accessibilityLabel).toBe(card.save.accessibilityLabel);
    (buttons[0]!.props.onPress as () => void)();
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("refuses a field out of bounds in the danger colour, with Save off", () => {
    const nodes = draw({ view: rollover({ draft: { "rollover.contextTokens": 200_000 } }), inputs: { "rollover.contextTokens": "1M" } });
    const refusal = allNodes(nodes).find((node) => node.type === "Text" && texts([node])[0] === "A Worker's context reaches: a number from 100 K to 900 K.")!;
    expect(JSON.stringify(refusal.props.style)).toContain("#statusDanger");
    const save = pressables(nodes).find((button) => button.props.accessibilityRole === "button")!;
    expect(save.props.disabled).toBe(true);
    const field = inputsOf(nodes)[0]!;
    expect(JSON.stringify(field.props.style)).toContain("#statusDanger");
  });

  it("shows a failed save in its colour; no card carries A-12 figures or a switch-off warning (ADR-053 decision 6)", () => {
    const nodes = draw({ view: lineCardView(D, false), error: "E_COORDINATION_WRITE_FAILED: cannot save the coordination settings" });
    const error = allNodes(nodes).find((node) => node.type === "Text" && texts([node])[0]?.startsWith("E_COORDINATION_WRITE_FAILED"))!;
    expect(JSON.stringify(error.props.style)).toContain("#statusDanger");
    expect(texts(nodes).some((text) => text.startsWith("helped") || text.startsWith("Switched off by paseo-bm"))).toBe(false);
  });
});

describe("Coordination on a phone (MobileSettings.dc.html)", () => {
  type Style = Record<string, unknown>;
  const fieldWidths = (nodes: ReturnType<typeof renderTree>) => allNodes(nodes).filter((node) => node.type === "TextInput").map((node) => (node.props.style as Style).width);

  it("puts the rollover size in a full-width row of its own — the label, then an 84px field — under the title", () => {
    const card = rollover();
    const nodes = renderTree(MechanismCard({ view: card, inputs: {}, busy: false, error: null, narrow: true, onToggle: noop, onInput: noop, onSave: noop, styles, theme }));
    expect(fieldWidths(nodes)).toEqual([84]);
    const cells = allNodes(nodes).filter((node) => node.type === "View" && (node.props.style as Style | undefined)?.width === "100%");
    expect(cells).toHaveLength(1);
    expect(texts(nodes)).toEqual(["Rollover", card.meaning, "A Worker's context reaches"]);
  });

  it("puts Save across the card once the size changed", () => {
    const onSave = vi.fn();
    const card = rollover({ draft: { "rollover.contextTokens": 200_000 } });
    const nodes = renderTree(MechanismCard({ view: card, inputs: { "rollover.contextTokens": "200 K" }, busy: false, error: null, narrow: true, onToggle: noop, onInput: noop, onSave, styles, theme }));
    const [save] = pressables(nodes);
    expect(JSON.stringify(save!.props.style)).toContain('"alignSelf":"stretch"');
    (save!.props.onPress as () => void)();
    expect(onSave).toHaveBeenCalledOnce();
  });
});
