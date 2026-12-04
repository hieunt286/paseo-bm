import { describe, expect, it, vi } from "vitest";
import type { BeadRow, BeadStats, MemoryListOutput, MissionGetOutput, MissionSummary } from "../plugin/shared/contracts";
import { ANSWER_SWITCHES } from "../plugin/shared/autonomy";
import {
  ANSWER_SWITCH_LABELS,
  ANSWER_SWITCH_SENTENCES,
  ANSWER_SWITCH_SHORT,
  EMPTY_MISSION_DRAFT,
  READY_SHOWN,
  REQUESTS_SHOWN,
  MAIN_STATE_CHIPS,
  addableReposOf,
  answersConfirmDialog,
  answersNeedConfirmation,
  beadsSourcesOf,
  closeMissionDialog,
  codeAsTyped,
  createInputOf,
  draftAnswersOf,
  laneRowOf,
  memorySourceOf,
  memoryViewOf,
  missionCardOf,
  missionDraftErrors,
  missionListOf,
  missionPageOf,
  mrNumberOf,
  renameInputOf,
  repoBeadsOf,
  repositoriesOf,
  requestRowsOf,
  requestTimeOf,
  revokeIntegrationDialog,
  revokeLocalMergeDialog,
  toggleRepo,
  waitingRowOf,
  type MissionDraft,
} from "../plugin/client/missions-model";
import { localTimeText } from "../plugin/client/format";
import { allNodes, pressables, renderTree, textOf, texts, type RNode } from "./helpers/element-tree";

/**
 * The Missions screen (missions design §10; the approved mockup, artboards
 * A–F): every element of §10.2 and every word of §10.3 from fixture outputs
 * typed by the RPC contracts, the New mission form's validation, and the
 * hook-free pieces (`MissionCard`, `MissionList`, `MissionPageBody`,
 * `NewMissionForm`, `MemoryTable`) expanded with the element-tree helper.
 * The fixtures are the artboards' own data.
 */

// The root tsconfig has no `jsx`, so the .tsx modules load through non-literal specifiers.
const missionsPath = "../plugin/client/missions.tsx";
type Component = (props: Record<string, unknown>) => unknown;
const { MissionCard, MissionList, MissionPageBody, NewMissionForm, MemoryTable, RequestsCard, BeadsCard, PAGE_UI_IDLE } = (await import(missionsPath)) as {
  MissionCard: Component;
  MissionList: Component;
  MissionPageBody: Component;
  NewMissionForm: Component;
  MemoryTable: Component;
  RequestsCard: Component;
  BeadsCard: Component;
  PAGE_UI_IDLE: Record<string, unknown>;
};

const styles = new Proxy({}, { get: (_target, key) => ({ name: String(key) }) });
const theme = { colors: new Proxy({}, { get: (_target, key) => `#${String(key)}` }) };
const noop = () => undefined;
const flat = (style: unknown) => [style].flat(Infinity).reduce<Record<string, unknown>>((all, part) => ({ ...all, ...(part as object) }), {});

// Local times, so the "HH:MM" of the journal and the contracts read the same in every time zone.
const NOW = new Date(2026, 9, 10, 9, 45);
const at = (hours: number, minutes: number) => new Date(2026, 9, 10, hours, minutes).toISOString();

const UI = { workspaceId: "ws-ui", name: "xspace-ai-assistant" };
const BE = { workspaceId: "ws-be", name: "ai-assistant" };

const AIX: MissionSummary = {
  missionId: "mis-0123456789",
  code: "AIX",
  name: "AI Assistant ↔ xOne",
  state: "open",
  createdAt: "2026-10-09T06:00:00.000Z",
  closedAt: null,
  main: { agentId: "main-aix-0001", state: "idle" },
  level: 2,
  delegated: ["proceed", "staffing"],
  answers: "technical",
  repos: [UI, BE],
  liveWorkers: 3,
  requests: 7,
  criteria: { met: 5, total: 11 },
  questions: 2,
};
const ORA: MissionSummary = {
  ...AIX,
  missionId: "mis-1123456789",
  code: "ORA",
  name: "Oracle V0.0.4 fixes",
  main: { agentId: "main-ora-0001", state: "working" },
  repos: [BE],
  liveWorkers: 1,
  requests: 1,
  criteria: { met: 2, total: 3 },
  questions: 0,
};
const PRD1: MissionSummary = {
  ...AIX,
  missionId: "mis-2123456789",
  code: "PRD1",
  name: "PRD for AI Assistant UI",
  state: "closed",
  closedAt: "2026-10-08T15:00:00.000Z",
  main: { agentId: null, state: "none" },
  repos: [UI],
  liveWorkers: 0,
  questions: 0,
};

const criterion = (id: string, text: string, status: "open" | "met" | "dropped" = "open") => ({ id, text, status, at: status === "open" ? null : at(8, 0) });
const PAGE: MissionGetOutput = {
  summary: AIX,
  charter: {
    goal: "The AI Assistant UI chats with the backend, which answers through xOne; the UI never calls xOne directly.",
    nonGoals: ["Shell registration (xspace-shell)", "mobile layout"],
    confirmedAt: "2026-10-09T07:00:00.000Z",
    criteria: [
      criterion("D1", "Chat UI talks to backend endpoint /api/chat", "met"),
      criterion("D2", "N1–N4 business cards rendered", "met"),
      criterion("D6", "N10–N25 platform screens"),
      criterion("D9", "Direct xOne preview", "dropped"),
      ...["D3", "D4", "D5", "D7", "D8", "D10", "D11"].map((id) => criterion(id, `criterion ${id}`)),
    ],
    budget: { requests: null, workers: 4, reviewCalls: null, days: null },
  },
  rows: [
    { repo: UI, requestId: "req-20261009T042844Z", topic: "N10–N25 platform UI", workerId: "0545c7a1234", phase: "working", ownerQuestions: [], links: [{ repo: BE, messages: 3 }] },
    { repo: UI, requestId: "req-20261009T061148Z", topic: "13 English keys", workerId: "0989dc4abcd", phase: "finished", ownerQuestions: [], links: [] },
    { repo: BE, requestId: "req-20261009T064157Z", topic: "Backend for N10–N25", workerId: "733918bffff", phase: "blocked", ownerQuestions: ["Q1"], links: [{ repo: UI, messages: 3 }] },
  ],
  contracts: [
    { id: "C1", title: "GET /api/greeting", provider: BE, consumers: [UI], version: 2, updatedAt: at(9, 41) },
    { id: "C2", title: "403 CAPABILITY_DISABLED", provider: BE, consumers: [UI], version: 1, updatedAt: at(6, 10) },
  ],
  journal: [
    { at: at(9, 41), kind: "contract", by: "main", text: "contract C1 v2 — 400 for a missing name" },
    { at: at(9, 30), kind: "link", by: "main", text: "linked 0545c7a ↔ 733918b about N10–N25 endpoints" },
    { at: at(9, 12), kind: "criterion", by: "main", text: "criterion D2 met — cards render with backend data" },
    { at: at(8, 55), kind: "governor", by: "orchestrator", text: "governor nudge — 4 Workers on docs/01-prd.md" },
    { at: at(8, 40), kind: "plan", by: "main", text: "plan updated — Phase 3 design before code" },
    { at: at(8, 30), kind: "note", by: "main", text: "an older line" },
  ],
  plan: { text: "1. PRD extended (done) · 2. Backend PRD §6.1 (done)", updatedAt: at(8, 40) },
};

const MEMORY: MemoryListOutput = {
  workspaceId: "ws-be",
  name: "ai-assistant",
  total: 42,
  entries: [
    { id: "mem-0000000001", kind: "decision", text: "appCode is fixed to ai-assistant for now", source: "the owner's answer to q:req-20261009T064157Z:Q2", by: { role: "plugin", agentId: null }, at: "2026-10-09T10:00:00.000Z" },
    { id: "mem-0000000002", kind: "contract", text: "403 CAPABILITY_DISABLED when a feature is off (contract 11 §2.1)", source: "contract 11 §2.1", by: { role: "worker", agentId: "733918bffff" }, at: "2026-10-09T10:00:00.000Z" },
    { id: "mem-0000000003", kind: "convention", text: "Local runs send principal JSON, never a raw Bearer", source: "README", by: { role: "worker", agentId: "7d4e9bf0000" }, at: "2026-10-09T10:00:00.000Z" },
    { id: "prec-1", kind: "precedent", text: "The UI never calls xOne directly", source: "all projects", by: { role: "owner", agentId: null }, at: "2026-10-01T10:00:00.000Z" },
  ],
};

const pressByLabel = (nodes: Array<RNode | string>, label: string) => {
  const node = pressables(nodes).find((entry) => (entry.props["accessibilityLabel"] ?? textOf(entry)) === label);
  expect(node, label).toBeDefined();
  (node!.props["onPress"] as () => void)();
};

describe("the words of the Missions screen (missions design §10.3)", () => {
  it("names the switch's three positions (ADR-053 decision 3): the cells, one sentence each, the list card's short words", () => {
    expect(ANSWER_SWITCH_LABELS).toEqual({ owner: "You", technical: "Main: technical", effects: "Main: technical + effects" });
    expect(ANSWER_SWITCH_SENTENCES).toEqual({
      owner: "You answer every Worker question.",
      technical: "The Main answers scope inside the goal, preference and reversible-technical questions, with a choice that has no effect; you answer the rest.",
      effects: "The Main also answers security, data, release, cost, dependency and environment questions, only with a choice that has no effect. Choices with effects stay yours.",
    });
    expect(ANSWER_SWITCH_SHORT).toEqual({ owner: "You answer all", technical: "Main answers technical", effects: "Main answers technical + effects" });
    // No level words left.
    for (const answers of ANSWER_SWITCHES) expect(`${ANSWER_SWITCH_LABELS[answers]} ${ANSWER_SWITCH_SENTENCES[answers]}`).not.toMatch(/level/i);
  });

  it("says the Main's state as a chip: idle success, working accent, stopped danger, none muted", () => {
    expect(MAIN_STATE_CHIPS).toEqual({
      idle: { text: "Main idle", tone: "success" },
      working: { text: "Main working", tone: "info" },
      stopped: { text: "Main stopped", tone: "danger" },
      none: { text: "No Main", tone: "muted" },
    });
  });
});

describe("the list card (artboards A and C; §10.2)", () => {
  it("shows the code, name, Main, who answers, repositories, Workers, progress and questions of an open mission", () => {
    const card = missionCardOf(AIX);
    expect(card).toMatchObject({
      code: "AIX",
      name: "AI Assistant ↔ xOne",
      open: true,
      main: { text: "Main idle", tone: "success" },
      answers: "Main answers technical",
      repos: ["xspace-ai-assistant", "ai-assistant"],
      counts: "3 live Workers · 7 requests",
      criteria: "Done criteria 5 of 11",
      quiet: null,
      closedLine: null,
      phoneLine: "2 repositories · 3 live Workers · Main idle",
    });
    expect(card.progress).toBeCloseTo(5 / 11);
    expect(card.attention).toEqual([{ text: "2 questions for you", tone: "warning" }]);
    expect(card.phoneParts).toEqual([
      { text: "Done 5 of 11", tone: "plain" },
      { text: "2 questions", tone: "warning" },
    ]);
  });

  it("says No questions when there is none, in the singular where it is one", () => {
    const card = missionCardOf(ORA);
    expect(card).toMatchObject({ main: { text: "Main working", tone: "info" }, counts: "1 live Worker · 1 request", quiet: "No questions", attention: [], phoneLine: "1 repository · 1 live Worker · Main working" });
    expect(card.phoneParts).toEqual([{ text: "Done 2 of 3", tone: "plain" }]);
  });

  it("shows a closed mission as closed <date> · <repos>, and lists the open missions first", () => {
    expect(missionCardOf(PRD1)).toMatchObject({ open: false, closedLine: "closed 2026-10-08 · xspace-ai-assistant", main: { text: "No Main" } });
    const list = missionListOf([AIX, ORA, PRD1]);
    expect(list.open.map((card) => card.code)).toEqual(["AIX", "ORA"]);
    expect(list.closed.map((card) => card.code)).toEqual(["PRD1"]);
    expect(missionCardOf({ ...ORA, criteria: { met: 0, total: 0 } }).progress).toBe(0);
  });
});

