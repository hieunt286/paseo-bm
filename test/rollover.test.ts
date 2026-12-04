import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { clearBindingCache, createBindingStore, type BindingStore } from "../plugin/server/agent-bindings";
import { binderOf } from "../plugin/server/agent-tools";
import { createAlertStore } from "../plugin/server/alert-store";
import { clearBeadsCache } from "../plugin/server/beads-store";
import { EMPTY_SIZE_ROLLOVERS_MAX, madeProgress } from "../plugin/server/continuation";
import { createCoordinationStore } from "../plugin/server/coordination-store";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { createQuestionDecisionDelivery, soleWorkerOfRequest } from "../plugin/server/decision-delivery";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { batchesAwaitingVerdict, createDeliveringTools } from "../plugin/server/deliver-tools";
import { clearRequestIndexCache, createMissionRoster } from "../plugin/server/mission-roster";
import { createMissionStore } from "../plugin/server/mission-store";
import { createNoticeQueue, type NoticePaseo } from "../plugin/server/notice-queue";
import { NO_TURN_REASON, createOutbox, storeAndDeliver } from "../plugin/server/outbox";
import type { DashboardPaseo } from "../plugin/server/paseo-directory";
import { createPeerLinkStore } from "../plugin/server/peer-links";
import { clearRequestRegistryCache, createRequestRegistry, noteReviewResult } from "../plugin/server/request-registry";
import { applyAgentTools, type AgentCreateRequest } from "../plugin/server/role-hook";
import { forgetModes } from "../plugin/server/role-mode";
import { ROLLOVER_STEER_EVERY_MS, clearSettledRolloverStops, createRolloverWatch, inTurnCrossingOf, rolloverCrossingOf, rolloverFiguresOf, rolloverTurnRecorded, rolloverWaitedOf } from "../plugin/server/rollover";
import { appendRecord, clearTraceStoreCache } from "../plugin/server/trace-store";
import { DEFAULT_COORDINATION_SETTINGS, MAINTENANCE_WAIT_MS } from "../plugin/shared/coordination";
import { answerDecision } from "../plugin/shared/decisions";
import { report, turn } from "./fixtures/orchestrator-traces";
import { dataFolder, removeDataFolders } from "./helpers/data-folder";
import { MANAGER_CALLER, WORKER_CALLER } from "./helpers/bindings";
import { makeDecision } from "./helpers/decisions";
import { fakePaseo, type FakeAgent, type FakeCreateRequest } from "./helpers/fake-paseo";

/**
 * Size rollover (delivery line design §2.6, §2.7): one `BM-ROLLOVER soft` per
 * request at a figure, `BM-ROLLOVER now` at `ceilingFactor` × one; a
 * `finished` with `remaining` after either opens a size continuation, which
 * the Main's delivery names; at the hard figure the request's questions and
 * links carry over. Temporary data folders and the one fake daemon only.
 */

const WS = "wks_1";
const REQ = "req-20261003T100000Z";
const MANAGER = "agent-manager";
const WORKER = "agent-worker";
const ROLE_URL = (role: string) => `http://127.0.0.1:4567/mcp/${role}`;
const T0 = new Date("2026-10-03T12:00:00.000Z");
const BRIEF = [`BM-BRIEF worker requestId: ${REQ}`, "The owner's request, verbatim:", "> Export the orders.", ">", "> As CSV.", "", `requestId: ${REQ}`].join("\n");

afterEach(() => {
  clearBindingCache();
  clearRequestRegistryCache();
  clearRequestIndexCache();
  clearDecisionStoreCache();
  clearTraceStoreCache();
  clearBeadsCache();
  clearJsonFileCache();
  forgetModes();
  removeDataFolders();
});

function setup() {
  const home = dataFolder();
  const repo = join(dirname(home), "repo");
  mkdirSync(join(repo, ".beads"), { recursive: true });
  const store: BindingStore = createBindingStore(home);
  const worker: FakeAgent = { id: WORKER, provider: "bm-worker/claude-opus-5", status: "idle", workspaceId: WS, cwd: repo, labels: { "bm.role": "worker", "bm.requestId": REQ, "paseo.parent-agent-id": MANAGER } };
  const fake = fakePaseo({
    agents: [{ id: MANAGER, provider: "bm-manager/claude-opus-5", status: "idle", workspaceId: WS, cwd: repo, labels: { "bm.role": "manager" } }, worker],
    workspaces: [{ id: WS, directory: repo }],
    timelines: { [WORKER]: [{ item: { type: "user_message", text: BRIEF } }] },
    config: {
      agentProfiles: [{ id: "bm-worker", provider: "bm-worker", model: "claude-opus-5" }],
      providers: { "bm-worker": { extends: "claude" }, "bm-manager": { extends: "claude" } },
      mcp: { injectIntoAgents: true },
    },
    created: (request: FakeCreateRequest) => {
      applyAgentTools({ config: { ...request.config, cwd: request.cwd } } as unknown as AgentCreateRequest, { urlFor: ROLE_URL, bindings: store }, "claude");
      return {};
    },
  });
  const logs: string[] = [];
  let n = 0;
  const queue = createNoticeQueue({ log: () => {} });
  const tools = createDeliveringTools({
    paseo: () => fake.paseo,
    home: () => home,
    log: (line) => logs.push(line),
    now: () => T0,
    queue,
    outbox: { newId: () => `out-${(n += 1).toString(16).padStart(12, "0")}` },
    binder: () => binderOf(ROLE_URL, store, (line) => logs.push(line)),
  });
  const registry = createRequestRegistry(home, { backfill: () => [] });
  registry.register(WS, REQ, { source: "tool", managerId: MANAGER, workerId: WORKER });
  const finish = (input: Record<string, unknown> = {}) =>
    tools.worker.call("bm_report", { requestId: REQ, phase: "finished", tier: { level: "Medium" }, buildAndTests: "`npm test` pass", ...input }, WORKER_CALLER);
  const asked = (level: "soft" | "now") => createRequestRegistry(home).noteRolloverAsked(WS, REQ, { level, figure: level === "soft" ? "10 turns" : "20 turns", at: T0.toISOString() });
  return { home, repo, fake, logs, queue, tools, finish, asked };
}

