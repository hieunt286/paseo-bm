import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearBindingCache } from "../plugin/server/agent-bindings";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { createMemoryStore } from "../plugin/server/memory-store";
import { createMissionAutonomyStore } from "../plugin/server/mission-autonomy-store";
import { createMissionDecisionStore } from "../plugin/server/mission-decisions";
import { clearRequestIndexCache, createMissionRoster } from "../plugin/server/mission-roster";
import { createMissionStore, type Mission } from "../plugin/server/mission-store";
import { missionCardOf } from "../plugin/server/mission-tools";
import {
  MEMORY_LIST_LIMIT,
  MISSION_PAGE_JOURNAL,
  handleMemoryList,
  handleMissionAnswerSwitch,
  handleMissionChange,
  handleMissionGet,
  handleMissionsList,
  liveWorkersOf,
  registerMissionsRpcs,
} from "../plugin/server/missions-rpc";
import { ensureMissionsHome, missionsHomeDirOf, type MissionsPaseo } from "../plugin/server/missions-home";
import { createAlertStore } from "../plugin/server/alert-store";
import { NO_TURN_REASON, createOutbox, noTurnLeadOf } from "../plugin/server/outbox";
import { createPeerLinkStore } from "../plugin/server/peer-links";
import { clearRequestRegistryCache, createRequestRegistry } from "../plugin/server/request-registry";
import { clearTraceStoreCache } from "../plugin/server/trace-store";
import { mainTitleOf } from "../plugin/server/role-title";
import { memoryListRpc, missionAnswerSwitchRpc, missionChangeRpc, missionGetRpc, missionIntegrationAskRpc, missionIntegrationRevokeRpc, missionsListRpc } from "../plugin/shared/contracts";
import { answerDecision } from "../plugin/shared/decisions";
import { makeDecision } from "./helpers/decisions";
import { fakePaseo, type FakeAgent } from "./helpers/fake-paseo";
import { fakeCli } from "./helpers/fake-cli";

/**
 * WP-302 (missions design §10.2, §10.4): the Missions screen's RPCs over a
 * fixture data folder and a fake Paseo — missions.list, mission.get,
 * memory.list, and mission.change's refusals (nothing written) and effects
 * (journal, the Main told, retitled). A fake `paseo` CLI; no daemon.
 */

const NOW = new Date("2026-10-09T10:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const iso = (minutes: number) => ago(minutes).toISOString();
const DAY = 24 * 60;

const MAIN = "main-1";
const REQ1 = "req-20261009T090000Z";
const REQ2 = "req-20261009T091000Z";
const REQ3 = "req-20261009T092000Z";
const REQ_C = "req-20261009T093000Z";

/**
 * Every test runs in the same `root`, emptied after it; the fixture's data
 * folder is built there once (`beforeAll`) and kept in `template`, and a test
 * that asks for it gets a fresh copy at the same path, so every absolute path
 * the stores keep still holds. Every read cache is dropped between tests.
 */
let root: string;
let home: string;
let template: string;
let built: Awaited<ReturnType<typeof buildFixture>>;

function stubHome(): void {
  vi.stubEnv("HOME", root);
  vi.stubEnv("PASEO_BM_HOME", home);
}

function clearCaches(): void {
  clearJsonFileCache();
  clearBindingCache();
  clearRequestIndexCache();
  clearRequestRegistryCache();
  clearDecisionStoreCache();
  clearTraceStoreCache();
}

function emptyRoot(): void {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "bm-missions-rpc-"));
  home = join(root, ".paseo-bm");
  template = mkdtempSync(join(tmpdir(), "bm-missions-rpc-template-"));
  stubHome();
  built = await buildFixture();
  cpSync(home, template, { recursive: true });
  vi.unstubAllEnvs();
  clearCaches();
  emptyRoot();
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(template, { recursive: true, force: true });
});
beforeEach(stubHome);
afterEach(() => {
  vi.unstubAllEnvs();
  clearCaches();
  emptyRoot();
});

const manager = (id: string, extra: Partial<FakeAgent> = {}): FakeAgent => ({ id, provider: "bm-manager", workspaceId: "wks-own", labels: { "bm.role": "manager" }, ...extra });
const worker = (id: string, workspaceId: string, extra: Partial<FakeAgent> = {}): FakeAgent => ({ id, provider: "bm-worker", workspaceId, labels: { "bm.role": "worker" }, ...extra });

