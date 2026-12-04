import { describe, expect, it, vi } from "vitest";
import {
  DECIDED_FOR_YOU_EMPTY,
  DECIDED_FOR_YOU_TRUNCATED,
  EMPTY_INBOX,
  OVERRIDE_DONE,
  OVERRIDE_WAITING,
  decidedForYouOf,
  digestRowOf,
  INBOX_POLL_MS,
  RESEND_FOLLOW_UP_MS,
  UNKNOWN_PROJECT,
  alertRowOf,
  decidedHeading,
  emptySentence,
  INBOX_FILTERS,
  inboxProjects,
  needsYouSummary,
  projectHeading,
  OTHER_GROUP,
  fallbackOutcomeOf,
  inboxTab,
  inboxAttentionCount,
  inboxView,
  needsYouGroups,
  orderedAlerts,
  resendFollowUps,
  sectionHeading,
  seedOf,
  type InboxInput,
} from "../plugin/client/inbox-model";
import { DECISION_UI_IDLE, OVERRIDE_CARD_LINE, RETIRED_CARD_LINE, choiceNeedsConfirmation, decisionCardView, type DecisionUi } from "../plugin/client/chat-card-decision";
import { decisionCardOf } from "../plugin/client/chat-card-parse";
import { ALERT_KINDS, alertKeyOf, type Alert, type AlertKind } from "../plugin/shared/alerts";
import type { FallbackIncident } from "../plugin/shared/contracts";
import {
  CONFIRM_EFFECTS,
  EFFECTS,
  answerDecision,
  markNeedsConfirmation,
  openingPrediction,
  type AnswerInput,
  type Decision,
  type DecisionOption,
  type Effect,
} from "../plugin/shared/decisions";
import { DECISION_WS, makeDecision, storedOrchestratorAnswer } from "./helpers/decisions";
import { allNodes, pressables, renderTree, textOf, texts, type RNode } from "./helpers/element-tree";

/**
 * The Inbox (experience concept §4.1, autonomy design §A.12): its model is
 * pure and tested here; its hook-free pieces (`AlertRow`, `EmptyInbox`,
 * `OutcomeLine`, and the chats' `DecisionCardBody` it reuses) are expanded
 * with the element-tree helper. `react-native` and the SDK icon are named
 * stand-ins.
 */

// The root tsconfig has no `jsx`, so the .tsx modules load through non-literal specifiers.
const inboxPath = "../plugin/client/inbox.tsx";
const uiPath = "../plugin/client/ui.tsx";
const cardPath = "../plugin/client/chat-card.tsx";
type Component = (props: Record<string, unknown>) => unknown;
const { AlertRow, DigestRowView, EmptyInbox, OutcomeLine, InboxActionButton } = (await import(inboxPath)) as {
  AlertRow: Component;
  DigestRowView: Component;
  EmptyInbox: Component;
  OutcomeLine: Component;
  InboxActionButton: Component;
};
const { StatusTabs } = (await import(uiPath)) as { StatusTabs: Component };
const { DecisionCardBody } = (await import(cardPath)) as { DecisionCardBody: Component };

const styles = new Proxy({}, { get: (_target, key) => ({ name: String(key) }) });
const theme = { colors: new Proxy({}, { get: (_target, key) => `#${String(key)}` }) };
const noop = () => undefined;