describe("the rollover figures and notices (delivery line design §2.6)", () => {
  it("counts beads closed in the request's reports, its Worker turns and its tokens; soft at a figure, now at ceilingFactor × one, nothing while off", () => {
    const records = [
      turn({ workspaceId: WS, agentId: WORKER, role: "worker", requestId: REQ, turnId: "t1", reports: [report({ requestId: REQ, beadsClosed: ["bd-1", "bd-2"] })] }),
      turn({ workspaceId: WS, agentId: WORKER, role: "worker", requestId: REQ, turnId: "t2", reports: [report({ requestId: REQ, beadsClosed: ["bd-2", "bd-3"] })] }),
      turn({ workspaceId: WS, agentId: "agent-reviewer", role: "reviewer", requestId: REQ, turnId: "t3" }),
      turn({ workspaceId: WS, agentId: "agent-other", role: "worker", requestId: "req-20261003T110000Z", turnId: "t4" }),
    ];
    expect(rolloverFiguresOf(records, REQ)).toEqual({ beads: 3, turns: 2, tokens: 0, context: null });
    const settings = DEFAULT_COORDINATION_SETTINGS;
    expect(rolloverCrossingOf({ beads: 14, turns: 39, tokens: 49_000_000, context: 119_999 }, settings)).toBeNull();
    expect(rolloverCrossingOf({ beads: 15, turns: 0, tokens: 0, context: null }, settings)).toEqual({ level: "soft", figure: "15 beads closed" });
    expect(rolloverCrossingOf({ beads: 16, turns: 80, tokens: 0, context: null }, settings)).toEqual({ level: "now", figure: "80 turns" });
    expect(rolloverCrossingOf({ beads: 0, turns: 0, tokens: 100_400_000, context: null }, settings)).toEqual({ level: "now", figure: "100M tokens read" });
  });

  it("ADR-036 §17.3, ADR-053 decision 6: the judged turn's own context is a figure — soft at rollover.contextTokens (120k), now at ceilingFactor × it (1.5: 180k); never a sum over turns", () => {
    const usage = (contextUsed?: number) => ({ inputTokens: 1, cachedInputTokens: 1, outputTokens: 1, costUsd: null, costBasis: "unavailable" as const, model: "claude-opus-5", pricesUpdatedAt: null, ...(contextUsed === undefined ? {} : { contextUsed }) });
    const t1 = turn({ workspaceId: WS, agentId: WORKER, role: "worker", requestId: REQ, turnId: "t1", usage: usage(200_000) });
    const t2 = turn({ workspaceId: WS, agentId: WORKER, role: "worker", requestId: REQ, turnId: "t2", usage: usage(180_000) });
    // Two turns at 200k and 180k: the second turn's context is 180k, not 380k.
    expect(rolloverFiguresOf([t1, t2], REQ, t2).context).toBe(180_000);
    expect(rolloverFiguresOf([t1, t2], REQ, turn({ usage: usage() })).context).toBeNull();
    const settings = DEFAULT_COORDINATION_SETTINGS;
    expect(settings.rollover).toMatchObject({ contextTokens: 120_000, ceilingFactor: 1.5 });
    const at = (context: number) => rolloverCrossingOf({ beads: 0, turns: 0, tokens: 0, context }, settings);
    expect(at(119_999)).toBeNull();
    expect(at(120_000)).toEqual({ level: "soft", figure: "context 120k" });
    expect(at(132_400)).toEqual({ level: "soft", figure: "context 132k" });
    expect(at(179_999)).toEqual({ level: "soft", figure: "context 180k" });
    expect(at(180_000)).toEqual({ level: "now", figure: "context 180k" });
    expect(rolloverCrossingOf({ beads: 0, turns: 0, tokens: 0, context: 300_000 }, { rollover: { ...settings.rollover, contextTokens: 100_000, ceilingFactor: 3 } })).toEqual({ level: "now", figure: "context 300k" });
  });

  it("at a recorded Worker turn, BM-ROLLOVER soft at 120k context and now at 180k (ADR-036 §17.3, ADR-053 decision 6)", async () => {
    const { home } = setup();
    const sent: string[] = [];
    const queue = { enqueue: async (_to: string, _kind: string, text: string) => (sent.push(text), "sent" as const) };
    const location = { tracesDir: join(home, "traces") };
    const turnAt = async (i: number, contextUsed: number) => {
      const record = turn({
        workspaceId: WS,
        agentId: WORKER,
        role: "worker",
        requestId: REQ,
        turnId: `t${i}`,
        at: `2026-10-03T10:${String(i).padStart(2, "0")}:00.000Z`,
        usage: { inputTokens: 10, cachedInputTokens: contextUsed, outputTokens: 10, costUsd: null, costBasis: "unavailable", model: "claude-opus-5", pricesUpdatedAt: null, contextUsed },
      });
      await appendRecord(location, record);
      return rolloverTurnRecorded(home, record, null, { queue, now: () => T0 });
    };
    expect(await turnAt(1, 110_000)).toBeNull();
    expect(await turnAt(2, 132_000)).toBe("soft");
    expect(await turnAt(3, 170_000)).toBeNull();
    expect(await turnAt(4, 190_000)).toBe("now");
    expect(sent.map((text) => text.split("\n").slice(0, 2).join(" | "))).toEqual([
      `BM-ROLLOVER soft | From the paseo-bm plugin, not the owner: request ${REQ} reached context 132k.`,
      `BM-ROLLOVER now | From the paseo-bm plugin, not the owner: request ${REQ} reached context 190k.`,
    ]);
    expect(createRequestRegistry(home).get(WS, REQ)?.rolloverAsked).toEqual({ level: "now", figure: "context 190k", at: T0.toISOString(), workerId: WORKER });
  });

  describe("a batch a BM-ROLLOVER now carries on with no verdict yet (ADR-046)", () => {
    const REVIEWER = "agent-reviewer";
    const BLOCKING = { severity: "blocking", location: "src/a.ts:3", reason: "Off by one.", suggestedFix: "Use <=." };
    const reviewerCaller = { agentId: REVIEWER, role: "reviewer" as const, workspaceId: WS, requestId: REQ, parentId: WORKER, batchId: "b1" };
    const review = (requestId = REQ) => ({ requestId, batchId: "b1", reviewKind: "first", checked: "src/a.ts; npm test pass", notChecked: "none", findings: [BLOCKING] });

    const moved = async () => {
      const context = setup();
      createRequestRegistry(context.home).addReviewCall(WS, REQ, "b1", { callId: "call-b1", kind: "create", reviewerId: REVIEWER, at: new Date(T0.getTime() - 60_000).toISOString() }, "Review src/a.ts");
      context.asked("now");
      expect((await context.finish({ remaining: ["the rest"] })).ok).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      const nextId = createRequestRegistry(context.home).get(WS, REQ)!.continuedBy!;
      const workerId = createRequestRegistry(context.home).get(WS, nextId)!.workerIds.at(-1)!;
      return { ...context, nextId, workerId };
    };

    it("is copied to the continuation, its newest call awaited, and its brief says the verdict is coming", async () => {
      const { home, fake, nextId } = await moved();
      const next = createRequestRegistry(home).get(WS, nextId)!;
      expect(next.reviews.batches).toHaveLength(1);
      expect(next.reviews.batches[0]).toMatchObject({ batchId: "b1", adoptedFrom: REQ, results: [] });
      expect(next.reviews.batches[0]!.calls.map((call) => [call.callId, call.adopted, call.awaited])).toEqual([["call-b1", true, true]]);
      expect(fake.creates.at(-1)!.options.prompt).toContain("review batches with a verdict on its way: b1: it comes to you");
      expect(batchesAwaitingVerdict(next, createOutbox(home, { now: () => T0 }).list(WS), T0)).toEqual(["b1"]);
    });

    it("a verdict that lands after the batch moved is stored on the carried batch and reaches the continuation's Worker", async () => {
      const { home, fake, tools, nextId, workerId } = await moved();
      const answer = await tools.reviewer.call("bm_review", review(), reviewerCaller);
      expect(answer.ok).toBe(true);
      const registry = createRequestRegistry(home);
      for (const id of [REQ, nextId]) {
        expect(registry.get(WS, id)!.reviews.batches[0]!.results).toMatchObject([{ verdict: "changes-required", blocking: 1 }]);
      }
      const [record] = createOutbox(home, { now: () => T0 }).list(WS).filter((entry) => entry.kind === "review");
      expect(record).toMatchObject({ requestId: REQ, batchId: "b1", to: workerId, state: "delivered" });
      expect(fake.sends.filter((entry) => entry.id === workerId && entry.text.includes("verdict: changes-required"))).toHaveLength(1);
      expect(fake.sends.filter((entry) => entry.id === WORKER)).toEqual([]);
      expect(batchesAwaitingVerdict(registry.get(WS, nextId), createOutbox(home, { now: () => T0 }).list(WS), T0)).toEqual([]);
    });

    it("a no-verdict of it settles the copy too, and a chain of two continuations stores it on each", async () => {
      const { home, tools, nextId } = await moved();
      const registry = createRequestRegistry(home);
      const lastId = "req-20261003T130000Z";
      registry.register(WS, lastId, { source: "tool", managerId: MANAGER, workerId: "agent-last" });
      registry.adoptReviewBatches(WS, lastId, registry.get(WS, nextId)!.reviews.batches, nextId);
      registry.noteContinuedBy(WS, nextId, lastId, { reason: "size", figure: "20 turns", at: T0.toISOString() });
      expect((await tools.reviewer.call("bm_review", review(), reviewerCaller)).ok).toBe(true);
      for (const id of [REQ, nextId, lastId]) expect(createRequestRegistry(home).get(WS, id)!.reviews.batches[0]!.results).toHaveLength(1);
    });

    it("a batch the continuation opened itself under the same id takes no result of the predecessor's Reviewer", () => {
      const { home } = setup();
      const registry = createRequestRegistry(home);
      const nextId = "req-20261003T130000Z";
      registry.register(WS, nextId, { source: "tool", managerId: MANAGER, workerId: "agent-next" });
      registry.addReviewCall(WS, nextId, "b1", { callId: "call-own", kind: "create", reviewerId: "agent-own", at: T0.toISOString() }, "Its own batch");
      registry.addReviewCall(WS, REQ, "b1", { callId: "call-b1", kind: "create", reviewerId: REVIEWER, at: T0.toISOString() }, "Review src/a.ts");
      registry.noteContinuedBy(WS, REQ, nextId, { reason: "size", figure: "20 turns", at: T0.toISOString() });
      noteReviewResult(home, WS, { id: "out-1", kind: "no-verdict", requestId: REQ, batchId: "b1", from: REVIEWER, createdAt: T0.toISOString(), text: "" });
      expect(registry.get(WS, REQ)!.reviews.batches[0]!.results).toHaveLength(1);
      expect(registry.get(WS, nextId)!.reviews.batches[0]!.results).toHaveLength(0);
    });

    it("a batch answered before the finish goes on as any open batch, not awaited", async () => {
      const context = setup();
      const registry = createRequestRegistry(context.home);
      registry.addReviewCall(WS, REQ, "b1", { callId: "call-b1", kind: "create", reviewerId: REVIEWER, at: new Date(T0.getTime() - 60_000).toISOString() }, "Review src/a.ts");
      expect((await context.tools.reviewer.call("bm_review", review(), reviewerCaller)).ok).toBe(true);
      context.asked("now");
      expect((await context.finish({ remaining: ["the rest"] })).ok).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      const nextId = createRequestRegistry(context.home).get(WS, REQ)!.continuedBy!;
      expect(createRequestRegistry(context.home).get(WS, nextId)!.reviews.batches[0]!.calls.map((call) => call.awaited)).toEqual([undefined]);
    });
  });

  describe("BM-ROLLOVER now goes to the request's current Worker, whatever its reviews (ADR-046)", () => {
    const REVIEWER = "agent-reviewer";
    const SUCCESSOR = "agent-successor";
    const running = (home: string) => {
      const sent: Array<[string, string]> = [];
      const queue = { enqueue: async (to: string, _kind: string, text: string) => (sent.push([to, text.split("\n")[0]!]), "sent" as const) };
      const location = { tracesDir: join(home, "traces") };
      let i = 0;
      const turnAt = async (contextUsed: number, agentId = WORKER) => {
        i += 1;
        const record = turn({
          workspaceId: WS,
          agentId,
          role: "worker",
          requestId: REQ,
          turnId: `t${i}`,
          at: `2026-10-03T10:${String(i).padStart(2, "0")}:00.000Z`,
          usage: { inputTokens: 10, cachedInputTokens: contextUsed, outputTokens: 10, costUsd: null, costBasis: "unavailable", model: "claude-opus-5", pricesUpdatedAt: null, contextUsed },
        });
        await appendRecord(location, record);
        return rolloverTurnRecorded(home, record, null, { queue, now: () => T0 });
      };
      return { sent, turnAt };
    };

    it("is sent while a review has no verdict, and finished with remaining is then accepted", async () => {
      const { home, finish } = setup();
      createRequestRegistry(home).addReviewCall(WS, REQ, "b1", { callId: "call-b1", kind: "create", reviewerId: REVIEWER, at: new Date(T0.getTime() - 60_000).toISOString() }, "Review src/a.ts");
      const { sent, turnAt } = running(home);
      expect(await turnAt(400_000)).toBe("now");
      expect(sent).toEqual([[WORKER, "BM-ROLLOVER now"]]);
      expect(createRequestRegistry(home).get(WS, REQ)?.rolloverAsked).toEqual({ level: "now", figure: "context 400k", at: T0.toISOString(), workerId: WORKER });
      expect((await finish({ remaining: ["the rest"] })).ok).toBe(true);
    });

    it("a finished without remaining, or after only the soft notice, still waits for the verdict", async () => {
      const { home, finish, asked } = setup();
      createRequestRegistry(home).addReviewCall(WS, REQ, "b1", { callId: "call-b1", kind: "create", reviewerId: REVIEWER, at: new Date(T0.getTime() - 60_000).toISOString() }, "Review src/a.ts");
      asked("soft");
      expect((await finish({ remaining: ["the rest"] })).text).toContain("a review of batch b1 has no verdict yet");
      asked("now");
      expect((await finish()).text).toContain("a review of batch b1 has no verdict yet");
    });

    it("is asked once per Worker: a later Worker of the request hears it too, though context is measured per turn and its own is low", async () => {
      const { home } = setup();
      const { sent, turnAt } = running(home);
      expect(await turnAt(400_000)).toBe("now");
      expect(await turnAt(400_000)).toBeNull();
      createRequestRegistry(home).addWorker(WS, REQ, SUCCESSOR);
      // The successor's own context is below even the soft figure: the request was asked `now`, so it is asked again, in the stored words.
      expect(await turnAt(50_000, SUCCESSOR)).toBe("now");
      expect(createRequestRegistry(home).get(WS, REQ)?.rolloverAsked).toEqual({ level: "now", figure: "context 400k", at: T0.toISOString(), workerId: SUCCESSOR });
      expect(await turnAt(400_000, SUCCESSOR)).toBeNull();
      expect(await turnAt(50_000, SUCCESSOR)).toBeNull();
      expect(await turnAt(400_000)).toBeNull();
      expect(sent).toEqual([[WORKER, "BM-ROLLOVER now"], [SUCCESSOR, "BM-ROLLOVER now"]]);
    });

    it("a stored now from an older build, which names no Worker, is not asked again", async () => {
      const { home, asked } = setup();
      asked("now");
      const { sent, turnAt } = running(home);
      expect(await turnAt(400_000)).toBeNull();
      expect(sent).toEqual([]);
    });
  });

  it("queues one BM-ROLLOVER soft per request, then BM-ROLLOVER now at the ceiling factor times the figure, to the request's newest Worker", async () => {
    // ADR-053 decision 8: rollover.turns (40) and rollover.ceilingFactor (1.5) are constants.
    const { home } = setup();
    const sent: Array<{ to: string; kind: string; text: string; first: boolean }> = [];
    const queue = {
      enqueue: async (to: string, kind: string, text: string, _paseo?: unknown, _callbacks?: unknown, options?: { first?: boolean }) => (
        sent.push({ to, kind, text, first: options?.first === true }), "sent" as const
      ),
    };
    const location = { tracesDir: join(home, "traces") };
    const turnAt = async (i: number) => {
      const record = turn({ workspaceId: WS, agentId: WORKER, role: "worker", requestId: REQ, turnId: `t${i}`, at: new Date(Date.parse("2026-10-03T10:00:00.000Z") + i * 60_000).toISOString() });
      await appendRecord(location, record);
      return rolloverTurnRecorded(home, record, null, { queue, now: () => T0 });
    };
    const levels: Array<string | null> = [];
    for (let i = 1; i <= 61; i += 1) levels.push(await turnAt(i));
    expect(levels.filter((level) => level !== null)).toEqual(["soft", "now"]);
    expect(levels.indexOf("soft")).toBe(39);
    expect(levels.indexOf("now")).toBe(59);
    // Design §6.6: the hard notice goes ahead of what is queued for the Worker; the soft one in its turn.
    expect(sent.map((entry) => [entry.to, entry.kind, entry.first])).toEqual([
      [WORKER, "BM-ROLLOVER", false],
      [WORKER, "BM-ROLLOVER", true],
    ]);
    expect(sent[0]!.text.split("\n")).toEqual([
      "BM-ROLLOVER soft",
      `From the paseo-bm plugin, not the owner: request ${REQ} reached 40 turns.`,
      "Finish the bead in progress, review as your tier says, and report `finished` with `remaining`; paseo-bm opens the continuation.",
    ]);
    expect(sent[1]!.text.split("\n")).toEqual([
      "BM-ROLLOVER now",
      `From the paseo-bm plugin, not the owner: request ${REQ} reached 60 turns.`,
      "Report `finished` with `remaining` at the end of this turn; put the work in progress in `remaining`.",
    ]);
    expect(createRequestRegistry(home).get(WS, REQ)?.rolloverAsked).toEqual({ level: "now", figure: "60 turns", at: T0.toISOString(), workerId: WORKER });
    // A Reviewer's turn, and an older Worker of the request, are never asked.
    expect(await rolloverTurnRecorded(home, turn({ workspaceId: WS, agentId: "agent-reviewer", role: "reviewer", requestId: REQ }), null, { queue })).toBeNull();
  });
});