const AGENTS: FakeAgent[] = [
  manager(MAIN, { status: "idle" }),
  manager("main-2", { status: "running" }),
  manager("main-3", { status: "error" }),
  manager("main-4", { status: "idle", archivedAt: iso(DAY) }),
  worker("wkr-1", "wks-a", { status: "running" }),
  worker("wkr-gone", "wks-a", { status: "idle", archivedAt: iso(30) }),
  worker("wkr-2", "wks-b", { status: "idle" }),
  worker("wkr-3", "wks-a", { status: "closed" }),
];

function daemon() {
  return fakePaseo<MissionsPaseo>({
    agents: AGENTS,
    workspaces: [
      { id: "wks-a", directory: "/repo/api" },
      { id: "wks-b", directory: "/repo/web" },
      { id: "wks-c", directory: "/repo/docs" },
      { id: "wks-own", directory: missionsHomeDirOf(home) },
    ],
  });
}

function missionAt(minutesAgo: number, init: { code: string; name: string; repos: string[]; mainId: string | null }): Mission {
  const created = createMissionStore(home, { now: () => ago(minutesAgo) }).create({ ...init, goal: `${init.name} goal`, createdBy: "owner" });
  if (!created.ok) throw new Error(created.reasons.join("; "));
  return created.mission;
}

function update(missionId: string, change: (mission: Mission) => Mission): Mission {
  const result = createMissionStore(home).update(missionId, change);
  if (!result.ok) throw new Error(result.reasons.join("; "));
  return result.mission;
}

