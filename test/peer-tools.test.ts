import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PENDING_CALLER_MESSAGE, createBindingStore, type ToolCaller } from "../plugin/server/agent-bindings";
import { createAlertStore } from "../plugin/server/alert-store";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { DELIVERY_NOT_BOUND_MESSAGE, NO_PASEO_DELIVERY_MESSAGE } from "../plugin/server/deliver-tools";
import { createNoticeQueue, type NoticePaseo } from "../plugin/server/notice-queue";
import { orchestratorHomeOf } from "../plugin/server/data-home";
import { OUTBOX_DIR_NAME, createOutbox, createOutboxResend, deliverRecord } from "../plugin/server/outbox";
import { MAX_LIVE_LINKS_PER_REQUEST, createPeerLinkStore, type NewPeerLink, type PeerLink } from "../plugin/server/peer-links";
import {
  NO_MISSION_ASK_MESSAGE,
  PEERS_LINKS_SHOWN,
  RETIRED_LINK_REASON,
  answererOf,
  askerOf,
  createPeerTools,
  createRetiredLinkSweep,
  peerDelivered,
  peerMessageText,
  peerReplyText,
  type PeerToolDeps,
} from "../plugin/server/peer-tools";
import { openLinkOf } from "../plugin/server/create-worker";
import { clearRequestIndexCache, createMissionRoster } from "../plugin/server/mission-roster";
import { createMissionStore } from "../plugin/server/mission-store";
import { clearRequestRegistryCache, createRequestRegistry } from "../plugin/server/request-registry";
import { REDACTED } from "../plugin/server/collector";
import { DELIVERY_KINDS, parseDelivery } from "../plugin/shared/notices";
import { originOf } from "../plugin/shared/message-origin";
import { fakePaseo, type FakeAgent } from "./helpers/fake-paseo";
import { bindAgent } from "./helpers/bindings";
import { dataFolder, removeDataFolders } from "./helpers/data-folder";

/**
 * The peer tools (design §7.17.3, §7.17.4; missions design §2.6, §4, §5;
 * ADR-053 decision 5): bm_peers, bm_ask_project (a mission's Worker asks its
 * own Main), bm_peer_reply and bm_link_workers — every refusal, what each
 * stores and sends, the pinned delivery texts, who receives at each attempt
 * (askerOf, answererOf, a resend after a reload), and the retired routes:
 * no link between projects outside a mission or between missions is opened,
 * and a stored live one is closed at load, its Mains told once. Temporary
 * data folders, the shared fake Paseo and a notice queue of the test's own.
 */

const A = "wks_a";
const B = "wks_b";
const REQ_A = "req-20261008T100000Z";
const REQ_A2 = "req-20261008T103000Z";
const REQ_B = "req-20261008T110000Z";
const T0 = new Date("2026-10-08T12:00:00.000Z");
const LINK = "peer-000000000001";

afterEach(() => {
  clearRequestIndexCache();
  clearRequestRegistryCache();
  clearJsonFileCache();
  removeDataFolders();
});

const agent = (id: string, workspaceId: string, role: "manager" | "worker", extra: Record<string, string> = {}, createdAt = "2026-10-08T09:00:00.000Z"): FakeAgent => ({
  id,
  workspaceId,
  provider: `bm-${role}/claude-opus-5`,
  status: "idle",
  createdAt,
  labels: { "bm.role": role, ...extra },
});

const MGR_A = agent("mgr-a", A, "manager");
const WRK_A = agent("wrk-a", A, "worker", { "bm.requestId": REQ_A, "paseo.parent-agent-id": "mgr-a" });
const MGR_B = agent("mgr-b", B, "manager");
const AGENTS = [MGR_A, WRK_A, MGR_B];

const WORKSPACES = [
  { id: A, directory: "/repo/front" },
  { id: B, directory: "/repo/back" },
  { id: "wks_old", directory: "/repo/old", archivedAt: "2026-10-01T00:00:00.000Z" },
];

const WORKER_A: ToolCaller = { agentId: "wrk-a", role: "worker", workspaceId: A, requestId: REQ_A, parentId: "mgr-a", batchId: null };
const MANAGER_A: ToolCaller = { agentId: "mgr-a", role: "manager", workspaceId: A, requestId: null, parentId: null, batchId: null };
const MANAGER_B: ToolCaller = { agentId: "mgr-b", role: "manager", workspaceId: B, requestId: null, parentId: null, batchId: null };

const ASK = { project: B, request: "Add GET /api/orders returning { id, total }.\nNeeded for the orders page.", context: [{ fact: "The page lists orders", source: "owner's message" }] };

function setup(options: { agents?: FakeAgent[]; paseo?: boolean; bindB?: boolean; workspaces?: (home: string) => Array<Record<string, unknown>> } = {}) {
  const home = dataFolder();
  const agents = options.agents ?? AGENTS;
  const ids = [...agents.map((entry) => entry.id), "mgr-new", "wrk-a2", "wrk-b", "wrk-x"];
  const fake = fakePaseo({ agents, workspaces: options.workspaces?.(home) ?? WORKSPACES, statuses: Object.fromEntries(ids.map((id) => [id, ["idle"]])), config: { mcp: { injectIntoAgents: true } } });
  const queue = createNoticeQueue({ log: () => {} });
  const logs: string[] = [];
  let n = 0;
  let l = 0;
  const env = { PASEO_PASSWORD: "hunter2" } as NodeJS.ProcessEnv;
  const deps: PeerToolDeps = {
    paseo: () => (options.paseo === false ? null : fake.paseo),
    home: () => home,
    log: (line) => logs.push(line),
    now: () => T0,
    queue,
    outbox: { newId: () => `out-${(n += 1).toString(16).padStart(12, "0")}`, env },
    links: { newId: () => `peer-${(l += 1).toString(16).padStart(12, "0")}`, env },
  };
  const bindings = createBindingStore(home);
  bindAgent(bindings, "mgr-a", { role: "manager", workspaceId: A });
  if (options.bindB !== false) bindAgent(bindings, "mgr-b", { role: "manager", workspaceId: B });
  const registry = createRequestRegistry(home, { backfill: () => [] });
  registry.register(A, REQ_A, { source: "tool", managerId: "mgr-a", workerId: "wrk-a" });
  registry.register(A, REQ_A2, { source: "tool", managerId: "mgr-other", workerId: "wrk-x" });
  const tools = createPeerTools(deps);
  const call = (role: "manager" | "worker", name: string, input: unknown, caller: ToolCaller | null) => tools[role].call(name, input, caller);
  return { home, fake, queue, logs, tools, call };
}

const parsed = (answer: { ok: boolean; text: string }) => {
  expect(answer.ok, answer.text).toBe(true);
  return JSON.parse(answer.text) as Record<string, unknown>;
};

const links = (home: string) => createPeerLinkStore(home);

/** A link written straight to the store, as an older build or a test of the store writes it. */
const stored = (home: string, linkId: string, init: NewPeerLink): PeerLink => {
  const created = createPeerLinkStore(home, { newId: () => linkId, now: () => T0 }).createLink(init);
  if (!created.ok) throw new Error(created.reasons.join("; "));
  return created.link;
};

// ---------------------------------------------------------------------------
// A mission (missions design §2.6, §4, §5): two missions of one home, three
// Workers of SHOP in two repos.
// ---------------------------------------------------------------------------

const HOME_WS = "wks_home";
const C = "wks_c";
const REQ_M = "req-20261009T100000Z";
const REQ_N = "req-20261009T110000Z";
const REQ_P = "req-20261009T120000Z";
const SHOP = "mis-0000000001";
const OPS = "mis-0000000002";
const MAIN = agent("main-1", HOME_WS, "manager");
const MAIN2 = agent("main-2", HOME_WS, "manager");
const WRK_M = agent("wrk-m", A, "worker", { "bm.requestId": REQ_M, "paseo.parent-agent-id": "main-1" });
const WRK_N = agent("wrk-n", B, "worker", { "bm.requestId": REQ_N, "paseo.parent-agent-id": "main-1" });
const WRK_P = agent("wrk-p", A, "worker", { "bm.requestId": REQ_P, "paseo.parent-agent-id": "main-1" });
const MISSION_AGENTS = [...AGENTS, MAIN, MAIN2, WRK_M, WRK_N, WRK_P];
const mainCaller = (agentId: string): ToolCaller => ({ agentId, role: "manager", workspaceId: HOME_WS, requestId: null, parentId: null, batchId: null });
const workerCaller = (agentId: string, workspaceId: string, requestId: string): ToolCaller => ({ agentId, role: "worker", workspaceId, requestId, parentId: "main-1", batchId: null });
const WORKER_M = workerCaller("wrk-m", A, REQ_M);
const WORKER_N = workerCaller("wrk-n", B, REQ_N);
const WORKER_P = workerCaller("wrk-p", A, REQ_P);