describe("the time ceiling: a soft notice that waited 30 minutes becomes BM-ROLLOVER now (delivery line design §6.6, ADR-051 decision 2)", () => {
  const MIN = 60_000;
  const SUCCESSOR = "agent-successor";
  const WAITED = `From the paseo-bm plugin, not the owner: request ${REQ} reached 10 turns, then 30 minutes without rolling over.`;
  const after = (minutes: number) => new Date(T0.getTime() + minutes * MIN);

  /** The request was asked `BM-ROLLOVER soft` at T0 (`asked("soft")`, 10 turns); each turn is the Worker's, below every figure unless `contextUsed` says otherwise. */
  const waiting = () => {
    const context = setup();
    context.asked("soft");
    const sent: Array<{ to: string; text: string; first: boolean }> = [];
    const queue = {
      enqueue: async (to: string, _kind: string, text: string, _paseo?: unknown, _callbacks?: unknown, options?: { first?: boolean }) => (
        sent.push({ to, text, first: options?.first === true }), "sent" as const
      ),
    };
    const location = { tracesDir: join(context.home, "traces") };
    let i = 0;
    const turnAt = async (minutes: number, agentId = WORKER, contextUsed?: number) => {
      i += 1;
      const record = turn({
        workspaceId: WS,
        agentId,
        role: "worker",
        requestId: REQ,
        turnId: `t${i}`,
        at: after(minutes).toISOString(),
        ...(contextUsed === undefined ? {} : { usage: { inputTokens: 10, cachedInputTokens: contextUsed, outputTokens: 10, costUsd: null, costBasis: "unavailable" as const, model: "claude-opus-5", pricesUpdatedAt: null, contextUsed } }),
      });
      await appendRecord(location, record);
      return rolloverTurnRecorded(context.home, record, null, { queue, now: () => after(minutes) });
    };
    const askedNow = () => createRequestRegistry(context.home).get(WS, REQ)?.rolloverAsked;
    return { ...context, sent, turnAt, askedNow };
  };

  it("waits 30 minutes: a soft asked 29 minutes ago stays soft; at 30 one BM-ROLLOVER now goes first to the current Worker, once", async () => {
    expect(MAINTENANCE_WAIT_MS.rollover).toBe(30 * MIN);
    const { sent, turnAt, askedNow } = waiting();
    expect(await turnAt(29)).toBeNull();
    expect(askedNow()).toEqual({ level: "soft", figure: "10 turns", at: T0.toISOString() });
    expect(await turnAt(30)).toBe("now");
    expect(await turnAt(31)).toBeNull();
    expect(await turnAt(90)).toBeNull();
    expect(sent.map((entry) => [entry.to, entry.first, ...entry.text.split("\n").slice(0, 2)])).toEqual([[WORKER, true, "BM-ROLLOVER now", WAITED]]);
    expect(askedNow()).toEqual({ level: "now", figure: "10 turns, then 30 minutes without rolling over", at: after(30).toISOString(), workerId: WORKER });
  });

  it("a later Worker of the request is asked again, once, in the same words; the Worker already asked and an older Worker never", async () => {
    const { home, sent, turnAt, askedNow } = waiting();
    expect(await turnAt(30)).toBe("now");
    expect(await turnAt(35)).toBeNull();
    createRequestRegistry(home).addWorker(WS, REQ, SUCCESSOR);
    expect(await turnAt(40)).toBeNull();
    expect(await turnAt(41, SUCCESSOR)).toBe("now");
    expect(await turnAt(42, SUCCESSOR)).toBeNull();
    expect(sent.map((entry) => [entry.to, entry.first, entry.text.split("\n")[1]])).toEqual([[WORKER, true, WAITED], [SUCCESSOR, true, WAITED]]);
    expect(askedNow()).toEqual({ level: "now", figure: "10 turns, then 30 minutes without rolling over", at: after(41).toISOString(), workerId: SUCCESSOR });
  });

  it("the figure ceiling still works, in its own words, before the wait or after it", async () => {
    const early = waiting();
    expect(await early.turnAt(10, WORKER, 400_000)).toBe("now");
    expect(early.sent.map((entry) => entry.text.split("\n")[1])).toEqual([`From the paseo-bm plugin, not the owner: request ${REQ} reached context 400k.`]);
    const late = waiting();
    expect(await late.turnAt(45, WORKER, 400_000)).toBe("now");
    expect(late.askedNow()).toMatchObject({ level: "now", figure: "context 400k", workerId: WORKER });
    expect(late.sent).toHaveLength(1);
  });

  it("a finished request and a continued one get none", async () => {
    const finished = waiting();
    createRequestRegistry(finished.home).noteReport(WS, REQ, { tier: "Medium", phase: "finished", at: after(20).toISOString() });
    expect(await finished.turnAt(30)).toBeNull();

    const continued = waiting();
    createRequestRegistry(continued.home).noteContinuedBy(WS, REQ, "req-20261003T130000Z", { reason: "size", figure: "10 turns", at: after(20).toISOString() });
    expect(await continued.turnAt(30)).toBeNull();

    // ADR-053 decision 8: rollover.enabled is a constant (on); no file turns it off.
    for (const context of [finished, continued]) expect(context.sent).toEqual([]);
  });

  it("rolloverWaitedOf is the rule, pure", () => {
    const soft = { level: "soft" as const, figure: "15 beads closed", at: T0.toISOString() };
    const open = { finishedAt: null, rolloverAsked: soft };
    expect(rolloverWaitedOf(open, after(29))).toBeNull();
    expect(rolloverWaitedOf(open, after(30))).toEqual({ level: "now", figure: "15 beads closed, then 30 minutes without rolling over" });
    expect(rolloverWaitedOf({ finishedAt: null }, after(90))).toBeNull();
    expect(rolloverWaitedOf({ ...open, finishedAt: after(10).toISOString() }, after(90))).toBeNull();
    expect(rolloverWaitedOf({ ...open, continuedBy: "req-20261003T130000Z" }, after(90))).toBeNull();
    // A `now` already asked is not the time ceiling's: the turn's pass asks it again of a later Worker itself (ADR-046).
    expect(rolloverWaitedOf({ finishedAt: null, rolloverAsked: { level: "now", figure: "20 turns", at: T0.toISOString(), workerId: WORKER } }, after(90))).toBeNull();
    expect(rolloverWaitedOf({ finishedAt: null, rolloverAsked: { level: "now", figure: "15 beads closed, then 30 minutes without rolling over", at: T0.toISOString(), workerId: WORKER } }, after(90))).toBeNull();
  });
});