/** WEB (open, two repos, three requests), BILL (open, newer, level 4), OPS and OLD (closed). Run once, by `beforeAll`. */
async function buildFixture() {
  const fake = daemon();
  await ensureMissionsHome(fake.paseo, { home });
  let web = missionAt(5 * DAY, { code: "WEB", name: "Website", repos: ["wks-a", "wks-b"], mainId: MAIN });
  web = update(web.missionId, (mission) => ({
    ...mission,
    charter: {
      ...mission.charter,
      nonGoals: ["No redesign"],
      confirmedAt: iso(4 * DAY),
      budget: { requests: 3, workers: null, reviewCalls: null, days: null },
      doneCriteria: [
        { id: "D1", text: "Invoices list", status: "met", at: iso(DAY), evidence: "shipped" },
        { id: "D2", text: "Invoice detail", status: "open", at: null, evidence: null },
        { id: "D3", text: "Invoice export", status: "dropped", at: iso(DAY), evidence: null },
      ],
    },
    plan: { text: "1. API\n2. UI", updatedAt: iso(60) },
    contracts: [{ id: "C1", title: "Invoice API", providerRepo: "wks-a", consumerRepos: ["wks-b"], text: "GET /invoices", version: 2, updatedAt: iso(90), source: "api/openapi.yaml" }],
  }));
  const bill = missionAt(2 * DAY, { code: "BILL", name: "Billing", repos: ["wks-c"], mainId: "main-2" });
  createMissionAutonomyStore(home).setLevel(bill.missionId, 4);
  const ops = missionAt(10 * DAY, { code: "OPS", name: "Ops", repos: ["wks-a"], mainId: "main-3" });
  update(ops.missionId, (mission) => ({ ...mission, state: "closed", closedAt: iso(3 * DAY) }));
  const old = missionAt(20 * DAY, { code: "OLD", name: "Old", repos: ["wks-b"], mainId: "main-4" });
  update(old.missionId, (mission) => ({ ...mission, state: "closed", closedAt: iso(DAY) }));

  // The roster: REQ1 (a live Worker, then an archived one; an open owner question), REQ2 (a blocked report), REQ3 (finished).
  const roster = createMissionRoster(home);
  roster.add(web.missionId, { requestId: REQ1, workspaceId: "wks-a", topic: "Invoice API", workerId: "wkr-1" });
  roster.add(web.missionId, { requestId: REQ1, workspaceId: "wks-a", topic: "Invoice API", workerId: "wkr-gone" });
  roster.add(web.missionId, { requestId: REQ2, workspaceId: "wks-b", topic: "Invoice screen", workerId: "wkr-2" });
  roster.add(web.missionId, { requestId: REQ3, workspaceId: "wks-a", topic: "", workerId: "wkr-3" });
  roster.setState(web.missionId, REQ3, "finished");
  const outbox = createOutbox(home, { now: () => ago(20) });
  outbox.add("wks-b", { kind: "report", requestId: REQ2, from: "wkr-2", to: MAIN, text: "BM-REPORT\nphase: blocked\nwaiting on the API" });

  // The questions: Q1 open (counted), Q2 answered and a question of a request of no mission (not counted); one open m: card.
  const decisions = createDecisionStore(home);
  decisions.open(makeDecision({ id: `q:${REQ1}:Q1`, workspaceId: "wks-a", requestId: REQ1, askedAt: iso(30) }));
  decisions.open(makeDecision({ id: `q:${REQ1}:Q2`, workspaceId: "wks-a", requestId: REQ1, askedAt: iso(40), subject: "export-format" }));
  decisions.transition(`q:${REQ1}:Q2`, (decision) => answerDecision(decision, { via: "inbox", optionKey: "c", words: null, at: iso(35) }), "wks-a");
  decisions.open(makeDecision({ id: "q:req-20261001T000000Z:Q1", workspaceId: "wks-a", requestId: "req-20261001T000000Z", askedAt: iso(30) }));
  const cards = createMissionDecisionStore(home);
  cards.open(missionCardOf(web, { goal: "Ship v2 and v3" }, { id: cards.nextId(web.missionId), mainId: MAIN, at: iso(10) }));

  // The links: REQ1 asked wks-b twice (one live with 2 messages, one closed) and took one of wks-c (1 message).
  const ids = ["peer-000000000001", "peer-000000000002", "peer-000000000003"];
  const links = createPeerLinkStore(home, { newId: () => ids.shift()!, now: () => ago(15) });
  const message = (linkId: string, workspaceId: string, agentId: string) => {
    const record = outbox.add(workspaceId, { kind: "peer", requestId: REQ1, from: agentId, to: "someone", text: "x" });
    links.appendMessage(linkId, { recordId: record.id, workspaceId, side: "asker", agentId, kind: "peer", text: "x" });
  };
  links.createLink({ kind: "question", from: { workspaceId: "wks-a", requestId: REQ1, agentId: "wkr-1", role: "worker" }, to: { workspaceId: "wks-b", managerId: null }, text: "Which fields?" });
  message("peer-000000000001", "wks-a", "wkr-1");
  message("peer-000000000001", "wks-a", "wkr-1");
  links.createLink({ kind: "question", from: { workspaceId: "wks-a", requestId: REQ1, agentId: "wkr-1", role: "worker" }, to: { workspaceId: "wks-b", managerId: null }, text: "Old" });
  message("peer-000000000002", "wks-a", "wkr-1");
  links.closeLink("peer-000000000002", "asker");
  links.createLink({ kind: "work", from: { workspaceId: "wks-c", requestId: REQ_C, agentId: "wkr-c", role: "worker" }, to: { workspaceId: "wks-a", managerId: null }, text: "Add a field" });
  links.takeLink("peer-000000000003", { workspaceId: "wks-a", requestId: REQ1, workerId: "wkr-1" });
  message("peer-000000000003", "wks-c", "wkr-c");

  const store = createMissionStore(home);
  for (let n = 1; n <= 55; n += 1) store.appendJournal(web.missionId, { kind: "note", by: "plugin", text: `line ${n}` });
  return { web: store.get(web.missionId)!, bill, ops, old };
}

/** A fresh copy of the fixture's data folder at `home`, and a fresh fake Paseo that has opened the Missions home. */
async function fixture() {
  cpSync(template, home, { recursive: true });
  const fake = daemon();
  await ensureMissionsHome(fake.paseo, { home });
  return { fake, ...structuredClone(built) };
}

const deps = (extra: Record<string, unknown> = {}) => ({ home, now: () => NOW, log: () => {}, ...extra });