describe("a mission's page (artboards B and D; §10.2)", () => {
  const page = missionPageOf(PAGE, NOW);

  it("shows the stats: done criteria, live Workers with the budget, questions in the warning tone", () => {
    expect(page.stats).toEqual([
      { label: "Done criteria", short: "Done", value: "5 / 11", shortValue: "5/11", hint: null, tone: "plain" },
      { label: "Live Workers", short: "Workers", value: "3", shortValue: "3", hint: "budget 4", tone: "plain" },
      { label: "Questions for you", short: "For you", value: "2", shortValue: "2", hint: null, tone: "warning" },
    ]);
    expect(missionPageOf({ ...PAGE, summary: { ...AIX, questions: 0 }, charter: { ...PAGE.charter, budget: null } }, NOW).stats.map((stat) => [stat.hint, stat.tone])).toEqual([
      [null, "plain"],
      [null, "plain"],
      [null, "plain"],
    ]);
  });

  it("shows the charter: confirmed date, goal, repositories, non-goals and its criteria", () => {
    expect(page.charter.label).toBe("Charter · confirmed 2026-10-09");
    expect(missionPageOf({ ...PAGE, charter: { ...PAGE.charter, confirmedAt: null } }, NOW).charter.label).toBe("Charter · not confirmed");
    expect(page.charter.goal).toMatch(/^The AI Assistant UI chats/);
    expect(page.charter.repos.map((repo) => repo.name)).toEqual(["xspace-ai-assistant", "ai-assistant"]);
    expect(page.charter.nonGoals).toBe("Shell registration (xspace-shell) · mobile layout");
    expect(page.charter.criteria.slice(0, 4)).toEqual([
      { id: "D1", line: "D1 Chat UI talks to backend endpoint /api/chat", status: "met" },
      { id: "D2", line: "D2 N1–N4 business cards rendered", status: "met" },
      { id: "D6", line: "D6 N10–N25 platform screens", status: "open" },
      { id: "D9", line: "D9 Direct xOne preview — dropped", status: "dropped" },
    ]);
  });

  it("shows who answers Workers' questions (ADR-053 decision 3), and no governor (ADR-053 decision 1)", () => {
    expect(page.answers).toEqual({ value: "technical", sentence: "The Main answers scope inside the goal, preference and reversible-technical questions, with a choice that has no effect; you answer the rest." });
    expect(page).not.toHaveProperty("governor");
    expect(page).not.toHaveProperty("phoneGovernor");
    expect(missionPageOf({ ...PAGE, summary: { ...AIX, answers: "effects" } }, NOW).answers.value).toBe("effects");
    expect(missionPageOf({ ...PAGE, summary: { ...AIX, answers: "owner" } }, NOW).answers.sentence).toBe("You answer every Worker question.");
  });

  it("lists the mission's requests newest first (ADR-053 decision 8): topic, repository, Worker, phase with the owner's questions, tier, time", () => {
    const time = (iso: string) => localTimeText(new Date(iso), NOW);
    expect(page.requests.map((row) => [row.repo, row.request, row.topic, row.worker, row.workerId, row.phase.text, row.phase.tone, row.tier, row.time, row.active])).toEqual([
      ["ai-assistant", "req-…064157Z", "Backend for N10–N25", "733918b", "733918bffff", "blocked · Q1 for you", "warning", "—", time("2026-10-09T06:41:57Z"), true],
      ["xspace-ai-assistant", "req-…061148Z", "13 English keys", "0989dc4", "0989dc4abcd", "finished", "success", "—", time("2026-10-09T06:11:48Z"), false],
      ["xspace-ai-assistant", "req-…042844Z", "N10–N25 platform UI", "0545c7a", "0545c7a1234", "working", "info", "—", time("2026-10-09T04:28:44Z"), true],
    ]);
    // The tier comes with the row (`mission.get`, from the request registry) once a report sized the request.
    const sized = missionPageOf({ ...PAGE, rows: PAGE.rows.map((row, index) => (index === 0 ? { ...row, tier: "Medium" as const } : index === 1 ? { ...row, tier: null } : row)) }, NOW);
    expect(sized.requests.map((row) => row.tier)).toEqual(["—", "—", "Medium"]);
    const stopped = missionPageOf({ ...PAGE, rows: [{ ...PAGE.rows[0]!, phase: "stopped" }] }, NOW);
    expect(stopped.requests[0]!.phase).toEqual({ text: "stopped", tone: "muted" });
    expect(stopped.requests[0]!.active).toBe(false);
  });

  it("shows the contracts, the journal as HH:MM text and the plan, read-only", () => {
    expect(page.contracts).toEqual([
      { id: "C1", title: "C1 GET /api/greeting", parties: "ai-assistant → xspace-ai-assistant", version: "v2 · 09:41" },
      { id: "C2", title: "C2 403 CAPABILITY_DISABLED", parties: "ai-assistant → xspace-ai-assistant", version: "v1 · 06:10" },
    ]);
    expect(page.journal[0]).toEqual({ time: "09:41", text: "contract C1 v2 — 400 for a missing name" });
    expect(page.plan).toEqual({ text: "1. PRD extended (done) · 2. Backend PRD §6.1 (done)", meta: "updated 08:40 by the Main · read-only" });
    expect(missionPageOf({ ...PAGE, plan: { text: "", updatedAt: null } }, NOW).plan).toEqual({ text: "No plan yet.", meta: "not written yet · read-only" });
  });

  it("offers to add the listed projects not in the charter yet", () => {
    expect(addableReposOf([{ id: "ws-ui", name: "xspace-ai-assistant" }, { id: "ws-site", name: "paseo-bm site" }], page.charter.repos)).toEqual([{ id: "ws-site", name: "paseo-bm site" }]);
    // By project too: a repo chosen through another workspace of its project is in the mission (mission-projects.html, artboard N).
    const projects = [
      { id: "ws-ui-root", projectId: "p-ui", name: "xspace-ai-assistant" },
      { id: "project:p-site", projectId: "p-site", name: "paseo-bm-site" },
    ];
    const projectOf = (id: string) => ({ "ws-ui": "p-ui", "ws-be": "p-be" })[id] ?? null;
    expect(addableReposOf(projects, page.charter.repos, projectOf).map((project) => project.id)).toEqual(["project:p-site"]);
  });
});

describe("New mission and Rename (artboard E; §10.2)", () => {
  const valid: MissionDraft = { name: "AI Assistant ↔ xOne", code: "AIX", goal: "", repos: ["ws-ui"], answers: null };

  it("opens empty at where new missions start (ADR-053 decision 3) and refuses a missing name, a bad code and no repository", () => {
    expect(EMPTY_MISSION_DRAFT).toEqual({ name: "", code: "", goal: "", repos: [], answers: null });
    // The form shows the server's start until the owner chooses; technical from a server that does not say.
    expect(draftAnswersOf(EMPTY_MISSION_DRAFT, "effects")).toBe("effects");
    expect(draftAnswersOf(EMPTY_MISSION_DRAFT, "owner")).toBe("owner");
    expect(draftAnswersOf(EMPTY_MISSION_DRAFT, undefined)).toBe("technical");
    expect(draftAnswersOf({ answers: "owner" }, "effects")).toBe("owner");
    expect(missionDraftErrors(EMPTY_MISSION_DRAFT)).toEqual([
      "Name: 1 to 80 characters.",
      "Short code: a capital letter, then 1 to 7 capitals or digits (AIX, ORA2).",
      "Projects: choose at least one.",
    ]);
    expect(missionDraftErrors(valid)).toEqual([]);
    expect(missionDraftErrors({ ...valid, name: "x".repeat(81) })).toEqual(["Name: 1 to 80 characters."]);
    expect(missionDraftErrors({ ...valid, name: "   " })).toEqual(["Name: 1 to 80 characters."]);
    for (const code of ["A", "1AB", "AB-C", "ABCDEFGHI"]) expect(missionDraftErrors({ ...valid, code }), code).toHaveLength(1);
    for (const code of ["AI", "ORA2", "ABCDEFGH"]) expect(missionDraftErrors({ ...valid, code }), code).toEqual([]);
    expect(missionDraftErrors({ ...valid, goal: "g".repeat(4_001) })).toEqual(["Goal: at most 4,000 characters."]);
  });

  it("upper-cases the code as typed and sends the trimmed name, the code, the repositories and a goal only when there is one", () => {
    expect(codeAsTyped("aix 2")).toBe("AIX2");
    expect(codeAsTyped("abcdefghij")).toBe("ABCDEFGH");
    expect(createInputOf({ ...valid, name: "  AIX mission  " })).toEqual({ name: "AIX mission", code: "AIX", repos: ["ws-ui"] });
    expect(createInputOf({ ...valid, goal: " Chat through the backend. " })).toEqual({ name: "AI Assistant ↔ xOne", code: "AIX", repos: ["ws-ui"], goal: "Chat through the backend." });
    // The switch only when the owner chose it: else the server starts the mission where new missions start. Effects was confirmed in the form.
    expect(createInputOf({ ...valid, answers: "owner" })).toEqual({ name: "AI Assistant ↔ xOne", code: "AIX", repos: ["ws-ui"], answers: "owner" });
    expect(createInputOf({ ...valid, answers: "effects" })).toEqual({ name: "AI Assistant ↔ xOne", code: "AIX", repos: ["ws-ui"], answers: "effects", confirmed: true });
    expect(toggleRepo(valid, "ws-be").repos).toEqual(["ws-ui", "ws-be"]);
    expect(toggleRepo(valid, "ws-ui").repos).toEqual([]);
  });

  it("confirms only effects in place, Cancel first, and Close mission likewise", () => {
    expect(ANSWER_SWITCHES.map((answers) => answersNeedConfirmation(answers))).toEqual([false, false, true]);
    const dialog = answersConfirmDialog("AIX");
    expect(dialog).toMatchObject({ title: "Let the Main of AIX answer effect questions?", confirmLabel: "Let the Main answer", cancelLabel: "Cancel", defaultAction: "cancel" });
    expect(answersConfirmDialog(null).title).toBe("Let the Main answer effect questions?");
    // It never claims the Main makes an effect's choice for the owner.
    expect(answersConfirmDialog(null).body).toMatch(/only with a choice that has no effect\. A choice with an effect, a push or a merge request stays yours\./);
    expect(answersConfirmDialog(null).body).not.toMatch(/questions for you/);
    expect(closeMissionDialog("AIX")).toMatchObject({ title: "Close AIX?", confirmLabel: "Close mission", confirmKind: "danger", defaultAction: "cancel" });
  });

  it("renames with only what changed", () => {
    const current = { name: "AI Assistant ↔ xOne", code: "AIX" };
    expect(renameInputOf("mis-0123456789", current, " AI Assistant ↔ xOne ", "AIX")).toBeNull();
    expect(renameInputOf("mis-0123456789", current, "AI Assistant", "AIX")).toEqual({ missionId: "mis-0123456789", name: "AI Assistant" });
    expect(renameInputOf("mis-0123456789", current, "AI Assistant ↔ xOne", "AIX2")).toEqual({ missionId: "mis-0123456789", code: "AIX2" });
  });
});

describe("a project's memory (artboard F; §10.2)", () => {
  it("names each entry's source: the owner's answer, a Worker, a precedent of all projects", () => {
    expect(memoryViewOf(MEMORY)).toEqual({
      title: "Memory · ai-assistant",
      count: "42 entries",
      rows: [
        { id: "mem-0000000001", kind: "decision", text: "appCode is fixed to ai-assistant for now", source: "owner, Q2 · 2026-10-09" },
        { id: "mem-0000000002", kind: "contract", text: "403 CAPABILITY_DISABLED when a feature is off (contract 11 §2.1)", source: "Worker 733918b" },
        { id: "mem-0000000003", kind: "convention", text: "Local runs send principal JSON, never a raw Bearer", source: "Worker 7d4e9bf" },
        { id: "prec-1", kind: "precedent", text: "The UI never calls xOne directly", source: "owner · all projects" },
      ],
    });
    expect(memoryViewOf({ ...MEMORY, total: 1, entries: [] }).count).toBe("1 entry");
    const base = { kind: "fact" as const, at: "2026-10-09T10:00:00.000Z" };
    expect(memorySourceOf({ ...base, source: "Q3", by: { role: "owner", agentId: null } })).toBe("owner, Q3 · 2026-10-09");
    expect(memorySourceOf({ ...base, source: "", by: { role: "main", agentId: "main-aix-0001" } })).toBe("Main main-ai");
    expect(memorySourceOf({ ...base, kind: "precedent", source: "q:req-1:Q4", by: { role: "owner", agentId: null } })).toBe("owner, Q4 · 2026-10-09");
    // A source written by hand that already names the owner or carries the date says neither twice.
    expect(memorySourceOf({ ...base, source: "owner · 2026-10-09", by: { role: "owner", agentId: null } })).toBe("owner · 2026-10-09");
    expect(memorySourceOf({ ...base, source: "Q2 · 2026-10-09", by: { role: "owner", agentId: null } })).toBe("owner, Q2 · 2026-10-09");
    expect(memorySourceOf({ ...base, source: "owner, Q5", by: { role: "owner", agentId: null } })).toBe("owner, Q5 · 2026-10-09");
  });
});