describe("BM-ROLLOVER soft and the gate at the send (delivery line design §6.4)", () => {
  it("queued while the Worker ran, it is held when that turn reported blocked, forgotten, and asked again once the Worker waits on nothing", async () => {
    const { home } = setup();
    const fake = fakePaseo({ agents: [{ id: WORKER, provider: "bm-worker/claude-opus-5", status: "running", workspaceId: WS, labels: { "bm.role": "worker", "bm.requestId": REQ } }] });
    const queue = createNoticeQueue({ log: () => {} });
    const turnOf = (i: number) => turn({ workspaceId: WS, agentId: WORKER, role: "worker", requestId: REQ, turnId: `t${i}`, at: `2026-10-03T10:${String(i).padStart(2, "0")}:00.000Z` });
    // The constant rollover.turns, 40 (ADR-053 decision 8).
    for (let i = 1; i <= 40; i += 1) await appendRecord({ tracesDir: join(home, "traces") }, turnOf(i));
    const record = turnOf(40);
    expect(await rolloverTurnRecorded(home, record, fake.paseo, { queue, now: () => T0 })).toBe("soft");
    expect(createRequestRegistry(home).get(WS, REQ)?.rolloverAsked?.level).toBe("soft");
    // The running turn reports `blocked` on Q1.
    createRequestRegistry(home).setWaiting(WS, REQ, { since: T0.toISOString(), reportRecordId: "out-0000000000ff", wakeOn: "all", items: [{ kind: "question", id: `q:${REQ}:Q1`, settled: false }] });
    fake.byId(WORKER)!.status = "idle";
    await queue.turnEnded({ agent: { id: WORKER } }, fake.paseo);
    expect(fake.sends).toEqual([]);
    expect(createRequestRegistry(home).get(WS, REQ)?.rolloverAsked).toBeUndefined();
    // Still waiting: not asked; once the wait is gone, asked again.
    expect(await rolloverTurnRecorded(home, record, fake.paseo, { queue, now: () => T0 })).toBeNull();
    createRequestRegistry(home).setWaiting(WS, REQ, null);
    expect(await rolloverTurnRecorded(home, record, fake.paseo, { queue, now: () => T0 })).toBe("soft");
    expect(fake.sends.map((send) => send.text.split("\n")[0])).toEqual(["BM-ROLLOVER soft"]);
  });
});