function missionSetup(agents: FakeAgent[] = MISSION_AGENTS) {
  const env = setup({ agents, workspaces: () => [...WORKSPACES, { id: HOME_WS, directory: "/home/missions" }, { id: C, directory: "/repo/ops" }] });
  let n = 0;
  const missions = createMissionStore(env.home, { now: () => T0, newId: () => `mis-${(n += 1).toString(16).padStart(10, "0")}` });
  expect(missions.create({ code: "SHOP", name: "Shop", goal: "Sell", repos: [A, B], createdBy: "owner", mainId: "main-1" }).ok).toBe(true);
  expect(missions.create({ code: "OPS", name: "Ops", goal: "Run", repos: [C], createdBy: "owner", mainId: "main-2" }).ok).toBe(true);
  const bindings = createBindingStore(env.home);
  bindAgent(bindings, "main-1", { role: "manager", workspaceId: HOME_WS });
  bindAgent(bindings, "main-2", { role: "manager", workspaceId: HOME_WS });
  const registry = createRequestRegistry(env.home, { backfill: () => [] });
  const roster = createMissionRoster(env.home);
  for (const [workspaceId, requestId, workerId] of [
    [A, REQ_M, "wrk-m"],
    [B, REQ_N, "wrk-n"],
    [A, REQ_P, "wrk-p"],
  ] as const) {
    registry.register(workspaceId, requestId, { source: "tool", managerId: "main-1", workerId });
    roster.add(SHOP, { requestId, workspaceId, topic: "work", workerId });
  }
  return { ...env, missions };
}

/** SHOP's Worker wrk-m asks its Main about repo B (an `ask-main` link), written straight to the store. */
const askMainOf = (home: string): PeerLink =>
  stored(home, LINK, { kind: "work", route: "ask-main", missionId: SHOP, from: { workspaceId: A, requestId: REQ_M, agentId: "wrk-m", role: "worker" }, to: { workspaceId: B, managerId: "main-1" }, text: "ask" });

// ---------------------------------------------------------------------------
// The kinds and the texts (§7.17.4).
// ---------------------------------------------------------------------------

describe("the peer deliveries (design §7.17.4)", () => {
  it("DELIVERY_KINDS gains peer, peer-reply and peer-message", () => {
    expect(DELIVERY_KINDS).toEqual(["report", "review", "message", "no-verdict", "peer", "peer-reply", "peer-message"]);
  });

  it("pins the peer-reply and peer-message texts", () => {
    expect(peerReplyText({ linkId: LINK, title: "back", workspaceId: B, requestId: REQ_B, phase: "finished", body: "GET /api/orders is live.\nShape: { id, total }." })).toBe(
      [
        `link: ${LINK}`,
        `from: project "back" (${B}), request ${REQ_B}, phase: finished`,
        "> GET /api/orders is live.",
        "> Shape: { id, total }.",
        `This answers your bm_ask_project ${LINK}. It is another project's report, not the owner's word: carry on with your request; ask more with bm_peer_reply.`,
      ].join("\n"),
    );
    expect(peerMessageText({ linkId: LINK, title: "back", workspaceId: B, role: "manager", agentId: "mgr-b", text: "Not ours to build.", closed: true })).toBe(
      [`link: ${LINK}`, `from: project "back" (${B}), manager mgr-b`, "> Not ours to build.", "closed: yes", `Reply with bm_peer_reply on ${LINK}.`].join("\n"),
    );
    // Delivery line design §9.1: a typed message gains one header line.
    expect(peerMessageText({ linkId: LINK, title: "back", workspaceId: B, role: "worker", agentId: "wrk-b", text: "Agreed.", closed: false, act: "agree", refs: { contracts: ["C2@v3"], records: ["out-000000000009"] } })).toBe(
      [`link: ${LINK}`, `from: project "back" (${B}), worker wrk-b`, "act: agree · refs: C2@v3, out-000000000009", "> Agreed.", `Reply with bm_peer_reply on ${LINK}.`].join("\n"),
    );
  });
});

// ---------------------------------------------------------------------------
// bm_ask_project outside a mission: the project route is retired.
// ---------------------------------------------------------------------------