describe("the hook-free pieces of the Missions screen (renderTree)", () => {
  it("draws an open list card with the accent bar, its chips and its progress, and opens the mission when pressed", () => {
    const onOpen = vi.fn();
    const nodes = renderTree(MissionCard({ card: missionCardOf(AIX), compact: false, onOpen, styles, theme }));
    const shown = texts(nodes);
    for (const text of ["AIX", "AI Assistant ↔ xOne", "Main idle", "Main answers technical", "xspace-ai-assistant", "ai-assistant", "3 live Workers · 7 requests", "Done criteria 5 of 11", "2 questions for you"]) {
      expect(shown, text).toContain(text);
    }
    expect(shown.some((text) => /Governor/.test(text))).toBe(false);
    const all = allNodes(nodes);
    expect(all.some((node) => flat(node.props["style"])["width"] === 3 && flat(node.props["style"])["backgroundColor"] === "#accent")).toBe(true);
    expect(all.some((node) => flat(node.props["style"])["height"] === 4 && flat(node.props["style"])["width"] === "45%")).toBe(true);
    // The Main idle chip's square is the success colour.
    expect(all.some((node) => flat(node.props["style"])["width"] === 7 && flat(node.props["style"])["backgroundColor"] === "#statusSuccess")).toBe(true);
    pressByLabel(nodes, "AIX AI Assistant ↔ xOne. Open the mission");
    expect(onOpen).toHaveBeenCalledWith("mis-0123456789");
  });

  it("dims a closed card without the bar, and draws the phone card's lines", () => {
    const closed = renderTree(MissionCard({ card: missionCardOf(PRD1), compact: false, onOpen: noop, styles, theme }));
    expect(flat((closed[0] as RNode).props["style"])).toMatchObject({ opacity: 0.7 });
    expect(allNodes(closed).some((node) => flat(node.props["style"])["width"] === 3)).toBe(false);
    expect(texts(closed)).toContain("closed 2026-10-08 · xspace-ai-assistant");
    const phone = texts(renderTree(MissionCard({ card: missionCardOf(AIX), compact: true, onOpen: noop, styles, theme })));
    expect(phone).toContain("2 repositories · 3 live Workers · Main idle");
    expect(phone).toContain("Done 5 of 11 · 2 questions");
  });

  it("draws the list: the title, New mission, the intro, Open · n and Closed · n; the phone folds the closed ones", () => {
    const list = missionListOf([AIX, ORA, PRD1]);
    const onNew = vi.fn();
    const wide = renderTree(MissionList({ list, error: null, compact: false, closedShown: false, onToggleClosed: noop, onOpen: noop, onNew, styles, theme }));
    const shown = texts(wide);
    for (const text of ["Missions", "New mission", "One Main per goal. A mission spans the repositories it needs; you name it, you close it.", "Open · 2", "Closed · 1", "PRD1"]) expect(shown, text).toContain(text);
    pressByLabel(wide, "New mission");
    expect(onNew).toHaveBeenCalled();
    const onToggleClosed = vi.fn();
    const phone = renderTree(MissionList({ list, error: null, compact: true, closedShown: false, onToggleClosed, onOpen: noop, onNew: noop, styles, theme }));
    expect(texts(phone)).toContain("New");
    expect(texts(phone)).not.toContain("Open · 2");
    expect(texts(phone)).not.toContain("PRD1");
    pressByLabel(phone, "Show the closed missions");
    expect(onToggleClosed).toHaveBeenCalled();
    expect(texts(renderTree(MissionList({ list: null, error: "E_X: down", compact: false, closedShown: false, onToggleClosed: noop, onOpen: noop, onNew: noop, styles, theme })))).toContain("Could not read the missions: E_X: down");
  });

  const actions = () => ({ back: vi.fn(), openMain: vi.fn(), ui: vi.fn(), saveRename: vi.fn(), close: vi.fn(), addRepos: vi.fn(), answers: vi.fn(), confirmAnswers: vi.fn(), memory: vi.fn() });
  const SITE = { id: "ws-site", projectId: "p-site", name: "paseo-bm-site", path: "~/…/self/paseo-plugins/paseo-bm-site", rootPath: "/Users/me/work/self/paseo-plugins/paseo-bm-site", workspaceId: "ws-site" };
  const SHELL = { id: "project:p-shell", projectId: "p-shell", name: "xspace-shell", path: "~/…/dx/frontend/xspace/xspace-shell", rootPath: "/Users/me/work/dx/frontend/xspace/xspace-shell", workspaceId: null };
  const body = (ui: Record<string, unknown>, compact: boolean, on = actions(), view = missionPageOf(PAGE, NOW)) =>
    renderTree(MissionPageBody({ page: view, ui: { ...PAGE_UI_IDLE, ...ui }, addable: [SHELL, SITE], compact, on, styles, theme }));

  it("draws the wide page as artboard B", () => {
    const on = actions();
    const nodes = body({}, false, on);
    const shown = texts(nodes);
    for (const text of [
      "Missions ›", "AIX", "AI Assistant ↔ xOne", "Open Main", "Rename", "Close mission",
      "Done criteria", "5 / 11", "Live Workers", "budget 4", "Questions for you",
      "Charter · confirmed 2026-10-09", "Goal", "Repositories", "+ Add", "Not in this mission", "Shell registration (xspace-shell) · mobile layout",
      "D1 Chat UI talks to backend endpoint /api/chat", "D9 Direct xOne preview — dropped", "+ 7 more",
      "Who answers Workers' questions", "The Main answers scope inside the goal, preference and reversible-technical questions, with a choice that has no effect; you answer the rest.",
      "Requests", "3 · newest first", "Request", "Worker", "Phase", "Tier", "Time", "Backend for N10–N25", "ai-assistant · req-…064157Z", "0545c7a", "blocked · Q1 for you", "Beads", "Reading…",
      "Contracts between repositories", "C1 GET /api/greeting", "v2 · 09:41", "Journal", "09:41", "Plan", "updated 08:40 by the Main · read-only",
    ]) {
      expect(shown, text).toContain(text);
    }
    // No links column: a request's links are the Main's business.
    expect(shown).not.toContain("↔ ai-assistant · 3");
    // No governor (ADR-053 decision 1).
    expect(shown).not.toContain("Governor");
    expect(shown).not.toContain("D3 criterion D3");
    // Five journal lines on a wide page.
    expect(shown).not.toContain("08:30");
    // The switch: three cells, technical filled in the accent.
    const cells = pressables(nodes).filter((node) => node.props["accessibilityRole"] === "radio");
    expect(cells.map((cell) => textOf(cell))).toEqual(["You", "Main: technical", "Main: technical + effects"]);
    expect(cells.map((cell) => (cell.props["accessibilityState"] as { checked: boolean }).checked)).toEqual([false, true, false]);
    expect(flat(cells[1]!.props["style"])).toMatchObject({ backgroundColor: "#accent" });
    (cells[2]!.props["onPress"] as () => void)();
    expect(on.answers).toHaveBeenCalledWith("effects");
    expect(shown).not.toContain("Mission level");
    pressByLabel(nodes, "Show 7 more done criteria");
    expect(on.ui).toHaveBeenCalledWith({ allCriteria: true });
    pressByLabel(nodes, "Open the Main of AIX");
    expect(on.openMain).toHaveBeenCalled();
    pressByLabel(nodes, "ai-assistant. Open its project memory");
    expect(on.memory).toHaveBeenCalledWith("ws-be");
    pressByLabel(nodes, "Back to Missions");
    expect(on.back).toHaveBeenCalled();
  });

  it("shows every criterion, the add picker, the rename fields and the confirmations in place", () => {
    expect(texts(body({ allCriteria: true }, false))).toEqual(expect.arrayContaining(["D11 criterion D11", "Show fewer"]));
    const on = actions();
    // Artboard N: "+ Add" opens the same list — only projects not in the mission —, with Cancel and Add.
    const plusAdd = allNodes(body({}, false, on)).find((node) => node.type === "Text" && textOf(node) === "+ Add")!;
    expect(flat(plusAdd.props["style"])).toMatchObject({ fontSize: 12, color: "#accent" });
    pressByLabel(body({}, false, on), "Add a repository to the mission");
    expect(on.ui).toHaveBeenCalledWith({ adding: true, addChosen: [], addFilter: "" });
    const adding = body({ adding: true }, false, on);
    const shownAdding = texts(adding);
    for (const text of ["xspace-shell", "~/…/dx/frontend/xspace/xspace-shell", "paseo-bm-site", "~/…/self/paseo-plugins/paseo-bm-site", "Cancel", "Add"]) expect(shownAdding, text).toContain(text);
    // Two projects: no "Find a project…" (it shows above six), no header or footnote in the panel.
    expect(allNodes(adding).filter((node) => node.type === "TextInput" && node.props["placeholder"] === "Find a project…")).toHaveLength(0);
    expect(shownAdding.some((text) => text.startsWith("Named as in Paseo's sidebar"))).toBe(false);
    const addButton = (nodes: Array<RNode | string>) => pressables(nodes).find((node) => node.props["accessibilityLabel"] === "Add the chosen projects to the mission")!;
    expect(addButton(adding).props["disabled"]).toBe(true);
    pressByLabel(adding, "paseo-bm-site, ~/…/self/paseo-plugins/paseo-bm-site");
    expect(on.ui).toHaveBeenCalledWith({ addChosen: ["ws-site"] });
    const ticked = body({ adding: true, addChosen: ["ws-site", "project:p-shell"] }, false, on);
    expect(addButton(ticked).props["disabled"]).toBe(false);
    (addButton(ticked).props["onPress"] as () => void)();
    expect(on.addRepos).toHaveBeenCalledWith(["ws-site", "project:p-shell"]);
    pressByLabel(ticked, "Cancel");
    expect(on.ui).toHaveBeenCalledWith({ adding: false, addChosen: [], addFilter: "" });
    expect(texts(renderTree(MissionPageBody({ page: missionPageOf(PAGE, NOW), ui: { ...PAGE_UI_IDLE, adding: true }, addable: [], compact: false, on, styles, theme })))).toContain("Every listed project is in this mission already.");
    const renaming = body({ rename: { name: "AI Assistant", code: "A" } }, false, on);
    const inputs = allNodes(renaming).filter((node) => node.type === "TextInput");
    expect(inputs.map((input) => input.props["value"])).toEqual(["AI Assistant", "A"]);
    expect(texts(renaming)).toContain("Short code: a capital letter, then 1 to 7 capitals or digits (AIX, ORA2).");
    expect(texts(body({ confirm: { kind: "close" } }, false))).toEqual(expect.arrayContaining(["Close AIX?", "Cancel"]));
    expect(texts(body({ confirm: { kind: "answers", answers: "effects" } }, false))).toContain("Let the Main of AIX answer effect questions?");
    expect(texts(body({ error: "Could not close the mission: E_MISSION_INVALID: a Worker runs" }, false))).toContain("Could not close the mission: E_MISSION_INVALID: a Worker runs");
  });

  it("draws the phone page as artboard D: Open Main and ⋯, short stats, the chips that open each part in place", () => {
    const on = actions();
    const nodes = body({}, true, on);
    const shown = texts(nodes);
    for (const text of ["Missions ›", "Open Main", "⋯", "Done", "5/11", "Workers", "For you", "Charter", "Who answers Workers' questions", "The Main answers scope inside the goal, preference and reversible-technical questions, with a choice that has no effect; you answer the rest.", "Contracts · 2", "Journal", "Plan", "Project memory", "Requests", "blocked · Q1 for you", "Beads"]) {
      expect(shown, text).toContain(text);
    }
    expect(shown).not.toContain("Rename");
    expect(shown).not.toContain("+ Add");
    expect(shown).not.toContain("Governor");
    pressByLabel(nodes, "More actions: Rename, Close mission");
    expect(on.ui).toHaveBeenCalledWith({ menu: true });
    expect(texts(body({ menu: true }, true))).toEqual(expect.arrayContaining(["Rename", "Close mission"]));
    pressByLabel(nodes, "Journal");
    expect(on.ui).toHaveBeenCalledWith({ part: "journal" });
    pressByLabel(nodes, "Project memory");
    expect(on.memory).toHaveBeenCalledWith("ws-ui");
    const journal = texts(body({ part: "journal" }, true));
    expect(journal).toEqual(expect.arrayContaining(["‹ AIX", "Journal", "08:30"]));
    expect(journal).not.toContain("Charter");
  });

  it("shows a closed mission's page without its actions", () => {
    const closed = texts(body({}, false, actions(), missionPageOf({ ...PAGE, summary: PRD1 }, NOW)));
    expect(closed).toContain("closed 2026-10-08");
    for (const gone of ["Open Main", "Rename", "Close mission", "+ Add"]) expect(closed).not.toContain(gone);
  });

  // The projects of artboards L and M (mission-projects.html): the mockup's own rows.
  const project = (name: string, folder: string, id = `ws-${name}`) => ({ id, projectId: `p-${name}`, name, path: folder, rootPath: folder.replace("~", "/Users/me"), workspaceId: id.startsWith("project:") ? null : id });
  const PROJECTS = [
    project("xspace-ai-assistant", "~/…/dx/frontend/xspace/xspace-ai-assistant", "ws-ui"),
    project("ai-assistant", "~/…/dx/backends/ai-assistant", "ws-be"),
    project("xspace-shell", "~/…/dx/frontend/xspace/xspace-shell"),
    project("paseo-bm", "~/…/self/paseo-plugins/paseo-bm", "ws-bm"),
    project("paseo-bm-site", "~/…/self/paseo-plugins/paseo-bm-site", "project:p-paseo-bm-site"),
  ];
  const FOOTNOTE = "Named as in Paseo's sidebar; rename a project in Paseo to change its name here. The mission works in each project's own branch and worktree.";
  const filterOf = (nodes: Array<RNode | string>) => allNodes(nodes).filter((node) => node.type === "TextInput" && node.props["placeholder"] === "Find a project…");

  it("draws New mission as artboards E and L: one row per project, a checkbox, the bold name, the folder in mono", () => {
    const onDraft = vi.fn();
    const onCreate = vi.fn();
    const onFilter = vi.fn();
    const props = {
      draft: { name: "AI Assistant ↔ xOne", code: "AIX", goal: "", repos: ["ws-ui", "ws-be"], answers: "technical" as const },
      errors: [],
      projects: PROJECTS,
      filter: "",
      onFilter,
      confirming: null,
      start: null,
      busy: false,
      error: null,
      onDraft,
      onAnswers: noop,
      onConfirmAnswers: noop,
      onCancelAnswers: noop,
      onCancel: noop,
      onCreate,
      compact: false,
      styles,
      theme,
    };
    const nodes = renderTree(NewMissionForm(props));
    const shown = texts(nodes);
    for (const text of [
      "New mission", "Name", "Short code", "Goal (the Main can draft the rest of the charter with you)",
      "Projects · the repositories this mission works in", "2 chosen",
      "xspace-ai-assistant", "~/…/dx/frontend/xspace/xspace-ai-assistant", "ai-assistant", "xspace-shell", "paseo-bm", "paseo-bm-site", "~/…/self/paseo-plugins/paseo-bm-site",
      FOOTNOTE, "Who answers Workers' questions", "The Main answers scope inside the goal, preference and reversible-technical questions, with a choice that has no effect; you answer the rest.", "Cancel", "Create and open Main",
    ]) {
      expect(shown, text).toContain(text);
    }
    // The mockup's order: the header, the rows, the footnote, then who answers.
    expect(shown.indexOf("Projects · the repositories this mission works in")).toBeLessThan(shown.indexOf("xspace-ai-assistant"));
    expect(shown.indexOf("paseo-bm-site")).toBeLessThan(shown.indexOf(FOOTNOTE));
    expect(shown.indexOf(FOOTNOTE)).toBeLessThan(shown.indexOf("Who answers Workers' questions"));
    expect(shown).not.toContain("Repositories");
    // "2 chosen" in the accent; the name bold, the folder mono and muted.
    const chosen = allNodes(nodes).find((node) => node.type === "Text" && textOf(node) === "2 chosen")!;
    expect(flat(chosen.props["style"])).toMatchObject({ color: "#accent", fontSize: 12 });
    const name = allNodes(nodes).find((node) => node.type === "Text" && textOf(node) === "paseo-bm")!;
    expect(flat(name.props["style"])).toMatchObject({ fontSize: 13, fontWeight: "600", color: "#foreground" });
    const folder = allNodes(nodes).find((node) => node.type === "Text" && textOf(node) === "~/…/self/paseo-plugins/paseo-bm")!;
    expect(flat(folder.props["style"])).toMatchObject({ fontSize: 11, color: "#foregroundMuted" });
    expect(flat(folder.props["style"])["fontFamily"]).toBeDefined();
    // Five projects: every row, no "Find a project…" (it shows above six).
    expect(filterOf(nodes)).toHaveLength(0);
    const rows = pressables(nodes).filter((node) => node.props["accessibilityRole"] === "checkbox");
    expect(rows.map((node) => node.props["accessibilityLabel"])).toEqual(PROJECTS.map((entry) => `${entry.name}, ${entry.path}`));
    expect(rows.map((node) => (node.props["accessibilityState"] as { checked: boolean }).checked)).toEqual([true, true, false, false, false]);
    // A ticked box: the accent fill and its tick in the accent's foreground.
    expect(allNodes([rows[0]!]).some((node) => flat(node.props["style"])["backgroundColor"] === "#accent" && flat(node.props["style"])["width"] === 16)).toBe(true);
    expect(texts([rows[0]!])).toContain("✓");
    expect(texts([rows[2]!])).not.toContain("✓");
    (rows[4]!.props["onPress"] as () => void)();
    expect(onDraft).toHaveBeenCalledWith(expect.objectContaining({ repos: ["ws-ui", "ws-be", "project:p-paseo-bm-site"] }));
    (rows[0]!.props["onPress"] as () => void)();
    expect(onDraft).toHaveBeenCalledWith(expect.objectContaining({ repos: ["ws-be"] }));
    const code = allNodes(nodes).filter((node) => node.type === "TextInput")[1]!;
    (code.props["onChangeText"] as (text: string) => void)("ora2");
    expect(onDraft).toHaveBeenCalledWith(expect.objectContaining({ code: "ORA2" }));
    pressByLabel(nodes, "Create and open Main");
    expect(onCreate).toHaveBeenCalled();
    const confirming = texts(renderTree(NewMissionForm({ ...props, confirming: "effects", errors: ["Projects: choose at least one."] })));
    expect(confirming).toEqual(expect.arrayContaining(["Let the Main answer effect questions?", "Let the Main answer", "Projects: choose at least one."]));
    // Review U1: Create waits while effects waits for its confirmation.
    const create = (form: Record<string, unknown>) => pressables(renderTree(NewMissionForm({ ...props, ...form }))).find((node) => textOf(node) === "Create and open Main")!;
    expect(create({ confirming: "effects" }).props["disabled"]).toBe(true);
    expect(create({ confirming: "effects" }).props["accessibilityState"]).toMatchObject({ disabled: true });
    expect(create({}).props["disabled"]).toBe(false);
    expect(texts(renderTree(NewMissionForm({ ...props, busy: true })))).toContain("Creating…");
    // ADR-053 decision 3: before the owner chooses, the switch shows where new missions start.
    const started = renderTree(NewMissionForm({ ...props, draft: { ...props.draft, answers: null }, start: "effects" }));
    expect(texts(started)).toContain("The Main also answers security, data, release, cost, dependency and environment questions, only with a choice that has no effect. Choices with effects stay yours.");
    expect(texts(renderTree(NewMissionForm({ ...props, draft: { ...props.draft, answers: "owner" }, start: "effects" })))).toContain("You answer every Worker question.");
    expect(texts(renderTree(NewMissionForm({ ...props, projects: [] })))).toContain("No project is listed yet.");

    // More than six projects: "Find a project…", filtering by name and folder as typed.
    const many = [...PROJECTS, project("oracle", "~/…/dx/backends/oracle"), project("xone", "~/…/dx/backends/xone")];
    const filtered = renderTree(NewMissionForm({ ...props, projects: many, filter: "backends" }));
    const input = filterOf(filtered);
    expect(input).toHaveLength(1);
    expect(input[0]!.props["value"]).toBe("backends");
    (input[0]!.props["onChangeText"] as (text: string) => void)("xsp");
    expect(onFilter).toHaveBeenCalledWith("xsp");
    expect(pressables(filtered).filter((node) => node.props["accessibilityRole"] === "checkbox").map((node) => node.props["accessibilityLabel"])).toEqual(["ai-assistant, ~/…/dx/backends/ai-assistant", "oracle, ~/…/dx/backends/oracle", "xone, ~/…/dx/backends/xone"]);
    expect(texts(renderTree(NewMissionForm({ ...props, projects: many, filter: "nothing-like-it" })))).toContain("No project matches.");
  });

  it("draws New mission on a phone as artboard M: Projects, N chosen, the first four rows, then + N more", () => {
    const nodes = renderTree(
      NewMissionForm({ draft: { ...EMPTY_MISSION_DRAFT, repos: ["ws-ui", "ws-be"] }, errors: [], projects: PROJECTS, filter: "", onFilter: noop, confirming: null, busy: false, error: null, onDraft: noop, onAnswers: noop, onConfirmAnswers: noop, onCancelAnswers: noop, onCancel: noop, onCreate: noop, compact: true, styles, theme }),
    );
    const shown = texts(nodes);
    for (const text of ["Projects", "2 chosen", "xspace-ai-assistant", "ai-assistant", "xspace-shell", "paseo-bm", "+ 1 more · type to find it", FOOTNOTE]) expect(shown, text).toContain(text);
    expect(shown).not.toContain("Projects · the repositories this mission works in");
    expect(shown).not.toContain("paseo-bm-site");
    // The phone cuts the list, so it shows the filter its "type to find it" needs.
    expect(filterOf(nodes)).toHaveLength(1);
    expect(pressables(nodes).filter((node) => node.props["accessibilityRole"] === "checkbox")).toHaveLength(4);
  });

  it("draws a project's memory as artboard F", () => {
    const shown = texts(renderTree(MemoryTable({ view: memoryViewOf(MEMORY), compact: false, theme })));
    for (const text of ["Memory · ai-assistant", "42 entries", "Kind", "Entry", "Source", "decision", "appCode is fixed to ai-assistant for now", "owner, Q2 · 2026-10-09", "Worker 733918b", "precedent", "owner · all projects"]) {
      expect(shown, text).toContain(text);
    }
    expect(texts(renderTree(MemoryTable({ view: memoryViewOf({ ...MEMORY, total: 0, entries: [] }), compact: false, theme })))).toContain("Nothing in this project's memory yet.");
  });

});