describe("a finished with remaining after a rollover notice opens a size continuation (delivery line design §2.4 item 2, §2.6, §2.7)", () => {
  it("at the soft figure: the root's request verbatim and Remaining, the brief's remaining line, the Main's note with its continued line; questions expire as on any finish", async () => {
    const { home, fake, finish, asked, queue } = setup();
    asked("soft");
    createDecisionStore(home).open(makeDecision({ id: `q:${REQ}:Q2`, workspaceId: WS, requestId: REQ, question: "Which locale?" }));

    const answer = await finish({ beadsClosed: ["bd-1"], remaining: ["bd-3: the CSV export", "b1 finding: rename the column"] });
    expect(answer.ok, answer.text).toBe(true);

    const registry = createRequestRegistry(home);
    const next = registry.get(WS, REQ)!.continuedBy!;
    expect(registry.get(WS, REQ)).toMatchObject({ rollover: { reason: "size", figure: "10 turns", at: T0.toISOString() } });
    expect(registry.get(WS, REQ)!.finishedAt).not.toBeNull();
    expect(registry.get(WS, next)).toMatchObject({ continuationOf: REQ, chainRootId: REQ, workerIds: ["created-1"], finishedAt: null });

    const lines = fake.creates[0]!.options.prompt!.split("\n");
    expect(lines.slice(0, 10)).toEqual([
      `BM-BRIEF worker requestId: ${next}`,
      "The owner's request, verbatim:",
      "> Export the orders.",
      ">",
      "> As CSV.",
      ">",
      "> Remaining:",
      "> - bd-3: the CSV export",
      "> - b1 finding: rename the column",
      "",
    ]);
    expect(lines).toContain(`continues: ${REQ} (size: 10 turns)`);
    expect(lines).toContain(`${REQ} last reported: finished at ${T0.toISOString()}`);
    expect(lines).toContain("remaining: bd-3: the CSV export; b1 finding: rename the column");

    // Simplification plan §4 item 2: paseo-bm staffs the continuation, so the finished report costs the Main no turn: it is a note.
    expect(answer.text).toContain('"delivery":"no-turn"');
    expect(fake.sends.filter((send) => send.id === MANAGER)).toEqual([]);
    const note = createOutbox(home).list(WS).find((record) => record.id === "out-000000000001")!;
    expect(note).toMatchObject({ kind: "report", to: MANAGER, state: "delivered", reason: NO_TURN_REASON });
    // §2.7: the note heads the Main's next wake, whatever wakes it, and names the continuation on the next line.
    await storeAndDeliver(WS, { kind: "message", requestId: REQ, from: "owner", to: MANAGER, text: "How is the export going?" }, { home, queue, paseo: fake.paseo as unknown as NoticePaseo, now: () => T0 });
    const woken = fake.sends.filter((send) => send.id === MANAGER);
    expect(woken).toHaveLength(1);
    const lead = woken[0]!.text.split("\n");
    const noted = lead.findIndex((line) => line.startsWith(`noted: report out-000000000001 from ${WORKER}: `));
    expect(noted).toBeGreaterThanOrEqual(0);
    expect(lead[noted + 1]).toBe(`continued: ${next} by Worker created-1 (size: 10 turns)`);
    expect(lead).toContain("How is the export going?");
    expect(createOutbox(home).list(WS).find((record) => record.id === "out-000000000001")!.shownAt).toBeDefined();
    // At the soft figure the Worker settled its questions itself: what is left expires as on any finish.
    expect(createDecisionStore(home).get(`q:${REQ}:Q2`, WS)?.status).not.toBe("open");
  });

  it("at the hard figure: the open question stays, its answer reaches the continuation's Worker, and the request's live links move to it", async () => {
    const { home, fake, finish, asked, queue } = setup();
    asked("now");
    createDecisionStore(home).open(makeDecision({ id: `q:${REQ}:Q2`, workspaceId: WS, requestId: REQ, question: "Which locale?", options: [{ key: "a", label: "en", recommended: true, effects: ["none"] }, { key: "b", label: "de", recommended: false, effects: ["none"] }] }));
    const links = createPeerLinkStore(home);
    const taken = links.createLink({ kind: "question", from: { workspaceId: "wks_other", requestId: "req-20261003T090000Z", agentId: "agent-other", role: "worker" }, to: { workspaceId: WS, managerId: MANAGER, requestId: REQ, workerId: WORKER }, text: "What format?" });
    const mine = links.createLink({ kind: "question", from: { workspaceId: WS, requestId: REQ, agentId: WORKER, role: "worker" }, to: { workspaceId: "wks_third", managerId: "agent-third-manager" }, text: "Which schema?" });
    if (!taken.ok || !mine.ok) throw new Error("links not created");

    // No forPeer: the link it answers carries over instead of getting a reply.
    const answer = await finish({ remaining: ["bd-4: the totals, half done"] });
    expect(answer.ok, answer.text).toBe(true);
    const next = createRequestRegistry(home).get(WS, REQ)!.continuedBy!;

    expect(createDecisionStore(home).get(`q:${REQ}:Q2`, WS)?.status).toBe("open");
    expect(createPeerLinkStore(home).get(taken.link.linkId)).toMatchObject({ state: "taken", to: { requestId: next, workerId: "created-1" }, messages: [] });
    expect(createPeerLinkStore(home).get(mine.link.linkId)).toMatchObject({ state: "open", from: { requestId: next, agentId: "created-1" } });
    expect(await soleWorkerOfRequest({ workspaceId: WS, requestId: REQ, home }, fake.paseo as unknown as DashboardPaseo)).toBe("created-1");

    // The owner answers q:A:Q2: the answers go to B's Worker.
    createDecisionStore(home).transition(`q:${REQ}:Q2`, (current) => answerDecision(current, { via: "inbox", optionKey: "b", words: null, at: T0.toISOString() }), WS);
    await createQuestionDecisionDelivery({ home: () => home, now: () => T0, log: () => {}, queue }).resume(fake.paseo);
    const toNext = fake.sends.filter((send) => send.id === "created-1");
    expect(toNext).toHaveLength(1);
    expect(toNext[0]!.text).toContain("Q2: b — de");
  });

  it("a size finish whose continuation cannot open is delivered: the Main's turn, as without a rollover", async () => {
    const { home, fake, finish, asked, logs } = setup();
    asked("soft");
    // No Worker profile: paseo-bm cannot staff the continuation.
    fake.setConfig({ ...fake.config(), agentProfiles: [] });
    const answer = await finish({ remaining: ["bd-3: the CSV export"] });
    expect(answer.ok, answer.text).toBe(true);
    expect(createRequestRegistry(home).get(WS, REQ)!.continuedBy).toBeUndefined();
    expect(logs.some((line) => line.includes(`could not open the size continuation of request ${REQ}`))).toBe(true);
    expect(createOutbox(home).list(WS).find((record) => record.id === "out-000000000001")!.reason).not.toBe(NO_TURN_REASON);
    expect(fake.sends.filter((send) => send.id === MANAGER).map((send) => send.text.split("\n")[0])).toEqual(["BM-DELIVERY report out-000000000001"]);
  });

  it("a finished with remaining but no rollover notice opens nothing; remaining is only for finished", async () => {
    const { home, fake, finish } = setup();
    const received = await finish({ phase: "received", remaining: ["bd-3"] });
    expect(received.ok).toBe(false);
    expect(received.text).toContain("input.remaining: only a finished report lists what remains; leave it out");
    expect((await finish({ remaining: ["bd-3"] })).ok).toBe(true);
    expect(createRequestRegistry(home).get(WS, REQ)!.continuedBy).toBeUndefined();
    expect(fake.creates).toEqual([]);
  });

  it("at the soft figure a finished with a verdict in flight is still refused, and nothing opens (at now it carries the batch on, ADR-046)", async () => {
    const { home, fake, finish, asked } = setup();
    asked("soft");
    createRequestRegistry(home).addReviewCall(WS, REQ, "b1", { callId: "call-1", kind: "create", reviewerId: "agent-reviewer", at: T0.toISOString() }, "Review the export.");
    const answer = await finish({ remaining: ["bd-3"] });
    expect(answer).toEqual({ ok: false, text: "a review of batch b1 has no verdict yet: wait for its delivery, then report finished\nNothing was stored or sent." });
    expect(fake.creates).toEqual([]);
    expect(createRequestRegistry(home).get(WS, REQ)!.finishedAt).toBeNull();
  });
});