describe("missions.list (§10.4)", () => {
  it("lists open missions newest first, then closed ones newest closed first, each summary as §10.2 reads it", async () => {
    const { fake, web, bill, ops, old } = await fixture();
    const listed = missionsListRpc.output.parse(await handleMissionsList(fake.paseo, deps()));
    expect(listed.missions.map((mission) => mission.code)).toEqual(["BILL", "WEB", "OLD", "OPS"]);
    const [billing, website, oldest, operations] = listed.missions;
    expect(website).toEqual({
      missionId: web.missionId,
      code: "WEB",
      name: "Website",
      state: "open",
      createdAt: iso(5 * DAY),
      closedAt: null,
      main: { agentId: MAIN, state: "idle" },
      level: 2,
      delegated: ["proceed", "staffing"],
      // A mission never set reads as technical (ADR-053 decision 3).
      answers: "technical",
      repos: [
        { workspaceId: "wks-a", name: "api" },
        { workspaceId: "wks-b", name: "web" },
      ],
      liveWorkers: 2,
      requests: 3,
      // D3 is dropped: 1 of 2.
      criteria: { met: 1, total: 2 },
      // Q1 and the m: card.
      questions: 2,
    });
    // Level 4 delegates every class, in MISSION_CLASSES order, and reads as effects.
    expect(billing).toMatchObject({ missionId: bill.missionId, main: { agentId: "main-2", state: "working" }, level: 4, answers: "effects", liveWorkers: 0, requests: 0, questions: 0 });
    expect(billing!.delegated).toEqual(["proceed", "staffing", "scope-repo", "answer-technical", "answer-effects", "split"]);
    expect(billing!.repos).toEqual([{ workspaceId: "wks-c", name: "docs" }]);
    expect(oldest).toMatchObject({ missionId: old.missionId, state: "closed", closedAt: iso(DAY), main: { agentId: "main-4", state: "none" } });
    expect(operations).toMatchObject({ missionId: ops.missionId, state: "closed", main: { agentId: "main-3", state: "stopped" } });
  });

  it("reads as none without a data folder or without missions", async () => {
    expect(await handleMissionsList(undefined, { home: null })).toEqual({ missions: [] });
    // ADR-053 decision 3: where New mission starts is read with the list; with no 0.9.0 repo policy, technical.
    expect(await handleMissionsList(daemon().paseo, deps())).toEqual({ missions: [], newMissionAnswers: "technical" });
  });
});