describe("the mission page's requests and beads (ADR-053 decision 8)", () => {
  const bead = (id: string, over: Partial<BeadRow> = {}): BeadRow => ({
    id,
    title: `Bead ${id}`,
    status: "open",
    issueType: "task",
    priority: 2,
    labels: [],
    createdAt: null,
    updatedAt: null,
    closedAt: null,
    ready: true,
    parentId: null,
    work: null,
    ...over,
  });
  const stats = (over: Partial<BeadStats> = {}): BeadStats => ({ total: 20, open: 6, inProgress: 2, blocked: 1, closed: 12, ready: 5, readAt: "2026-10-10T09:40:00.000Z", source: "/repo/.beads/issues.jsonl", skippedLines: 0, present: true, ...over });
  const BE_SOURCE = { repo: "ws-be", name: "ai-assistant" };
  const on = () => ({ back: vi.fn(), openMain: vi.fn(), ui: vi.fn(), saveRename: vi.fn(), close: vi.fn(), addRepos: vi.fn(), answers: vi.fn(), confirmAnswers: vi.fn(), memory: vi.fn(), openAgent: vi.fn() });

  it("reads a request's start from its id, and none from another shape", () => {
    expect(requestTimeOf("req-20261009T042844Z")?.toISOString()).toBe("2026-10-09T04:28:44.000Z");
    expect(requestTimeOf("req-1")).toBeNull();
    expect(requestRowsOf([{ ...PAGE.rows[0]!, requestId: "req-legacy" }], NOW)[0]!.time).toBe("—");
  });

  it("takes each request's phase and tier from mission.get's row, with no read of its own; an older server's row reads —", () => {
    const [row] = requestRowsOf([{ ...PAGE.rows[2]!, tier: "Large" }], NOW);
    expect([row!.phase.text, row!.tier]).toEqual(["blocked · Q1 for you", "Large"]);
    expect(requestRowsOf([{ ...PAGE.rows[2]!, tier: null }], NOW)[0]!.tier).toBe("—");
    expect(requestRowsOf([PAGE.rows[2]!], NOW)[0]!.tier).toBe("—");
  });

  it("reads the beads on the mission branch: lane 1 of a repo with a worktree, else the repo", () => {
    const repos = [
      { ...UI, placement: { lanes: [{ lane: 2, workspaceId: "ws-ui-lane-2" }, { lane: 1, workspaceId: "ws-ui-lane-1" }] } },
      { ...BE, placement: { lanes: [{ lane: 1, workspaceId: null }] } },
      { workspaceId: "ws-site", name: "paseo-bm-site" },
    ] as unknown as MissionSummary["repos"];
    expect(beadsSourcesOf(repos)).toEqual([
      { repo: "ws-ui", name: "xspace-ai-assistant", workspaceId: "ws-ui-lane-1" },
      { repo: "ws-be", name: "ai-assistant", workspaceId: "ws-be" },
      { repo: "ws-site", name: "paseo-bm-site", workspaceId: "ws-site" },
    ]);
  });

  it("counts a repository's beads and lists the ready ones, most urgent first, then + N more ready", () => {
    const beads = [
      bead("bm-1", { priority: 3 }),
      bead("bm-2", { priority: 0 }),
      bead("bm-3", { status: "in_progress", ready: false }),
      bead("bm-4", { status: "closed", ready: false }),
      bead("bm-5", { ready: false }),
      bead("bm-6", { priority: 1 }),
      bead("bm-7"),
      bead("bm-8", { title: null }),
      bead("bm-9", { priority: null }),
    ];
    expect(READY_SHOWN).toBe(5);
    expect(repoBeadsOf(BE_SOURCE, { data: { beads, stats: stats() }, error: null })).toEqual({
      repo: "ws-be",
      name: "ai-assistant",
      counts: "6 open · 2 in progress · 12 closed",
      readyLabel: "Ready · 6",
      ready: [
        { id: "bm-2", title: "Bead bm-2" },
        { id: "bm-6", title: "Bead bm-6" },
        { id: "bm-7", title: "Bead bm-7" },
        { id: "bm-8", title: "" },
        { id: "bm-1", title: "Bead bm-1" },
      ],
      more: "+ 1 more ready",
      note: null,
    });
  });

  it("says what stands instead of the counts: reading, the failure, no bead store, no beads yet; and Nothing ready", () => {
    expect(repoBeadsOf(BE_SOURCE, { data: undefined, error: null })).toMatchObject({ counts: null, readyLabel: null, ready: [], note: { text: "Reading…", tone: "muted" } });
    expect(repoBeadsOf(BE_SOURCE, { data: undefined, error: "E_X: down" }).note).toEqual({ text: "Could not read the beads: E_X: down", tone: "danger" });
    expect(repoBeadsOf(BE_SOURCE, { data: { beads: [], stats: stats({ present: false, total: 0 }) }, error: null }).note).toEqual({ text: "No beads in this repository.", tone: "muted" });
    expect(repoBeadsOf(BE_SOURCE, { data: { beads: [], stats: stats({ total: 0 }) }, error: null }).note).toEqual({ text: "No beads yet.", tone: "muted" });
    expect(repoBeadsOf(BE_SOURCE, { data: { beads: [bead("bm-1", { ready: false })], stats: stats() }, error: null })).toMatchObject({ readyLabel: "Nothing ready", ready: [], more: null, note: null });
  });

  const many = requestRowsOf(
    Array.from({ length: REQUESTS_SHOWN + 2 }, (_, index) => ({ repo: BE, requestId: `req-20261009T0${index}0000Z`, topic: `Request ${index}`, workerId: `w${index}aaaaaaaa`, phase: "working" as const, tier: index === 9 ? ("Large" as const) : null, ownerQuestions: [], links: [] })),
    NOW,
  );

  it("draws the Requests card: the newest first, + N more, each Worker opening its chat", () => {
    const openAgent = vi.fn();
    const onToggleAll = vi.fn();
    const nodes = renderTree(RequestsCard({ requests: many, all: false, onToggleAll, compact: false, openAgent, styles, theme }));
    const shown = texts(nodes);
    for (const text of ["Requests", "10 · newest first", "Request", "Worker", "Phase", "Tier", "Time", "Request 9", "ai-assistant · req-…090000Z", "w9aaaaa", "working", "Large", "Request 2", "+ 2 more"]) expect(shown, text).toContain(text);
    expect(shown.indexOf("Request 9")).toBeLessThan(shown.indexOf("Request 8"));
    for (const hidden of ["Request 1", "Request 0"]) expect(shown).not.toContain(hidden);
    pressByLabel(nodes, "Show 2 more requests");
    expect(onToggleAll).toHaveBeenCalledOnce();
    pressByLabel(nodes, "Open Worker w9aaaaa");
    expect(openAgent).toHaveBeenCalledWith("w9aaaaaaaa");
    const all = texts(renderTree(RequestsCard({ requests: many, all: true, onToggleAll, compact: false, styles, theme })));
    expect(all).toEqual(expect.arrayContaining(["Request 0", "Show fewer"]));
    expect(texts(renderTree(RequestsCard({ requests: [], all: false, onToggleAll, compact: false, styles, theme })))).toContain("No requests yet.");
  });

  it("draws the Requests card on a phone: the topic, then phase, tier and time with the Worker, then where", () => {
    const openAgent = vi.fn();
    const nodes = renderTree(RequestsCard({ requests: many, all: false, onToggleAll: noop, compact: true, openAgent, styles, theme }));
    const shown = texts(nodes);
    for (const text of ["Requests", "Request 9", "working", `Large · ${many[0]!.time}`, "ai-assistant · req-…090000Z", "+ 2 more"]) expect(shown, text).toContain(text);
    pressByLabel(nodes, "Open Worker w9aaaaa");
    expect(openAgent).toHaveBeenCalledWith("w9aaaaaaaa");
  });

  it("draws the Beads card: each repository's counts and ready beads, Reading… until the first answer", () => {
    const beads = [
      repoBeadsOf({ repo: "ws-ui", name: "xspace-ai-assistant" }, { data: undefined, error: null }),
      repoBeadsOf(BE_SOURCE, { data: { beads: [bead("bm-2", { priority: 0, title: "Greeting endpoint" })], stats: stats() }, error: null }),
    ];
    for (const compact of [false, true]) {
      const shown = texts(renderTree(BeadsCard({ beads, compact, styles, theme })));
      for (const text of ["Beads", "xspace-ai-assistant", "Reading…", "ai-assistant", "6 open · 2 in progress · 12 closed", "Ready · 1", "bm-2", "bm-2  Greeting endpoint"]) expect(shown, `${compact}: ${text}`).toContain(text);
    }
    expect(texts(renderTree(BeadsCard({ beads: null, compact: false, styles, theme })))).toEqual(["Beads", "Reading…"]);
  });

  it("opens a Beads button's part in place: the mission, its beads and its requests, with ‹ back to the whole page", () => {
    for (const compact of [false, true]) {
      const actions = on();
      const beads = [repoBeadsOf(BE_SOURCE, { data: { beads: [bead("bm-2")], stats: stats() }, error: null })];
      const nodes = renderTree(MissionPageBody({ page: missionPageOf(PAGE, NOW), beads, ui: { ...PAGE_UI_IDLE, part: "beads" }, addable: [], compact, on: actions, styles, theme }));
      const shown = texts(nodes);
      for (const text of ["‹ AIX", "AIX", "AI Assistant ↔ xOne", "Beads", "Ready · 1", "Requests", "Backend for N10–N25"]) expect(shown, `${compact}: ${text}`).toContain(text);
      expect(shown.indexOf("Beads")).toBeLessThan(shown.indexOf("Requests"));
      for (const gone of ["Open Main", "Done criteria", "Who answers Workers' questions", "Journal"]) expect(shown, `${compact}: ${gone}`).not.toContain(gone);
      pressByLabel(nodes, "Back to AIX");
      expect(actions.ui).toHaveBeenCalledWith({ part: null });
      pressByLabel(nodes, "Open Worker 733918b");
      expect(actions.openAgent).toHaveBeenCalledWith("733918bffff");
    }
  });

  it("keeps the newest REQUESTS_SHOWN on the whole page until + N more, kept in the page's state", () => {
    const actions = on();
    const page = { ...missionPageOf(PAGE, NOW), requests: many };
    const nodes = renderTree(MissionPageBody({ page, ui: PAGE_UI_IDLE, addable: [], compact: false, on: actions, styles, theme }));
    expect(texts(nodes)).not.toContain("Request 0");
    pressByLabel(nodes, "Show 2 more requests");
    expect(actions.ui).toHaveBeenCalledWith({ allRequests: true });
    expect(texts(renderTree(MissionPageBody({ page, ui: { ...PAGE_UI_IDLE, allRequests: true }, addable: [], compact: false, on: actions, styles, theme })))).toContain("Request 0");
  });
});