describe("during a running turn: the Worker's context, steered into its turn (ADR-053 decision 6)", () => {
  const TURN = "turn-running-1";
  const at = (ms: number) => new Date(T0.getTime() + ms);

  /** The setup's Worker in a running turn of `TURN`, its context `context` as Paseo shows it, and a watch on the setup's notice queue. */
  function running(context: number, options: { base?: string } = {}) {
    const fixture = setup();
    const worker = fixture.fake.byId(WORKER)!;
    Object.assign(worker, {
      status: "running",
      activeTurn: { turnId: TURN, startedAt: T0.toISOString() },
      lastUsage: { inputTokens: 1, outputTokens: 1, contextWindowUsedTokens: context, contextWindowMaxTokens: 1_000_000 },
    });
    // The Worker's alias extends this base provider (Claude in the setup).
    if (options.base !== undefined) fixture.fake.setConfig({ ...fixture.fake.config(), providers: { "bm-worker": { extends: options.base }, "bm-manager": { extends: "claude" } } });
    let clock = T0;
    const logs: string[] = [];
    const watch = createRolloverWatch({ queue: fixture.queue, now: () => clock, log: (line) => logs.push(line) });
    const pass = () => watch.pass(fixture.home, fixture.fake.paseo);
    const setContext = (tokens: number) => Object.assign(worker, { lastUsage: { ...(worker["lastUsage"] as object), contextWindowUsedTokens: tokens } });
    const setClock = (ms: number) => (clock = at(ms));
    const asked = () => createRequestRegistry(fixture.home).get(WS, REQ)?.rolloverAsked;
    // The fake's `send` is typed with its text only; the steer's options ride as its second argument.
    const steerSends = () =>
      fixture.fake.handle(WORKER).send.mock.calls.map((call) => {
        const [text, sendOptions] = call as unknown[];
        return { head: String(text).split("\n").slice(0, 2).join(" | "), options: sendOptions };
      });
    return { ...fixture, worker, logs, pass, setContext, setClock, asked, steerSends };
  }

  it("the rule, pure: soft at contextTokens while nothing was asked of the request; now at ceilingFactor × it unless this Worker heard now", () => {
    const settings = DEFAULT_COORDINATION_SETTINGS;
    const none = {};
    const soft = { rolloverAsked: { level: "soft" as const, figure: "context 125k", at: T0.toISOString() } };
    const nowHere = { rolloverAsked: { level: "now" as const, figure: "context 185k", at: T0.toISOString(), workerId: WORKER } };
    const nowEarlier = { rolloverAsked: { level: "now" as const, figure: "context 185k", at: T0.toISOString(), workerId: "agent-earlier" } };
    expect(inTurnCrossingOf(119_999, none, WORKER, settings)).toBeNull();
    expect(inTurnCrossingOf(125_000, none, WORKER, settings)).toEqual({ level: "soft", figure: "context 125k" });
    expect(inTurnCrossingOf(150_000, soft, WORKER, settings)).toBeNull();
    expect(inTurnCrossingOf(180_000, none, WORKER, settings)).toEqual({ level: "now", figure: "context 180k" });
    expect(inTurnCrossingOf(185_000, soft, WORKER, settings)).toEqual({ level: "now", figure: "context 185k" });
    expect(inTurnCrossingOf(250_000, nowHere, WORKER, settings)).toBeNull();
    expect(inTurnCrossingOf(250_000, nowEarlier, WORKER, settings)).toEqual({ level: "now", figure: "context 250k" });
  });

  it("steers BM-ROLLOVER soft into the running turn at 120k and now at 180k, each once, and notes each as the turn-end check does", async () => {
    const live = running(110_000);
    expect(await live.pass()).toEqual([]);
    live.setContext(125_000);
    live.setClock(60_000);
    expect(await live.pass()).toEqual([{ workerId: WORKER, workspaceId: WS, requestId: REQ, level: "soft", context: 125_000, outcome: "steered" }]);
    expect(live.asked()).toEqual({ level: "soft", figure: "context 125k", at: at(60_000).toISOString() });
    // Below the ceiling, a soft notice already asked is not steered again, however often the pass looks.
    live.setContext(160_000);
    live.setClock(120_000);
    expect(await live.pass()).toEqual([]);
    live.setContext(185_000);
    live.setClock(180_000);
    expect(await live.pass()).toEqual([{ workerId: WORKER, workspaceId: WS, requestId: REQ, level: "now", context: 185_000, outcome: "steered" }]);
    expect(live.asked()).toEqual({ level: "now", figure: "context 185k", at: at(180_000).toISOString(), workerId: WORKER });
    live.setContext(400_000);
    live.setClock(240_000);
    expect(await live.pass()).toEqual([]);
    // Two steers, each into the running turn (Paseo's activeTurnBehavior "steer"), each saying its figure.
    expect(live.steerSends()).toEqual([
      { head: `BM-ROLLOVER soft | From the paseo-bm plugin, not the owner: request ${REQ} reached context 125k.`, options: expect.objectContaining({ activeTurnBehavior: "steer" }) },
      { head: `BM-ROLLOVER now | From the paseo-bm plugin, not the owner: request ${REQ} reached context 185k.`, options: expect.objectContaining({ activeTurnBehavior: "steer" }) },
    ]);
    // The turn-end check asks nothing more of this Worker: each level was asked once.
    const record = turn({ workspaceId: WS, agentId: WORKER, role: "worker", requestId: REQ, turnId: "t-end", usage: { inputTokens: 1, cachedInputTokens: 1, outputTokens: 1, costUsd: null, costBasis: "unavailable", model: "claude-opus-5", pricesUpdatedAt: null, contextUsed: 400_000 } });
    await appendRecord({ tracesDir: join(live.home, "traces") }, record);
    expect(await rolloverTurnRecorded(live.home, record, live.fake.paseo, { queue: live.queue, now: () => at(300_000) })).toBeNull();
    expect(live.fake.sends).toHaveLength(2);
  });

  it("at 180k straight away, now is the one notice steered", async () => {
    const live = running(190_000);
    expect((await live.pass()).map((steer) => [steer.level, steer.outcome])).toEqual([["now", "steered"]]);
    expect(live.steerSends().map((sent) => sent.head.split(" | ")[0])).toEqual(["BM-ROLLOVER now"]);
  });

  it("never steers an idle Worker: its turn end asks", async () => {
    const live = running(300_000);
    live.worker.status = "idle";
    live.worker["activeTurn"] = null;
    expect(await live.pass()).toEqual([]);
    expect(live.fake.sends).toEqual([]);
    expect(live.asked()).toBeUndefined();
    const record = turn({ workspaceId: WS, agentId: WORKER, role: "worker", requestId: REQ, turnId: "t-idle", usage: { inputTokens: 1, cachedInputTokens: 1, outputTokens: 1, costUsd: null, costBasis: "unavailable", model: "claude-opus-5", pricesUpdatedAt: null, contextUsed: 300_000 } });
    await appendRecord({ tracesDir: join(live.home, "traces") }, record);
    expect(await rolloverTurnRecorded(live.home, record, live.fake.paseo, { queue: live.queue, now: () => T0 })).toBe("now");
    expect(live.fake.sends.map((sent) => sent.text.split("\n")[0])).toEqual(["BM-ROLLOVER now"]);
  });

  it("Paseo refuses the steer: nothing is noted, the turn-end check still asks, and the Worker is tried again at most once a minute", async () => {
    const live = running(130_000);
    live.fake.handle(WORKER).send.mockRejectedValueOnce(new Error("steer refused")).mockRejectedValueOnce(new Error("steer refused"));
    expect((await live.pass()).map((steer) => steer.outcome)).toEqual(["dropped"]);
    expect(live.asked()).toBeUndefined();
    expect(live.logs.some((line) => line.includes(`could not steer BM-ROLLOVER soft into Worker ${WORKER}'s turn`))).toBe(true);
    // Within the minute: not tried again.
    live.setClock(ROLLOVER_STEER_EVERY_MS - 1);
    expect(await live.pass()).toEqual([]);
    expect(live.fake.handle(WORKER).send).toHaveBeenCalledTimes(1);
    // A minute on: tried again (refused again), then again a minute later, when it goes.
    live.setClock(ROLLOVER_STEER_EVERY_MS);
    expect((await live.pass()).map((steer) => steer.outcome)).toEqual(["dropped"]);
    live.setClock(2 * ROLLOVER_STEER_EVERY_MS);
    expect((await live.pass()).map((steer) => steer.outcome)).toEqual(["steered"]);
    expect(live.fake.handle(WORKER).send).toHaveBeenCalledTimes(3);
    expect(live.asked()).toMatchObject({ level: "soft", figure: "context 130k" });
  });

  it("while the steer is refused, the turn-end check is the one that asks", async () => {
    const live = running(130_000);
    live.fake.handle(WORKER).send.mockRejectedValueOnce(new Error("steer refused"));
    expect((await live.pass()).map((steer) => steer.outcome)).toEqual(["dropped"]);
    live.worker.status = "idle";
    const record = turn({ workspaceId: WS, agentId: WORKER, role: "worker", requestId: REQ, turnId: "t-after", usage: { inputTokens: 1, cachedInputTokens: 1, outputTokens: 1, costUsd: null, costBasis: "unavailable", model: "claude-opus-5", pricesUpdatedAt: null, contextUsed: 130_000 } });
    await appendRecord({ tracesDir: join(live.home, "traces") }, record);
    expect(await rolloverTurnRecorded(live.home, record, live.fake.paseo, { queue: live.queue, now: () => T0 })).toBe("soft");
    expect(live.fake.sends.map((sent) => sent.text.split("\n")[0])).toEqual(["BM-ROLLOVER soft"]);
  });

  it("when the queue cannot try the steer, the notice waits for the turn end unnoted, and the next minute steers it: one notice goes", async () => {
    const live = running(130_000);
    // The snapshot cannot be read for the steer: the queue keeps the notice for the Worker's turn end.
    live.fake.handle(WORKER).refresh.mockRejectedValueOnce(new Error("snapshot unreadable"));
    expect((await live.pass()).map((steer) => steer.outcome)).toEqual(["queued"]);
    expect(live.queue.pending(WORKER).map((notice) => notice.kind)).toEqual(["BM-ROLLOVER"]);
    expect(live.asked()).toBeUndefined();
    // Within the minute: nothing more; a minute on, the steer goes and replaces the kept notice.
    live.setClock(ROLLOVER_STEER_EVERY_MS - 1);
    expect(await live.pass()).toEqual([]);
    live.setClock(ROLLOVER_STEER_EVERY_MS);
    expect((await live.pass()).map((steer) => steer.outcome)).toEqual(["steered"]);
    expect(live.asked()).toEqual({ level: "soft", figure: "context 130k", at: at(ROLLOVER_STEER_EVERY_MS).toISOString() });
    expect(live.queue.pending(WORKER)).toEqual([]);
    // Its turn end sends nothing more.
    live.worker.status = "idle";
    await live.queue.turnEnded({ agent: { id: WORKER } }, live.fake.paseo);
    expect(live.fake.sends.map((sent) => sent.text.split("\n")[0])).toEqual(["BM-ROLLOVER soft"]);
  });

  it("a notice the queue kept for the turn end is noted when it goes there, not before", async () => {
    const live = running(130_000);
    live.fake.handle(WORKER).refresh.mockRejectedValueOnce(new Error("snapshot unreadable"));
    expect((await live.pass()).map((steer) => steer.outcome)).toEqual(["queued"]);
    expect(live.asked()).toBeUndefined();
    live.setClock(30_000);
    live.worker.status = "idle";
    await live.queue.turnEnded({ agent: { id: WORKER } }, live.fake.paseo);
    expect(live.fake.sends.map((sent) => sent.text.split("\n")[0])).toEqual(["BM-ROLLOVER soft"]);
    expect(live.asked()).toEqual({ level: "soft", figure: "context 130k", at: at(30_000).toISOString() });
  });

  it("cannot steer a provider Paseo does not steer (not Claude or Codex): nothing is sent or noted, and it is looked at again at most once a minute", async () => {
    const live = running(130_000, { base: "opencode" });
    expect((await live.pass()).map((steer) => steer.outcome)).toEqual(["unsteerable"]);
    live.setClock(30_000);
    expect(await live.pass()).toEqual([]);
    live.setClock(ROLLOVER_STEER_EVERY_MS);
    expect((await live.pass()).map((steer) => steer.outcome)).toEqual(["unsteerable"]);
    expect(live.fake.sends).toEqual([]);
    expect(live.asked()).toBeUndefined();
  });

  it("only the request's newest Worker of an open bound request", async () => {
    const older = running(150_000);
    createRequestRegistry(older.home).addWorker(WS, REQ, "agent-newer");
    expect(await older.pass()).toEqual([]);

    const finished = running(150_000);
    createRequestRegistry(finished.home).noteReport(WS, REQ, { tier: "Medium", phase: "finished", at: T0.toISOString() });
    expect(await finished.pass()).toEqual([]);

    const unlabelled = running(150_000);
    unlabelled.worker.labels = { "bm.role": "worker" };
    expect(await unlabelled.pass()).toEqual([]);

    const noUsage = running(150_000);
    noUsage.worker["lastUsage"] = { inputTokens: 1 };
    expect(await noUsage.pass()).toEqual([]);

    for (const context of [older, finished, unlabelled, noUsage]) {
      expect(context.fake.sends).toEqual([]);
      expect(context.asked()).toBeUndefined();
    }
  });

  it("the owner's figure decides: rollover.contextTokens 150,000 steers soft at 150k, not at 120k", async () => {
    const live = running(130_000);
    createCoordinationStore(live.home).set({ key: "rollover.contextTokens", value: 150_000 });
    expect(await live.pass()).toEqual([]);
    live.setContext(151_000);
    expect((await live.pass()).map((steer) => [steer.level, steer.outcome])).toEqual([["soft", "steered"]]);
  });

  it("a pass without a usable Paseo handle, or one whose agent list fails, steers nothing and never throws", async () => {
    const live = running(150_000);
    const watch = createRolloverWatch({ queue: live.queue, log: () => {} });
    expect(await watch.pass(live.home, null)).toEqual([]);
    live.fake.api.agents.list.mockRejectedValueOnce(new Error("daemon gone"));
    expect(await watch.pass(live.home, live.fake.paseo)).toEqual([]);
    expect(live.fake.sends).toEqual([]);
  });
});