describe("mission.get (§10.4)", () => {
  it("returns the page: charter, rows, contracts, the newest journal lines and the plan", async () => {
    const { fake, web } = await fixture();
    const page = missionGetRpc.output.parse(await handleMissionGet({ missionId: web.missionId }, fake.paseo, deps()));
    expect(page.summary.code).toBe("WEB");
    // ADR-045 decision 5: a mission with no line carries none.
    expect(page.line).toBeNull();
    // ADR-036 (§17.1): the owner's integration.ci, off by default, so the repo rows show no CI.
    expect(page.summary.ci).toBe("off");
    expect(page.charter).toEqual({
      goal: "Website goal",
      nonGoals: ["No redesign"],
      confirmedAt: iso(4 * DAY),
      criteria: [
        { id: "D1", text: "Invoices list", status: "met", at: iso(DAY) },
        { id: "D2", text: "Invoice detail", status: "open", at: null },
        { id: "D3", text: "Invoice export", status: "dropped", at: iso(DAY) },
      ],
      budget: { requests: 3, workers: null, reviewCalls: null, days: null },
    });
    expect(page.rows).toEqual([
      {
        repo: { workspaceId: "wks-a", name: "api" },
        requestId: REQ1,
        topic: "Invoice API",
        // wkr-gone is newer but archived: the newest live Worker.
        workerId: "wkr-1",
        phase: "blocked",
        tier: null,
        ownerQuestions: ["Q1"],
        links: [
          { repo: { workspaceId: "wks-b", name: "web" }, messages: 2 },
          { repo: { workspaceId: "wks-c", name: "docs" }, messages: 1 },
        ],
      },
      { repo: { workspaceId: "wks-b", name: "web" }, requestId: REQ2, topic: "Invoice screen", workerId: "wkr-2", phase: "blocked", tier: null, ownerQuestions: [], links: [] },
      { repo: { workspaceId: "wks-a", name: "api" }, requestId: REQ3, topic: null, workerId: "wkr-3", phase: "finished", tier: null, ownerQuestions: [], links: [] },
    ]);
    expect(page.contracts).toEqual([
      { id: "C1", title: "Invoice API", provider: { workspaceId: "wks-a", name: "api" }, consumers: [{ workspaceId: "wks-b", name: "web" }], version: 2, updatedAt: iso(90) },
    ]);
    expect(page.journal).toHaveLength(MISSION_PAGE_JOURNAL);
    expect(page.journal[0]).toMatchObject({ kind: "note", by: "plugin", text: "line 55" });
    expect(page.journal.at(-1)!.text).toBe("line 6");
    expect(page.plan).toEqual({ text: "1. API\n2. UI", updatedAt: iso(60) });
  });

  it("a row is working when nothing blocks it, stopped as the roster says", async () => {
    const { fake, web } = await fixture();
    createOutbox(home, { now: () => ago(5) }).add("wks-b", { kind: "report", requestId: REQ2, from: "wkr-2", to: MAIN, text: "BM-REPORT\nphase: bead-implemented" });
    createMissionRoster(home).setState(web.missionId, REQ3, "stopped");
    const page = await handleMissionGet({ missionId: web.missionId }, fake.paseo, deps());
    expect(page.rows.map((row) => row.phase)).toEqual(["blocked", "working", "stopped"]);
  });

  it("a row carries its tier as its newest report sized it, from the request registry (ADR-053 decision 8)", async () => {
    const { fake, web } = await fixture();
    const registry = createRequestRegistry(home, { log: () => {} });
    registry.register("wks-b", REQ2, { source: "tool", workerId: "wkr-2" });
    registry.noteReport("wks-b", REQ2, { tier: "Medium", phase: "bead-implemented", at: iso(5) });
    const page = missionGetRpc.output.parse(await handleMissionGet({ missionId: web.missionId }, fake.paseo, deps()));
    expect(page.rows.map((row) => [row.requestId, row.tier])).toEqual([
      [REQ1, null],
      [REQ2, "Medium"],
      [REQ3, null],
    ]);
  });

  it("a row is blocked while a delivery of its request stands failed (ADR-042)", async () => {
    const { fake, web } = await fixture();
    createOutbox(home, { now: () => ago(5) }).add("wks-b", { kind: "report", requestId: REQ2, from: "wkr-2", to: MAIN, text: "BM-REPORT\nphase: bead-implementing" });
    createAlertStore(home).raise({ workspaceId: "wks-b", kind: "delivery-dropped", subject: REQ2, detail: "the answers did not arrive" });
    const page = await handleMissionGet({ missionId: web.missionId }, fake.paseo, deps());
    expect(page.rows.find((row) => row.requestId === REQ2)?.phase).toBe("blocked");
  });

  it("refuses an unknown mission with E_MISSION_INVALID", async () => {
    const { fake } = await fixture();
    await expect(handleMissionGet({ missionId: "mis-0000000000" }, fake.paseo, deps())).rejects.toMatchObject({ code: "E_MISSION_INVALID" });
  });
});

