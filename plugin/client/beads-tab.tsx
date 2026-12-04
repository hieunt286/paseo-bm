/**
 * The "Beads" tab of a workspace (delta 20260918e §4.1, REQ-060 a–c): the
 * workspace panel Paseo lists in the "+" menu of the tab bar — the dropdown on
 * desktop and the "New tab" screen on mobile.
 *
 * It shows the beads and the requests of the mission that owns the workspace
 * (ADR-053 decision 8): the mission page's beads part, drawn here by
 * `MissionBeadsPanel` (`missions.tsx`), since a workspace panel cannot open
 * the Beads Manager surface — or, when no mission owns the workspace, the
 * open missions to choose one from. Its reads share the surface's React Query
 * keys, so the surface and the tab read once.
 *
 * `/bm-worker-new` opens this tab where it was typed: its notice
 * (`worker-new.ts`) shows above the mission, with an "Open Main" action, until
 * dismissed.
 *
 * Client rules: React Native primitives only, colours from `theme.colors`, no
 * Node import, no `server/` import.
 */
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useMemo, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { MissionBeadsPanel } from "./missions";
import { dashboardStyles } from "./styles";
import { Button } from "./ui";
import { workerNewNotices } from "./worker-new";

export function BeadsTabPanel(props: PluginWorkspacePanelProps) {
  const notice = useSyncExternalStore(workerNewNotices.subscribe, workerNewNotices.peek, workerNewNotices.peek);
  const styles = useMemo(() => dashboardStyles(props.theme, props.layout.compact), [props.theme, props.layout.compact]);
  const openAgent = props.navigation?.openAgent;
  const status =
    notice === null || notice.workspaceId !== props.workspaceId ? undefined : (
      <View accessibilityLiveRegion="polite" style={[styles.card, { gap: 6 }]}>
        {notice.lines.map((line, index) => (
          <Text key={index} style={index === 0 ? styles.sectionTitle : styles.body}>
            {line}
          </Text>
        ))}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {openAgent === undefined ? null : <Button label={notice.openLabel} kind="primary" size="small" styles={styles} onPress={() => openAgent({ agentId: notice.agentId })} />}
          <Button label="Dismiss" kind="text" styles={styles} onPress={() => workerNewNotices.take()} />
        </View>
      </View>
    );
  return <MissionBeadsPanel {...props} status={status} />;
}