describe("the progress guard: a chain of size continuations that makes no progress stops (ADR-053 decision 6)", () => {
  const callerOf = (agentId: string, requestId: string) => ({ agentId, role: "worker" as const, workspaceId: WS, requestId, parentId: MANAGER, batchId: null });

  /** `requestId`'s Worker hears BM-ROLLOVER now and finishes with `remaining`; its continuation, or null when none opened. */
  async function rollOver(context: ReturnType<typeof setup>, requestId: string, workerId: string, input: Record<string, unknown> = {}) {
    createRequestRegistry(context.home).noteRolloverAsked(WS, requestId, { level: "now", figure: "context 190k", at: T0.toISOString(), workerId });
    const answer = await context.tools.worker.call(
      "bm_report",
      { requestId, phase: "finished", tier: { level: "Medium" }, buildAndTests: "`npm test` pass", remaining: ["the export"], ...input },
      callerOf(workerId, requestId),
    );
    expect(answer.ok, answer.text).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    const next = createRequestRegistry(context.home).get(WS, requestId)!.continuedBy;
    return next === undefined ? null : { requestId: next, workerId: createRequestRegistry(context.home).get(WS, next)!.workerIds.at(-1)! };
  }
  /** The reports stored for the Main that tell it the chain stopped (its delivery may wait for its turn end). */
  const stoppedNotices = (context: ReturnType<typeof setup>) =>
    createOutbox(context.home, { now: () => T0 }).list(WS).filter((record) => record.kind === "report" && record.to === MANAGER && record.text.includes("rollover stopped:"));
  const stoppedAlerts = (context: ReturnType<typeof setup>) => createAlertStore(context.home).list().filter((alert) => alert.kind === "rollover-stopped");

  it("progress, pure: a bead closed, a file changed, or a commit the predecessor never named", () => {
    const none = { beadsClosed: [], filesChanged: [] };
    expect(madeProgress([none], [none])).toBe(false);
    expect(madeProgress([{ ...none, beadsClosed: ["bd-1"] }], [])).toBe(true);
    expect(madeProgress([{ ...none, filesChanged: ["src/a.ts"] }], [])).toBe(true);
    expect(madeProgress([{ ...none, integration: { commit: "abc1234" } }], [{ ...none, integration: { commit: "abc1234" } }])).toBe(false);
    expect(madeProgress([{ ...none, integration: { commit: "def5678" } }], [{ ...none, integration: { commit: "abc1234" } }])).toBe(true);
    expect(EMPTY_SIZE_ROLLOVERS_MAX).toBe(2);
  });

  it("two empty size continuations in a row open no third: the Main is woken once with what happened and its options, and the owner gets one alert", async () => {
    const context = setup();
    const first = await rollOver(context, REQ, WORKER);
    expect(first).not.toBeNull();
    const second = await rollOver(context, first!.requestId, first!.workerId);
    expect(second).not.toBeNull();
    expect(stoppedNotices(context)).toEqual([]);
    // Simplification plan §4 item 2: each finish whose continuation opened is a note for the Main, never a turn.
    const reportsToMain = () => createOutbox(context.home, { now: () => T0 }).list(WS).filter((record) => record.kind === "report" && record.to === MANAGER);
    expect(reportsToMain().map((record) => record.reason)).toEqual([NO_TURN_REASON, NO_TURN_REASON]);
    expect(context.fake.sends.filter((send) => send.id === MANAGER)).toEqual([]);
    expect(await rollOver(context, second!.requestId, second!.workerId)).toBeNull();
    const notices = stoppedNotices(context);
    expect(notices).toHaveLength(1);
    // The stopped chain's report is delivered: the Main's turn.
    expect(context.fake.sends.filter((send) => send.id === MANAGER).map((send) => send.text.split("\n")[0])).toEqual([`BM-DELIVERY report ${notices[0]!.id}`]);
    expect(notices[0]!.text).toContain(`rollover stopped: the last 2 size continuations of ${second!.requestId} closed no bead, changed no file and made no commit, so paseo-bm opened no further one.`);
    // It wakes the Main: no note left for its next turn.
    expect(notices[0]!.reason).not.toBe(NO_TURN_REASON);
    expect(notices[0]!.text).toContain("This step does not fit one Worker session. Either split it into smaller requests (bm_create_worker, one part each), or continue it once more (bm_tell_worker on this request, saying what to do first).");
    expect(stoppedAlerts(context).map((alert) => [alert.subject, alert.workspaceId, alert.clearedAt])).toEqual([[second!.requestId, WS, null]]);
    // The request is final: a second report is refused, and nothing is told or raised again.
    const again = await context.tools.worker.call("bm_report", { requestId: second!.requestId, phase: "finished", tier: { level: "Medium" }, buildAndTests: "`npm test` pass", remaining: ["the export"] }, callerOf(second!.workerId, second!.requestId));
    expect(again.ok).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stoppedNotices(context)).toHaveLength(1);
    expect(stoppedAlerts(context)).toHaveLength(1);
    expect(context.fake.creates).toHaveLength(2);
  });

  it("progress resets the count: a continuation that closed a bead starts it again", async () => {
    const context = setup();
    const c1 = await rollOver(context, REQ, WORKER);
    const c2 = await rollOver(context, c1!.requestId, c1!.workerId);
    // The second continuation closes a bead before it rolls over: the chain goes on.
    const c3 = await rollOver(context, c2!.requestId, c2!.workerId, { beadsClosed: ["bd-7"] });
    expect(c3).not.toBeNull();
    const c4 = await rollOver(context, c3!.requestId, c3!.workerId);
    expect(c4).not.toBeNull();
    expect(stoppedNotices(context)).toEqual([]);
    // Two empty ones after the progress: stopped.
    expect(await rollOver(context, c4!.requestId, c4!.workerId)).toBeNull();
    expect(stoppedNotices(context)).toHaveLength(1);
    expect(stoppedAlerts(context)).toHaveLength(1);
  });

  /** A chain stopped by the guard: its last request, with its open alert. */
  async function stopped() {
    const context = setup();
    const c1 = await rollOver(context, REQ, WORKER);
    const c2 = await rollOver(context, c1!.requestId, c1!.workerId);
    expect(await rollOver(context, c2!.requestId, c2!.workerId)).toBeNull();
    expect(stoppedAlerts(context).filter((alert) => alert.clearedAt === null)).toHaveLength(1);
    return { ...context, last: c2! };
  }
  const openStops = (context: ReturnType<typeof setup>) => stoppedAlerts(context).filter((alert) => alert.clearedAt === null);

  it("the alert clears once the Main continues the request: bm_tell_worker opens its continuation", async () => {
    const context = await stopped();
    const told = await context.tools.manager.call("bm_tell_worker", { requestId: context.last.requestId, text: "Do the CSV header first.", about: "current" }, MANAGER_CALLER);
    expect(told.ok, told.text).toBe(true);
    expect(createRequestRegistry(context.home).get(WS, context.last.requestId)!.continuedBy).toBeDefined();
    expect(openStops(context)).toEqual([]);
  });

  it("the minute pass clears it when the request was continued, stopped by its mission's roster, or its mission closed; else it stays", async () => {
    const idle = await stopped();
    expect(clearSettledRolloverStops(idle.home)).toEqual([]);
    expect(openStops(idle)).toHaveLength(1);

    const continued = await stopped();
    createRequestRegistry(continued.home).noteContinuedBy(WS, continued.last.requestId, "req-20261003T150000Z", { reason: "follow-up", figure: "", at: T0.toISOString() });
    expect(clearSettledRolloverStops(continued.home)).toHaveLength(1);
    expect(openStops(continued)).toEqual([]);

    const inMission = async (end: "stopped" | "closed") => {
      const context = await stopped();
      const made = createMissionStore(context.home).create({ code: "CSV", name: "Export", goal: "Export orders", repos: [WS], createdBy: "owner", mainId: MANAGER });
      if (!made.ok) throw new Error(made.reasons.join("; "));
      createMissionRoster(context.home).add(made.mission.missionId, { requestId: context.last.requestId, workspaceId: WS, topic: "Export", workerId: context.last.workerId });
      clearRequestIndexCache();
      expect(clearSettledRolloverStops(context.home)).toEqual([]);
      if (end === "stopped") createMissionRoster(context.home).setState(made.mission.missionId, context.last.requestId, "stopped");
      else createMissionStore(context.home).update(made.mission.missionId, (mission) => ({ ...mission, state: "closed", closedAt: T0.toISOString() }));
      clearRequestIndexCache();
      expect(clearSettledRolloverStops(context.home)).toHaveLength(1);
      expect(openStops(context)).toEqual([]);
    };
    await inMission("stopped");
    await inMission("closed");
  });

  it("the minute pass clears it when its chain was superseded, or the Main created a new Worker in the same mission after the alert", async () => {
    const superseded = await stopped();
    // A request of the same chain that does not continue the stopped one: the Main started the step again from an earlier link.
    createRequestRegistry(superseded.home).generate(WS, { managerId: MANAGER, continuationOf: REQ, chainRootId: REQ });
    expect(clearSettledRolloverStops(superseded.home)).toHaveLength(1);
    expect(openStops(superseded)).toEqual([]);

    const split = await stopped();
    const made = createMissionStore(split.home).create({ code: "CSV", name: "Export", goal: "Export orders", repos: [WS], createdBy: "owner", mainId: MANAGER });
    if (!made.ok) throw new Error(made.reasons.join("; "));
    const missionId = made.mission.missionId;
    const rosterAt = (at: Date) => createMissionRoster(split.home, { now: () => at });
    rosterAt(new Date(T0.getTime() - 60_000)).add(missionId, { requestId: split.last.requestId, workspaceId: WS, topic: "Export", workerId: split.last.workerId });
    // A Worker the mission had before the alert changes nothing.
    rosterAt(new Date(T0.getTime() - 60_000)).add(missionId, { requestId: "req-20261003T110000Z", workspaceId: WS, topic: "Earlier", workerId: "agent-earlier" });
    clearRequestIndexCache();
    expect(clearSettledRolloverStops(split.home)).toEqual([]);
    // The Main splits the step: a new Worker in the same mission after the alert.
    rosterAt(new Date(T0.getTime() + 60_000)).add(missionId, { requestId: "req-20261003T130000Z", workspaceId: WS, topic: "Export, part 1", workerId: "agent-part-1" });
    clearRequestIndexCache();
    expect(clearSettledRolloverStops(split.home)).toHaveLength(1);
    expect(openStops(split)).toEqual([]);
  });

  it("the in-turn check's minute pass runs the clearing, with or without a Paseo handle", async () => {
    const context = await stopped();
    createRequestRegistry(context.home).noteContinuedBy(WS, context.last.requestId, "req-20261003T150000Z", { reason: "follow-up", figure: "", at: T0.toISOString() });
    expect(await createRolloverWatch({ log: () => {} }).pass(context.home, null)).toEqual([]);
    expect(openStops(context)).toEqual([]);
  });

  it("a changed file counts as progress too", async () => {
    const context = setup();
    const c1 = await rollOver(context, REQ, WORKER);
    const c2 = await rollOver(context, c1!.requestId, c1!.workerId, { filesChanged: ["docs/notes.md"] });
    expect(c2).not.toBeNull();
    expect(await rollOver(context, c2!.requestId, c2!.workerId)).not.toBeNull();
    expect(stoppedAlerts(context)).toEqual([]);
  });
});