describe("mission.change (§10.4)", () => {
  /** Everything a change could write. */
  const written = (missionId: string) => ({
    mission: createMissionStore(home).get(missionId),
    journal: createMissionStore(home).journal(missionId, 1_000).length,
    told: createOutbox(home).list("wks-own").length,
  });

  it("the owner's change wakes a resting Main of a mission with no active request: it is never settled as a silent note", async () => {
    const { fake, web } = await fixture();
    const { cli } = fakeCli();
    for (const requestId of [REQ1, REQ2]) createMissionRoster(home).setState(web.missionId, requestId, "finished");
    fake.setAgents(fake.agents.map((agent) => (agent.id === MAIN ? { ...agent, status: "closed", persistence: { sessionId: "session-1" } } : agent)));
    await handleMissionChange({ missionId: web.missionId, name: "Website v2" }, fake.paseo, deps({ cli }));
    expect(createOutbox(home).list("wks-own")).toMatchObject([{ kind: "message", requestId: web.missionId, from: "owner", to: MAIN, state: "delivered", reason: null }]);
    expect(fake.sends.filter((send) => send.id === MAIN).map((send) => send.text)).toEqual([expect.stringContaining('The owner changed your mission from the Missions screen: rename it "Website v2".')]);
  });

  it("applies the owner's change at once: the mission, a charter journal line by owner, the Main told, retitled and relabelled", async () => {
    const { fake, web } = await fixture();
    const { cli, calls } = fakeCli();
    const output = missionChangeRpc.output.parse(
      await handleMissionChange({ missionId: web.missionId, name: "  Website v2 ", code: "WEBX", addRepos: ["wks-c", "wks-a"] }, fake.paseo, deps({ cli })),
    );
    expect(output.summary).toMatchObject({ missionId: web.missionId, code: "WEBX", name: "Website v2" });
    expect(output.summary.repos.map((repo) => repo.workspaceId)).toEqual(["wks-a", "wks-b", "wks-c"]);
    const stored = createMissionStore(home).get(web.missionId)!;
    expect(stored).toMatchObject({ code: "WEBX", name: "Website v2", charter: { repos: ["wks-a", "wks-b", "wks-c"] } });
    const lines = 'rename it "Website v2"; set its code to WEBX; add the repos wks-c';
    expect(createMissionStore(home).journal(web.missionId).at(-1)).toMatchObject({
      kind: "charter",
      by: "owner",
      text: `The owner changed the mission from the Missions screen: ${lines}.`,
    });
    const [told] = createOutbox(home).list("wks-own");
    expect(told).toMatchObject({ kind: "message", requestId: web.missionId, from: "owner", to: MAIN });
    expect(told!.text).toContain(`The owner changed your mission from the Missions screen: ${lines}.`);
    expect(calls).toEqual([
      ["agent", "update", MAIN, "--name", mainTitleOf("WEBX", "Website v2"), "--json"],
      ["agent", "update", MAIN, "--label", "bm.missionCode=WEBX", "--json"],
    ]);
  });

  it("closes a mission whose Workers are idle, and its active requests become stopped (mission runtime design §5.4)", async () => {
    const { fake, web } = await fixture();
    fake.byId("wkr-1")!.status = "idle";
    const { summary } = await handleMissionChange({ missionId: web.missionId, close: true }, fake.paseo, deps({ cli: fakeCli().cli }));
    expect(summary).toMatchObject({ state: "closed" });
    expect(createMissionRoster(home).list(web.missionId).map((entry) => [entry.requestId, entry.state])).toEqual(
      expect.arrayContaining([
        [REQ1, "stopped"],
        [REQ2, "stopped"],
      ]),
    );
  });

  it("closes a mission whose Workers have all finished, without retitling", async () => {
    const { fake, bill } = await fixture();
    const { cli, calls } = fakeCli();
    const { summary } = await handleMissionChange({ missionId: bill.missionId, close: true }, fake.paseo, deps({ cli }));
    expect(summary).toMatchObject({ state: "closed", closedAt: NOW.toISOString() });
    expect(calls).toEqual([]);
  });

  it.each([
    ["an unknown mission", { missionId: "mis-0000000000" }, "unknown mission mis-0000000000"],
    ["nothing to change", { name: "Website", addRepos: ["wks-a"] }, "nothing to change"],
    ["a code another open mission holds", { name: "Website v2", code: "BILL" }, "code BILL is taken by the open mission Billing"],
    ["a code of another shape", { code: "web" }, "code web is not 2 to 8 capital letters or digits, a letter first"],
    ["an empty name", { name: "  " }, "the name is empty"],
    ["a repo Paseo does not list", { addRepos: ["wks-nope"] }, "repo: wks-nope is not a workspace Paseo lists"],
    ["a plugin home", { addRepos: ["wks-own"] }, "repo: wks-own is a paseo-bm home, not a repository"],
    // Mission runtime design §5.4: only a Worker running a turn holds the close; REQ2's idle wkr-2 does not.
    ["closing while a Worker of the mission runs", { close: true as const }, `a Worker of mission WEB still runs (${REQ1})`],
  ])("refuses %s with E_MISSION_INVALID and writes nothing", async (_name, change, reason) => {
    const { fake, web } = await fixture();
    const { cli, calls } = fakeCli();
    const before = written(web.missionId);
    const input = { missionId: web.missionId, ...change };
    const failure = await handleMissionChange(input, fake.paseo, deps({ cli })).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "E_MISSION_INVALID" });
    expect((failure as Error).message).toContain(reason);
    expect(written(web.missionId)).toEqual(before);
    expect(calls).toEqual([]);
  });

  it("refuses a closed mission and writes nothing", async () => {
    const { fake, ops } = await fixture();
    const before = written(ops.missionId);
    await expect(handleMissionChange({ missionId: ops.missionId, name: "Ops 2" }, fake.paseo, deps({ cli: fakeCli().cli }))).rejects.toMatchObject({
      code: "E_MISSION_INVALID",
      message: expect.stringContaining("mission OPS is closed"),
    });
    expect(written(ops.missionId)).toEqual(before);
  });
});

