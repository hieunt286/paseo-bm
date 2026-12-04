/**
 * Settings → Coordination's cards (autonomy design §G.7; ADR-053 decision 8):
 * rollover, the supervised line and archiving finished agents, hook-free,
 * drawn from `MechanismCardView` (`settings-coordination-model.ts`); the
 * group that holds their state is in `settings-section.tsx`. On a phone
 * (`narrow`, the approved phone mockup) every field is a row of its own — the
 * label, then an 84px field —, and Save takes the card's width.
 *
 * Client rules: React Native primitives only, colours from the theme, no Node
 * import, no `server/` import.
 */
import type { ReactNode } from "react";
import { Text, TextInput, View } from "react-native";
import {
  inputErrorsOf,
  type CoordinationInputs,
  type CoordinationNumberKey,
  type MechanismCardView,
  type StepButton,
} from "./settings-coordination-model";
import { SquareSwitch } from "./settings-blocks";
import { MONO } from "./text-tabs";
import { Button, ToneText, type Styles, type Theme } from "./ui";

/** A bordered card of the Coordination section: the border colour, `surface1`, square corners. */
export function coordinationCardStyle(theme: Theme) {
  return { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 } as const;
}

/**
 * A number field of the mockup: mono, right-aligned, on the page ground in a
 * 1px border (the danger colour while its text is refused). Hook-free.
 */
export function NumberField({ value, invalid, accessibilityLabel, editable, width = 96, inputMode = "decimal", onChange, theme }: {
  value: string;
  invalid: boolean;
  accessibilityLabel: string;
  editable: boolean;
  width?: number;
  inputMode?: "decimal" | "numeric";
  onChange: (text: string) => void;
  theme: Theme;
}) {
  const { colors } = theme;
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      editable={editable}
      accessibilityLabel={accessibilityLabel}
      inputMode={inputMode}
      style={{
        width,
        backgroundColor: colors.surface0,
        color: colors.foreground,
        borderWidth: 1,
        borderColor: invalid ? colors.statusDanger : colors.border,
        paddingVertical: 6,
        paddingHorizontal: 8,
        fontFamily: MONO,
        fontSize: 14,
        textAlign: "right",
      }}
    />
  );
}

/** Whether a card's foot has something to say: a change to save, a refusal, a failed save, or a save running. */
export function footerShown(save: StepButton, refusals: readonly string[], error: string | null): boolean {
  return save.enabled || refusals.length > 0 || error !== null || save.label === "Saving…";
}

/**
 * The foot of a card while it has something to say: why a field is refused,
 * why a save failed, and Save at the right. Nothing at rest, so the card reads
 * as the mockup draws it. Hook-free.
 */
export function CardFooter({ save, refusals, error, narrow = false, onSave, styles, theme }: {
  save: StepButton;
  /** A phone: the reasons above, Save across the card's width. */
  narrow?: boolean;
  refusals: readonly string[];
  error: string | null;
  onSave: () => void;
  styles: Styles;
  theme: Theme;
}) {
  if (!footerShown(save, refusals, error)) return null;
  const enabled = save.enabled && refusals.length === 0;
  return (
    <View style={narrow ? { gap: 10 } : { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
      <View style={narrow ? { gap: 2 } : { flex: 1, minWidth: 160, gap: 2 }}>
        {[...refusals, ...(error === null ? [] : [error])].map((line) => (
          <ToneText key={line} tone="danger" selectable style={{ fontSize: 12 }} styles={styles} theme={theme}>
            {line}
          </ToneText>
        ))}
      </View>
      <Button
        label={save.label}
        kind="primary"
        accessibilityLabel={save.accessibilityLabel}
        accessibilityState={{ disabled: !enabled }}
        disabled={!enabled}
        onPress={onSave}
        style={{ borderRadius: 0, paddingVertical: narrow ? 10 : 6, opacity: enabled ? 1 : 0.6, ...(narrow ? { alignSelf: "stretch", alignItems: "center" } : {}) }}
        styles={styles}
      />
    </View>
  );
}

/** A labelled field of a card's two-column grid: the label, then the field at the right; borders between the cells. */
function GridCell({ index, count, narrow, label, children, theme }: {
  index: number;
  count: number;
  narrow: boolean;
  label: string;
  children: ReactNode;
  theme: Theme;
}) {
  const { colors } = theme;
  const columns = narrow ? 1 : 2;
  const lastRowStart = count - (count % columns === 0 ? columns : count % columns);
  return (
    <View
      style={{
        width: narrow ? "100%" : "50%",
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        ...(narrow ? { paddingVertical: 10, paddingHorizontal: 14 } : { paddingVertical: 12, paddingHorizontal: 20 }),
        ...(index < lastRowStart ? { borderBottomWidth: 1, borderBottomColor: colors.border } : {}),
        ...(!narrow && index % 2 === 0 ? { borderRightWidth: 1, borderRightColor: colors.border } : {}),
      }}
    >
      <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: narrow ? 13 : 14 }}>{label}</Text>
      {children}
    </View>
  );
}

/**
 * A card of the Coordination section (the approved mockup): the title, what
 * it does and its square switch when it has one (rollover has none: it is
 * always on); then its fields in a two-column grid of number fields, and Save
 * at the foot while a field changed. Hook-free.
 */
export function MechanismCard({ view, inputs, busy, error, narrow = false, onToggle, onInput, onSave, styles, theme }: {
  view: MechanismCardView;
  /** The text of the fields being typed in. */
  inputs: CoordinationInputs;
  busy: boolean;
  error: string | null;
  narrow?: boolean;
  onToggle: () => void;
  onInput: (key: CoordinationNumberKey, text: string) => void;
  onSave: () => void;
  styles: Styles;
  theme: Theme;
}) {
  const { colors } = theme;
  const refusals = inputErrorsOf(view.rows.map((row) => row.key), inputs);
  const padH = narrow ? 14 : 20;
  return (
    <View style={coordinationCardStyle(theme)}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: narrow ? 12 : 16,
          paddingVertical: narrow ? 14 : 16,
          paddingHorizontal: padH,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>{view.title}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: narrow ? 12 : 13 }}>{view.meaning}</Text>
        </View>
        {view.toggle === null ? null : (
          <SquareSwitch on={!view.toggle.turnsOn} disabled={!view.toggle.enabled} accessibilityLabel={view.toggle.accessibilityLabel} onPress={onToggle} theme={theme} />
        )}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {view.rows.map((row, index) => (
          <GridCell key={row.key} index={index} count={view.rows.length} narrow={narrow} label={row.label} theme={theme}>
            <NumberField
              value={inputs[row.key] ?? row.inputText}
              invalid={inputErrorsOf([row.key], inputs).length > 0}
              accessibilityLabel={row.accessibilityLabel}
              editable={!busy}
              {...(narrow ? { width: 84 } : {})}
              onChange={(text) => onInput(row.key, text)}
              theme={theme}
            />
          </GridCell>
        ))}
      </View>
      {footerShown(view.save, refusals, error) ? (
        <View style={{ paddingVertical: 12, paddingHorizontal: padH, borderTopWidth: 1, borderTopColor: colors.border }}>
          <CardFooter save={view.save} refusals={refusals} error={error} narrow={narrow} onSave={onSave} styles={styles} theme={theme} />
        </View>
      ) : null}
    </View>
  );
}
