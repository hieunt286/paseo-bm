/**
 * The agent panel "Beads in this chat" (owner request 2026-09-16: "click a
 * bead id ... and see its content"): every bead the chat named recently,
 * newest mention first, each opening in place — for messages Paseo shows as
 * plain text. The bead chips a card once carried had no caller left and are
 * gone (code review 2026-09-30 §5). A bead opens on its detail and its three
 * hand-off actions (`BeadDetailPanel`), each confirmed first and sent to the
 * workspace's Beads Manager; the panel never writes the bead store. The Beads
 * board that shared that detail is retired (ADR-053 decision 8). What a bead
 * says and offers is `bead-row-model.ts`. Client rules: React Native
 * primitives only, colours from the theme.
 */
import { type PluginAgentPanelProps, type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { beadsActionRpc, beadsGetRpc, chatBeadsRpc, type BeadAction, type BeadRow } from "../shared/contracts";
import { actionSpec, actionsFor, beadActionResults, beadResultKey, statusBadge, workSummary } from "./bead-row-model";
import { errorMessageOf } from "./errors";
import { MarkdownView } from "./markdown-view";
import { dashboardStyles } from "./styles";
import type { Badge } from "./tone";
import { BeadRowCard, Button, Chip, RoleMark, ToneText, type Styles, type Theme } from "./ui";
import { localTimeText } from "./format";

type ActionResult = { text: string; managerId: string | null; tone: Badge["tone"] };

/**
 * A bead's detail read and its three actions. What the last action reported
 * lives outside the component: a detail built again (the panel re-reads its
 * beads) must not lose the line telling the owner the request was sent
 * (delta 20260925 §3.1, keeping F9 of 20260918f).
 */
function useBeadAction(workspaceId: string, bead: BeadRow) {
  const getBead = useRpc(beadsGetRpc);
  const runAction = useRpc(beadsActionRpc);
  const [pending, setPending] = useState<BeadAction | null>(null);
  const [busy, setBusy] = useState(false);
  const resultKey = beadResultKey(workspaceId, bead.id);
  const result = useSyncExternalStore(beadActionResults.subscribe, () => beadActionResults.get(resultKey) ?? null);
  const setResult = (next: ActionResult | null) => {
    if (next === null) beadActionResults.clear(resultKey);
    else beadActionResults.set(resultKey, next);
  };
  const detail = useQuery({
    queryKey: ["paseo-bm", "bead", workspaceId, bead.id],
    queryFn: () => getBead({ workspaceId, id: bead.id }),
  });
  const confirm = async (action: BeadAction) => {
    setBusy(true);
    try {
      const sent = await runAction({ workspaceId, id: bead.id, action });
      setResult({
        text: `Sent to the Beads Manager${sent.created ? " (created for this workspace)" : ""}. It will hand the bead to a Worker.`,
        managerId: sent.managerId,
        tone: "success",
      });
    } catch (failure) {
      setResult({ text: errorMessageOf(failure), managerId: null, tone: "danger" });
    } finally {
      setBusy(false);
      setPending(null);
    }
  };
  const ask = (action: BeadAction) => {
    setResult(null);
    setPending(action);
  };
  return { detail, pending, setPending, busy, result, confirm, ask };
}

type BeadActionState = ReturnType<typeof useBeadAction>;

/** What the last action reported, with a way to its Manager. */
function ActionResultLine({ result, navigation, styles, theme }: { result: ActionResult | null; navigation?: PluginSurfaceProps["navigation"]; styles: Styles; theme: Theme }) {
  if (result === null) return null;
  return (
    <View style={{ gap: 4 }}>
      <ToneText tone={result.tone} styles={styles} theme={theme}>{result.text}</ToneText>
      {result.managerId !== null && navigation?.openAgent !== undefined ? (
        <Button
          label="Open the Beads Manager"
          kind="secondary"
          onPress={() => navigation.openAgent({ agentId: result.managerId! })}
          style={{ alignSelf: "flex-start", borderRadius: 0, paddingVertical: 8 }}
          styles={styles}
        />
      ) : null}
    </View>
  );
}

/** The confirmation an action asks first: what it does, then No, cancel and the confirm. */
function ActionConfirm({ bead, state, styles, theme }: { bead: BeadRow; state: BeadActionState; styles: Styles; theme: Theme }) {
  const spec = state.pending === null ? null : actionSpec(state.pending, bead);
  if (spec === null) return null;
  return (
    <View style={{ gap: 8, borderWidth: 1, borderColor: theme.colors.border, padding: 14 }}>
      <Text style={[styles.body, { color: theme.colors.foreground, fontWeight: "600" }]}>{spec.title}</Text>
      <Text style={styles.body}>{spec.body}</Text>
      <View style={styles.chipRow}>
        {/* Cancel first: the safe choice is the one under the thumb. */}
        <Button label="No, cancel" kind="secondary" onPress={() => state.setPending(null)} style={{ borderRadius: 0, paddingVertical: 8 }} styles={styles} />
        <Button
          label={state.busy ? "Sending…" : spec.confirmLabel}
          kind={spec.danger ? "danger" : "primary"}
          disabled={state.busy}
          onPress={() => {
            void state.confirm(state.pending!);
          }}
          style={{ borderRadius: 0, paddingVertical: 8 }}
          styles={styles}
        />
      </View>
    </View>
  );
}

/** Created, updated, closed, blocked by, children: one muted line. */
function timesLine(full: BeadRow & { blockedBy: string[]; children: string[] }, now: Date): string {
  return [
    full.createdAt === null ? null : `created ${localTimeText(new Date(full.createdAt), now)}`,
    full.updatedAt === null ? null : `updated ${localTimeText(new Date(full.updatedAt), now)}`,
    full.closedAt === null ? null : `closed ${localTimeText(new Date(full.closedAt), now)}`,
    full.parentId === null ? null : `parent ${full.parentId}`,
    full.blockedBy.length === 0 ? null : `blocked by ${full.blockedBy.join(", ")}`,
    full.children.length === 0 ? null : `${full.children.length} child bead(s)`,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

/** A bead's detail and actions in the chat's bead panel (opened in place under its row). */
export function BeadDetailPanel({
  workspaceId,
  bead,
  styles,
  theme,
  navigation,
}: {
  workspaceId: string;
  bead: BeadRow;
  styles: Styles;
  theme: Theme;
  navigation?: PluginSurfaceProps["navigation"];
}) {
  const state = useBeadAction(workspaceId, bead);
  const { detail } = state;
  const full = detail.data?.bead;
  const now = new Date();
  const work = workSummary(bead, now);
  return (
    <View style={{ gap: 6, paddingTop: 6 }}>
      {detail.isPending ? <ActivityIndicator color={styles.spinner.color} /> : null}
      {detail.isError ? (
        <ToneText tone="danger" styles={styles} theme={theme}>{errorMessageOf(detail.error)}</ToneText>
      ) : null}
      {full === undefined ? null : (
        <>
          <View style={styles.chipRow}>
            {full.labels.map((label) => (
              <Chip key={label} badge={{ text: label, tone: "info" }} styles={styles} theme={theme} />
            ))}
          </View>
          <Text style={styles.body}>{timesLine(full, now)}</Text>
          {work === null ? null : (
            <View style={[styles.card, { gap: 4 }]}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <RoleMark kind="worker" theme={theme} />
                <Text style={styles.sectionTitle}>Being worked on</Text>
              </View>
              {work.lines.map((line) => (
                <Text key={line} style={styles.body}>
                  {line}
                </Text>
              ))}
              {work.agentId !== null && navigation?.openAgent !== undefined ? (
                <Button label="Open the Worker" kind="secondary" onPress={() => navigation.openAgent({ agentId: work.agentId! })} style={{ alignSelf: "flex-start" }} styles={styles} />
              ) : null}
            </View>
          )}
          {full.closeReason === null ? null : <Text style={styles.body} selectable>{`Close reason: ${full.closeReason}`}</Text>}
          {full.description === null ? (
            <Text style={styles.body}>(no description)</Text>
          ) : (
            <View style={[styles.card, { backgroundColor: theme.colors.surface0 }]}>
              <MarkdownView source={full.description} theme={theme} compact={false} />
            </View>
          )}
        </>
      )}
      <ActionResultLine result={state.result} navigation={navigation} styles={styles} theme={theme} />
      {state.pending === null ? (
        <View style={styles.chipRow}>
          {actionsFor(bead).map((action) => {
            const label = actionSpec(action, bead);
            return (
              <Button key={action} label={label.label} kind={label.danger ? "danger" : "primary"} disabled={state.busy} onPress={() => state.ask(action)} styles={styles} />
            );
          })}
        </View>
      ) : (
        <ActionConfirm bead={bead} state={state} styles={styles} theme={theme} />
      )}
    </View>
  );
}

/** Agent panel: the beads this chat named recently, newest mention first. */
export function ChatBeadsPanel({ theme, layout, workspaceId, agentId }: PluginAgentPanelProps) {
  const styles = useMemo(() => dashboardStyles(theme, layout.compact), [theme, layout.compact]);
  const list = useRpc(chatBeadsRpc);
  const beads = useQuery({
    queryKey: ["paseo-bm", "chat-beads", workspaceId, agentId],
    queryFn: () => list({ workspaceId, agentId }),
    refetchInterval: 15_000,
  });
  const [openId, setOpenId] = useState<string | null>(null);
  const rows = beads.data?.beads ?? [];
  const now = new Date();
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={[styles.sectionTitle, { flex: 1 }]}>Beads in this chat</Text>
        <Button label="Refresh" kind="secondary" onPress={() => void beads.refetch()} styles={styles} />
      </View>
      {beads.isPending ? <ActivityIndicator color={styles.spinner.color} /> : null}
      {beads.isError ? <ToneText tone="danger" styles={styles} theme={theme}>{errorMessageOf(beads.error)}</ToneText> : null}
      {beads.data !== undefined && rows.length === 0 ? (
        <Text style={styles.body}>No bead of this workspace is named in the recent messages of this chat.</Text>
      ) : null}
      {rows.map(({ bead, mentions, lastMentionedAt }) => {
        const open = bead.id === openId;
        return (
          <BeadRowCard
            key={bead.id}
            bead={bead}
            open={open}
            onToggle={() => setOpenId(open ? null : bead.id)}
            styles={styles}
            theme={theme}
            meta={
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 2 }}>
                <Text style={[styles.body, { fontSize: 12 }]} selectable>
                  {bead.id}
                </Text>
                <Text style={[styles.body, { fontSize: 12, flex: 1 }]}>
                  {`${mentions}× in chat${lastMentionedAt === null ? "" : ` · last ${localTimeText(new Date(lastMentionedAt), now)}`}`}
                </Text>
                <Chip badge={statusBadge(bead)} styles={styles} theme={theme} />
              </View>
            }
            detail={<BeadDetailPanel workspaceId={workspaceId} bead={bead} styles={styles} theme={theme} />}
          />
        );
      })}
      {beads.data === undefined ? null : (
        <Text style={[styles.body, { fontSize: 11 }]}>{`Read from the last ${beads.data.scannedItems} items of this chat.`}</Text>
      )}
    </ScrollView>
  );
}