describe("mission.answer-switch (ADR-053 decision 3)", () => {
  const stored = (missionId: string) => createMissionAutonomyStore(home).get(missionId);
  const journal = (missionId: string) => createMissionStore(home).journal(missionId, 1_000);

  it("sets who answers, stored as cells 0.9.0 reads as a level, with one journal line; the same position writes nothing", async () => {
    const { fake, web } = await fixture();
    const before = journal(web.missionId).length;
    // Already technical (never set): nothing is written.
    const same = missionAnswerSwitchRpc.output.parse(await handleMissionAnswerSwitch({ missionId: web.missionId, answers: "technical" }, fake.paseo, deps()));
    expect(same.summary).toMatchObject({ missionId: web.missionId, answers: "technical", level: 2 });
    expect(journal(web.missionId)).toHaveLength(before);
    const owner = await handleMissionAnswerSwitch({ missionId: web.missionId, answers: "owner" }, fake.paseo, deps());
    // Staffing stays delegated, so 0.9.0 still lets the Main create Workers (level 0 there).
    expect(owner.summary).toMatchObject({ answers: "owner", level: 0, delegated: ["staffing"] });
    expect(stored(web.missionId).cells["answer-technical"]).toEqual({ mode: "owner", at: NOW.toISOString() });
    expect(journal(web.missionId).slice(before)).toEqual([expect.objectContaining({ kind: "decision", by: "owner", text: "The owner set who answers: the owner answers all Workers' questions." })]);
    const effects = await handleMissionAnswerSwitch({ missionId: web.missionId, answers: "effects", confirmed: true }, fake.paseo, deps());
    // effects is stored as 0.9.0's level 4 cells.
    expect(effects.summary).toMatchObject({ answers: "effects", level: 4, delegated: ["proceed", "staffing", "scope-repo", "answer-technical", "answer-effects", "split"] });
    expect(journal(web.missionId)).toHaveLength(before + 2);
  });

  it("leaves the Main a note with the new position, no turn of its own, so its Runtime facts' switch line is not left stale", async () => {
    const { fake, web } = await fixture();
    const notes = () =>
      createOutbox(home)
        .workspaces()
        .flatMap((workspaceId) => createOutbox(home).list(workspaceId))
        .filter((record) => record.to === MAIN && record.reason === NO_TURN_REASON);
    await handleMissionAnswerSwitch({ missionId: web.missionId, answers: "technical" }, fake.paseo, deps());
    expect(notes()).toEqual([]);
    await handleMissionAnswerSwitch({ missionId: web.missionId, answers: "owner" }, fake.paseo, deps());
    expect(notes()).toEqual([
      expect.objectContaining({
        kind: "message",
        requestId: web.missionId,
        from: "owner",
        state: "delivered",
        text: "The owner moved mission WEB's switch to owner: the owner answers all Workers' questions. This replaces the switch line of your Runtime facts.",
      }),
    ]);
    // No turn: nothing is sent to the idle Main; the note heads its next delivery.
    expect(fake.sends.filter((send) => send.id === MAIN)).toEqual([]);
    expect(noTurnLeadOf(home, MAIN)?.text).toContain("from owner: The owner moved mission WEB's switch to owner");
  });

  it("refuses effects without the owner's confirmation, a closed mission and an unknown one, writing nothing", async () => {
    const { fake, web, ops } = await fixture();
    const before = { web: stored(web.missionId), journal: journal(web.missionId).length };
    await expect(handleMissionAnswerSwitch({ missionId: web.missionId, answers: "effects" }, fake.paseo, deps())).rejects.toMatchObject({ code: "E_MISSION_INVALID", message: expect.stringContaining("needs your confirmation") });
    await expect(handleMissionAnswerSwitch({ missionId: ops.missionId, answers: "owner" }, fake.paseo, deps())).rejects.toMatchObject({ code: "E_MISSION_INVALID", message: expect.stringContaining("mission OPS is closed") });
    await expect(handleMissionAnswerSwitch({ missionId: "mis-ffffffffff", answers: "owner" }, fake.paseo, deps())).rejects.toMatchObject({ code: "E_MISSION_INVALID" });
    expect({ web: stored(web.missionId), journal: journal(web.missionId).length }).toEqual(before);
    expect(stored(ops.missionId).level).toBe(2);
  });
});