const NOW = new Date("2026-09-29T08:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const WS2 = "wks_2";
const NAMES: Record<string, string> = { [DECISION_WS]: "shop", [WS2]: "xspace-master-data" };
const CAN = { openAgent: true, openWorkspace: true };

function input(overrides: Partial<InboxInput> = {}): InboxInput {
  return {
    decisions: [],
    settledHere: [],
    alerts: [],
    incidents: [],
    projectOf: (workspaceId) => NAMES[workspaceId] ?? null,
    runningWorkers: null,
    can: CAN,
    now: NOW,
    ...overrides,
  };
}

const question = (request: string, n: number, askedMinutesAgo: number, overrides: Partial<Decision> = {}) =>
  makeDecision({ id: `q:${request}:Q${n}`, requestId: request, askedAt: minutesAgo(askedMinutesAgo), ...overrides });

function alert(kind: AlertKind, subject: string, sinceMinutesAgo: number, overrides: Partial<Alert> = {}): Alert {
  const workspaceId = overrides.workspaceId === undefined ? DECISION_WS : overrides.workspaceId;
  return { key: alertKeyOf(kind, workspaceId, subject), workspaceId, kind, subject, since: minutesAgo(sinceMinutesAgo), clearedAt: null, ...overrides };
}

const CANDIDATE = { position: 1, alias: "bm-reviewer-fallback-1", baseProvider: "codex", model: "gpt-5.6-sol", thinkingOptionId: null, modeId: null };
function incident(overrides: Partial<FallbackIncident> = {}): FallbackIncident {
  return {
    id: "fb-000000000d01",
    role: "worker",
    workspaceId: DECISION_WS,
    requestId: "req-20260929T073348Z",
    agentId: "wrk-1",
    agentProvider: "bm-worker/claude-opus-5",
    agentModel: "claude-opus-5",
    parentId: "mgr-1",
    managerId: "mgr-1",
    class: "L1",
    signal: "failed",
    message: "You've hit your usage limit.",
    perModelWindow: false,
    resetsAt: null,
    candidate: CANDIDATE,
    status: "pending",
    detectedAt: minutesAgo(30),
    decidedAt: null,
    waitUntil: null,
    replacementId: null,
    error: null,
    ...overrides,
  };
}

/** The `f:` decision of an incident, answered in the Inbox with its Switch option. */
function fallbackDecision(incidentId: string, workspaceId = DECISION_WS): Decision {
  const open = makeDecision({
    id: `f:${incidentId}`,
    workspaceId,
    requestId: null,
    askedBy: { role: "plugin", agentId: null },
    askedAt: minutesAgo(20),
    round: null,
    subject: null,
    question: "The Worker was stopped by its provider plan",
    options: [
      { key: "switch", label: "Switch", recommended: true, effects: ["none"], action: { kind: "fallback", action: "switch", target: incidentId } },
      { key: "dismiss", label: "I'll handle it", recommended: false, effects: ["none"], action: { kind: "fallback", action: "dismiss", target: incidentId } },
    ],
  });
  const answered = answerDecision(open, { via: "inbox", optionKey: "switch", words: null, at: minutesAgo(1) });
  if (!answered.ok) throw new Error("fixture");
  return { ...answered.decision, delivery: { to: "mgr-1", kind: "fallback:switch", at: minutesAgo(1), outcome: "sent" } };
}

describe("Needs you: grouping and order", () => {
  it("groups by project, the project with the oldest question first, oldest question first inside", () => {
    const decisions = [
      question("req-A", 1, 10),
      question("req-B", 1, 40, { workspaceId: WS2 }),
      question("req-A", 2, 30),
      question("req-C", 1, 5, { workspaceId: WS2 }),
    ];
    const groups = needsYouGroups(input({ decisions }));
    expect(groups.map((group) => [group.label, group.items.map((item) => item.decision.id)])).toEqual([
      ["xspace-master-data", ["q:req-B:Q1", "q:req-C:Q1"]],
      ["shop", ["q:req-A:Q2", "q:req-A:Q1"]],
    ]);
    // The asking Worker's chat names the askers on the cards.
    expect(groups[0]!.peersOf).toBe("agent-worker");
    // Each card is a seed: the decision itself is read live.
    expect(groups[1]!.items[0]!.card).toMatchObject({ type: "decision", requestId: "req-A", decision: { id: "q:req-A:Q2", asker: "worker", questionId: "Q2" } });
  });

  it("names a project it no longer lists without its id, and never keeps a settled decision it did not settle", () => {
    const answered = answerDecision(question("req-A", 1, 10), { via: "chat-card", optionKey: "c", words: null, at: minutesAgo(2) });
    if (!answered.ok) throw new Error("fixture");
    const groups = needsYouGroups(input({ decisions: [question("req-Z", 1, 3, { workspaceId: "wks_gone" }), answered.decision] }));
    expect(groups.map((group) => group.label)).toEqual([UNKNOWN_PROJECT]);
    expect(UNKNOWN_PROJECT).not.toContain("wks");
  });

  it("drops a question the Orchestrator answered (bm_decide, change-004): it is settled, so it no longer needs you", () => {
    const open = question("req-A", 1, 10);
    const other = question("req-A", 2, 5);
    const decided = storedOrchestratorAnswer(open, { optionKey: "c", reason: "Hold until the review is in.", at: minutesAgo(1) });
    if (!decided.ok) throw new Error("fixture");
    // Whether the list still carries a stale copy or already left it out, only the open question needs the owner.
    for (const decisions of [[decided.decision, other], [other]]) {
      const shown = inboxView(input({ decisions }));
      expect(shown.needsYou.groups.flatMap((group) => group.items.map((item) => item.decision.id))).toEqual(["q:req-A:Q2"]);
      expect(shown.needsYou.count).toBe(1);
      expect(shown.count).toBe(1);
    }
  });

  it("keeps a decision settled here in its place, drawn settled and not counted; the list's stale copy loses", () => {
    const open = question("req-A", 1, 10);
    const other = question("req-A", 2, 5);
    const answered = answerDecision(open, { via: "inbox", optionKey: "c", words: null, at: minutesAgo(0) });
    if (!answered.ok) throw new Error("fixture");
    const shown = inboxView(input({ decisions: [open, other], settledHere: [answered.decision] }));
    expect(shown.needsYou.groups[0]!.items.map((item) => [item.decision.id, item.decision.status, item.settledHere])).toEqual([
      ["q:req-A:Q1", "answered", true],
      ["q:req-A:Q2", "open", false],
    ]);
    expect(shown.needsYou.count).toBe(1);
    expect(shown.count).toBe(1);
    // "Keep open" put it back to open: the list's copy is the one shown again.
    const reopened = inboxView(input({ decisions: [open], settledHere: [open] }));
    expect(reopened.needsYou.groups[0]!.items.map((item) => item.settledHere)).toEqual([false]);
  });

  it("seeds a card from a stored decision, every asker kind", () => {
    expect(seedOf(question("req-A", 3, 1))).toMatchObject({ asker: "worker", questionId: "Q3", options: [{ key: "a", recommended: true }, { key: "b" }, { key: "c" }] });
    expect(seedOf(fallbackDecision("fb-000000000d01"))).toMatchObject({ id: "f:fb-000000000d01", asker: "plugin", questionId: null });
    expect(seedOf(makeDecision({ id: "o:abc", requestId: null, askedBy: { role: "orchestrator", agentId: "orch" } }))).toMatchObject({ asker: "orchestrator", questionId: null });
  });
});

describe("the empty Inbox and the sections", () => {
  it("is one sentence, with the running Workers when known", () => {
    expect(inboxView(input()).empty).toBe(EMPTY_INBOX);
    expect(EMPTY_INBOX).toBe("Nothing needs you.");
    expect(inboxView(input({ runningWorkers: 0 })).empty).toBe("Nothing needs you.");
    expect(inboxView(input({ runningWorkers: 1 })).empty).toBe("Nothing needs you. 1 Worker is running.");
    expect(emptySentence(3)).toBe("Nothing needs you. 3 Workers are running.");
  });

  it("is not empty while a decision, an alert or a card settled here is shown", () => {
    expect(inboxView(input({ decisions: [question("req-A", 1, 1)] })).empty).toBeNull();
    expect(inboxView(input({ alerts: [alert("permission-waiting", "wrk-1", 3)] })).empty).toBeNull();
    const answered = answerDecision(question("req-A", 1, 1), { via: "inbox", optionKey: "c", words: null, at: minutesAgo(0) });
    if (!answered.ok) throw new Error("fixture");
    expect(inboxView(input({ settledHere: [answered.decision] })).empty).toBeNull();
  });

  it("has Decided for you empty while nothing was decided for the owner, and headings with counts", () => {
    expect(inboxView(input({ decisions: [question("req-A", 1, 1)] })).decidedForYou).toEqual({ count: 0, rows: [], empty: DECIDED_FOR_YOU_EMPTY, truncated: false });
    expect(DECIDED_FOR_YOU_EMPTY).toBe("Nothing was decided for you since you last looked.");
    expect(sectionHeading("Needs you", 2)).toBe("Needs you · 2");
    expect(sectionHeading("Decided for you", 1)).toBe("Decided for you · 1");
    expect(sectionHeading("Alerts", 0)).toBe("Alerts · 0");
  });

  it("polls every five seconds (the surface reads only while the Inbox shows)", () => {
    expect(INBOX_POLL_MS).toBe(5_000);
  });
});

describe("the Inbox tab and sidebar share the attention count", () => {
  it("counts only the open decisions and alerts supplied by their Inbox RPCs", () => {
    expect(inboxAttentionCount([question("req-A", 1, 1), question("req-A", 2, 2)], [alert("permission-waiting", "wrk-1", 3)])).toBe(3);
    expect(inboxAttentionCount([], [])).toBe(0);
  });

  it("counts the unsettled decisions and the alerts, follow-ups included", () => {
    const shown = inboxView(
      input({
        decisions: [question("req-A", 1, 10), makeDecision({ ...question("req-A", 2, 5), status: "needs-confirmation", needsConfirmation: { via: "chat-worker", at: minutesAgo(1) } })],
        alerts: [alert("permission-waiting", "wrk-1", 3), alert("turn-replaced", "wrk-2", 1)],
        incidents: [incident({ id: "fb-000000000e01", role: "reviewer", status: "switched", decidedAt: minutesAgo(10) })],
      }),
    );
    expect([shown.needsYou.count, shown.alerts.count, shown.count]).toEqual([2, 3, 5]);
  });

  it("labels the tab \"Inbox 5\", says it aloud, and shows no number when nothing needs the owner or nothing was read", () => {
    expect(inboxTab(5)).toEqual({ key: "inbox", label: "Inbox", count: 5, hint: "5 items need you" });
    expect(inboxTab(1).hint).toBe("1 item needs you");
    expect(inboxTab(0)).toEqual({ key: "inbox", label: "Inbox", hint: "nothing needs you" });
    expect(inboxTab(null)).toEqual({ key: "inbox", label: "Inbox" });
    const nodes = renderTree(
      StatusTabs({ tabs: [inboxTab(5), { key: "projects", label: "Projects" }, { key: "settings", label: "Settings" }, { key: "tools", label: "Tools & skills" }], selected: "inbox", onSelect: noop, styles }),
    );
    expect(texts(nodes)).toEqual(["Inbox 5", "Projects", "Settings", "Tools & skills"]);
    expect(pressables(nodes).map((node) => [node.props["accessibilityRole"], node.props["accessibilityLabel"]])).toEqual([
      ["tab", "Inbox: 5 items need you"],
      ["tab", "Projects"],
      ["tab", "Settings"],
      ["tab", "Tools & skills"],
    ]);
  });
});

describe("the Inbox's decision cards", () => {
  const cardOf = (decision: Decision, ui: DecisionUi = DECISION_UI_IDLE) => {
    const item = needsYouGroups(input({ decisions: [decision] }))[0]!.items[0]!;
    return decisionCardView({ card: item.card, lookup: { state: "found", decision: item.decision }, agents: [], ui, cardAt: new Date(decision.askedAt), now: NOW });
  };
  const draw = (shown: ReturnType<typeof cardOf>, ui: DecisionUi = DECISION_UI_IDLE, handlers: Record<string, unknown> = {}) =>
    renderTree(
      DecisionCardBody({
        view: shown,
        ui,
        detailsOpen: false,
        onToggleDetails: noop,
        onChoose: noop,
        onOpenWords: noop,
        onWords: noop,
        onSendWords: noop,
        onCancel: noop,
        onConfirm: noop,
        onCloseInChat: noop,
        text: "",
        styles,
        theme,
        compact: true,
        ...handlers,
      }),
    );

  it("offers the options and Own words… beside Keep open / Close as answered on a decision that needs confirmation", () => {
    const decision = markNeedsConfirmation(question("req-A", 1, 10), { via: "chat-worker", at: minutesAgo(2) });
    if (!decision.ok) throw new Error("fixture");
    const shown = cardOf(decision.decision);
    expect([shown.confirmChat, shown.ownWords]).toEqual([true, true]);
    expect(shown.options.map((option) => option.key)).toEqual(decision.decision.options.map((option) => option.key));
    const onCloseInChat = vi.fn();
    const nodes = draw(shown, DECISION_UI_IDLE, { onCloseInChat });
    // The options, then Own words…, then Keep open and Close as answered.
    const [keep, close] = pressables(nodes).slice(shown.options.length + 1);
    expect([keep!.props["accessibilityLabel"], close!.props["accessibilityLabel"]]).toEqual(["Keep the decision open", "Close the decision as answered"]);
    expect(texts(nodes)).toEqual(expect.arrayContaining(["Needs confirmation", "Keep open", "Close as answered"]));
    (keep!.props["onPress"] as () => void)();
    (close!.props["onPress"] as () => void)();
    expect(onCloseInChat.mock.calls).toEqual([[false], [true]]);
  });

  it("asks for confirmation only for release, data, security and cost effects (X-4)", () => {
    // push/publish/deploy = release; real-data/migration = data; then security and cost.
    expect([...CONFIRM_EFFECTS].sort()).toEqual(["cost", "deploy", "migration", "publish", "push", "real-data", "security"].sort());
    for (const effect of EFFECTS) {
      const decision = question("req-A", 1, 1, {
        options: [
          { key: "a", label: "Do it", recommended: true, effects: [effect] },
          { key: "b", label: "Hold", recommended: false, effects: ["none"] },
        ],
      });
      const risky = (CONFIRM_EFFECTS as readonly Effect[]).includes(effect);
      expect(choiceNeedsConfirmation(decision, { optionKey: "a" }), effect).toBe(risky);
      expect(cardOf(decision).options[0]!.confirm, effect).toBe(risky);
      expect(choiceNeedsConfirmation(decision, { optionKey: "b" }), effect).toBe(false);
    }
  });

  it("shows the confirmation in place with Cancel first and as the default", () => {
    const decision = question("req-A", 1, 1);
    const ui = { ...DECISION_UI_IDLE, confirming: "a" };
    const shown = cardOf(decision, ui);
    expect(shown.confirm).toMatchObject({ confirmLabel: "Confirm and send", cancelLabel: "Cancel", defaultAction: "cancel" });
    expect(shown.options).toEqual([]);
    expect(pressables(draw(shown, ui)).map((node) => node.props["accessibilityLabel"]).slice(0, 2)).toEqual(["Cancel", "Confirm and send"]);
  });
});

describe("Alerts", () => {
  it("lists open alerts in ALERT_KINDS order, oldest first within a kind", () => {
    const alerts = [
      alert("fallback-failed", "f:fb-000000000d01", 1),
      alert("permission-waiting", "wrk-2", 5),
      alert("permission-waiting", "wrk-1", 9),
      alert("request-stalled", "req-A", 2),
      alert("turn-replaced", "wrk-3", 30, { clearedAt: minutesAgo(1) }),
    ];
    expect(orderedAlerts(alerts).map((entry) => `${entry.kind}:${entry.subject}`)).toEqual([
      "request-stalled:req-A",
      "permission-waiting:wrk-1",
      "permission-waiting:wrk-2",
      "fallback-failed:f:fb-000000000d01",
    ]);
    expect(ALERT_KINDS[0]).toBe("request-stalled");
  });

  it("says what happened and where, keeps ids and detail for Details, and offers what the surface can open", () => {
    // ADR-053 removed the `danger` kind (the Worker watch): a live Worker alert carries the same row.
    const row = alertRowOf(alert("permission-waiting", "wrk-9", 12, { detail: "Bash: npm publish" }), input());
    expect(row).toMatchObject({ tone: "warning", text: "A Worker is waiting for a permission · shop", time: "12 min ago" });
    expect(row.text).not.toContain("wrk-9");
    expect(row.details).toEqual(["Bash: npm publish", `Alert: permission-waiting:${DECISION_WS}:wrk-9`, `Since: ${minutesAgo(12)}`]);
    expect(row.action).toEqual({ kind: "open-agent", agentId: "wrk-9", label: "Open Worker", accessibilityLabel: "Open the Worker" });
    expect(alertRowOf(alert("request-stalled", "req-A", 3), input()).action).toMatchObject({ kind: "open-project", workspaceId: DECISION_WS });
    // A host without navigation offers nothing it cannot run.
    expect(alertRowOf(alert("turn-replaced", "wrk-1", 3), input({ can: { openAgent: false, openWorkspace: false } })).action).toBeNull();
    expect(alertRowOf(alert("pairing-mismatch", "a-1", 3, { workspaceId: null }), input()).text).toBe("An agent was created by the wrong role · no project");
  });

  it("offers to replace a Manager on older instructions, and only to open a Worker or a Reviewer", () => {
    expect(alertRowOf(alert("outdated-agent", "mgr-1", 3, { role: "manager" }), input()).action).toEqual({
      kind: "replace-manager",
      workspaceId: DECISION_WS,
      label: "Replace Manager",
      accessibilityLabel: "Replace the Beads Manager with one on the current instructions",
    });
    expect(alertRowOf(alert("outdated-agent", "wrk-1", 3, { role: "worker" }), input()).action).toMatchObject({ kind: "open-agent", agentId: "wrk-1" });
    // Without a project there is nothing to ensure a Manager in; without a role it is only opened.
    expect(alertRowOf(alert("outdated-agent", "mgr-1", 3, { role: "manager", workspaceId: null }), input()).action).toMatchObject({ kind: "open-agent" });
    expect(alertRowOf(alert("outdated-agent", "mgr-1", 3), input()).action).toMatchObject({ kind: "open-agent" });
  });

  it("replaces an outdated Main through its mission, and opens the mission's Main from an extra Manager (missions design §3.6)", () => {
    expect(alertRowOf(alert("outdated-agent", "main-1", 3, { missionId: "mis-0123456789" }), input()).action).toEqual({
      kind: "open-main",
      missionId: "mis-0123456789",
      replace: true,
      label: "Replace Main",
      accessibilityLabel: "Replace the mission's Main with one on the current instructions",
    });
    expect(alertRowOf(alert("outdated-agent", "mgr-extra", 3, { role: "manager", missionId: "mis-0123456789" }), input()).action).toEqual({
      kind: "open-main",
      missionId: "mis-0123456789",
      replace: false,
      label: "Open Main",
      accessibilityLabel: "Open the Main of this project's mission",
    });
  });

  it("names a request whose ask another project leaves unanswered, after request-stalled, and opens its project (design §7.17.5)", () => {
    const detail = "peer-000000000001: project wks_b has not taken it for 10 minutes";
    const row = alertRowOf(alert("peer-unanswered", "req-20261009T100000Z", 3, { detail }), input());
    expect(row.what).toBe("Another project has not answered an ask");
    expect(row.tone).toBe("warning");
    expect(row.action).toMatchObject({ kind: "open-project", workspaceId: DECISION_WS });
    expect(row.details[0]).toBe(detail);
    expect(ALERT_KINDS.indexOf("peer-unanswered")).toBe(ALERT_KINDS.indexOf("request-stalled") + 1);
  });
});

describe("fallback follow-ups (cards review)", () => {
  it("shows what became of the incident under a fallback card settled here: a new Beads Manager, with a way to open it", () => {
    const managerIncident = incident({ role: "manager", status: "switched", replacementId: "mgr-2", requestId: null, decidedAt: minutesAgo(1) });
    const decision = fallbackDecision(managerIncident.id);
    const shown = inboxView(input({ settledHere: [decision], incidents: [managerIncident] }));
    const item = shown.needsYou.groups[0]!.items[0]!;
    expect(item.outcome).toEqual({
      text: "A new Beads Manager is running on Codex · gpt-5.6-sol.",
      tone: "success",
      action: { kind: "open-agent", agentId: "mgr-2", label: "Open new Manager", accessibilityLabel: "Open the new Manager" },
    });
    // The same decision still open has no outcome yet.
    const open = { ...decision, status: "open" as const, answer: null, grant: null, settledAt: null, delivery: null };
    expect(inboxView(input({ decisions: [open], incidents: [managerIncident] })).needsYou.groups[0]!.items[0]!.outcome).toBeNull();
  });

  it("offers Resend under a switched Reviewer whose replacement never appeared, and not twice in Alerts", () => {
    const reviewer = incident({ role: "reviewer", status: "switched", decidedAt: minutesAgo(1), parentId: "wrk-1" });
    const shown = inboxView(input({ settledHere: [fallbackDecision(reviewer.id)], incidents: [reviewer] }));
    expect(shown.needsYou.groups[0]!.items[0]!.outcome).toMatchObject({ tone: "warning", action: { kind: "resend", incidentId: reviewer.id, label: "Resend to Worker" } });
    expect(shown.alerts.rows).toEqual([]);
  });

  it("follows up a switched Reviewer in Alerts for a day, until its replacement appears", () => {
    const recent = incident({ id: "fb-000000000e01", role: "reviewer", status: "switched", decidedAt: minutesAgo(60) });
    const old = incident({ id: "fb-000000000e02", role: "reviewer", status: "switched", decidedAt: new Date(NOW.getTime() - RESEND_FOLLOW_UP_MS - 60_000).toISOString() });
    const replaced = incident({ id: "fb-000000000e03", role: "reviewer", status: "switched", decidedAt: minutesAgo(5), replacementId: "rev-2" });
    const worker = incident({ id: "fb-000000000e04", role: "worker", status: "switched", decidedAt: minutesAgo(5) });
    const rows = resendFollowUps([recent, old, replaced, worker], new Set(), input());
    expect(rows.map((row) => row.key)).toEqual(["resend:fb-000000000e01"]);
    expect(rows[0]).toMatchObject({ text: "The new Reviewer has not appeared · shop", time: "1 h ago", action: { kind: "resend", incidentId: recent.id } });
    expect(rows[0]!.text).not.toContain("fb-");
    expect(rows[0]!.details).toContain(`Incident: ${recent.id}`);
  });

  it("words every other outcome", () => {
    const decision = fallbackDecision("fb-000000000d01");
    const at = (overrides: Partial<FallbackIncident>) => fallbackOutcomeOf(incident(overrides), decision, input())?.text ?? null;
    expect(at({ status: "switched", replacementId: "wrk-2" })).toBe("A new Worker is running on Codex · gpt-5.6-sol.");
    expect(at({ status: "dismissed" })).toBe("Recorded: you handle it.");
    expect(at({ status: "resumed" })).toBe("The limit reset and the Worker was asked to carry on.");
    expect(at({ status: "exhausted" })).toBe("No fallback was left to switch to.");
    expect(at({ status: "failed", error: "no slot" })).toBe("The fallback failed: no slot");
    expect(at({ status: "waiting", waitUntil: "not a time" })).toBe("Waiting for the usage reset; then the Worker carries on.");
    expect(at({ status: "pending" })).toBeNull();
    expect(fallbackOutcomeOf(incident({ status: "pending" }), { ...decision, delivery: { ...decision.delivery!, outcome: "failed" } }, input())?.tone).toBe("danger");
    expect(fallbackOutcomeOf(undefined, decision, input())).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The hook-free pieces, drawn.
// ---------------------------------------------------------------------------

describe("the drawn Inbox pieces", () => {
  // ADR-053 removed the `stuck` kind: a live Worker alert (warning tone, opens the Worker) is drawn instead.
  const row = alertRowOf(alert("permission-waiting", "wrk-1", 4, { detail: "Bash: npm test" }), input());

  it("draws an alert as one line with its time and action; the detail only when opened", () => {
    const onToggle = vi.fn();
    const onRun = vi.fn();
    const closed = renderTree(AlertRow({ row, expanded: false, onToggle, onRun, resend: undefined, compact: false, styles, theme }));
    expect(texts(closed)).toEqual(["A Worker is waiting for a permission · 4 min ago", "A Worker is waiting for a permission", " · 4 min ago", "Open Worker"]);
    const [toggle, action] = pressables(closed);
    expect(toggle!.props["accessibilityLabel"]).toBe("A Worker is waiting for a permission · shop, 4 min ago. Show the details");
    expect(toggle!.props["accessibilityState"]).toEqual({ expanded: false });
    expect(action!.props["accessibilityLabel"]).toBe("Open the Worker");
    (toggle!.props["onPress"] as () => void)();
    (action!.props["onPress"] as () => void)();
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onRun).toHaveBeenCalledWith(row.action);
    // The icon takes the alert's tone from the theme; the bar stays calm (muted).
    expect(allNodes(closed).find((node) => node.type === "Icon")!.props).toMatchObject({ size: 16, color: "#statusWarning" });
    const bar = (closed[0] as RNode).children.at(-1) as RNode;
    expect(bar.props["style"]).toMatchObject({ position: "absolute", width: 3, backgroundColor: "#foregroundMuted" });

    const open = renderTree(AlertRow({ row, expanded: true, onToggle, onRun, resend: undefined, compact: false, styles, theme }));
    expect(texts(open)).toEqual(expect.arrayContaining(["Bash: npm test", `Alert: permission-waiting:${DECISION_WS}:wrk-1`]));
  });

  it("puts the action under the line on a phone and at its end on a wide screen", () => {
    const lineOf = (compact: boolean) =>
      (renderTree(AlertRow({ row, expanded: false, onToggle: noop, onRun: noop, resend: undefined, compact, styles, theme }))[0] as RNode).children[0] as RNode;
    expect(lineOf(true).props["style"]).toMatchObject({ flexDirection: "column" });
    expect(lineOf(false).props["style"]).toMatchObject({ flexDirection: "row" });
  });

  it("greys out a Resend in flight and shows its error", () => {
    const followUp = resendFollowUps([incident({ role: "reviewer", status: "switched", decidedAt: minutesAgo(3) })], new Set(), input())[0]!;
    const busy = renderTree(AlertRow({ row: followUp, expanded: false, onToggle: noop, onRun: noop, resend: { busy: true, error: null }, compact: true, styles, theme }));
    const button = pressables(busy)[1]!;
    expect(button.props["disabled"]).toBe(true);
    expect(button.props["accessibilityState"]).toEqual({ disabled: true, busy: true });
    expect(texts(busy)).toContain("Sending…");
    const failed = renderTree(AlertRow({ row: followUp, expanded: false, onToggle: noop, onRun: noop, resend: { busy: false, error: "Could not resend: E_X" }, compact: true, styles, theme }));
    expect(texts(failed)).toContain("Could not resend: E_X");
  });

  it("draws the empty Inbox as its sentence and a way to Missions", () => {
    const onOpenWork = vi.fn();
    const nodes = renderTree(EmptyInbox({ sentence: emptySentence(2), onOpenWork, styles }));
    expect(texts(nodes)).toEqual(["Nothing needs you. 2 Workers are running.", "Open Missions"]);
    const [work] = pressables(nodes);
    expect(work!.props["accessibilityRole"]).toBe("button");
    (work!.props["onPress"] as () => void)();
    expect(onOpenWork).toHaveBeenCalledOnce();
  });

  it("draws a fallback outcome with its action", () => {
    const onRun = vi.fn();
    const outcome = { text: "A new Beads Manager is running.", tone: "success", action: { kind: "open-agent", agentId: "mgr-2", label: "Open new Manager", accessibilityLabel: "Open the new Manager" } };
    const nodes = renderTree(OutcomeLine({ outcome, resend: undefined, onRun, styles, theme }));
    expect(texts(nodes)).toEqual(["A new Beads Manager is running.", "Open new Manager"]);
    (pressables(nodes)[0]!.props["onPress"] as () => void)();
    expect(onRun).toHaveBeenCalledWith(outcome.action);
    const plain = renderTree(InboxActionButton({ action: outcome.action, busy: false, onRun, styles }));
    expect(pressables(plain)[0]!.props["accessibilityState"]).toEqual({ disabled: false, busy: false });
  });
});

// ---------------------------------------------------------------------------
// Decided for you (autonomy design §B.7; ADR-053 decision 3).
// ---------------------------------------------------------------------------

describe("Decided for you: what a mission's Main answered since the owner last looked", () => {
  const SCOPE: DecisionOption[] = [
    { key: "a", label: "dd/mm/yyyy", recommended: true, effects: ["none"] },
    { key: "b", label: "yyyy-mm-dd", recommended: false, effects: ["commit"] },
  ];
  const MAIN_REASON = "Day first, as the mission's charter says.";

  /** A scope question of req-A answered for the owner — by the request's Main unless told otherwise. */
  function decided(n: number, answeredMinutesAgo: number, answer: Partial<AnswerInput> = {}, overrides: Partial<Decision> = {}): Decision {
    const open = question("req-A", n, 60, { question: "Which date format on the invoices?", subject: "date-format", class: "scope", options: SCOPE, prediction: openingPrediction(SCOPE), ...overrides });
    const result = answerDecision(open, { by: "main", via: "main", optionKey: "a", class: "scope", reason: MAIN_REASON, at: minutesAgo(answeredMinutesAgo), ...answer });
    if (!result.ok) throw new Error(result.message);
    return result.decision;
  }
  const byMain = decided(1, 2);
  const byMainEarlier = decided(2, 5, { reason: "Day first, as the owner writes." });
  /** Answers of retired answerers (ADR-053 decision 3), as older builds stored them. */
  const byPolicy = decided(3, 3, { by: "policy", via: "inbox", reason: "The recommended option: scope is delegated to it in this project" });
  const byPrecedent = decided(4, 4, { by: "precedent", precedentId: "p:9f1c", via: "inbox", reason: "The owner's precedent", optionKey: null, words: "Day first, always" });
  const byOrchestrator = storedOrchestratorAnswer(question("req-A", 5, 60, { options: SCOPE }), { optionKey: "a", reason: "Day first.", at: minutesAgo(1) });
  if (!byOrchestrator.ok) throw new Error("fixture");

  it("lists each answer of the Main with what was decided, the project, the Main and the reason, the latest first", () => {
    const section = decidedForYouOf(input({ digest: [byMainEarlier, byMain], digestSince: minutesAgo(30) }));
    expect(section.count).toBe(2);
    expect(section.empty).toBeNull();
    expect(section.rows.map(({ what, where, by, reason, time }) => ({ what, where, by, reason, time }))).toEqual([
      { what: "Which date format on the invoices? → dd/mm/yyyy", where: "shop · the Main", by: "the Main", reason: MAIN_REASON, time: "2 min ago" },
      { what: "Which date format on the invoices? → dd/mm/yyyy", where: "shop · the Main", by: "the Main", reason: "Day first, as the owner writes.", time: "5 min ago" },
    ]);
    expect(section.rows[0]!.accessibilityLabel).toBe("Decided for you: Which date format on the invoices? → dd/mm/yyyy, shop · the Main, 2 min ago");
    // A question's first line only.
    expect(digestRowOf(decided(6, 1, {}, { question: "Merge the fix now?\n\nRecommendation: merge it." }), input()).what).toBe("Merge the fix now? → dd/mm/yyyy");
  });

  it("lists the Main's answers only: never one of a retired answerer — the policy, a precedent, the Orchestrator (ADR-053 decision 3)", () => {
    const section = decidedForYouOf(input({ digest: [byOrchestrator.decision, byMain, byPolicy, byPrecedent], digestSince: minutesAgo(30) }));
    expect(section.rows.map((row) => row.decisionId)).toEqual([byMain.id]);
    expect(decidedForYouOf(input({ digest: [byOrchestrator.decision, byPolicy, byPrecedent] }))).toMatchObject({ count: 0, rows: [], empty: DECIDED_FOR_YOU_EMPTY });
  });

  it("never lists an owner's answer, nor one answered before the owner last looked", () => {
    const owners = answerDecision(question("req-A", 7, 60), { via: "inbox", optionKey: "c", at: minutesAgo(1) });
    if (!owners.ok) throw new Error("fixture");
    const before = decided(8, 45);
    const section = decidedForYouOf(input({ digest: [owners.decision, byMain, before], digestSince: minutesAgo(30) }));
    expect(section.rows.map((row) => row.decisionId)).toEqual([byMain.id]);
    // Never looked before: everything the digest holds that the Main decided for the owner.
    expect(decidedForYouOf(input({ digest: [owners.decision, byMain, before], digestSince: null })).rows.map((row) => row.decisionId)).toEqual([byMain.id, before.id]);
  });

  it("keeps the ids under Details, never in what the owner reads first", () => {
    const row = digestRowOf(byMain, input());
    const face = [row.what, row.where, row.reason ?? "", row.time, row.accessibilityLabel, row.override.state === "offered" ? row.override.accessibilityLabel : row.override.text].join(" ");
    for (const id of [byMain.id, "req-A", "wks_1"]) expect(face).not.toContain(id);
    // ADR-045 decision 1: a step list's acceptance criteria, on a tap.
    const line = { lineId: "line-1", steps: [{ title: "Build the API", acceptance: ["GET /orders answers 200"] }, { title: "Wire the screens", acceptance: ["The page lists them"] }] };
    const lineDetails = digestRowOf({ ...byMain, options: [{ key: "apply", label: "Apply the change", recommended: false, effects: [], action: { kind: "mission-change", missionId: "mis-0123456789", change: { line } } }, ...byMain.options] }, input()).details;
    expect(lineDetails).toEqual(expect.arrayContaining(["Step 1: Build the API", "- GET /orders answers 200", "Step 2: Wire the screens", "- The page lists them"]));
    expect(row.details).toEqual(["Decision: q:req-A:Q1", "Request: req-A", "Class: scope", `Answered: ${minutesAgo(2)}`]);
  });

  it("offers Override (an r: card); once overridden, says the owner's answer is awaited in Needs you, then only that it was overridden", () => {
    expect(digestRowOf(byMain, input()).override).toEqual({
      state: "offered",
      label: "Override",
      accessibilityLabel: 'Override "Which date format on the invoices?": it comes back to you as a question, and your answer replaces this one',
    });
    const overridden: Decision = { ...byMain, reversals: [{ kind: "overridden", at: minutesAgo(1), ref: "r:ov-1" }] };
    const override = makeDecision({ id: "r:ov-1", requestId: "req-A", supersedes: byMain.id, askedAt: minutesAgo(1) });
    const waiting = decidedForYouOf(input({ digest: [overridden], decisions: [override] })).rows[0]!;
    expect(waiting.override).toEqual({ state: "waiting", text: OVERRIDE_WAITING, tone: "warning" });
    expect(waiting.details).toContain("Override: r:ov-1");
    expect(decidedForYouOf(input({ digest: [overridden], decisions: [] })).rows[0]!.override).toEqual({ state: "done", text: OVERRIDE_DONE, tone: "muted" });
  });

  it("is shown but never counted, keeps the Inbox from reading as empty, and says when more was decided than shown", () => {
    const view = inboxView(input({ digest: [byMain], digestTruncated: true, runningWorkers: 2 }));
    expect(view.decidedForYou).toEqual({ count: 1, rows: [expect.objectContaining({ decisionId: byMain.id })], empty: null, truncated: true });
    expect(view.empty).toBeNull();
    expect(view.count).toBe(0);
    expect(inboxTab(view.count)).toEqual({ key: "inbox", label: "Inbox", hint: "nothing needs you" });
    expect(DECIDED_FOR_YOU_TRUNCATED).toBe("More was decided for you than the Inbox shows; every decision stays on its card in the Worker's chat.");
    expect(inboxView(input({ digest: [] })).decidedForYou.empty).toBe(DECIDED_FOR_YOU_EMPTY);
  });

  it("draws a line with its reason and Override; the ids only when opened", () => {
    const row = digestRowOf(byMain, input());
    const onToggle = vi.fn();
    const onOverride = vi.fn();
    const closed = renderTree(DigestRowView({ row, expanded: false, onToggle, onOverride, state: undefined, compact: false, styles, theme }));
    // The mockup's line: "<project> · <what> → <answer>" and, muted, ", by <who>"; the reason and the time once opened.
    expect(texts(closed)).toEqual(["shop · Which date format on the invoices? → dd/mm/yyyy, by the Main", ", by the Main", "Override"]);
    expect(allNodes(closed).find((node) => node.type === "Icon")!.props).toMatchObject({ name: "Check", color: "#accent" });
    expect(texts(closed).join(" ")).not.toContain(byMain.id);
    const [toggle, override] = pressables(closed);
    expect(toggle!.props["accessibilityLabel"]).toBe(`${row.accessibilityLabel}. Show the details`);
    expect(toggle!.props["accessibilityRole"]).toBe("button");
    expect(override!.props["accessibilityRole"]).toBe("button");
    expect(override!.props["accessibilityLabel"]).toBe(row.override.state === "offered" ? row.override.accessibilityLabel : "");
    (toggle!.props["onPress"] as () => void)();
    (override!.props["onPress"] as () => void)();
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onOverride).toHaveBeenCalledWith(byMain.id);

    const open = renderTree(DigestRowView({ row, expanded: true, onToggle, onOverride, state: undefined, compact: false, styles, theme }));
    expect(texts(open)).toEqual(expect.arrayContaining([MAIN_REASON, "2 min ago · the Main", `Decision: ${byMain.id}`, "Request: req-A", "Class: scope"]));
    // No Why? and no outcome line: the Orchestrator's interventions are gone (ADR-053 decision 1).
    expect(texts(open)).not.toContain("Why?");
  });

  it("puts Override under the line on a phone and at its end on a wide screen; greys it while it runs and says a failure", () => {
    const row = digestRowOf(byMain, input());
    const lineOf = (compact: boolean) =>
      (renderTree(DigestRowView({ row, expanded: false, onToggle: noop, onOverride: noop, state: undefined, compact, styles, theme }))[0] as RNode).children[0] as RNode;
    expect(lineOf(true).props["style"]).toMatchObject({ flexDirection: "column" });
    expect(lineOf(false).props["style"]).toMatchObject({ flexDirection: "row" });

    const busy = renderTree(DigestRowView({ row, expanded: false, onToggle: noop, onOverride: noop, state: { busy: true, error: null }, compact: true, styles, theme }));
    const button = pressables(busy)[1]!;
    expect(button.props["disabled"]).toBe(true);
    expect(button.props["accessibilityState"]).toEqual({ disabled: true, busy: true });
    expect(texts(busy)).toContain("Overriding…");
    const failed = renderTree(DigestRowView({ row, expanded: false, onToggle: noop, onOverride: noop, state: { busy: false, error: "Could not override: E_X" }, compact: true, styles, theme }));
    expect(texts(failed)).toContain("Could not override: E_X");

    const overridden = digestRowOf({ ...byMain, reversals: [{ kind: "overridden", at: minutesAgo(1), ref: "r:ov-1" }] }, input(), new Set(["r:ov-1"]));
    const waiting = renderTree(DigestRowView({ row: overridden, expanded: false, onToggle: noop, onOverride: noop, state: undefined, compact: true, styles, theme }));
    expect(pressables(waiting)).toHaveLength(1);
    expect(texts(waiting)).toContain(OVERRIDE_WAITING);
  });

  it("draws the override in Needs you as the owner's decision, saying what it corrects", () => {
    const override = makeDecision({ id: "r:ov-1", requestId: "req-A", supersedes: byMain.id, subject: "date-format", options: SCOPE, askedAt: minutesAgo(1) });
    const item = needsYouGroups(input({ decisions: [override] }))[0]!.items[0]!;
    const shown = decisionCardView({ card: item.card, lookup: { state: "found", decision: override }, agents: [], ui: DECISION_UI_IDLE, cardAt: new Date(override.askedAt), now: NOW });
    expect(shown.frame.body).toEqual([OVERRIDE_CARD_LINE]);
    expect(shown.options.map((option) => option.key)).toEqual(["a", "b"]);
    expect(shown.details).toContain(`Supersedes: ${byMain.id}`);
    // Expired with its request (§A.3), it says so, as a Worker's question does.
    const expired: Decision = { ...override, status: "expired", settledAt: minutesAgo(0) };
    expect(decisionCardView({ card: item.card, lookup: { state: "found", decision: expired }, agents: [], ui: DECISION_UI_IDLE, cardAt: new Date(override.askedAt), now: NOW }).frame.body).toEqual([
      "The request finished.",
    ]);
  });
});

// ADR-053 removed the `writers-observed` kind (no flow raises it); a project alert's
// row is shown here on `rollover-stopped` (ADR-053 decision 6), which opens its project.
describe("a project alert: the rollover-stopped alert (ADR-053 decision 6)", () => {
  const REQUEST = "req-20261009T100000Z";
  const detail = `${REQUEST}: two size continuations in a row made no progress; its Main was told to split the step.`;
  const stopped = alert("rollover-stopped", REQUEST, 6, { detail });

  it("is listed in ALERT_KINDS order: last, after the Worker signals and the role and instruction alerts", () => {
    const listed = orderedAlerts([alert("pairing-mismatch", "a-1", 30), stopped, alert("turn-replaced", "wrk-1", 2), alert("request-stalled", "req-A", 1)]);
    expect(listed.map((entry) => entry.kind)).toEqual(["request-stalled", "pairing-mismatch", "turn-replaced", "rollover-stopped"]);
    expect(ALERT_KINDS.indexOf("rollover-stopped")).toBe(ALERT_KINDS.indexOf("turn-replaced") + 1);
  });

  it("says it in general words with its project and time, opens the project, and keeps the request and ids for Details", () => {
    const row = alertRowOf(stopped, input());
    expect(row).toMatchObject({ tone: "warning", text: "A request's work does not fit one Worker session: its rollovers stopped · shop", time: "6 min ago" });
    expect(row.text).not.toContain(REQUEST);
    expect(row.details).toEqual([detail, `Alert: rollover-stopped:${DECISION_WS}:${REQUEST}`, `Since: ${minutesAgo(6)}`]);
    expect(row.action).toEqual({ kind: "open-project", workspaceId: DECISION_WS, label: "Open project", accessibilityLabel: "Open the project" });
    expect(alertRowOf(stopped, input({ can: { openAgent: true, openWorkspace: false } })).action).toBeNull();
    // Counted in the Inbox tab like every alert.
    expect(inboxView(input({ alerts: [stopped] })).count).toBe(1);
  });

  it("is drawn at both widths: the action under the line on a phone, at its end on a wide screen; the detail only when opened", () => {
    const row = alertRowOf(stopped, input());
    const what = "A request's work does not fit one Worker session: its rollovers stopped";
    for (const compact of [true, false]) {
      const closed = renderTree(AlertRow({ row, expanded: false, onToggle: noop, onRun: noop, resend: undefined, compact, styles, theme }));
      expect(texts(closed), `compact ${compact}`).toEqual([`${what} · 6 min ago`, what, " · 6 min ago", "Open project"]);
      expect(((closed[0] as RNode).children[0] as RNode).props["style"]).toMatchObject({ flexDirection: compact ? "column" : "row" });
      const [toggle, open] = pressables(closed);
      expect(toggle!.props["accessibilityLabel"]).toBe(`${what} · shop, 6 min ago. Show the details`);
      expect(open!.props["accessibilityLabel"]).toBe("Open the project");
      expect(texts(closed)).not.toContain(detail);
      const expanded = renderTree(AlertRow({ row, expanded: true, onToggle: noop, onRun: noop, resend: undefined, compact, styles, theme }));
      expect(texts(expanded)).toEqual(expect.arrayContaining([detail, `Alert: rollover-stopped:${DECISION_WS}:${REQUEST}`]));
    }
  });
});

// ── Stored cards of retired mechanisms (ADR-053 decisions 1, 3 and 4) ───────

describe("a stored card of a retired mechanism: read-only, withdrawn, never waiting on the owner", () => {
  const CHANGE: DecisionOption[] = [
    { key: "apply", label: "Apply", recommended: true, effects: ["none"] },
    { key: "keep", label: "Keep as it is", recommended: false, effects: ["none"] },
  ];
  const plugin = { role: "plugin" as const, agentId: null };
  const orchestrators = makeDecision({ id: "o:4b1f0c2e", requestId: null, askedBy: { role: "orchestrator", agentId: "orch-1" }, askedAt: minutesAgo(8), round: null, options: CHANGE });
  const held = makeDecision({ id: "h:agent-worker:perm-9", askedBy: { role: "plugin", agentId: "agent-worker" }, askedAt: minutesAgo(7), round: null, question: "The Worker asks to run `git push origin main`. Held: git push origin main. Allow it once?" });
  const split = makeDecision({
    id: "m:mis-0123456789:split-1",
    requestId: null,
    askedBy: plugin,
    askedAt: minutesAgo(6),
    round: null,
    options: [{ ...CHANGE[0]!, action: { kind: "mission-split", missionId: "mis-0123456789", split: {} } } as unknown as DecisionOption, CHANGE[1]!],
  });
  const merge = makeDecision({
    id: "m:mis-0123456789:merge-1",
    requestId: null,
    askedBy: plugin,
    askedAt: minutesAgo(5),
    round: null,
    options: [{ ...CHANGE[0]!, action: { kind: "mission-merge", missionId: "mis-0123456789", from: "mis-9876543210" } } as unknown as DecisionOption, CHANGE[1]!],
  });
  const arbitration = makeDecision({
    id: "m:mis-0123456789:arb-1",
    requestId: null,
    askedBy: plugin,
    askedAt: minutesAgo(4),
    round: null,
    options: [{ ...CHANGE[0]!, action: { kind: "arbitration", missionId: "mis-0123456789", arbitrationId: "arb-0123456789", goal: "Ship it" } } as unknown as DecisionOption, CHANGE[1]!],
  });
  // An override of the Orchestrator's decision: its answer would go to the retired Orchestrator.
  const overrideOfOrchestrators = makeDecision({ id: "r:override-of-o", supersedes: orchestrators.id, requestId: null, askedBy: { role: "orchestrator", agentId: "orch-1" }, askedAt: minutesAgo(3), round: null, options: CHANGE });
  const retired = [orchestrators, held, split, merge, arbitration, overrideOfOrchestrators];

  it("is not listed in Needs you nor counted on the tab or the sidebar; a live question beside them still is", () => {
    const live = question("req-A", 1, 2);
    const view = inboxView(input({ decisions: [...retired, live] }));
    expect(view.needsYou.groups.flatMap((group) => group.items.map((item) => item.decision.id))).toEqual([live.id]);
    expect(view.needsYou.count).toBe(1);
    expect(view.count).toBe(1);
    expect(inboxAttentionCount([...retired, live], [])).toBe(1);
    expect(inboxView(input({ decisions: retired })).empty).toBe(EMPTY_INBOX);
  });

  it.each(retired.map((decision) => [decision.id, decision] as const))("%s reads withdrawn wherever it is drawn: no option, no own words, no Ask back, no apply button", (_id, decision) => {
    const card = decisionCardView({ card: decisionCardOf(seedOf(decision), decision.requestId), lookup: { state: "found", decision }, agents: [], ui: DECISION_UI_IDLE, cardAt: new Date(decision.askedAt), now: NOW });
    expect(card.frame.chip).toEqual({ text: "Withdrawn", tone: "muted" });
    expect(card.frame.body).toEqual([RETIRED_CARD_LINE]);
    expect(card.frame.bar).toBeUndefined();
    expect(card).toMatchObject({ options: [], ownWords: false, confirmChat: false, confirm: null, proposal: null, askBack: null });
    const nodes = renderTree(
      DecisionCardBody({
        view: card,
        ui: DECISION_UI_IDLE,
        detailsOpen: false,
        onToggleDetails: noop,
        onChoose: noop,
        onOpenWords: noop,
        onWords: noop,
        onSendWords: noop,
        onCancel: noop,
        onConfirm: noop,
        onCloseInChat: noop,
        onAsk: { open: noop, text: noop, cancel: noop, send: noop },
        text: "",
        styles,
        theme,
        compact: false,
      }),
    );
    // Details is the only thing to press.
    expect(pressables(nodes).map((node) => textOf(node))).toEqual(["Details"]);
  });

  it("keeps a settled one's history read-only: an answered Orchestrator decision has no Ask back", () => {
    const answered = answerDecision(orchestrators, { via: "inbox", optionKey: "keep", words: null, at: minutesAgo(1) });
    if (!answered.ok) throw new Error("fixture");
    const card = decisionCardView({ card: decisionCardOf(seedOf(answered.decision), null), lookup: { state: "found", decision: answered.decision }, agents: [], ui: DECISION_UI_IDLE, cardAt: NOW, now: NOW });
    expect(card.frame.chip).toEqual({ text: "Decided", tone: "success" });
    expect(card).toMatchObject({ options: [], ownWords: false, askBack: null });
  });
});

// ── Needs you as the approved mockup draws it (change-014 fidelity) ─────────

describe("Needs you as project groups, with a filter (change-014 mockup)", () => {
  // A stored held action of the retired boundary (ADR-053 decision 4) waits on nobody: it is in no group.
  const held = makeDecision({ id: "h:agent-worker:perm-9", askedBy: { role: "plugin", agentId: "agent-worker" }, askedAt: minutesAgo(3), round: null });
  const view = inboxView(
    input({
      decisions: [question("req-A", 1, 12), held, question("req-B", 1, 2, { workspaceId: WS2 })],
      // ADR-053 removed `coordination-off` and `stuck`: a project-less pairing-mismatch goes to Other.
      alerts: [alert("request-stalled", "req-A", 9), alert("pairing-mismatch", "a-1", 5, { workspaceId: null }), alert("permission-waiting", "wrk-9", 4, { workspaceId: "wks_gone" })],
    }),
  );

  it("puts each project's decisions and alerts in one group, the project-less alerts last under Other", () => {
    const groups = inboxProjects(view, "all");
    expect(groups.map((group) => [group.label, group.items.length, group.alerts.length, group.open])).toEqual([
      ["shop", 1, 1, 2],
      ["xspace-master-data", 1, 0, 1],
      ["a closed project", 0, 1, 1],
      [OTHER_GROUP, 0, 1, 1],
    ]);
    expect(groups.map(projectHeading)).toEqual(["shop · 2", "xspace-master-data · 1", "a closed project · 1", "Other · 1"]);
    expect(needsYouSummary(groups)).toBe("5 items in 3 projects");
  });

  it("filters to the open decisions or the alerts, dropping a group left empty; no held action is left to filter to", () => {
    // ADR-053 decision 4: the Actions filter went with the action boundary — it could only ever be empty.
    expect(INBOX_FILTERS.map((filter) => [filter.key, filter.label])).toEqual([
      ["all", "All"],
      ["decisions", "Decisions"],
      ["alerts", "Alerts"],
    ]);
    expect(inboxProjects(view, "all").flatMap((group) => group.items.map((item) => item.decision.id))).not.toContain(held.id);
    expect(inboxProjects(view, "decisions").map((group) => [group.label, group.items.map((item) => item.decision.id)])).toEqual([
      ["shop", ["q:req-A:Q1"]],
      ["xspace-master-data", ["q:req-B:Q1"]],
    ]);
    expect(inboxProjects(view, "alerts").map((group) => [group.label, group.items.length, group.alerts.length])).toEqual([
      ["shop", 0, 1],
      ["a closed project", 0, 1],
      [OTHER_GROUP, 0, 1],
    ]);
  });

  it("names the Decided-for-you section with what it holds", () => {
    expect(decidedHeading(2)).toBe("Decided for you · since you last looked · 2");
    expect(needsYouSummary([])).toBe("0 items");
  });
});
