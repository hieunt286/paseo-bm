/**
 * The shell of the Beads Manager surface (change-014 fidelity pass, the
 * approved mockup's `<header>`): one 56px bar on `surface1` with a bottom
 * border, drawn above every section — the brand (a 2×2 square mark in the
 * accent and "Beads Manager") and the section nav as underline text tabs
 * (Inbox with its count as a badge, Missions, Settings; ADR-053 decision 8:
 * Tools & skills is a section of Settings). The Orchestrator's status that
 * sat at its right is gone with the Orchestrator (ADR-053 decision 1).
 *
 * On a phone (`compact`, the MobileInbox artboard) the bar is two rows: a
 * 48px row with the brand, then the section nav as three equal 44px tabs.
 *
 * Client rules: React Native primitives only, colours from the theme,
 * accessibility roles and labels on every pressable.
 */
import { Text, View } from "react-native";
import { TextTabs, type TextTab } from "./text-tabs";
import type { Theme } from "./ui";

/** The bar's height (the mockup's 56px) plus its 1px bottom border: RN boxes include the border. */
export const SHELL_HEADER_HEIGHT = 56;
/** The phone's first row (the MobileInbox artboard's 48px header). */
export const COMPACT_HEADER_HEIGHT = 48;
/** The phone's section nav: three equal tabs (Inbox, Missions, Settings; ADR-053 decision 8), 44px tall. */
export const COMPACT_NAV_HEIGHT = 44;

/** The brand mark: four 6px squares outlined in the accent on an 18px grid (the mockup's SVG). */
function BrandMark({ theme }: { theme: Theme }) {
  const square = { width: 6, height: 6, borderWidth: 1.5, borderColor: theme.colors.accent };
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: 18, height: 18, padding: 2, gap: 2 }}>
      <View style={{ flexDirection: "row", gap: 2 }}>
        <View style={square} />
        <View style={square} />
      </View>
      <View style={{ flexDirection: "row", gap: 2 }}>
        <View style={square} />
        <View style={square} />
      </View>
    </View>
  );
}

/**
 * The bar itself, hook-free: one 56px row on a wide screen; on a phone the
 * 48px brand row, then the three equal section tabs.
 */
export function ShellHeaderBar({
  tabs,
  selected,
  onSelect,
  theme,
  compact,
}: {
  tabs: readonly TextTab[];
  selected: string;
  onSelect: (key: string) => void;
  theme: Theme;
  compact: boolean;
}) {
  const { colors } = theme;
  if (compact) {
    return (
      <View style={{ backgroundColor: colors.surface1, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <View style={{ height: COMPACT_HEADER_HEIGHT, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16 }}>
          <BrandMark theme={theme} />
          <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }} numberOfLines={1}>
            Beads Manager
          </Text>
        </View>
        <TextTabs tabs={tabs} selected={selected} onSelect={onSelect} theme={theme} height={COMPACT_NAV_HEIGHT} fill />
      </View>
    );
  }
  return (
    <View
      style={{
        height: SHELL_HEADER_HEIGHT + 1,
        flexDirection: "row",
        alignItems: "center",
        gap: 32,
        paddingHorizontal: 32,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <BrandMark theme={theme} />
        <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>Beads Manager</Text>
      </View>
      <TextTabs tabs={tabs} selected={selected} onSelect={onSelect} theme={theme} height={SHELL_HEADER_HEIGHT} />
    </View>
  );
}

/** The header bar above every section. */
export function ShellHeader({
  tabs,
  selected,
  onSelect,
  theme,
  compact,
}: {
  tabs: readonly TextTab[];
  selected: string;
  onSelect: (key: string) => void;
  theme: Theme;
  compact: boolean;
}) {
  return <ShellHeaderBar tabs={tabs} selected={selected} onSelect={onSelect} theme={theme} compact={compact} />;
}