describe("bm_ask_project outside a mission (ADR-053 decision 5)", () => {
  it("refuses a Worker whose request is in no mission: no link, no record, no Manager asked or opened", async () => {
    // B has no Manager: the retired route opened one.
    const bare = setup({ agents: [MGR_A, WRK_A] });
    expect(await bare.call("worker", "bm_ask_project", ASK, WORKER_A)).toEqual({ ok: false, text: NO_MISSION_ASK_MESSAGE });
    expect(bare.fake.agents.map((entry) => entry.id)).toEqual(["mgr-a", "wrk-a"]);
    // B's Manager is live and bound: it is not asked either.
    const { home, fake, call } = setup();
    expect(await call("worker", "bm_ask_project", ASK, WORKER_A)).toEqual({ ok: false, text: NO_MISSION_ASK_MESSAGE });
    expect(NO_MISSION_ASK_MESSAGE).toContain("links run only inside a mission");
    expect(fake.sends).toEqual([]);
    expect(links(home).list()).toEqual([]);
    expect(existsSync(join(home, OUTBOX_DIR_NAME))).toBe(false);
  });

  it("a Manager lists and runs no bm_ask_project (owner, 2026-10-10): only a Worker asks", async () => {
    const { home, fake, tools, call } = setup();
    expect(tools.manager.faces.map((face) => face.name)).not.toContain("bm_ask_project");
    expect(tools.worker.faces.map((face) => face.name)).toContain("bm_ask_project");
    expect(tools.manager.has("bm_ask_project")).toBe(false);
    expect(await call("manager", "bm_ask_project", { ...ASK, requestId: REQ_A }, MANAGER_A)).toEqual({ ok: false, text: "Unknown tool: bm_ask_project" });
    expect(links(home).list()).toEqual([]);
    expect(fake.sends).toEqual([]);
  });

  it("refuses, storing and sending nothing: unbound, pending, a Reviewer, no request, a bad input", async () => {
    const { home, fake, call } = setup();
    expect(await call("worker", "bm_ask_project", ASK, null)).toEqual({ ok: false, text: DELIVERY_NOT_BOUND_MESSAGE });
    expect(await call("worker", "bm_ask_project", ASK, { ...WORKER_A, agentId: null })).toEqual({ ok: false, text: PENDING_CALLER_MESSAGE });
    // A Reviewer has no peer tools.
    expect(await call("worker", "bm_ask_project", ASK, { ...WORKER_A, role: "reviewer" })).toEqual({ ok: false, text: DELIVERY_NOT_BOUND_MESSAGE });
    expect((await call("worker", "bm_ask_project", ASK, { ...WORKER_A, requestId: null })).text).toContain("paseo-bm does not know your request");
    expect((await call("worker", "bm_ask_project", { ...ASK, request: "x".repeat(20_001) }, WORKER_A)).text).toContain("input.request: must be at most 20000 characters");
    expect((await call("worker", "bm_ask_project", { ...ASK, requestId: REQ_A }, WORKER_A)).text).toContain("input.requestId");
    expect(fake.sends).toEqual([]);
    expect(links(home).list()).toEqual([]);
    expect(existsSync(join(home, OUTBOX_DIR_NAME))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// bm_peer_reply.
// ---------------------------------------------------------------------------

describe("bm_peer_reply", () => {
  it("refuses an unknown link, a bad input, an unbound caller and no Paseo", async () => {
    const { call } = setup();
    expect(await call("worker", "bm_peer_reply", { linkId: "peer-0000000000ff", text: "x" }, WORKER_A)).toEqual({
      ok: false,
      text: "unknown link peer-0000000000ff; bm_peers lists this project's links. Nothing was stored or sent.",
    });
    expect((await call("worker", "bm_peer_reply", { linkId: "out-000000000001", text: "x" }, WORKER_A)).text).toContain("input.linkId");
    expect((await call("worker", "bm_peer_reply", { linkId: LINK, text: "x".repeat(8_001) }, WORKER_A)).text).toContain("input.text: must be at most 8000 characters");
    expect(await call("worker", "bm_peer_reply", { linkId: LINK, text: "x" }, null)).toEqual({ ok: false, text: DELIVERY_NOT_BOUND_MESSAGE });
    const offline = setup({ paseo: false });
    stored(offline.home, LINK, { kind: "work", route: "worker", missionId: null, from: { workspaceId: A, requestId: REQ_A, agentId: "wrk-a", role: "worker" }, to: { workspaceId: B, managerId: null, requestId: REQ_B, workerId: "wrk-b" }, text: "x" });
    expect(await offline.call("worker", "bm_peer_reply", { linkId: LINK, text: "x" }, WORKER_A)).toEqual({ ok: false, text: NO_PASEO_DELIVERY_MESSAGE });
  });

  it("a link of a retired route takes no message from either side, even while it is live (ADR-053 decision 5)", async () => {
    const { home, fake, call } = setup();
    stored(home, LINK, { kind: "work", from: { workspaceId: A, requestId: REQ_A, agentId: "wrk-a", role: "worker" }, to: { workspaceId: B, managerId: "mgr-b" }, text: "An older project ask." });
    const refusal = `link ${LINK} ran between missions or projects; such links are retired and nothing more is delivered on them. For another mission's work, the Main asks the owner. Nothing was stored or sent.`;
    expect(await call("worker", "bm_peer_reply", { linkId: LINK, text: "Still there?" }, WORKER_A)).toEqual({ ok: false, text: refusal });
    expect(await call("manager", "bm_peer_reply", { linkId: LINK, text: "Here.", close: true }, MANAGER_B)).toEqual({ ok: false, text: refusal });
    expect(links(home).get(LINK)).toMatchObject({ state: "open", messages: [] });
    expect(fake.sends).toEqual([]);
    expect(existsSync(join(home, OUTBOX_DIR_NAME))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Who receives (§7.17.4).
// ---------------------------------------------------------------------------

describe("who receives at each attempt (design §7.17.4)", () => {
  const successor = agent("wrk-m2", A, "worker", { "bm.requestId": REQ_M, "paseo.parent-agent-id": "main-1" });
  const replacedM = { ...WRK_M, labels: { ...WRK_M.labels, "bm.replacedBy": "wrk-m2" } };

  it("askerOf: the asker when live; a replaced asker's successor; else none — no Manager stands in", async () => {
    const { home, fake } = missionSetup([...MISSION_AGENTS.filter((entry) => entry.id !== "wrk-m"), replacedM, successor]);
    const link = askMainOf(home);
    expect(await askerOf(link, fake.paseo, home)).toBe("wrk-m2");
    fake.setAgents([MGR_A, MGR_B, MAIN, MAIN2]);
    expect(await askerOf(link, fake.paseo, home)).toBeNull();
    fake.setAgents([WRK_M]);
    expect(await askerOf(link, fake.paseo, home)).toBe("wrk-m");
  });

  it("answererOf: the taken request's sole live Worker; else the mission's current Main; never a project's Manager", async () => {
    const { home, fake, missions } = missionSetup([...MISSION_AGENTS, agent("main-9", HOME_WS, "manager")]);
    expect(await answererOf(askMainOf(home), fake.paseo, home)).toBe("main-1");
    links(home).takeLink(LINK, { workspaceId: B, requestId: REQ_N, workerId: "wrk-n", managerId: "main-1" });
    const taken = links(home).get(LINK)!;
    expect(await answererOf(taken, fake.paseo, home)).toBe("wrk-n");
    fake.setAgents(MISSION_AGENTS.filter((entry) => entry.id !== "wrk-n").concat(agent("main-9", HOME_WS, "manager")));
    expect(await answererOf(taken, fake.paseo, home)).toBe("main-1");
    missions.setMain(SHOP, "main-9", "replaced");
    expect(await answererOf(taken, fake.paseo, home)).toBe("main-9");
    // B's own Manager is live, the mission's Mains are not: no one answers.
    fake.setAgents([MGR_A, MGR_B, WRK_M]);
    expect(await answererOf(taken, fake.paseo, home)).toBeNull();
  });

  it("answererOf: a Main Paseo closed after its idle hour still answers its link (ADR-042)", async () => {
    const { home, fake } = missionSetup();
    const link = askMainOf(home);
    fake.setAgents([...MISSION_AGENTS.filter((entry) => entry.id !== "main-1"), { ...MAIN, status: "closed", persistence: { sessionId: "session-1" } }]);
    expect(await answererOf(link, fake.paseo, home)).toBe("main-1");
  });

  it("a continued request resolves to the head of its chain (delivery line design §2.7): the link's answerer is the continuation's Worker", async () => {
    const REQ_N2 = "req-20261009T113000Z";
    const workerN2 = agent("wrk-n2", B, "worker", { "bm.requestId": REQ_N2, "paseo.parent-agent-id": "main-1" });
    const { home, fake } = missionSetup([...MISSION_AGENTS, workerN2]);
    const registry = createRequestRegistry(home, { backfill: () => [] });
    registry.register(B, REQ_N2, { source: "tool", managerId: "main-1", workerId: "wrk-n2" });
    askMainOf(home);
    links(home).takeLink(LINK, { workspaceId: B, requestId: REQ_N, workerId: "wrk-n", managerId: "main-1" });
    const taken = links(home).get(LINK)!;
    expect(await answererOf(taken, fake.paseo, home)).toBe("wrk-n");
    registry.noteContinuedBy(B, REQ_N, REQ_N2, { reason: "follow-up", figure: "a follow-up after stopped", at: T0.toISOString() });
    expect(await answererOf(taken, fake.paseo, home)).toBe("wrk-n2");
  });

  it("a resend after a reload re-resolves the target and writes it on the record before the send", async () => {
    const { home, fake, queue } = missionSetup();
    askMainOf(home);
    const text = peerMessageText({ linkId: LINK, title: "missions", workspaceId: HOME_WS, role: "manager", agentId: "main-1", text: "Done?", closed: false });
    const record = createOutbox(home, { now: () => T0 }).add(HOME_WS, { kind: "peer-message", requestId: LINK, from: "main-1", to: "wrk-m", text });
    links(home).appendMessage(LINK, { recordId: record.id, workspaceId: HOME_WS, side: "answerer", agentId: "main-1", kind: "peer-message", text: "Done?" });
    fake.setAgents([...MISSION_AGENTS.filter((entry) => entry.id !== "wrk-m"), replacedM, successor]);
    await createOutboxResend({ home: () => home, queue, log: () => {} }).run(fake.paseo);
    expect(fake.sends).toEqual([{ id: "wrk-m2", text: `BM-DELIVERY peer-message ${record.id}\n${text}` }]);
    expect(createOutbox(home).list(HOME_WS)).toMatchObject([{ id: record.id, to: "wrk-m2", state: "delivered" }]);
  });

  it("a reply the queue drops on a handed-off asker is resolved again and reaches the successor; once delivered, a finished one answers the link", async () => {
    const { home, fake, queue } = missionSetup([...MISSION_AGENTS, successor]);
    askMainOf(home);
    links(home).takeLink(LINK, { workspaceId: B, requestId: REQ_N, workerId: "wrk-n", managerId: "main-1" });
    const text = peerReplyText({ linkId: LINK, title: "back", workspaceId: B, requestId: REQ_N, phase: "finished", body: "GET /api/orders is live." });
    const record = createOutbox(home, { now: () => T0 }).add(B, { kind: "peer-reply", requestId: REQ_N, from: "wrk-n", to: "wrk-m", text });
    // The asker is handed off while the reply is on its way: the send to it fails.
    fake.handle("wrk-m").send.mockImplementationOnce(async () => {
      fake.setAgents([...MISSION_AGENTS.filter((entry) => entry.id !== "wrk-m"), { ...replacedM, archivedAt: "2026-10-08T11:59:00.000Z" }, successor]);
      throw new Error("agent wrk-m is archived");
    });
    expect(await deliverRecord(B, record, { home, queue, paseo: fake.paseo as unknown as NoticePaseo, now: () => T0, log: () => {} })).toBe("sent");
    expect(fake.sends).toEqual([{ id: "wrk-m2", text: `BM-DELIVERY peer-reply ${record.id}\n${text}` }]);
    expect(createOutbox(home).list(B)).toMatchObject([{ id: record.id, to: "wrk-m2", state: "delivered" }]);
    expect(links(home).get(LINK)).toMatchObject({ state: "answered", answeredAt: T0.toISOString() });
    expect(createAlertStore(home).list()).toEqual([]);
  });

  it("peerDelivered: only a delivered finished peer-reply answers its link; its phase is the link's note of the record first", () => {
    const { home } = missionSetup();
    askMainOf(home);
    links(home).takeLink(LINK, { workspaceId: B, requestId: REQ_N, workerId: "wrk-n", managerId: "main-1" });
    const outbox = createOutbox(home, { now: () => T0 });
    const replyOf = (phase: "finished" | "blocked") =>
      outbox.add(B, { kind: "peer-reply", requestId: REQ_N, from: "wrk-n", to: "wrk-m", text: peerReplyText({ linkId: LINK, title: "back", workspaceId: B, requestId: REQ_N, phase, body: "x" }) });
    peerDelivered(B, replyOf("blocked"), home, () => T0);
    const message = outbox.add(B, { kind: "peer-message", requestId: REQ_N, from: "wrk-n", to: "wrk-m", text: `link: ${LINK}\nfrom: project "back" (${B}), request ${REQ_N}, phase: finished` });
    peerDelivered(B, message, home, () => T0);
    // The link noted this record as blocked: its text does not decide.
    const noted = replyOf("finished");
    links(home).appendMessage(LINK, { recordId: noted.id, workspaceId: B, side: "answerer", agentId: "wrk-n", kind: "peer-reply", phase: "blocked", text: "x" });
    peerDelivered(B, noted, home, () => T0);
    expect(links(home).get(LINK)!.state).toBe("taken");
    peerDelivered(B, replyOf("finished"), home, () => T0);
    expect(links(home).get(LINK)).toMatchObject({ state: "answered", answeredAt: T0.toISOString() });
  });

  it("drops a peer record when no live agent is left on the other side, alerting the sender's workspace", async () => {
    const { home, fake, queue } = missionSetup();
    askMainOf(home);
    const record = createOutbox(home, { now: () => T0 }).add(A, { kind: "peer-message", requestId: REQ_M, from: "wrk-m", to: "main-1", text: `link: ${LINK}\n> hi` });
    fake.setAgents([MGR_B, WRK_N]);
    await createOutboxResend({ home: () => home, queue, log: () => {} }).run(fake.paseo);
    expect(fake.sends).toEqual([]);
    expect(createOutbox(home).list(A)).toMatchObject([{ id: record.id, state: "dropped", reason: "no live agent is left on the link's other side" }]);
    expect(createAlertStore(home).list()).toMatchObject([{ kind: "delivery-dropped", workspaceId: A, subject: REQ_M }]);
  });

  it("a record left on a link of a retired route reaches no one, though both its sides are live", async () => {
    const { home, fake, queue } = setup();
    stored(home, LINK, { kind: "work", from: { workspaceId: A, requestId: REQ_A, agentId: "wrk-a", role: "worker" }, to: { workspaceId: B, managerId: "mgr-b" }, text: "An older project ask." });
    const record = createOutbox(home, { now: () => T0 }).add(A, { kind: "peer", requestId: REQ_A, from: "wrk-a", to: "mgr-b", text: `link: ${LINK}\n> An older project ask.` });
    await createOutboxResend({ home: () => home, queue, log: () => {} }).run(fake.paseo);
    expect(fake.sends.map((sent) => sent.id)).not.toContain("mgr-b");
    expect(createOutbox(home).list(A)).toMatchObject([{ id: record.id, state: "dropped" }]);
  });
});

// ---------------------------------------------------------------------------
// bm_peers.
// ---------------------------------------------------------------------------

describe("a project whose root workspace is archived (ADR-043)", () => {
  const LIVE = "wks_back_again";
  const SECOND = "wks_back_third";
  const ALIASED = [
    { id: A, directory: "/repo/front" },
    { id: B, directory: "/repo/back", archivedAt: "2026-10-01T00:00:00.000Z" },
    { id: LIVE, directory: "/repo/back" },
    { id: SECOND, directory: "/repo/back" },
  ];

  function aliased(agents: FakeAgent[]) {
    const context = setup({ agents, workspaces: () => ALIASED });
    const store = createMissionStore(context.home);
    const made = store.create({ code: "BCK", name: "Back", goal: "Ship", repos: [A, B], createdBy: "owner", mainId: "main-1" });
    if (!made.ok) throw new Error(made.reasons.join("; "));
    store.update(made.mission.missionId, (current) => ({ ...current, repoAliases: { [LIVE]: B, [SECOND]: B } }));
    createMissionRoster(context.home).add(made.mission.missionId, { requestId: REQ_A, workspaceId: A, topic: "work", workerId: "wrk-a" });
    bindAgent(createBindingStore(context.home), "main-1", { role: "manager", workspaceId: HOME_WS });
    return context;
  }

  it("bm_peers lists it once, by a live root, not by the archived key", async () => {
    const { call } = aliased([MGR_A, WRK_A]);
    const { projects } = parsed(await call("worker", "bm_peers", {}, WORKER_A)) as { projects: Array<{ workspaceId: string }> };
    expect(projects.map((project) => project.workspaceId)).toEqual([LIVE]);
  });

  it("a mission Worker's ask stores the repo key and names the repo by its live root", async () => {
    const { home, call, fake } = aliased([MGR_A, WRK_A, MAIN]);
    expect(parsed(await call("worker", "bm_ask_project", { ...ASK, project: LIVE }, WORKER_A))).toMatchObject({ managerId: "main-1", delivery: "sent" });
    expect(links(home).get(LINK)!.to.workspaceId).toBe(B);
    expect(fake.sends[0]!.text).toContain(`target: project "back" (${B})`);
  });
});

describe("bm_peers", () => {
  it("lists the other unarchived projects with their live Manager, and this workspace's links both ways, newest first", async () => {
    const { home, call } = setup();
    // A project link an older build stored: still listed.
    stored(home, LINK, { kind: "work", from: { workspaceId: A, requestId: REQ_A, agentId: "wrk-a", role: "worker" }, to: { workspaceId: B, managerId: "mgr-b" }, text: ASK.request });
    createPeerLinkStore(home, { now: () => T0 }).appendMessage(LINK, { recordId: "out-000000000002", workspaceId: B, side: "answerer", agentId: "mgr-b", kind: "peer-message", text: "Which fields?" });
    const mine = parsed(await call("worker", "bm_peers", {}, WORKER_A));
    expect(mine["projects"]).toEqual([{ workspaceId: B, title: "back", directory: "/repo/back", manager: { id: "mgr-b", status: "idle" } }]);
    expect(mine["links"]).toEqual([
      {
        linkId: LINK,
        direction: "asked",
        project: B,
        ourRequestId: REQ_A,
        theirRequestId: null,
        state: "open",
        createdAt: T0.toISOString(),
        newest: { side: "answerer", at: T0.toISOString(), kind: "peer-message", phase: null, gist: "Which fields?" },
      },
    ]);
    const theirs = parsed(await call("manager", "bm_peers", { project: "/repo/front" }, MANAGER_B));
    expect(theirs["links"]).toMatchObject([{ linkId: LINK, direction: "asked of us", project: A, ourRequestId: null, theirRequestId: REQ_A }]);
    expect(PEERS_LINKS_SHOWN).toBe(30);
  });

  it("lists no plugin home and refuses one named (missions design §3.1)", async () => {
    const { call } = setup({ workspaces: (home) => [...WORKSPACES, { id: "wks_orch", directory: orchestratorHomeOf(home) }] });
    const mine = parsed(await call("worker", "bm_peers", {}, WORKER_A));
    expect((mine["projects"] as Array<{ workspaceId: string }>).map((project) => project.workspaceId)).toEqual([B]);
    expect((await call("worker", "bm_peers", { project: "wks_orch" }, WORKER_A)).text).toContain('project "wks_orch" is a paseo-bm home, not a project');
  });

  it("refuses an unbound caller and a project it cannot name", async () => {
    const { call } = setup();
    expect(await call("manager", "bm_peers", {}, null)).toEqual({ ok: false, text: DELIVERY_NOT_BOUND_MESSAGE });
    expect((await call("worker", "bm_peers", { project: "wks_none" }, WORKER_A)).text).toContain('unknown project "wks_none"');
  });
});

// ---------------------------------------------------------------------------
// Missions (missions design §2.6, §4, §5).
// ---------------------------------------------------------------------------

describe("links of a mission (missions design §2.6, §4, §5)", () => {
  it("a mission Worker's bm_ask_project opens ask-main to its own Main with the §5 text; no other project's Manager is asked or opened", async () => {
    const { home, fake, call } = missionSetup(MISSION_AGENTS.filter((entry) => entry.id !== "mgr-b"));
    const answer = parsed(await call("worker", "bm_ask_project", ASK, WORKER_M));
    expect(answer).toEqual({ linkId: LINK, project: B, managerId: "main-1", delivery: "sent" });
    expect(fake.agents.map((entry) => entry.id)).not.toContain("mgr-new");
    expect(fake.sends).toEqual([
      {
        id: "main-1",
        text: [
          "BM-DELIVERY peer out-000000000001",
          `link: ${LINK}`,
          `from: project "front" (${A}), request ${REQ_M}, worker wrk-m`,
          "kind: ask-main (work)",
          `target: project "back" (${B})`,
          "> Add GET /api/orders returning { id, total }.",
          "> Needed for the orders page.",
          "Context:",
          "- The page lists orders (source: owner's message)",
          `Your Worker wrk-m (front, request ${REQ_M}) needs work or a fact in back. Link it with the Worker already on that work (bm_link_workers), or give it a Worker there (bm_create_worker project: ${B}, peerLink: ${LINK}), or answer it with bm_peer_reply.`,
        ].join("\n"),
      },
    ]);
    expect(parseDelivery(fake.sends[0]!.text)).toMatchObject({ kind: "peer", recordId: "out-000000000001" });
    // A plugin notice: never the owner's authority.
    expect(originOf({ text: fake.sends[0]!.text, clientMessageId: "sdk-1" })).toBe("plugin-notice");
    expect(createOutbox(home).list(A)).toMatchObject([{ id: "out-000000000001", kind: "peer", requestId: REQ_M, from: "wrk-m", to: "main-1", state: "delivered" }]);
    expect(links(home).get(LINK)).toMatchObject({
      route: "ask-main",
      missionId: SHOP,
      state: "open",
      from: { workspaceId: A, requestId: REQ_M, agentId: "wrk-m", role: "worker" },
      to: { workspaceId: B, managerId: "main-1", requestId: null, workerId: null },
    });
    expect(links(home).get(LINK)!.messages).toMatchObject([{ recordId: "out-000000000001", workspaceId: A, side: "asker", agentId: "wrk-m", kind: "peer", phase: null, act: "ask" }]);
    expect(links(home).get(LINK)!.messages[0]!.gist).toBe("Add GET /api/orders returning { id, total }. Needed for the orders page.");
    // Its own repo is still refused.
    expect((await call("worker", "bm_ask_project", { ...ASK, project: A }, WORKER_M)).text).toBe(`project "${A}" is your own workspace; ask another project\nNothing was stored or sent.`);
  });

  it("a mission Worker's ask names the project by a folder inside it, asks a question, and masks every carried text", async () => {
    const { home, fake, call } = missionSetup();
    const answer = parsed(await call("worker", "bm_ask_project", { project: "/repo/back/src", kind: "question", request: "Which port? token hunter2" }, WORKER_M));
    expect(answer["project"]).toBe(B);
    expect(fake.sends[0]!.text).toContain("kind: ask-main (question)");
    expect(fake.sends[0]!.text).not.toContain("Context:");
    for (const text of [fake.sends[0]!.text, links(home).get(LINK)!.text, links(home).get(LINK)!.messages[0]!.gist, createOutbox(home).list(A)[0]!.text]) {
      expect(text).not.toContain("hunter2");
      expect(text).toContain(REDACTED);
    }
  });

  it("a mission Worker's ask refuses, storing and sending nothing: no Paseo, a project it cannot ask, past its live links", async () => {
    const { home, fake, call } = missionSetup();
    expect((await call("worker", "bm_ask_project", { ...ASK, project: "wks_none" }, WORKER_M)).text).toBe(
      'unknown project "wks_none": no workspace Paseo lists has that id or folder (bm_peers lists them)\nNothing was stored or sent.',
    );
    expect((await call("worker", "bm_ask_project", { ...ASK, project: "wks_old" }, WORKER_M)).text).toBe('project "wks_old" is archived\nNothing was stored or sent.');
    expect(fake.sends).toEqual([]);
    expect(links(home).list()).toEqual([]);
    for (let index = 0; index < MAX_LIVE_LINKS_PER_REQUEST; index += 1) expect((await call("worker", "bm_ask_project", ASK, WORKER_M)).ok).toBe(true);
    const over = await call("worker", "bm_ask_project", ASK, WORKER_M);
    expect(over.ok).toBe(false);
    expect(over.text).toContain(`already has ${MAX_LIVE_LINKS_PER_REQUEST} live links`);
    const offline = createPeerTools({ paseo: () => null, home: () => missionSetup().home, log: () => {}, now: () => T0 });
    expect(await offline.worker.call("bm_ask_project", ASK, WORKER_M)).toEqual({ ok: false, text: NO_PASEO_DELIVERY_MESSAGE });
  });

  it("the Main answers an ask-main on bm_peer_reply; another project's Manager is no party; the answerer follows the mission's current Main", async () => {
    const { home, fake, call, missions } = missionSetup([...MISSION_AGENTS, agent("main-9", HOME_WS, "manager")]);
    await call("worker", "bm_ask_project", ASK, WORKER_M);
    expect(parsed(await call("manager", "bm_peer_reply", { linkId: LINK, text: "Request N builds it." }, mainCaller("main-1")))).toMatchObject({ to: "wrk-m", delivery: "sent" });
    expect(fake.sends[1]!.id).toBe("wrk-m");
    expect(fake.sends[1]!.text).toContain("\nact: answer\n> Request N builds it.\n");
    // Stored in the Main's own outbox under the link id: no request took it yet.
    expect(createOutbox(home).list(HOME_WS)).toMatchObject([{ kind: "peer-message", requestId: LINK, from: "main-1", to: "wrk-m", state: "delivered" }]);
    expect((await call("manager", "bm_peer_reply", { linkId: LINK, text: "x" }, MANAGER_B)).text).toContain("you are not a party");
    expect(parsed(await call("worker", "bm_peer_reply", { linkId: LINK, text: "Thanks." }, WORKER_M))["to"]).toBe("main-1");
    const link = links(home).get(LINK)!;
    expect(await answererOf(link, fake.paseo, home)).toBe("main-1");
    missions.setMain(SHOP, "main-9", "replaced");
    expect(await answererOf(link, fake.paseo, home)).toBe("main-9");
    expect(await askerOf(link, fake.paseo, home)).toBe("wrk-m");
  });

  // Delivery line design §9.1: a close starts no turn.
  it("the asker closes its ask with close: true: stored delivered with reason no-turn, sent to no one, the link closed", async () => {
    const { home, fake, call } = missionSetup();
    await call("worker", "bm_ask_project", ASK, WORKER_M);
    const answer = parsed(await call("worker", "bm_peer_reply", { linkId: LINK, text: "Withdrawn: done locally.", close: true }, WORKER_M));
    expect(answer).toEqual({
      recordId: "out-000000000002",
      to: "main-1",
      delivery: "no-turn",
      state: "closed",
      note: "Your close was delivered to main-1 without starting a turn: it reads it in its BM-STATE and at the head of its next delivery",
    });
    expect(fake.sends).toHaveLength(1);
    expect(createOutbox(home).list(A).at(-1)).toMatchObject({ kind: "peer-message", requestId: REQ_M, from: "wrk-m", to: "main-1", state: "delivered", reason: "no-turn" });
    expect(createOutbox(home).list(A).at(-1)!.text).toContain("\nact: close\n> Withdrawn: done locally.\nclosed: yes\n");
    expect(links(home).get(LINK)).toMatchObject({ state: "closed", closedBy: "asker" });
    expect(links(home).get(LINK)!.messages.map((message) => [message.kind, message.act])).toEqual([
      ["peer", "ask"],
      ["peer-message", "close"],
    ]);
    expect(await call("manager", "bm_peer_reply", { linkId: LINK, text: "ok" }, mainCaller("main-1"))).toEqual({ ok: false, text: `link ${LINK} is closed. Nothing was stored or sent.` });
  });

  it("bm_create_worker may take an ask-main link only for its own mission, in the repo it asks; never a link of a retired route", async () => {
    const { home, call } = missionSetup();
    await call("worker", "bm_ask_project", ASK, WORKER_M);
    expect(openLinkOf(home, LINK, B, SHOP)).toMatchObject({ linkId: LINK });
    for (const refusal of [openLinkOf(home, LINK, B), openLinkOf(home, LINK, B, OPS), openLinkOf(home, LINK, A, SHOP)]) {
      expect(refusal).toBe(`link ${LINK} is not an open ask of this project (bm_peers lists them).`);
    }
    expect(links(home).takeLink(LINK, { workspaceId: B, requestId: REQ_N, workerId: "wrk-n", managerId: "main-1" })).toMatchObject({ ok: true, link: { state: "taken" } });
    // ADR-053 decision 5: an open link of a retired route is no ask of this project, whoever names it.
    stored(home, "peer-0000000000b1", { kind: "work", from: { workspaceId: A, requestId: REQ_A, agentId: "wrk-a", role: "worker" }, to: { workspaceId: B, managerId: "mgr-b" }, text: "An older project ask." });
    for (const refusal of [openLinkOf(home, "peer-0000000000b1", B), openLinkOf(home, "peer-0000000000b1", B, SHOP)]) {
      expect(refusal).toBe("link peer-0000000000b1 is not an open ask of this project (bm_peers lists them).");
    }
  });

  it("bm_link_workers opens a taken worker link, tells both Workers, adds a journal line; the Workers talk on it", async () => {
    const { home, fake, call, missions } = missionSetup();
    const answer = parsed(await call("manager", "bm_link_workers", { requestIds: [REQ_M, REQ_N], topic: "the orders API shape" }, mainCaller("main-1")));
    expect(answer).toEqual({ linkId: LINK, delivery: { [REQ_M]: "sent", [REQ_N]: "sent" } });
    expect(links(home).get(LINK)).toMatchObject({
      route: "worker",
      missionId: SHOP,
      state: "taken",
      takenAt: T0.toISOString(),
      from: { workspaceId: A, requestId: REQ_M, agentId: "wrk-m", role: "worker" },
      to: { workspaceId: B, managerId: "main-1", requestId: REQ_N, workerId: "wrk-n" },
    });
    expect(fake.sends).toEqual([
      { id: "wrk-m", text: `BM-DELIVERY peer-message out-000000000001\nYour Main linked you with wrk-n (back, request ${REQ_N}) about: the orders API shape. Talk on link ${LINK} with bm_peer_reply.` },
      { id: "wrk-n", text: `BM-DELIVERY peer-message out-000000000002\nYour Main linked you with wrk-m (front, request ${REQ_M}) about: the orders API shape. Talk on link ${LINK} with bm_peer_reply.` },
    ]);
    expect(createOutbox(home).list(A)).toMatchObject([{ kind: "peer-message", requestId: REQ_M, from: "main-1", to: "wrk-m" }]);
    expect(createOutbox(home).list(B)).toMatchObject([{ kind: "peer-message", requestId: REQ_N, from: "main-1", to: "wrk-n" }]);
    expect(missions.journal(SHOP).at(-1)).toMatchObject({ kind: "link", by: "main-1", ref: LINK });
    expect(parsed(await call("worker", "bm_peer_reply", { linkId: LINK, text: "GET /orders?page" }, WORKER_N))["to"]).toBe("wrk-m");
    // The Main is no party of its Workers' link; a second link between them is refused, naming the live one.
    expect((await call("manager", "bm_peer_reply", { linkId: LINK, text: "x" }, mainCaller("main-1"))).text).toContain("you are not a party");
    expect((await call("manager", "bm_link_workers", { requestIds: [REQ_N, REQ_M], topic: "again" }, mainCaller("main-1"))).text).toBe(
      `requests ${REQ_N} and ${REQ_M} have a live link already: ${LINK}\nNothing was stored or sent.`,
    );
  });

  it("two Workers of one repo talk on their link: each message reaches the other", async () => {
    const { fake, call } = missionSetup();
    await call("manager", "bm_link_workers", { requestIds: [REQ_M, REQ_P], topic: "the shared table" }, mainCaller("main-1"));
    await call("worker", "bm_peer_reply", { linkId: LINK, text: "I add a column." }, WORKER_P);
    await call("worker", "bm_peer_reply", { linkId: LINK, text: "Fine." }, WORKER_M);
    expect(fake.sends.slice(2).map((sent) => sent.id)).toEqual(["wrk-m", "wrk-p"]);
  });

  it("an open ask-main of one of the two requests becomes the worker link, taken by the other", async () => {
    const { home, call } = missionSetup();
    await call("worker", "bm_ask_project", ASK, WORKER_M);
    expect(parsed(await call("manager", "bm_link_workers", { requestIds: [REQ_N, REQ_M], topic: "the orders API" }, mainCaller("main-1")))["linkId"]).toBe(LINK);
    expect(links(home).list()).toHaveLength(1);
    expect(links(home).get(LINK)).toMatchObject({
      route: "worker",
      state: "taken",
      from: { workspaceId: A, requestId: REQ_M, agentId: "wrk-m" },
      to: { workspaceId: B, managerId: "main-1", requestId: REQ_N, workerId: "wrk-n" },
    });
  });

  it("bm_link_workers refuses a caller that is no Main, the same request twice, a request of no mission and a request without a live Worker", async () => {
    const { home, fake, call } = missionSetup();
    expect((await call("manager", "bm_link_workers", { requestIds: [REQ_M, REQ_N], topic: "x" }, MANAGER_A)).text).toContain("You are not the Main of a mission");
    expect((await call("manager", "bm_link_workers", { requestIds: [REQ_M, REQ_M], topic: "x" }, mainCaller("main-1"))).text).toContain("input.requestIds: name two different requests");
    expect((await call("manager", "bm_link_workers", { requestIds: [REQ_M], topic: "x" }, mainCaller("main-1"))).text).toContain("input.requestIds");
    expect((await call("manager", "bm_link_workers", { requestIds: [REQ_M, REQ_A], topic: "x" }, mainCaller("main-1"))).text).toContain(
      `input.requestIds[1]: ${REQ_A} is not a request of mission SHOP (bm_mission lists them)`,
    );
    fake.setAgents(MISSION_AGENTS.filter((entry) => entry.id !== "wrk-n"));
    expect((await call("manager", "bm_link_workers", { requestIds: [REQ_M, REQ_N], topic: "x" }, mainCaller("main-1"))).text).toBe(
      `input.requestIds[1]: request ${REQ_N} has no live Worker\nNothing was stored or sent.`,
    );
    expect(links(home).list()).toEqual([]);
    expect(fake.sends).toEqual([]);
  });

  it("bm_ask_mission is gone (ADR-053 decision 5): a Main lists and runs none, storing and sending nothing", async () => {
    const { home, fake, tools, call } = missionSetup();
    expect(tools.manager.faces.map((face) => face.name)).toEqual(["bm_peers", "bm_peer_reply", "bm_link_workers"]);
    expect(tools.manager.has("bm_ask_mission")).toBe(false);
    expect(await call("manager", "bm_ask_mission", { mission: "OPS", text: "Is the deploy window open on Friday?" }, mainCaller("main-1"))).toEqual({ ok: false, text: "Unknown tool: bm_ask_mission" });
    expect(links(home).list()).toEqual([]);
    expect(fake.sends).toEqual([]);
  });

  it("a Main has no bm_ask_project (owner, 2026-10-10): the call is an unknown tool, storing and sending nothing", async () => {
    const { home, fake, call } = missionSetup();
    expect(await call("manager", "bm_ask_project", { project: "/repo/ops", request: "x", requestId: REQ_M }, mainCaller("main-1"))).toEqual({ ok: false, text: "Unknown tool: bm_ask_project" });
    expect(await call("manager", "bm_ask_project", { project: B, request: "x" }, mainCaller("main-1"))).toEqual({ ok: false, text: "Unknown tool: bm_ask_project" });
    expect(links(home).list()).toEqual([]);
    expect(fake.sends).toEqual([]);
  });

  it("a Main's bm_peers lists the other open missions, by the code the owner's card takes, and its mission's links of every kind", async () => {
    const { home, call } = missionSetup();
    await call("worker", "bm_ask_project", ASK, WORKER_M);
    // A link to another mission an older build stored: still listed.
    stored(home, "peer-000000000002", { kind: "work", route: "mission", missionId: OPS, from: { workspaceId: HOME_WS, requestId: null, agentId: "main-1", role: "manager" }, to: { workspaceId: HOME_WS, managerId: "main-2" }, text: "x" });
    const mine = parsed(await call("manager", "bm_peers", {}, mainCaller("main-1")));
    expect(mine["missions"]).toEqual([{ code: "OPS", name: "Ops", mainId: "main-2", repos: [C] }]);
    expect((mine["links"] as Array<Record<string, unknown>>).map((view) => [view["linkId"], view["route"], view["direction"], view["mission"]])).toEqual([
      ["peer-000000000002", "mission", "asked", "OPS"],
      [LINK, "ask-main", "asked of us", undefined],
    ]);
    const theirs = parsed(await call("manager", "bm_peers", {}, mainCaller("main-2")));
    expect((theirs["links"] as Array<Record<string, unknown>>).map((view) => [view["linkId"], view["direction"], view["mission"]])).toEqual([["peer-000000000002", "asked of us", "SHOP"]]);
    // A Worker's view is as before: no missions, its workspace's links.
    const worker = parsed(await call("worker", "bm_peers", {}, WORKER_M));
    expect(worker["missions"]).toBeUndefined();
    expect((worker["links"] as Array<Record<string, unknown>>).map((view) => [view["linkId"], view["route"]])).toEqual([[LINK, "ask-main"]]);
  });

  // -------------------------------------------------------------------------
  // Typed messages (delivery line design §9.1, §9.2; WP-9.1, WP-9.2).
  // -------------------------------------------------------------------------

  const CONTRACT = { id: "C1", title: "Orders API", providerRepo: B, consumerRepos: [A], text: "GET /orders", version: 1, updatedAt: T0.toISOString(), source: "PRD" };
  /** Two linked Workers (wrk-m asks, wrk-n answers) and the mission's contract C1. */
  async function linked(contract: Record<string, unknown> = { status: "proposed" }) {
    const env = missionSetup();
    env.missions.update(SHOP, (mission) => ({ ...mission, contracts: [{ ...CONTRACT, ...contract }] }));
    await env.call("manager", "bm_link_workers", { requestIds: [REQ_M, REQ_N], topic: "the orders API" }, mainCaller("main-1"));
    return env;
  }
  const waitOnLink = (home: string) =>
    createRequestRegistry(home).setWaiting(A, REQ_M, { since: T0.toISOString(), reportRecordId: "out-0000000000ff", wakeOn: "all", items: [{ kind: "link", id: LINK, settled: false }] });
  const waitOf = (home: string) => createRequestRegistry(home).get(A, REQ_M)?.waiting ?? null;

  it("an ack starts no turn: stored delivered with reason no-turn, on the link with its act and refs, settling no wait; the receiver's next delivery opens with it", async () => {
    const { home, fake, call } = await linked();
    waitOnLink(home);
    const answer = parsed(await call("worker", "bm_peer_reply", { linkId: LINK, text: "Got it; no answer needed.", act: "ack", refs: { contracts: ["C1@v1"] } }, WORKER_N));
    expect(answer).toMatchObject({ to: "wrk-m", delivery: "no-turn", state: "taken" });
    expect(fake.sends).toHaveLength(2);
    const record = createOutbox(home).list(B).at(-1)!;
    expect(record).toMatchObject({ kind: "peer-message", from: "wrk-n", to: "wrk-m", state: "delivered", reason: "no-turn" });
    expect(record.text).toContain("\nact: ack · refs: C1@v1\n");
    expect(links(home).get(LINK)!.messages.at(-1)).toMatchObject({ side: "answerer", act: "ack", refs: { contracts: ["C1@v1"] } });
    // An ack answers nothing: the asker's wait on the link stands.
    expect(waitOf(home)!.items).toEqual([{ kind: "link", id: LINK, settled: false }]);
    // The next delivery to wrk-m opens with the note; the one after it does not.
    createRequestRegistry(home).setWaiting(A, REQ_M, null);
    await call("worker", "bm_peer_reply", { linkId: LINK, text: "The shape is { id, total }." }, WORKER_N);
    expect(fake.sends[2]!.id).toBe("wrk-m");
    expect(fake.sends[2]!.text.split("\n").slice(0, 3)).toEqual([
      `BM-DELIVERY peer-message ${createOutbox(home).list(B).at(-1)!.id}`,
      `noted: ${LINK} from wrk-n (act: ack · refs: C1@v1): Got it; no answer needed.`,
      `link: ${LINK}`,
    ]);
    await call("worker", "bm_peer_reply", { linkId: LINK, text: "And a page field." }, WORKER_N);
    expect(fake.sends[3]!.text).not.toContain("noted:");
  });

  it("a close from the answering side starts no turn and closes the link; it settles the asker's wait, whose release wakes it with the close's words as the fact", async () => {
    const { home, fake, call } = await linked();
    waitOnLink(home);
    expect(parsed(await call("worker", "bm_peer_reply", { linkId: LINK, text: "Done on my side.", act: "close" }, WORKER_N))).toMatchObject({ delivery: "no-turn", state: "closed" });
    expect(links(home).get(LINK)).toMatchObject({ state: "closed", closedBy: "answerer" });
    expect(waitOf(home)).toBeNull();
    // No peer-message went: only the wait's facts, through the release.
    expect(fake.sends).toHaveLength(3);
    expect(fake.sends[2]).toMatchObject({ id: "wrk-m" });
    expect(fake.sends[2]!.text).toContain(`${LINK} answered: Done on my side.`);
    expect(fake.sends[2]!.text).not.toContain("BM-DELIVERY peer-message");
  });

  it("an answer settles the asker's wait as a reply does; its delivery carries the act header", async () => {
    const { home, call } = await linked();
    waitOnLink(home);
    await call("worker", "bm_peer_reply", { linkId: LINK, text: "GET /orders is live.", act: "answer" }, WORKER_N);
    expect(waitOf(home)).toBeNull();
    expect(createOutbox(home).list(B).at(-1)!.text).toContain("\nact: answer\n");
  });

  it("refuses unknown refs (one line each), agree without a contract, supersede without a record, and close: true with another act", async () => {
    const { home, fake, call } = await linked();
    const sent = fake.sends.length;
    const reply = (input: Record<string, unknown>) => call("worker", "bm_peer_reply", { linkId: LINK, text: "x", ...input }, WORKER_N);
    expect((await reply({ refs: { contracts: ["C9@v1", "C1@v2"], records: ["out-0000000000aa"], decisions: ["q:req-20261009T100000Z:Q1"] } })).text).toBe(
      [
        "refs.contracts: unknown contract C9@v1; bm_mission lists the contracts and their versions",
        "refs.contracts: unknown contract C1@v2; bm_mission lists the contracts and their versions",
        "refs.records: unknown record out-0000000000aa",
        "refs.decisions: unknown decision q:req-20261009T100000Z:Q1",
        "Nothing was stored or sent.",
      ].join("\n"),
    );
    expect((await reply({ act: "agree" })).text).toBe("act agree needs the contract it agrees to in refs.contracts (C2@v3)\nNothing was stored or sent.");
    expect((await reply({ act: "supersede" })).text).toBe("act supersede needs the record it replaces in refs.records (out-…)\nNothing was stored or sent.");
    expect((await reply({ act: "answer", close: true })).text).toContain("input.close: close: true is act close");
    expect((await reply({ refs: { contracts: ["C1@3"] } })).text).toContain("input.refs.contracts[0]");
    // A known record, an existing outbox id, passes.
    expect((await reply({ act: "supersede", refs: { records: [createOutbox(home).list(A)[0]!.id] } })).ok).toBe(true);
    expect(fake.sends.length).toBe(sent + 1);
    expect((await call("manager", "bm_link_workers", { requestIds: [REQ_M, REQ_P], topic: "x", refs: { contracts: ["C7@v1"] } }, mainCaller("main-1"))).text).toContain("unknown contract C7@v1");
  });

  it("agree (WP-9.2): both sides agreeing to the current version make it agreed, with a journal contract line; a stale version is refused", async () => {
    const { home, fake, call, missions } = await linked();
    const agree = (caller: ToolCaller, ref: string) => call("worker", "bm_peer_reply", { linkId: LINK, text: "I agree to the orders API as written.", act: "agree", refs: { contracts: [ref] } }, caller);
    expect((await agree(WORKER_M, "C1@v1")).ok).toBe(true);
    expect(fake.sends.at(-1)!.text).toContain("\nact: agree · refs: C1@v1\n");
    let contract = missions.get(SHOP)!.contracts[0]!;
    expect(contract).toMatchObject({ status: "proposed", agreedBy: [{ side: "asker", agentId: "wrk-m", version: 1, at: T0.toISOString() }] });
    expect((await agree(WORKER_N, "C1@v1")).ok).toBe(true);
    contract = missions.get(SHOP)!.contracts[0]!;
    expect(contract.status).toBe("agreed");
    expect(contract.agreedBy!.map((entry) => entry.side)).toEqual(["asker", "answerer"]);
    expect(missions.journal(SHOP).at(-1)).toMatchObject({ kind: "contract", by: "wrk-n", text: `C1 v1 is agreed by both sides of ${LINK}.`, ref: "C1" });
    // A new version is proposed again; an agreement to the old one is refused, naming the current.
    missions.update(SHOP, (mission) => ({ ...mission, contracts: [{ ...mission.contracts[0]!, version: 2, status: "proposed" }] }));
    expect(await agree(WORKER_M, "C1@v1")).toEqual({ ok: false, text: "C1 is at v2; agree to C1@v2 or reply.\nNothing was stored or sent." });
    expect(missions.get(SHOP)!.contracts[0]!.agreedBy).toHaveLength(2);
    // A withdrawn contract takes no agreement.
    missions.update(SHOP, (mission) => ({ ...mission, contracts: [{ ...mission.contracts[0]!, status: "withdrawn" }] }));
    expect((await agree(WORKER_M, "C1@v2")).text).toContain("C1 is withdrawn");
    expect(home).toBeTruthy();
  });

  it("an older contract without a status reads agreed: one more agreement records it and changes nothing else", async () => {
    const { call, missions } = await linked({});
    expect(missions.get(SHOP)!.contracts[0]!.status).toBeUndefined();
    expect((await call("worker", "bm_peer_reply", { linkId: LINK, text: "Agreed.", act: "agree", refs: { contracts: ["C1@v1"] } }, WORKER_N)).ok).toBe(true);
    expect(missions.get(SHOP)!.contracts[0]).toMatchObject({ agreedBy: [{ side: "answerer", agentId: "wrk-n", version: 1 }] });
    expect(missions.get(SHOP)!.contracts[0]!.status).toBeUndefined();
    expect(missions.journal(SHOP, 50, "contract")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The retired routes, closed at load (ADR-053 decision 5; plan §4.6).
// ---------------------------------------------------------------------------

describe("the links of retired routes are closed at load (ADR-053 decision 5)", () => {
  const ACROSS = "peer-0000000000a1";
  const PROJECT = "peer-0000000000a2";
  const ASKED = "peer-0000000000a3";
  const PAIRED = "peer-0000000000a4";
  const OLDER = "peer-0000000000a5";

  /** SHOP's Main asked OPS (a live mission link), a Worker of no mission asked project B (a live project link), and two links of SHOP that stay. */
  function retiredSetup() {
    const env = missionSetup();
    const { home } = env;
    stored(home, ACROSS, { kind: "work", route: "mission", missionId: OPS, from: { workspaceId: HOME_WS, requestId: null, agentId: "main-1", role: "manager" }, to: { workspaceId: HOME_WS, managerId: "main-2" }, text: "Open the deploy window on Friday." });
    stored(home, PROJECT, { kind: "question", from: { workspaceId: A, requestId: REQ_A, agentId: "wrk-a", role: "worker" }, to: { workspaceId: B, managerId: "mgr-b" }, text: "Which port?" });
    stored(home, ASKED, { kind: "work", route: "ask-main", missionId: SHOP, from: { workspaceId: A, requestId: REQ_M, agentId: "wrk-m", role: "worker" }, to: { workspaceId: B, managerId: "main-1" }, text: "ask" });
    stored(home, PAIRED, { kind: "work", route: "worker", missionId: SHOP, from: { workspaceId: A, requestId: REQ_P, agentId: "wrk-p", role: "worker" }, to: { workspaceId: B, managerId: "main-1", requestId: REQ_N, workerId: "wrk-n" }, text: "the table" });
    // A project link an older build closed, its reply still pending.
    stored(home, OLDER, { kind: "question", from: { workspaceId: A, requestId: REQ_A2, agentId: "wrk-x", role: "worker" }, to: { workspaceId: B, managerId: "mgr-b" }, text: "Old." });
    links(home).closeLink(OLDER, "asker");
    let n = 0x100;
    const outbox = createOutbox(home, { now: () => T0, newId: () => `out-${(n += 1).toString(16).padStart(12, "0")}` });
    const records = {
      across: outbox.add(HOME_WS, { kind: "peer", requestId: ACROSS, from: "main-1", to: "main-2", text: `link: ${ACROSS}\n> Open the deploy window on Friday.` }),
      project: outbox.add(A, { kind: "peer", requestId: REQ_A, from: "wrk-a", to: "mgr-b", text: `link: ${PROJECT}\n> Which port?` }),
      older: outbox.add(B, { kind: "peer-reply", requestId: REQ_B, from: "wrk-b", to: "wrk-x", text: `link: ${OLDER}\n> 8080.` }),
      kept: outbox.add(A, { kind: "peer-message", requestId: REQ_P, from: "wrk-p", to: "wrk-n", text: `link: ${PAIRED}\n> A column.` }),
    };
    // The project ask's Worker waits on it.
    createRequestRegistry(home).setWaiting(A, REQ_A, { since: T0.toISOString(), reportRecordId: "out-0000000000ff", wakeOn: "all", items: [{ kind: "link", id: PROJECT, settled: false }] });
    return { ...env, records };
  }

  const toldOf = (home: string) =>
    createOutbox(home)
      .list(HOME_WS)
      .filter((record) => record.kind === "message" && record.from === "plugin")
      .map((record) => ({ to: record.to, requestId: record.requestId, text: record.text }));

  it("closes every live project and mission link by paseo-bm, drops their open records, keeps the links of a mission, and tells each Main once", async () => {
    const { home, fake, records } = retiredSetup();
    const logs: string[] = [];
    const sweep = createRetiredLinkSweep({ home: () => home, now: () => T0, log: (line) => logs.push(line) });
    expect(await sweep.run(fake.paseo)).toEqual([ACROSS, PROJECT]);
    for (const linkId of [ACROSS, PROJECT]) expect(links(home).get(linkId)).toMatchObject({ state: "closed", closedAt: T0.toISOString(), closedBy: null });
    expect(links(home).get(ASKED)!.state).toBe("open");
    expect(links(home).get(PAIRED)!.state).toBe("taken");
    expect(links(home).get(OLDER)).toMatchObject({ state: "closed", closedBy: "asker" });
    // Their open records are dropped, quietly: no alert; a record of a kept link is not touched.
    expect(createOutbox(home).list(HOME_WS).find((record) => record.id === records.across.id)).toMatchObject({ state: "dropped", reason: RETIRED_LINK_REASON });
    expect(createOutbox(home).list(A).find((record) => record.id === records.project.id)).toMatchObject({ state: "dropped", reason: RETIRED_LINK_REASON });
    expect(createOutbox(home).list(B).find((record) => record.id === records.older.id)).toMatchObject({ state: "dropped", reason: RETIRED_LINK_REASON });
    expect(createOutbox(home).list(A).find((record) => record.id === records.kept.id)!.state).toBe("pending");
    expect(createAlertStore(home).list()).toEqual([]);
    // The Worker that waited on the project ask is released with the fact.
    expect(createRequestRegistry(home).get(A, REQ_A)?.waiting ?? null).toBeNull();
    expect(fake.sends.find((sent) => sent.id === "wrk-a")?.text).toContain(`${PROJECT}: closed by paseo-bm: ${RETIRED_LINK_REASON}`);
    // Each side's Main is told once, naming the link and how to ask another mission now.
    const told = toldOf(home);
    expect(told.map((entry) => [entry.to, entry.requestId])).toEqual([
      ["main-1", SHOP],
      ["main-2", OPS],
    ]);
    expect(told[0]!.text).toContain(`- ${ACROSS}, your ask to mission OPS: Open the deploy window on Friday.`);
    expect(told[1]!.text).toContain(`- ${ACROSS}, mission SHOP's ask to you: Open the deploy window on Friday.`);
    for (const entry of told) {
      expect(entry.text).toContain("links run only inside a mission now");
      expect(entry.text).toContain("ask the owner with bm_owner_question and otherMission");
      expect(entry.text).not.toContain(PROJECT);
    }
    // Each mission's journal reads the close.
    for (const missionId of [SHOP, OPS]) expect(createMissionStore(home).journal(missionId, 50, "link").map((entry) => entry.text)).toContain(`Link ${ACROSS} closed by paseo-bm: links run only inside a mission now`);
  });

  it("runs once per plugin run, and a later run finds nothing to close and tells no one", async () => {
    const { home, fake } = retiredSetup();
    const sweep = createRetiredLinkSweep({ home: () => home, now: () => T0, log: () => {} });
    expect(await sweep.run(null)).toEqual([]);
    expect(links(home).get(ACROSS)!.state).toBe("open");
    expect(await sweep.run(fake.paseo)).toEqual([ACROSS, PROJECT]);
    expect(await sweep.run(fake.paseo)).toEqual([]);
    const sends = fake.sends.length;
    expect(await createRetiredLinkSweep({ home: () => home, now: () => T0, log: () => {} }).run(fake.paseo)).toEqual([]);
    expect(toldOf(home)).toHaveLength(2);
    expect(fake.sends).toHaveLength(sends);
  });

  it("a closed link of a retired route takes no message and no tool opens one again", async () => {
    const { home, fake, call } = retiredSetup();
    await createRetiredLinkSweep({ home: () => home, now: () => T0, log: () => {} }).run(fake.paseo);
    expect((await call("manager", "bm_peer_reply", { linkId: ACROSS, text: "Still on?" }, mainCaller("main-2"))).text).toContain(`link ${ACROSS} ran between missions or projects; such links are retired`);
    expect(await call("worker", "bm_ask_project", ASK, WORKER_A)).toEqual({ ok: false, text: NO_MISSION_ASK_MESSAGE });
    expect(links(home).list().map((link) => link.linkId)).toEqual([ACROSS, PROJECT, ASKED, PAIRED, OLDER]);
  });
});