describe("memory.list (§10.4)", () => {
  it("lists a repo's active entries newest first, named as its project", async () => {
    const fake = daemon();
    const add = (minutesAgo: number, text: string, by: { role: "owner" | "worker"; agentId: string | null }) => {
      const result = createMemoryStore(home, { now: () => ago(minutesAgo) }).add("wks-a", { kind: "fact", text, source: "owner, Q2", by: { ...by, missionId: null } });
      if (!result.ok) throw new Error(result.reasons.join("; "));
      return result.entry;
    };
    const first = add(30, "first", { role: "owner", agentId: null });
    add(20, "removed", { role: "worker", agentId: "wkr-1" });
    const third = add(10, "third", { role: "worker", agentId: "wkr-1" });
    const removed = createMemoryStore(home).active("wks-a").find((entry) => entry.text === "removed")!;
    createMemoryStore(home).remove("wks-a", removed.id);
    const listed = memoryListRpc.output.parse(await handleMemoryList({ workspaceId: "wks-a" }, fake.paseo, deps()));
    expect(listed).toEqual({
      workspaceId: "wks-a",
      name: "api",
      total: 2,
      entries: [
        { id: third.id, kind: "fact", text: "third", source: "owner, Q2", by: { role: "worker", agentId: "wkr-1" }, at: iso(10) },
        { id: first.id, kind: "fact", text: "first", source: "owner, Q2", by: { role: "owner", agentId: null }, at: iso(30) },
      ],
    });
    expect(MEMORY_LIST_LIMIT).toBe(300);
    expect(await handleMemoryList({ workspaceId: "wks-b" }, fake.paseo, deps())).toEqual({ workspaceId: "wks-b", name: "web", total: 0, entries: [] });
  });
});

describe("liveWorkersOf", () => {
  it("keeps the mission's Workers that are not archived, closed or replaced, in their request's repo", () => {
    const roster = [{ workspaceId: "repo-a", workerIds: ["w1", "w2", "w3", "w4"] }];
    const agent = (id: string, over: Partial<{ status: string; archived: boolean; replacedBy: string | null }> = {}) => ({
      workspaceId: "repo-a",
      facts: { id, status: "idle", archived: false, replacedBy: null, ...over },
    });
    expect(liveWorkersOf([agent("w1"), agent("w2", { archived: true }), agent("w3", { status: "closed" }), agent("w4", { replacedBy: "w5" }), agent("other")], roster)).toEqual([
      { agentId: "w1", workspaceId: "repo-a" },
    ]);
  });
});

describe("mission.integration.ask and .revoke: what (ADR-045 decision 4)", () => {
  const INPUT = { missionId: "mis-0123456789", repo: "wks_repo" };

  it("what is optional, and only push or local-merge", () => {
    for (const rpc of [missionIntegrationAskRpc, missionIntegrationRevokeRpc]) {
      expect(rpc.input.parse(INPUT)).toEqual(INPUT);
      expect(rpc.input.parse({ ...INPUT, what: "push" })).toEqual({ ...INPUT, what: "push" });
      expect(rpc.input.parse({ ...INPUT, what: "local-merge" })).toEqual({ ...INPUT, what: "local-merge" });
      expect(rpc.input.safeParse({ ...INPUT, what: "merge" }).success).toBe(false);
    }
  });
});

describe("registerMissionsRpcs", () => {
  it("registers the seven contracts", () => {
    const handle = vi.fn();
    registerMissionsRpcs({ handle } as never);
    expect(handle.mock.calls.map(([contract]) => (contract as { name: string }).name)).toEqual(["missions.list", "mission.get", "mission.change", "mission.answer-switch", "mission.integration.revoke", "mission.integration.ask", "memory.list"]);
  });
});