describe("the mission page's Main card and In flight card (mission runtime design §7; mockup mission-runtime.html, artboards G and H)", () => {
  const R = (n: number) => `req-20261010T0${n}0000Z`;
  const STATE: NonNullable<MissionGetOutput["inFlight"]> = {
    at: at(10, 14),
    mission: { missionId: "mis-0000000001", code: "AIX", name: "AI Assistant ↔ xOne", state: "open", goal: "g", charterConfirmed: true, repos: [], mainId: "c41e2a0aa", mainHistory: [] },
    criteria: { met: 4, total: 9, open: [] },
    requests: [
      { requestId: R(1), workspaceId: "ws-ui", repo: "xspace-ai-assistant", topic: "G14 platform screens", workerId: "0545c7a11", state: "working", lastReport: { phase: "implementing", at: at(10, 5), line: "" }, followUpAt: null, waitingOn: null },
      { requestId: R(2), workspaceId: "ws-be", repo: "ai-assistant", topic: "Backend catalogue API", workerId: "733918b22", state: "waiting-owner", lastReport: { phase: "blocked", at: at(9, 58), line: "" }, followUpAt: null, waitingOn: null },
      { requestId: R(3), workspaceId: "ws-ui", repo: "xspace-ai-assistant", topic: "Open the MR", workerId: "9c01d7e33", state: "waiting-main", lastReport: { phase: "blocked", at: at(10, 9), line: "" }, followUpAt: null, waitingOn: null },
      { requestId: R(4), workspaceId: "ws-be", repo: "ai-assistant", topic: "Env template", workerId: "1a77f3044", state: "waiting-other", lastReport: { phase: "blocked", at: at(10, 1), line: "" }, followUpAt: null, waitingOn: R(1) },
      { requestId: R(5), workspaceId: "ws-ui", repo: "xspace-ai-assistant", topic: "13 English keys", workerId: "0989dc455", state: "finished", lastReport: { phase: "finished", at: at(9, 40), line: "" }, followUpAt: null, waitingOn: null },
    ],
    questions: [
      { id: `q:${R(2)}:Q1`, requestId: R(2), qn: "Q1", class: "scope", subject: null, decider: "owner", recommend: false, askedAt: at(9, 58), question: "Which tool list does the assistant use?", recommended: "a — Backend catalogue" },
      { id: `q:${R(3)}:Q2`, requestId: R(3), qn: "Q2", class: "release", subject: null, decider: "main", recommend: false, askedAt: at(10, 9), question: "Squash the commits before the MR?", recommended: "a — Squash" },
    ],
    asks: [
      { id: "m:mis-0000000001:3", askedAt: at(10, 10), question: "Commit .env.serve.local?", options: ["Commit", "Leave it untracked"], recommended: "b — Leave it untracked", byMain: true },
      { id: "m:mis-0000000001:4", askedAt: at(10, 11), question: "Merge mission AIAS (ai-assistant) into AIX", options: ["Merge it", "Keep as is"], recommended: "a — Merge it", byMain: false },
    ],
    links: [{ linkId: "link-1", route: "mission", kind: "worker", direction: "out", partner: "0545c7a ↔ 733918b", state: "waiting", waitingSince: at(9, 31), gist: "the catalogue endpoint's shape" }],
    owner: [],
    journal: [],
    unknown: [],
  };
  const HISTORY = [
    { agentId: "2b8d0e4aa", from: at(8, 12), to: at(9, 12), reason: "created" },
    { agentId: "7f3a9b1aa", from: at(9, 12), to: at(10, 2), reason: "replaced" },
    { agentId: "c41e2a0aa", from: at(10, 2), to: null, reason: "handoff" },
  ];
  const RUNTIME: MissionGetOutput = { ...PAGE, inFlight: STATE, mainHistory: HISTORY };
  const later = new Date(2026, 9, 10, 9, 45);
  const view = missionPageOf(RUNTIME, new Date(2026, 9, 10, 10, 15));

  it("reads the Mains newest first, with when and why each changed; an older server shows neither card", () => {
    expect(view.mains).toEqual({
      count: "3 Mains since 2026-10-10 08:12",
      shortCount: "3 Mains",
      rows: [
        { agentId: "c41e2a0aa", short: "c41e2a0", from: "10:02", until: "now", why: "handed over — outdated instructions, or a full context in an older build; this Main carries on", shortWhy: "handoff", current: true },
        { agentId: "7f3a9b1aa", short: "7f3a9b1", from: "09:12", until: "10:02", why: "replaced", shortWhy: "replaced", current: false },
        { agentId: "2b8d0e4aa", short: "2b8d0e4", from: "08:12", until: "09:12", why: "created with the mission", shortWhy: "created", current: false },
      ],
    });
    expect(missionPageOf(PAGE, later)).toMatchObject({ mains: null, inFlight: null });
  });

  it("reads each request's state and whom it waits on, the open questions by who decides, the Main's own asks and the live links", () => {
    const flight = view.inFlight!;
    expect(flight.meta).toBe("what the Main knows · read 10:14");
    expect(flight.requests.map((request) => [request.request, request.state.text, request.state.tone, request.lastReport])).toEqual([
      ["req-…010000Z", "working", "info", "implementing · 10:05"],
      ["req-…020000Z", "waiting for you · Q1", "warning", "blocked · 09:58"],
      ["req-…030000Z", "waiting for the Main · Q2", "warning", "blocked · 10:09"],
      ["req-…040000Z", "waiting for req-…010000Z", "plain", "blocked · 10:01"],
      ["req-…050000Z", "finished", "success", "finished · 09:40"],
    ]);
    expect(flight.requests[3]!.phoneState).toBe("waiting for G14 platform screens");
    expect(flight.restLine).toBe("+ 1 finished");
    expect(flight.questions.map((question) => [question.who.text, question.label, question.text, question.meta, question.yours])).toEqual([
      ["you decide", "Q1", "scope — Which tool list does the assistant use?", "recommended: a — Backend catalogue", true],
      ["the Main decides", "Q2", "release — Squash the commits before the MR?", "asked 10:09 · recommended: a — Squash", false],
    ]);
    // paseo-bm's own cards (a merge) are not the Main's asks.
    expect(flight.asks).toEqual([{ id: "m:mis-0000000001:3", text: "Commit .env.serve.local?", meta: "recommended: b — Leave it untracked · m:…:3" }]);
    expect(flight.links).toEqual([{ id: "link-1", who: "waiting 44 min", text: "0545c7a ↔ 733918b · the catalogue endpoint's shape" }]);
  });

  const actions = () => ({ back: vi.fn(), openMain: vi.fn(), ui: vi.fn(), saveRename: vi.fn(), close: vi.fn(), addRepos: vi.fn(), answers: vi.fn(), confirmAnswers: vi.fn(), memory: vi.fn(), openAgent: vi.fn(), openInbox: vi.fn() });
  const body = (compact: boolean, on = actions()) => renderTree(MissionPageBody({ page: view, ui: PAGE_UI_IDLE, addable: [], compact, on, styles, theme }));

  // Delivery line design §2.7 (mockup delivery-line.html, artboards I and J): a request chain in In flight.
  const CHAINED: NonNullable<MissionGetOutput["inFlight"]> = {
    ...STATE,
    requests: [
      { ...STATE.requests[0]!, requestId: R(6), topic: "Widget flows W13", continuationOf: R(5), continuedBy: null, chainPosition: 3 },
      { ...STATE.requests[1]!, continuationOf: "req-20261009T132118Z", continuedBy: null, chainPosition: 2 },
      { ...STATE.requests[4]!, topic: "Review and propose the feature", continuationOf: "req-20261009T090000Z", continuedBy: R(6), chainPosition: 2 },
    ],
  };
  const chained = missionPageOf({ ...RUNTIME, inFlight: CHAINED }, new Date(2026, 9, 10, 10, 15));

  it("reads a chain: continues <id> · nth of its chain on its newest request, finished → <id> on the one it continues (delivery line design §2.7)", () => {
    const flight = chained.inFlight!;
    expect(flight.requests.map((request) => [request.request, request.state.text, request.chain, request.phoneChain, request.next])).toEqual([
      ["req-…060000Z", "working", { request: "req-…050000Z", position: "3rd of its chain" }, "continues Review and propose the feature · 3rd", null],
      ["req-…020000Z", "waiting for you · Q1", { request: "req-…132118Z", position: null }, "continues req-…132118Z", null],
      ["req-…050000Z", "finished", null, null, "→ req-…060000Z"],
    ]);
    expect(flight.restLine).toBe("+ 1 finished");
    // An older server sends no chain fields.
    expect(view.inFlight!.requests.every((request) => request.chain === null && request.phoneChain === null && request.next === null)).toBe(true);
  });

  it("draws the chain as artboards I and J", () => {
    const wide = texts(renderTree(MissionPageBody({ page: chained, ui: PAGE_UI_IDLE, addable: [], compact: false, on: actions(), styles, theme })));
    for (const text of ["req-…060000Z Widget flows W13", "continues req-…050000Z · 3rd of its chain", "continues req-…132118Z", "finished → req-…060000Z"]) {
      expect(wide, text).toContain(text);
    }
    const phone = texts(renderTree(MissionPageBody({ page: chained, ui: PAGE_UI_IDLE, addable: [], compact: true, on: actions(), styles, theme })));
    for (const text of ["Widget flows W13 · working", "continues Review and propose the feature · 3rd", "continues req-…132118Z", "+ 1 finished"]) {
      expect(phone, text).toContain(text);
    }
    expect(phone.some((entry) => entry.includes("→ req-"))).toBe(false);
  });

  it("draws artboard G: the Main card under the title, In flight between the Workers and the contracts", () => {
    const on = actions();
    const nodes = body(false, on);
    const shown = texts(nodes);
    for (const text of [
      "Main", "3 Mains since", "Why it changed", "c41e2a0", "idle", "now", "handed over — outdated instructions, or a full context in an older build; this Main carries on", "7f3a9b1", "replaced",
      "A previous Main is kept, never archived; its chat is read-only for mission work — its tools that write are refused.",
      "In flight", "what the Main knows · read 10:14", "Request · topic", "State", "Last report", "G14 platform screens", "waiting for you · Q1", "waiting for req-…010000Z", "implementing · 10:05",
      "Questions", "you decide", "the Main decides", "The Main asked you", "open", "Commit .env.serve.local?", "Links", "waiting 44 min", "0545c7a ↔ 733918b · the catalogue endpoint's shape",
    ]) {
      expect(shown.some((entry) => entry.includes(text)), text).toBe(true);
    }
    // Order: title, Main, stats, …, Requests, In flight, Contracts.
    const order = ["Open Main", "Why it changed", "Done criteria", "Requests", "In flight", "Contracts between repositories"].map((text) => shown.findIndex((entry) => entry === text));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    pressByLabel(nodes, "Open the previous Main 7f3a9b1");
    expect(on.openAgent).toHaveBeenCalledWith("7f3a9b1aa");
    pressByLabel(nodes, "Answer Q1 in the Inbox");
    pressByLabel(nodes, "Answer m:mis-0000000001:3 in the Inbox");
    expect(on.openInbox).toHaveBeenCalledTimes(2);
    expect(pressables(nodes).some((node) => node.props["accessibilityLabel"] === "Answer Q2 in the Inbox")).toBe(false);
  });

  it("draws artboard H: the Main's lines and In flight's lines on a phone", () => {
    const shown = texts(body(true));
    for (const text of ["Main", "3 Mains", "c41e2a0 · since 10:02 · handoff", "7f3a9b1 · 09:12–10:02 · replaced", "+ 1 earlier", "In flight", "G14 platform screens", "waiting for G14 platform screens", "+ 1 finished", "You decide:", "The Main asked you:", "1 link waiting 44 min"]) {
      expect(shown.some((entry) => entry.includes(text)), text).toBe(true);
    }
    const order = ["Open Main", "Main", "Done", "In flight", "Charter"].map((text) => shown.findIndex((entry) => entry === text));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("the mission page's Repositories card (delivery line design §4.9; mockup delivery-line.html, artboards I and J)", () => {
  const T = (h: number, m: number) => new Date(2026, 9, 20, h, m).toISOString();
  const LATER = new Date(2026, 9, 20, 12, 45);
  type Placement = NonNullable<MissionSummary["repos"][number]["placement"]>;
  const line = (over: Partial<Placement>): Placement => ({
    branch: "m/INO/xspace-ai-assistant",
    target: "develop",
    state: "ready",
    dirty: false,
    ahead: 0,
    behind: 0,
    lastCommitAt: null,
    pushed: null,
    mr: null,
    ci: null,
    readAt: T(12, 40),
    integration: { state: "none", at: null, decisionId: null },
    ...over,
  });
  const INO: MissionSummary = {
    ...AIX,
    code: "INO",
    repos: [
      { ...UI, placement: line({ dirty: true, ahead: 4, lastCommitAt: T(11, 52), pushed: true, mr: { url: "https://gitlab.example/x/-/merge_requests/42", state: "opened", mergeable: true }, ci: "success", integration: { state: "allowed", at: T(10, 42), decisionId: "m:mis-0123456789:1" } }) },
      { ...BE, placement: line({ branch: "m/INO/ai-assistant", ahead: 2, behind: 7, lastCommitAt: T(12, 5), readAt: T(12, 38), integration: { state: "waiting", at: null, decisionId: "m:mis-0123456789:2" } }) },
      { workspaceId: "ws-docs", name: "docs" },
    ],
  };
  const PLACED: MissionGetOutput = {
    ...PAGE,
    summary: INO,
    inFlight: {
      at: T(12, 40),
      mission: { missionId: INO.missionId, code: "INO", name: INO.name, state: "open", goal: "g", charterConfirmed: true, repos: [], mainId: null, mainHistory: [] },
      criteria: { met: 0, total: 0, open: [] },
      requests: [
        { requestId: "req-20261020T105259Z", workspaceId: "ws-ui", repo: "xspace-ai-assistant", topic: "Review and propose the feature", workerId: "6689326aa", state: "finished", lastReport: { phase: "finished", at: T(11, 58), line: "" }, followUpAt: null, waitingOn: null, committed: true, verified: "verified", commit: "a1b2c3d4e5f6" },
        { requestId: "req-20261020T110000Z", workspaceId: "ws-be", repo: "ai-assistant", topic: "Env template", workerId: "112e496aa", state: "finished", lastReport: { phase: "finished", at: T(12, 0), line: "" }, followUpAt: null, waitingOn: null, committed: false, verified: null, commit: null },
      ],
      questions: [],
      asks: [],
      links: [],
      owner: [],
      journal: [],
      unknown: [],
    },
  };
  const view = missionPageOf(PLACED, LATER);

  it("reads each repo's line in the mockup's words; a repo with no worktree has no row, a mission with none no card", () => {
    expect(view.repositories!.meta).toBe("each mission writes on its own branch · read 12:40");
    expect(view.repositories!.rows.map((row) => [row.name, row.branch, row.target, row.shortBranch, row.counts, row.dirty, row.lastCommit, row.mr, row.ci, row.push])).toEqual([
      [
        "xspace-ai-assistant",
        "m/INO/xspace-ai-assistant",
        "develop",
        "m/INO/…",
        "↑4 ↓0",
        { text: "● uncommitted", tone: "warning" },
        "last commit 11:52",
        { text: "!42 open", short: "!42", tone: "info", url: "https://gitlab.example/x/-/merge_requests/42" },
        { text: "CI passed", tone: "success" },
        { text: "allowed since 10:42", short: "allowed", tone: "plain", phone: "Push & MR allowed", action: "revoke", decisionId: "m:mis-0123456789:1" },
      ],
      [
        "ai-assistant",
        "m/INO/ai-assistant",
        "develop",
        "m/INO/…",
        "↑2 ↓7",
        { text: "clean", tone: "plain" },
        "last commit 12:05",
        null,
        null,
        { text: "waiting for you", short: "waiting for you", tone: "warning", phone: "Push & MR: waiting for you", action: "answer", decisionId: "m:mis-0123456789:2" },
      ],
    ]);
    expect(missionPageOf(PAGE, LATER).repositories).toBeNull();
    expect(repositoriesOf({ code: "INO", repos: [{ ...UI, placement: line({ readAt: null, dirty: null, ahead: null, behind: null }) }] }, LATER)).toEqual({
      meta: "each mission writes on its own branch",
      mrHeader: "Merge request · CI · push",
      rows: [expect.objectContaining({ counts: "not read yet", dirty: null, lastCommit: null })],
    });
  });

  it("names the merge request, its state and CI, and push and merge request, in the mockup's words", () => {
    expect([mrNumberOf("https://gitlab.example/x/-/merge_requests/42"), mrNumberOf("https://github.com/o/r/pull/7"), mrNumberOf("https://forge.example/x")]).toEqual(["!42", "#7", "MR"]);
    const rowOf = (over: Partial<Placement>) => repositoriesOf({ code: "INO", repos: [{ ...UI, placement: line(over) }] }, LATER)!.rows[0]!;
    const mr = (state: string | null, mergeable: boolean | null) => rowOf({ mr: { url: "https://gitlab.example/x/-/merge_requests/9", state, mergeable } }).mr!.text;
    expect([mr("opened", null), mr("merged", null), mr("opened", false), mr(null, false)]).toEqual(["!9 open", "!9 merged", "!9 conflicting", "!9 conflicting"]);
    expect(["success", "failure", "pending", "not-run", "none"].map((ci) => rowOf({ ci }).ci?.text ?? null)).toEqual(["CI passed", "CI failed", "CI running", "CI not run", null]);
    expect(rowOf({ integration: { state: "not-now", at: null, decisionId: "m:x:1" } }).push).toMatchObject({ text: "not now", phone: "Push & MR: not now", action: "ask" });
    expect(rowOf({ integration: { state: "revoked", at: T(12, 10), decisionId: "m:x:1" } }).push).toMatchObject({ text: "revoked 12:10", phone: "Push & MR: revoked", action: "ask" });
    expect(rowOf({ integration: { state: "none", at: null, decisionId: null } }).push).toMatchObject({ text: "—", phone: null, action: null });
    expect(rowOf({ branch: "feature/x" }).shortBranch).toBe("feature/x");
  });

  it("with integration.ci off (ADR-036 §17.1), the merge request without CI; on, or from an older server, with it", () => {
    const repos = [{ ...UI, placement: line({ ci: "failure", mr: { url: "https://gitlab.example/x/-/merge_requests/9", state: "opened", mergeable: null } }) }];
    const off = repositoriesOf({ code: "INO", repos, ci: "off" }, LATER)!;
    expect(off.mrHeader).toBe("Merge request · push");
    expect(off.rows[0]!.ci).toBeNull();
    expect(off.rows[0]!.mr?.text).toBe("!9 open");
    for (const ci of ["on", undefined] as const) {
      const shown = repositoriesOf({ code: "INO", repos, ...(ci === undefined ? {} : { ci }) }, LATER)!;
      expect(shown.mrHeader).toBe("Merge request · CI · push");
      expect(shown.rows[0]!.ci).toEqual({ text: "CI failed", tone: "danger" });
    }
  });

  it("reads a committed finish's commit in In flight's Last report (artboard I)", () => {
    expect(view.inFlight!.requests.map((request) => [request.lastReport, request.commit])).toEqual([
      ["finished · committed a1b2c3d · 11:58", "a1b2c3d"],
      ["finished · 12:00", null],
    ]);
    expect(texts(draw(false))).toContain("finished · committed a1b2c3d · 11:58");
  });

  const actions = () => ({ back: vi.fn(), openMain: vi.fn(), ui: vi.fn(), saveRename: vi.fn(), close: vi.fn(), addRepos: vi.fn(), answers: vi.fn(), confirmAnswers: vi.fn(), memory: vi.fn(), openAgent: vi.fn(), openInbox: vi.fn(), revoke: vi.fn(), askAgain: vi.fn() });
  const draw = (compact: boolean, on = actions(), ui: Record<string, unknown> = {}) => renderTree(MissionPageBody({ page: view, ui: { ...PAGE_UI_IDLE, ...ui }, addable: [], compact, on, styles, theme }));
  const byLabel = (nodes: Array<RNode | string>, label: string) => allNodes(nodes).find((node) => node.props["accessibilityLabel"] === label);

  // Mockup mission-lanes.html artboard Q replaced artboard I's columns: the table reads as Q's, here without lanes (an older server).
  it("draws artboard Q's table without lanes: between the Requests and In flight; Revoke asks first, Answer opens the Inbox", () => {
    const on = actions();
    const nodes = draw(false, on);
    const shown = texts(nodes);
    for (const text of [
      "Repositories", "each mission writes on its own branch · read 12:40", "Repository · lane", "Branch", "Work", "State", "Merge request · CI · push",
      "m/INO/xspace-ai-assistant → develop", "↑4 ↓0 · ● uncommitted", "!42 open · CI passed · allowed", "Revoke",
      "↑2 ↓7 · clean", "no merge request yet · waiting for you", "Answer",
      "A lane is a worktree of its own on its own branch, made from the mission branch. When its request finishes, the Worker brings the mission branch into the lane and paseo-bm moves the mission branch forward; push and merge request stay one per repository. A free lane is kept for the next piece of work; you remove worktrees when the mission closes.",
    ]) {
      expect(shown, text).toContain(text);
    }
    // Artboard Q's repo row has no last-commit line, no separate push column and no "Branch → integration".
    for (const gone of ["last commit 11:52", "Push & merge request", "Branch → integration"]) expect(shown, gone).not.toContain(gone);
    // The charter's own "Repositories" label comes first: the card is found by its meta.
    const order = ["Requests", "each mission writes on its own branch · read 12:40", "In flight"].map((text) => shown.indexOf(text));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    pressByLabel(nodes, "Revoke push and merge request for xspace-ai-assistant");
    expect(on.ui).toHaveBeenCalledWith({ confirm: { kind: "revoke", repo: "ws-ui" }, menu: false, rename: null });
    expect(on.revoke).not.toHaveBeenCalled();
    pressByLabel(nodes, "Answer push and merge request for ai-assistant in the Inbox");
    expect(on.openInbox).toHaveBeenCalledTimes(1);

    const confirming = draw(false, on, { confirm: { kind: "revoke", repo: "ws-ui" } });
    expect(texts(confirming)).toContain("Revoke push and merge request for xspace-ai-assistant?");
    pressByLabel(confirming, "Revoke");
    expect(on.revoke).toHaveBeenCalledWith("ws-ui");
    pressByLabel(confirming, "Cancel");
    expect(on.ui).toHaveBeenLastCalledWith({ confirm: null });
  });

  it("draws artboard J: each repo's lines on a phone, Revoke and Answer as words", () => {
    const on = actions();
    const nodes = draw(true, on);
    const shown = texts(nodes);
    for (const text of ["Repositories", "xspace-ai-assistant · ↑4 ↓0 · ● uncommitted", "m/INO/… → develop · !42 · CI passed", "Push & MR allowed · Revoke", "ai-assistant · ↑2 ↓7 · clean", "Push & MR: waiting for you · Answer"]) {
      expect(shown, text).toContain(text);
    }
    // The second repo has no merge request and no CI: no branch line (artboard J).
    expect(shown.filter((entry) => entry.startsWith("m/INO/… → "))).toHaveLength(1);
    const order = ["Done", "Repositories", "In flight"].map((text) => shown.indexOf(text));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    (byLabel(nodes, "Revoke push and merge request for xspace-ai-assistant")!.props["onPress"] as () => void)();
    expect(on.ui).toHaveBeenCalledWith({ confirm: { kind: "revoke", repo: "ws-ui" }, menu: false, rename: null });
    (byLabel(nodes, "Answer push and merge request for ai-assistant in the Inbox")!.props["onPress"] as () => void)();
    expect(on.openInbox).toHaveBeenCalledTimes(1);
    expect(texts(draw(true, on, { confirm: { kind: "revoke", repo: "ws-ui" } }))).toContain("Revoke push and merge request for xspace-ai-assistant?");
  });

  it("draws no CI with integration.ci off (ADR-036 §17.1): the column reads Merge request, the phone's branch line the merge request alone", () => {
    const page = missionPageOf({ ...PLACED, summary: { ...INO, ci: "off" } }, LATER);
    const wide = texts(renderTree(MissionPageBody({ page, ui: PAGE_UI_IDLE, addable: [], compact: false, on: actions(), styles, theme })));
    expect(wide).toContain("Merge request · push");
    expect(wide).toContain("!42 open");
    expect(wide).not.toContain("Merge request · CI · push");
    expect(wide.filter((text) => /\bCI\b/.test(text))).toEqual([]);
    const phone = texts(renderTree(MissionPageBody({ page, ui: PAGE_UI_IDLE, addable: [], compact: true, on: actions(), styles, theme })));
    expect(phone).toContain("m/INO/… → develop · !42");
    expect(phone.filter((text) => /\bCI\b/.test(text))).toEqual([]);
  });

  it("offers Ask me again after not now or a revoke (§4.3), on a wide screen and a phone; none on a closed mission", () => {
    const repos = (state: "not-now" | "revoked") => [{ ...UI, placement: line({ integration: { state, at: state === "revoked" ? T(12, 10) : null, decisionId: "m:mis-0123456789:1" } }) }];
    for (const state of ["not-now", "revoked"] as const) {
      const page = missionPageOf({ ...PLACED, summary: { ...INO, repos: repos(state) } }, LATER);
      for (const compact of [false, true]) {
        const on = actions();
        const nodes = renderTree(MissionPageBody({ page, ui: PAGE_UI_IDLE, addable: [], compact, on, styles, theme }));
        const shown = texts(nodes);
        expect(shown, `${state} ${compact}`).toContain(compact ? `Push & MR: ${state === "not-now" ? "not now" : "revoked"} · Ask me again` : state === "not-now" ? "not now" : "revoked 12:10");
        (byLabel(nodes, "Ask me again about push and merge request for xspace-ai-assistant")!.props["onPress"] as () => void)();
        expect(on.askAgain).toHaveBeenCalledWith("ws-ui");
      }
      const closed = missionPageOf({ ...PLACED, summary: { ...INO, state: "closed", closedAt: T(12, 0), repos: repos(state) } }, LATER);
      expect(byLabel(renderTree(MissionPageBody({ page: closed, ui: PAGE_UI_IDLE, addable: [], compact: false, on: actions(), styles, theme })), "Ask me again about push and merge request for xspace-ai-assistant")).toBeUndefined();
    }
  });

  it("the local merge (ADR-045 decision 4): the row's state in the same shape; none before any card or from an older server", () => {
    const rowOf = (over: Partial<Placement>) => repositoriesOf({ code: "INO", repos: [{ ...UI, placement: line(over) }] }, LATER)!.rows[0]!;
    expect(rowOf({}).localMerge).toBeNull();
    expect(rowOf({ localMerge: { state: "none", at: null, decisionId: null } }).localMerge).toBeNull();
    expect(rowOf({ localMerge: { state: "allowed", at: T(10, 42), decisionId: "m:x:2" } }).localMerge).toEqual({ text: "local merge allowed since 10:42", short: "local merge allowed", tone: "plain", phone: "Local merge allowed", action: "revoke", decisionId: "m:x:2" });
    expect(rowOf({ localMerge: { state: "waiting", at: null, decisionId: "m:x:2" } }).localMerge).toMatchObject({ short: "local merge: waiting for you", tone: "warning", phone: "Local merge: waiting for you", action: "answer" });
    expect(rowOf({ localMerge: { state: "not-now", at: null, decisionId: "m:x:2" } }).localMerge).toMatchObject({ short: "local merge: not now", phone: "Local merge: not now", action: "ask" });
    expect(rowOf({ localMerge: { state: "revoked", at: T(12, 10), decisionId: "m:x:2" } }).localMerge).toMatchObject({ short: "local merge: revoked 12:10", phone: "Local merge: revoked", action: "ask" });
  });

  it("the local merge has the row's own controls, wide and on a phone; none on a closed mission", () => {
    const page = (localMerge: Placement["localMerge"], over: Partial<MissionSummary> = {}) => missionPageOf({ ...PLACED, summary: { ...INO, ...over, repos: [{ ...UI, placement: line({ localMerge }) }] } }, LATER);
    const NAME = "xspace-ai-assistant";
    const drawn = (localMerge: Placement["localMerge"], compact: boolean, ui = PAGE_UI_IDLE) => {
      const on = actions();
      return { on, nodes: renderTree(MissionPageBody({ page: page(localMerge), ui, addable: [], compact, on, styles, theme })) };
    };
    for (const compact of [false, true]) {
      const ask = drawn({ state: "not-now", at: null, decisionId: "m:x:2" }, compact);
      (byLabel(ask.nodes, `Ask me again about the local merge for ${NAME}`)!.props["onPress"] as () => void)();
      expect(ask.on.askAgain).toHaveBeenCalledWith("ws-ui", "local-merge");
      const revoke = drawn({ state: "allowed", at: T(10, 42), decisionId: "m:x:2" }, compact);
      (byLabel(revoke.nodes, `Revoke the local merge for ${NAME}`)!.props["onPress"] as () => void)();
      expect(revoke.on.ui).toHaveBeenCalledWith({ confirm: { kind: "revoke", repo: "ws-ui", what: "local-merge" }, menu: false, rename: null });
      expect(byLabel(drawn({ state: "waiting", at: null, decisionId: "m:x:2" }, compact).nodes, `Answer the local merge for ${NAME} in the Inbox`)).toBeDefined();
      const confirming = drawn({ state: "allowed", at: T(10, 42), decisionId: "m:x:2" }, compact, { ...PAGE_UI_IDLE, confirm: { kind: "revoke", repo: "ws-ui", what: "local-merge" } });
      expect(texts(confirming.nodes)).toContain(`Revoke the local merge for ${NAME}?`);
    }
    const closed = renderTree(MissionPageBody({ page: page({ state: "not-now", at: null, decisionId: "m:x:2" }, { state: "closed", closedAt: T(12, 0) }), ui: PAGE_UI_IDLE, addable: [], compact: false, on: actions(), styles, theme }));
    expect(byLabel(closed, `Ask me again about the local merge for ${NAME}`)).toBeUndefined();
    expect(texts(closed)).toContain("local merge: not now");
  });

  it("asks before revoking the local merge, in place", () => {
    expect(revokeLocalMergeDialog("INO", { name: "xspace-ai-assistant", branch: "m/INO/xspace-ai-assistant", target: "develop" })).toEqual({
      title: "Revoke the local merge for xspace-ai-assistant?",
      body: "INO's finished requests stop moving your local develop forward; m/INO/xspace-ai-assistant goes on as it is. What was merged stays.",
      bodyTone: "plain",
      confirmLabel: "Revoke",
      confirmKind: "danger",
      cancelLabel: "Cancel",
      defaultAction: "cancel",
    });
  });

  it("asks before a revoke, in place", () => {
    expect(revokeIntegrationDialog("INO", { name: "xspace-ai-assistant", branch: "m/INO/xspace-ai-assistant", target: "develop" })).toEqual({
      title: "Revoke push and merge request for xspace-ai-assistant?",
      body: "INO's Workers stop pushing m/INO/xspace-ai-assistant and updating its merge request into develop; they go on committing on the branch. The merge request stays as it is.",
      bodyTone: "plain",
      confirmLabel: "Revoke",
      confirmKind: "danger",
      cancelLabel: "Cancel",
      defaultAction: "cancel",
    });
  });
});

describe("the mission page's lanes and Waiting part (delivery line design §19.8; mockup mission-lanes.html, artboards Q and R)", () => {
  // The artboards' own data, read at 04:40 local time.
  const T = (h: number, m: number) => new Date(2026, 9, 25, h, m).toISOString();
  const READ = new Date(2026, 9, 25, 4, 40);
  type Placement = NonNullable<MissionSummary["repos"][number]["placement"]>;
  type Lane = NonNullable<Placement["lanes"]>[number];
  const lane = (over: Partial<Lane> & Pick<Lane, "lane" | "branch" | "workspaceId">): Lane => ({ state: "ready", requests: [], freeSince: null, mergedAt: null, mergePending: null, ...over });
  const allowed = { state: "allowed" as const, at: T(1, 0), decisionId: "m:mis-0123456789:1" };
  const placed = (over: Partial<Placement>): Placement => ({
    branch: "",
    target: "dev",
    state: "ready",
    dirty: false,
    ahead: 0,
    behind: 0,
    lastCommitAt: T(4, 0),
    pushed: true,
    mr: null,
    ci: null,
    readAt: T(4, 40),
    integration: allowed,
    maxLanes: 7,
    overlaps: [],
    ...over,
  });
  const LANED: MissionSummary = {
    ...AIX,
    name: "Dynamic Form in AI",
    ci: "off",
    repos: [
      {
        ...BE,
        placement: placed({
          branch: "m/AIX/ai-assistant",
          ahead: 9,
          mr: { url: "https://gitlab.example/x/-/merge_requests/2", state: "opened", mergeable: true },
          lanes: [
            lane({ lane: 1, branch: "m/AIX/ai-assistant", workspaceId: "ws-be", requests: [{ requestId: "req-20261025T021049Z", topic: "Audit both repos", workerIds: ["3729405aa"], since: T(2, 28) }] }),
            lane({ lane: 2, branch: "m/AIX/ai-assistant-2", workspaceId: "ws-be-2", requests: [{ requestId: "req-20261025T040712Z", topic: "Keep only the bypass-authz flag", workerIds: ["51e2660aa"], since: T(4, 34) }] }),
            lane({ lane: 3, branch: "m/AIX/ai-assistant-3", workspaceId: "ws-be-3", freeSince: T(3, 58), mergedAt: T(3, 58) }),
          ],
        }),
      },
      {
        ...UI,
        placement: placed({
          branch: "m/AIX/xspace-ai-assistant",
          ahead: 14,
          dirty: true,
          mr: { url: "https://gitlab.example/y/-/merge_requests/4", state: "opened", mergeable: true },
          lanes: [
            lane({ lane: 1, branch: "m/AIX/xspace-ai-assistant", workspaceId: "ws-ui", requests: [{ requestId: "req-20261025T021050Z", topic: "Audit both repos", workerIds: ["9b40933aa"], since: T(4, 29) }] }),
            lane({ lane: 2, branch: "m/AIX/xspace-ai-assistant-2", workspaceId: "ws-ui-2", requests: [{ requestId: "req-20261025T043712Z", topic: "Menu entries for the ops screens", workerIds: ["c41d7e2aa", "08aa3f9aa"], since: T(4, 36) }] }),
          ],
          overlaps: [{ lanes: [1, 2], files: ["libs/ui-ai-assistant/src/lib/ops/OpsMenu.tsx"], toldAt: T(4, 38) }],
        }),
      },
    ],
  };
  const request = (requestId: string, workspaceId: string, repo: string, topic: string, workerId: string, lastReport: { phase: string; at: string; line: string } | null) => ({
    requestId, workspaceId, repo, topic, workerId, state: "working" as const, lastReport, followUpAt: null, waitingOn: null,
  });
  const LANES_PAGE: MissionGetOutput = {
    ...PAGE,
    summary: LANED,
    inFlight: {
      at: T(4, 40),
      mission: { missionId: LANED.missionId, code: "AIX", name: LANED.name, state: "open", goal: "g", charterConfirmed: true, repos: [], mainId: null, mainHistory: [] },
      criteria: { met: 0, total: 0, open: [] },
      requests: [
        request("req-20261025T021049Z", "ws-be", "ai-assistant", "Audit both repos", "3729405aa", { phase: "implementing", at: T(4, 31), line: "" }),
        request("req-20261025T040712Z", "ws-be-2", "ai-assistant", "Keep only the bypass-authz flag", "51e2660aa", null),
        request("req-20261025T043712Z", "ws-ui-2", "xspace-ai-assistant", "Menu entries for the ops screens", "c41d7e2aa", null),
      ],
      questions: [],
      asks: [],
      links: [],
      owner: [],
      journal: [],
      unknown: [],
    },
    waiting: [
      {
        kind: "held",
        id: "hold-20261025T040900Z",
        topic: "Wire the ops screens to the new endpoints",
        after: [{ requestId: "req-20261025T040712Z", topic: "Keep only the bypass-authz flag" }],
        state: "held",
        since: T(4, 9),
        repo: "xspace-ai-assistant",
        newLane: true,
      },
      { kind: "tell", id: "out-000000000001", requestId: "req-20261025T021050Z", workerId: "9b40933aa", owner: true, text: "check why the UI shows nothing new", state: "steered", since: T(4, 33) },
      { kind: "tell", id: "out-000000000002", requestId: "req-20261025T021049Z", workerId: "3729405aa", owner: false, text: "also list the four routes in the menu", state: "queued", since: T(4, 37) },
    ],
  };
  const view = missionPageOf(LANES_PAGE, READ);
  const actions = () => ({ back: vi.fn(), openMain: vi.fn(), ui: vi.fn(), saveRename: vi.fn(), close: vi.fn(), addRepos: vi.fn(), answers: vi.fn(), confirmAnswers: vi.fn(), memory: vi.fn(), openAgent: vi.fn(), openInbox: vi.fn(), revoke: vi.fn(), askAgain: vi.fn() });
  const draw = (compact: boolean, on = actions()) => renderTree(MissionPageBody({ page: view, ui: PAGE_UI_IDLE, addable: [], compact, on, styles, theme }));

  it("reads each repo's lanes: n of 7, the work and its Workers, state and age, a free lane's merge, the overlap", () => {
    const repositories = view.repositories!;
    expect(repositories.meta).toBe("up to 7 lanes a repository · read 04:40");
    expect(repositories.mrHeader).toBe("Merge request · push");
    const [be, ui] = repositories.rows;
    expect([be!.lanesLine, ui!.lanesLine]).toEqual(["3 of 7 lanes", "2 of 7 lanes"]);
    expect(be!.lanes.map((row) => [row.label, row.branch, row.work?.topic ?? row.idle, row.state, row.note, row.phone, row.phoneState?.text ?? null])).toEqual([
      ["lane 1", "m/AIX/ai-assistant", "Audit both repos", { text: "working · 2 h 12 min", tone: "info" }, null, "1 · Audit both repos", "working 2 h 12 min"],
      ["lane 2", "m/AIX/ai-assistant-2", "Keep only the bypass-authz flag", { text: "working · 6 min", tone: "info" }, "merges into the mission branch at finished", "2 · Keep only the bypass-authz flag", "working 6 min"],
      ["lane 3", "m/AIX/ai-assistant-3", "free", null, "merged 03:58 · kept for the next piece of work", "3 · free", null],
    ]);
    expect(ui!.lanes[1]!.work).toEqual({ topic: "Menu entries for the ops screens", workers: [{ short: "c41d7e2", agentId: "c41d7e2aa" }, { short: "08aa3f9", agentId: "08aa3f9aa" }], count: "2 Workers" });
    expect(ui!.lanes[1]!.phone).toBe("2 · Menu entries for the ops screens · 2 Workers");
    expect(be!.lanes[0]!.work?.count).toBeNull();
    expect(ui!.overlaps).toEqual([
      { lead: "Lanes 1 and 2 of xspace-ai-assistant both change", files: "libs/ui-ai-assistant/src/lib/ops/OpsMenu.tsx", told: "the Main was told 04:38", phone: "Lanes 1 and 2 change the same file · Main told" },
    ]);
    expect(be!.push.short).toBe("allowed");
  });

  it("reads a lane's state from In flight, a waiting merge, a lane being made, and many shared files", () => {
    const waitingYou = laneRowOf(lane({ lane: 2, branch: "b-2", workspaceId: "w", requests: [{ requestId: "req-x", topic: "T", workerIds: ["w1"], since: T(4, 30) }] }), READ, () => ({ text: "waiting for you · Q1", tone: "warning" }));
    expect(waitingYou.state).toEqual({ text: "waiting for you · Q1 · 10 min", tone: "warning" });
    const merge = laneRowOf(lane({ lane: 2, branch: "b-2", workspaceId: "w", mergePending: { since: T(4, 20), reason: "lane 1's uncommitted changes touch src/a.ts", files: ["src/a.ts"] } }), READ);
    expect([merge.idle, merge.state, merge.note, merge.phone, merge.phoneState]).toEqual(["no live request", { text: "merge waits · 20 min", tone: "warning" }, "lane 1's uncommitted changes touch src/a.ts", "2 · no live request", { text: "merge waits 20 min", tone: "warning" }]);
    expect(laneRowOf(lane({ lane: 4, branch: "b-4", workspaceId: null, state: "creating" }), READ).idle).toBe("being made");
    expect(laneRowOf(lane({ lane: 1, branch: "b", workspaceId: "w" }), READ)).toMatchObject({ idle: "free", state: null, note: null, phone: "1 · free" });
    const many = repositoriesOf({ code: "AIX", repos: [{ ...UI, placement: placed({ branch: "b", lanes: [], overlaps: [{ lanes: [2, 3], files: ["a", "b", "c", "d", "e"], toldAt: null }] }) }] }, READ)!;
    expect(many.rows[0]!.overlaps[0]).toMatchObject({ files: "a, b, c, and 2 more", told: "the Main was told", phone: "Lanes 2 and 3 change the same files · Main told" });
  });

  it("reads In flight's lane column, the lane's other Workers and a request's start; and the Waiting lines", () => {
    const flight = view.inFlight!;
    expect(flight.repoHeader).toBe("Repository · lane");
    expect(flight.requests.map((entry) => [entry.repo, entry.phoneRepo, entry.worker, entry.moreWorkers, entry.lastReport])).toEqual([
      ["ai-assistant · 1", "ai-assistant 1", "3729405", 0, "implementing · 04:31"],
      ["ai-assistant · 2", "ai-assistant 2", "51e2660", 0, "started 04:34"],
      ["xspace-ai-assistant · 2", "xspace-ai-assistant 2", "c41d7e2", 1, "started 04:36"],
    ]);
    expect(flight.waiting!.map((row) => [row.what, row.note, row.worker, row.after, row.status, row.since, row.then])).toEqual([
      ["Wire the ops screens to the new endpoints", "a request paseo-bm starts by itself", null, [{ request: "req-…040712Z", topic: "Keep only the bypass-authz flag" }], null, "04:09 · 31 min", { text: "a new Worker in a free lane of xspace-ai-assistant", tone: "muted" }],
      ['Your words "check why the UI shows nothing new"', "to", "9b40933", null, { text: "reached it mid-turn", tone: "success" }, "04:33", { text: "—", tone: "muted" }],
      ['"also list the four routes in the menu"', "a Main's tell to", "3729405", null, { text: "the end of its turn", tone: "warning" }, "04:37 · 3 min", { text: "delivered when its turn ends", tone: "muted" }],
    ]);
    // A held request waiting on a stopped one, a lane-1 one, a replaced turn, a tell held by the wake gate; an older server shows no Waiting part.
    expect(waitingRowOf({ kind: "held", id: "h", topic: "T", after: [{ requestId: "req-20261025T040712Z", topic: null }], state: "waiting-stopped", since: T(4, 0), repo: "be", newLane: false }, READ)).toMatchObject({
      status: { text: "a request it waits for stopped", tone: "warning" },
      then: { text: "it does not start by itself: the Main gives it again or cancels it", tone: "warning" },
      phone: { lead: "T", bold: true, rest: " · after req-…040712Z", status: { text: "stopped", tone: "warning" }, age: "40 min" },
    });
    expect(waitingRowOf({ kind: "held", id: "h", topic: "T", after: [], state: "held", since: T(4, 0), repo: "be", newLane: false }, READ).then.text).toBe("a new Worker in be");
    expect(waitingRowOf({ kind: "tell", id: "o", requestId: "r", workerId: "abcdefghij", owner: true, text: "x", state: "replaced", since: T(4, 0) }, READ)).toMatchObject({ status: { text: "its turn was replaced" }, since: "04:00" });
    expect(waitingRowOf({ kind: "tell", id: "o", requestId: "r", workerId: "abcdefghij", owner: false, text: "x", state: "held", since: T(4, 0) }, READ)).toMatchObject({ status: { text: "the end of its wait" }, since: "04:00 · 40 min" });
    const older: MissionGetOutput = { ...LANES_PAGE, summary: AIX };
    delete older.waiting;
    expect(missionPageOf(older, READ).inFlight).toMatchObject({ repoHeader: "Repository", waiting: null });
  });

  describe("the mission's line (ADR-045 decision 5)", () => {
    const HEAD = "req-20261025T021049Z";
    const onPage = (line: MissionGetOutput["line"]) => missionPageOf({ ...LANES_PAGE, line }, READ).inFlight!.line;

    it("reads Step n of m, its title and its repo while it runs", () => {
      expect(onPage({ n: 2, of: 4, title: "Wire the screens", state: "running", requestId: HEAD, why: null })).toEqual({ text: "Step 2 of 4 · Wire the screens · ai-assistant · 1", state: { text: "running", tone: "info" } });
    });

    it("reads the reason of a stop, and a started step that stopped still reads as started", () => {
      const reason = "req-20261025T040712Z has no live Worker";
      expect(onPage({ n: 2, of: 4, title: "Wire", state: "stopped", requestId: HEAD, why: reason })!.state).toEqual({ text: "started, stopped: req-…040712Z has no live Worker", tone: "warning" });
      expect(onPage({ n: 3, of: 4, title: "Wire", state: "stopped", requestId: null, why: reason })).toEqual({ text: "Step 3 of 4 · Wire", state: { text: "stopped: req-…040712Z has no live Worker", tone: "warning" } });
      expect(onPage({ n: 2, of: 4, title: "Wire", state: "blocked", requestId: HEAD, why: "waiting for you" })!.state).toEqual({ text: "blocked: waiting for you", tone: "warning" });
      expect(onPage({ n: 4, of: 4, title: "Wire", state: "done", requestId: HEAD, why: null })!.state).toEqual({ text: "done", tone: "success" });
    });

    it("shows nothing new with no line, or from an older server", () => {
      expect(onPage(null)).toBeNull();
      expect(onPage(undefined)).toBeNull();
      expect(view.inFlight!.line).toBeNull();
      expect(texts(draw(false)).some((text) => text.startsWith("Step "))).toBe(false);
    });

    it("draws one row in In flight, wide and on a phone", () => {
      const page = missionPageOf({ ...LANES_PAGE, line: { n: 2, of: 4, title: "Wire the screens", state: "stopped", requestId: HEAD, why: "req-20261025T040712Z has no live Worker" } }, READ);
      for (const compact of [false, true]) {
        const shown = texts(renderTree(MissionPageBody({ page, ui: PAGE_UI_IDLE, addable: [], compact, on: actions(), styles, theme })));
        expect(shown, String(compact)).toContain("Step 2 of 4 · Wire the screens · ai-assistant · 1");
        expect(shown, String(compact)).toContain("started, stopped: req-…040712Z has no live Worker");
      }
    });

    it("prefixes a held step in Waiting with its place, and shows the stored reason of a stop", () => {
      const held = { kind: "held" as const, id: "h", topic: "Wire", after: [], since: T(4, 0), repo: "be", newLane: false };
      expect(waitingRowOf({ ...held, state: "held", step: { n: 3, of: 4, title: "Wire" } }, READ)).toMatchObject({ what: "Step 3 of 4 · Wire", status: null, phone: { lead: "Step 3 of 4 · Wire", status: null } });
      expect(waitingRowOf({ ...held, state: "waiting-stopped", why: "req-20261025T040712Z did not pass its finish gate: no" }, READ)).toMatchObject({ what: "Wire", status: { text: "req-…040712Z did not pass its finish gate: no", tone: "warning" } });
    });
  });

  it("draws artboard Q: Repositories with lanes and the overlap line, In flight with the lane column and the Waiting part", () => {
    const on = actions();
    const nodes = draw(false, on);
    const shown = texts(nodes);
    for (const text of [
      "up to 7 lanes a repository · read 04:40", "Repository · lane", "Branch", "Work", "State", "Merge request · push",
      "ai-assistant · 3 of 7 lanes", "m/AIX/ai-assistant → dev", "the mission branch: lanes merge here", "↑9 ↓0 · clean", "!2 open · allowed", "Revoke",
      "lane 1", "m/AIX/ai-assistant", "Audit both repos", "3729405", "working · 2 h 12 min",
      "lane 2", "m/AIX/ai-assistant-2", "Keep only the bypass-authz flag", "51e2660", "working · 6 min", "merges into the mission branch at finished",
      "lane 3", "m/AIX/ai-assistant-3", "free", "merged 03:58 · kept for the next piece of work",
      "xspace-ai-assistant · 2 of 7 lanes", "↑14 ↓0 · ● uncommitted", "!4 open · allowed",
      "Menu entries for the ops screens", "c41d7e2,", "08aa3f9", "· 2 Workers", "working · 4 min",
      "Lanes 1 and 2 of xspace-ai-assistant both change libs/ui-ai-assistant/src/lib/ops/OpsMenu.tsx · the Main was told 04:38",
      "A lane is a worktree of its own on its own branch, made from the mission branch. When its request finishes, the Worker brings the mission branch into the lane and paseo-bm moves the mission branch forward; push and merge request stay one per repository. A free lane is kept for the next piece of work; you remove worktrees when the mission closes.",
      "In flight", "ai-assistant · 1", "ai-assistant · 2", "xspace-ai-assistant · 2", "+1", "implementing · 04:31", "started 04:34",
      "Waiting", "What", "For", "Since", "Then",
      "Wire the ops screens to the new endpoints", "a request paseo-bm starts by itself", "after req-…040712Z (Keep only the bypass-authz flag)", "04:09 · 31 min", "a new Worker in a free lane of xspace-ai-assistant",
      'Your words "check why the UI shows nothing new"', "to", "9b40933", "reached it mid-turn", "04:33",
      '"also list the four routes in the menu"', "a Main's tell to", "the end of its turn", "04:37 · 3 min", "delivered when its turn ends",
      "Your own words reach a busy Worker at once, inside its turn. Other messages wait for its turn to end. Work that depends on another request waits here and starts by itself when that request finishes.",
    ]) {
      expect(shown, text).toContain(text);
    }
    // Order: the repo row, its lanes, the next repo, the overlap line, the footnote; In flight's table, Waiting, then Questions.
    const order = ["ai-assistant · 3 of 7 lanes", "lane 3", "xspace-ai-assistant · 2 of 7 lanes", "Lanes 1 and 2 of xspace-ai-assistant both change libs/ui-ai-assistant/src/lib/ops/OpsMenu.tsx · the Main was told 04:38", "In flight", "started 04:36", "Waiting", "Wire the ops screens to the new endpoints", "Questions"].map((text) => shown.indexOf(text));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    // A lane's Worker opens it.
    pressByLabel(nodes, "Open Worker 08aa3f9");
    expect(on.openAgent).toHaveBeenCalledWith("08aa3f9aa");
  });

  it("draws artboard R: each repo's lanes and the overlap mark, In flight's lane, the Waiting lines", () => {
    const on = actions();
    const nodes = draw(true, on);
    const shown = texts(nodes);
    for (const text of [
      "ai-assistant · 3 of 7 lanes · ↑9 ↓0 · clean",
      "1 · Audit both repos · working 2 h 12 min",
      "2 · Keep only the bypass-authz flag · working 6 min",
      "3 · free",
      "xspace-ai-assistant · 2 of 7 lanes · ↑14 ↓0 · ● uncommitted",
      "1 · Audit both repos · working 11 min",
      "2 · Menu entries for the ops screens · 2 Workers · working 4 min",
      "■ Lanes 1 and 2 change the same file · Main told",
      "Audit both repos · ai-assistant 1 · working",
      "Keep only the bypass-authz flag · ai-assistant 2 · working",
      "Menu entries for the ops screens · xspace-ai-assistant 2 · working",
      "Waiting",
      "Wire the ops screens to the new endpoints · after Keep only the bypass-authz flag · 31 min",
      "Your words to 9b40933 · reached it mid-turn",
      "A tell to 3729405 · end of its turn · 3 min",
    ]) {
      expect(shown, text).toContain(text);
    }
    const order = ["ai-assistant · 3 of 7 lanes · ↑9 ↓0 · clean", "3 · free", "xspace-ai-assistant · 2 of 7 lanes · ↑14 ↓0 · ● uncommitted", "■ Lanes 1 and 2 change the same file · Main told", "In flight", "Waiting", "A tell to 3729405 · end of its turn · 3 min"].map((text) => shown.indexOf(text));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    // Revoke stays on a phone (artboard J's push line).
    expect(shown).toContain("Push & MR allowed · Revoke");
  });
});
