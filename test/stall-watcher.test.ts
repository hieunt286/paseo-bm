import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNoticeQueue, type NoticeQueue } from "../plugin/server/notice-queue";
import { createAlertStore } from "../plugin/server/alert-store";
import { createCoordinationStore } from "../plugin/server/coordination-store";
import {
  IDLE_UNFINISHED_MS,
  PEER_SILENT_MS,
  PEER_UNANSWERED_MS,
  STALL_MAIN_AFTER_MS,
  STALL_OWNER_AFTER_MS,
  STALL_PASS_MS,
  createStallWatcher,
  peerCeilingOf,
  progressSinceOf,
  resumedSinceOf,
  stallMainQuestionNoticeOf,
  stallPromptNoticeOf,
  stallReasonsOf,
  unansweredOf,
  type StallWatcher,
  type StallWatcherDeps,
} from "../plugin/server/stall-watcher";
import { appendRecord, clearTraceStoreCache, writeWorkspaceMeta } from "../plugin/server/trace-store";
import { reconstructTraces, type AgentFacts, type ReconstructedTrace } from "../plugin/server/traces";
import type { TraceRecord } from "../plugin/shared/contracts";
import { alertKeyOf } from "../plugin/shared/alerts";
import { isPluginNotice, updatesNoticeOf } from "../plugin/shared/notices";
import { createStallStore } from "../plugin/server/stall-store";
import { flagsOf } from "../plugin/shared/review-cap";
import { PEER_WAIT_SLACK_MS, ruleInputOf, waitedLinksOf, waitingSinceOf } from "../plugin/server/request-trace";
import { createPeerLinkStore, type PeerLink } from "../plugin/server/peer-links";
import { MANAGER, REVIEWER, WORKER, WORKSPACE_ID, agent, at, factsWith, msg, report, shell, turn } from "./fixtures/orchestrator-traces";
import { fakePaseo } from "./helpers/fake-paseo";
import { makeDecision } from "./helpers/decisions";
import { createDecisionStore } from "../plugin/server/decision-store";
import { answerDecision } from "../plugin/shared/decisions";
import { clearRequestIndexCache, createMissionRoster } from "../plugin/server/mission-roster";
import { createMissionStore } from "../plugin/server/mission-store";
import { heldDecisionOf } from "./helpers/held-decision";
import { REQUESTS_DIR_NAME, clearRequestRegistryCache, type RegisteredRequest } from "../plugin/server/request-registry";
import type { SettledWait } from "../plugin/server/waits";
import { structuralWaitOf, type StructuralWaitFacts } from "../plugin/shared/structural-wait";
import type { Waiting } from "../plugin/shared/waits";

/**
 * The stall pass (Orchestrator design §6, §12; autonomy design §A.8): the two
 * reasons on fixtures; one `request-stalled` Inbox alert per stalled request
 * of every project, raised once, cleared only on progress and raised again;
 * no event and no agent of its own (ADR-053 decisions 1 and 2): a retired
 * Orchestrator an older build left is never told; every
 * request of a Manager watched (the 2026-09-28 regression); the timer always
 * on. A fake Paseo SDK, a private notice queue and a temporary data folder
 * named by `PASEO_BM_HOME` — never the real HOME or a daemon.
 */

const REQUEST_ID = "req-20260926T100020Z";
const ORCHESTRATOR = "agent-orchestrator";
const USER_TEXT = "Add a PDF export button to the invoice screen.\nKeep the date format.";

/** A time on 2026-09-26 as a Date. */
const when = (minute: number, second = 0) => new Date(at(minute, second));
/** `minutes` after 10:00 on 2026-09-26, past the hour too. */
const minutesAfter = (minutes: number) => new Date(when(0).getTime() + minutes * 60_000);

// ── Fixtures ────────────────────────────────────────────────────────────────

/** The user's request, handed to a Worker; the Worker's turn ends at 10:03. */
function handedOver(requestId = REQUEST_ID): TraceRecord[] {
  return [
    turn({
      at: at(0, 40),
      turnId: "m-1",
      requestId,
      startedAt: at(0, 20),
      endedAt: at(0, 40),
      sent: [msg(MANAGER, at(0, 20), USER_TEXT, "user")],
      received: [msg(MANAGER, at(0, 35), "I handed this to the Beads Worker.")],
    }),
    turn({
      agentId: WORKER,
      role: "worker",
      at: at(3),
      turnId: "w-1",
      requestId,
      parentAgentId: MANAGER,
      startedAt: at(0, 45),
      endedAt: at(3),
      sent: [msg(WORKER, at(0, 45), `Request ${requestId}: ${USER_TEXT}`, "agent")],
    }),
  ];
}

/** The Manager turn that relays one Worker report; `endedAt` defaults to 10 seconds after the report. */
function relayed(phase: "received" | "blocked" | "finished" | "stopped", reportAt: string, extra: { endedAt?: string; turnId?: string; unparsed?: string[] } = {}) {
  return turn({
    at: extra.endedAt ?? reportAt,
    turnId: extra.turnId ?? `m-${phase}`,
    requestId: REQUEST_ID,
    startedAt: reportAt,
    endedAt: extra.endedAt ?? reportAt,
    sent: [msg(MANAGER, reportAt, `BM-REPORT\nrequestId: ${REQUEST_ID}\nphase: ${phase}\ntier: Medium`, "agent")],
    reports: [
      report({
        agentId: WORKER,
        at: reportAt,
        requestId: REQUEST_ID,
        phase,
        tier: "Medium",
        unparsedFields: extra.unparsed ?? [],
        ...(phase === "finished" ? { blockers: "none", buildAndTests: "npm test: 7 passed" } : {}),
        ...(phase === "blocked" ? { blockers: "Q1: which date format?" } : {}),
      }),
    ],
  });
}

/** A second request of the same Manager, asked at 10:10 and handed to a second Worker whose turn ends at 10:12. */
const REQUEST_2 = "req-20260926T101020Z";
const WORKER_2 = "agent-worker-2";
const USER_TEXT_2 = "Rename the exported PDF file.";

function secondRequest(): TraceRecord[] {
  return [
    turn({
      at: at(10, 40),
      turnId: "m-2",
      requestId: REQUEST_2,
      startedAt: at(10, 20),
      endedAt: at(10, 40),
      sent: [msg(MANAGER, at(10, 20), USER_TEXT_2, "user")],
      received: [msg(MANAGER, at(10, 35), "I handed this to the Beads Worker.")],
    }),
    turn({
      agentId: WORKER_2,
      role: "worker",
      at: at(12),
      turnId: "w2-1",
      requestId: REQUEST_2,
      parentAgentId: MANAGER,
      startedAt: at(10, 45),
      endedAt: at(12),
      sent: [msg(WORKER_2, at(10, 45), `Request ${REQUEST_2}: ${USER_TEXT_2}`, "agent")],
    }),
  ];
}

function agentsWith(status: { manager?: string; worker?: string; reviewer?: string } = {}): AgentFacts[] {
  const agents = [
    agent({ id: MANAGER, role: "manager", status: status.manager ?? "idle", title: "Invoice Manager" }),
    agent({ id: WORKER, role: "worker", status: status.worker ?? "idle", parentAgentId: MANAGER, createdAt: at(0, 30), requestIdLabel: REQUEST_ID }),
  ];
  if (status.reviewer !== undefined) {
    agents.push(agent({ id: REVIEWER, role: "reviewer", status: status.reviewer, parentAgentId: WORKER, createdAt: at(2), requestIdLabel: REQUEST_ID }));
  }
  return agents;
}

function traceOf(records: TraceRecord[], agents: AgentFacts[]): { trace: ReconstructedTrace; facts: Map<string, AgentFacts> } {
  const trace = reconstructTraces({ records, agents }).find((candidate) => candidate.managerAgentId !== null);
  if (trace === undefined) throw new Error("no trace");
  return { trace, facts: new Map(agents.map((entry) => [entry.id, entry])) };
}

/** The reasons `stallReasonsOf` sees at `now`, with the flags the server would compute. */
function reasonsAt(records: TraceRecord[], agents: AgentFacts[], now: Date) {
  const { trace, facts } = traceOf(records, agents);
  const flags = flagsOf(ruleInputOf(trace), factsWith());
  return stallReasonsOf(trace, facts, flags, now);
}

// ── Why a request stalls (pure) ──────────────────────────────────────────────

describe("stallReasonsOf (autonomy design §A.8)", () => {
  it("idle-unfinished: the last report is neither finished nor blocked and nothing happened for 5 minutes", () => {
    const records = [...handedOver(), relayed("received", at(1, 10))];
    // The last activity is the Worker's turn end at 10:03.
    expect(reasonsAt(records, agentsWith(), new Date(when(3).getTime() + IDLE_UNFINISHED_MS - 1000))).toEqual([]);
    expect(reasonsAt(records, agentsWith(), new Date(when(3).getTime() + IDLE_UNFINISHED_MS))).toEqual([{ reason: "idle-unfinished", since: at(3) }]);
  });

  it("idle-unfinished also holds for a Worker that never reported", () => {
    expect(reasonsAt(handedOver(), agentsWith(), when(30))).toEqual([{ reason: "idle-unfinished", since: at(3) }]);
  });

  it("a request waiting on the owner is not stalled: its question waits in the Inbox (waiting-user is gone)", () => {
    const records = [...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))];
    // The decision store could not be read: a blocked report counts as waiting, as before.
    expect(reasonsAt(records, agentsWith(), when(59))).toEqual([]);
  });

  it("waiting on the owner is read from the decision store, never from the report (ADR-024)", () => {
    const blocked = [...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))];
    const working = [...handedOver(), relayed("received", at(1, 10))];
    const reasons = (records: TraceRecord[], waitsOnOwner: boolean) => {
      const { trace, facts } = traceOf(records, agentsWith());
      return stallReasonsOf(trace, facts, flagsOf(ruleInputOf(trace), factsWith()), when(59), waitsOnOwner).map((entry) => entry.reason);
    };
    // Blocked, but every question answered (or asked only in chat words): nobody the Inbox shows is asked — a stall.
    expect(reasons(blocked, false)).toEqual(["idle-unfinished"]);
    expect(reasons(blocked, true)).toEqual([]);
    // Not blocked, but an unsettled decision of the request: it waits on the owner.
    expect(reasons(working, true)).toEqual([]);
    expect(reasons(working, false)).toEqual(["idle-unfinished"]);
  });

  it("a malformed report alone is no stall any more", () => {
    const records = [...handedOver(), relayed("received", at(1, 10), { unparsed: ["tier"] })];
    expect(reasonsAt(records, agentsWith(), when(4))).toEqual([]);
    expect(reasonsAt(records, agentsWith(), when(9)).map((entry) => entry.reason)).toEqual(["idle-unfinished"]);
  });

  it("review-over-budget: review.over-budget is raised and the last report is not finished", () => {
    const reviewCall = (minute: number) =>
      turn({
        agentId: REVIEWER,
        role: "reviewer",
        at: at(minute, 30),
        turnId: `r-${minute}`,
        requestId: REQUEST_ID,
        parentAgentId: WORKER,
        startedAt: at(minute),
        endedAt: at(minute, 30),
        sent: [msg(REVIEWER, at(minute), `Review batch b1 of ${REQUEST_ID}, stage implementation, round ${minute}.`, "agent")],
        received: [msg(REVIEWER, at(minute, 30), `BM-REVIEW\nrequestId: ${REQUEST_ID}\nbatchId: b1\nverdict: changes-requested`)],
      });
    const records = [...handedOver(), relayed("received", at(1, 10)), reviewCall(4), reviewCall(5), reviewCall(6)];
    const agents = agentsWith({ reviewer: "idle" });
    const { trace, facts } = traceOf(records, agents);
    // Three calls of one batch, past a cap of 2 (review.callsPerBatch 2: delivery line design §5.3).
    expect(trace.reviewCalls).toBe(3);
    expect(flagsOf(ruleInputOf(trace), factsWith())).toEqual([]);
    const flags = flagsOf(ruleInputOf(trace), factsWith({ review: { callsPerBatch: 2 } }));
    expect(stallReasonsOf(trace, facts, flags, when(6, 40)).map((entry) => entry.reason)).toEqual(["review-over-budget"]);
    expect(stallReasonsOf(trace, facts, flags, when(12)).map((entry) => entry.reason)).toEqual(["idle-unfinished", "review-over-budget"]);
  });

  it("review-over-budget does not hold while the request waits: on the owner's review-cap card, or by structure", () => {
    const reviewCall = (minute: number) =>
      turn({
        agentId: REVIEWER,
        role: "reviewer",
        at: at(minute, 30),
        turnId: `r-${minute}`,
        requestId: REQUEST_ID,
        parentAgentId: WORKER,
        startedAt: at(minute),
        endedAt: at(minute, 30),
        sent: [msg(REVIEWER, at(minute), `Review batch b1 of ${REQUEST_ID}, stage implementation, round ${minute}.`, "agent")],
        received: [msg(REVIEWER, at(minute, 30), `BM-REVIEW\nrequestId: ${REQUEST_ID}\nbatchId: b1\nverdict: changes-requested`)],
      });
    const { trace, facts } = traceOf([...handedOver(), relayed("received", at(1, 10)), reviewCall(4), reviewCall(5), reviewCall(6)], agentsWith({ reviewer: "idle" }));
    const flags = flagsOf(ruleInputOf(trace), factsWith({ review: { callsPerBatch: 2 } }));
    expect(stallReasonsOf(trace, facts, flags, when(6, 40), false).map((entry) => entry.reason)).toEqual(["review-over-budget"]);
    expect(stallReasonsOf(trace, facts, flags, when(6, 40), true)).toEqual([]);
    expect(stallReasonsOf(trace, facts, flags, when(30), false, false, true)).toEqual([]);
  });

  it("a healthy running request raises none, even hours later: its Worker or Reviewer runs", () => {
    const records = [...handedOver(), relayed("received", at(1, 10))];
    expect(reasonsAt(records, agentsWith({ worker: "running" }), when(59))).toEqual([]);
    expect(reasonsAt(records, agentsWith({ reviewer: "running" }), when(59))).toEqual([]);
  });

  it("a running Manager does not mask a stall: it is shared by every request of its workspace", () => {
    const idle = [...handedOver(), relayed("received", at(1, 10))];
    expect(reasonsAt(idle, agentsWith({ manager: "running" }), when(20))).toEqual([{ reason: "idle-unfinished", since: at(3) }]);
  });

  it("a finished request, and a request the Manager answered itself, raise none", () => {
    const finished = [...handedOver(), relayed("received", at(1, 10)), relayed("finished", at(5))];
    expect(reasonsAt(finished, agentsWith(), when(59))).toEqual([]);
    const answered = [handedOver()[0]!];
    expect(reasonsAt(answered, [agent({ id: MANAGER, role: "manager" })], when(59))).toEqual([]);
  });
});

// ── The watcher ─────────────────────────────────────────────────────────────

interface FakeAgent {
  id: string;
  provider: string;
  status: string;
  workspaceId: string;
  labels: Record<string, string>;
  title?: string;
  createdAt?: string;
  archivedAt?: string | null;
}

/** A retired Orchestrator an older build left on the daemon (ADR-053 decision 1): no role of the plugin's any more. */
const orchestratorAgent = (extra: Partial<FakeAgent> = {}): FakeAgent => ({
  id: ORCHESTRATOR,
  provider: "bm-orchestrator/claude-opus-5-5",
  status: "idle",
  workspaceId: "wks-own",
  labels: { "bm.role": "orchestrator", "bm.orchestrator": "main" },
  createdAt: at(0),
  ...extra,
});

function fakeAgentsFor(status: { manager?: string; worker?: string } = {}): FakeAgent[] {
  return [
    { id: MANAGER, provider: "bm-manager", status: status.manager ?? "idle", workspaceId: WORKSPACE_ID, labels: { "bm.role": "manager" }, title: "Invoice Manager", createdAt: at(0) },
    {
      id: WORKER,
      provider: "bm-worker",
      status: status.worker ?? "idle",
      workspaceId: WORKSPACE_ID,
      labels: { "bm.role": "worker", "paseo.parent-agent-id": MANAGER, "bm.requestId": REQUEST_ID },
      createdAt: at(0, 30),
    },
  ];
}

/**
 * The shared fake SDK: `send` records and starts a turn; a creation is
 * recorded (and never happens here). The stall pass never reads a timeline:
 * the tests check `refetches`.
 */
function daemonWith(initial: FakeAgent[]) {
  return fakePaseo({
    agents: initial,
    workspaces: [{ id: WORKSPACE_ID, name: "invoice-app", directory: "/work/invoice-app" }],
    providers: {
      available: ["claude"],
      modes: () => [{ id: "default", label: "Default", colorTier: "safe" }, { id: "auto", label: "Auto", colorTier: "moderate" }],
    },
    created: (_request, { n }) => ({ id: `agent-orchestrator-new-${n}`, createdAt: at(30) }),
  });
}

/** The second Worker, on the daemon. */
const secondWorker = (status: string): FakeAgent => ({
  id: WORKER_2,
  provider: "bm-worker",
  status,
  workspaceId: WORKSPACE_ID,
  labels: { "bm.role": "worker", "paseo.parent-agent-id": MANAGER, "bm.requestId": REQUEST_2 },
  createdAt: at(10, 30),
});

let root: string;
let home: string;
let queue: NoticeQueue;
let clock: Date;
let deps: StallWatcherDeps;
let watchers: StallWatcher[];

const location = () => ({ tracesDir: join(home, "traces") });
const alerts = () => createAlertStore(home, { now: () => clock });
const alertOf = (requestId = REQUEST_ID, workspaceId = WORKSPACE_ID) => alertKeyOf("request-stalled", workspaceId, requestId);
/** A pass that did nothing. */
const QUIET = { status: "done", stalled: [], prompted: [], mainsTold: [], raised: [], cleared: [] };
/** The messages sent to one agent. */
const sentTo = (fake: { sends: Array<{ id: string; text: string }> }, id: string) => fake.sends.filter((sent) => sent.id === id);

/**
 * Walks a stall of a request of no mission to its alert: the pass at `clock`
 * prompts its Worker (step 1), the Worker ends that turn without a report,
 * and `STALL_MAIN_AFTER_MS` later the pass passes over step 2 (no mission) and
 * raises the alert (step 3). Returns that last pass.
 */
async function untilAlert(stalls: StallWatcher, fake: { byId(id: string): { status?: string } | undefined }, workerId = WORKER) {
  const first = await stalls.pass();
  expect(first.prompted).toEqual([workerId]);
  fake.byId(workerId)!.status = "idle";
  clock = new Date(clock.getTime() + STALL_MAIN_AFTER_MS);
  return stalls.pass();
}
async function seed(records: TraceRecord[]): Promise<void> {
  for (const record of records) await appendRecord(location(), record);
  writeWorkspaceMeta(location(), WORKSPACE_ID, { lastKnownName: "invoice-app", lastKnownDirectory: "/work/invoice-app", lastSeenAt: records.at(-1)!.endedAt });
  clearTraceStoreCache();
}

/** A watcher whose steps deliver through the test's private queue. */
function watcher(extra: StallWatcherDeps = {}): StallWatcher {
  const created = createStallWatcher({ ...deps, ...extra });
  watchers.push(created);
  return created;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-stall-watcher-"));
  home = join(root, "data");
  queue = createNoticeQueue({ log: () => {} });
  clock = when(20);
  deps = { env: { PASEO_BM_HOME: home }, homedir: () => root, now: () => clock, log: () => {}, redactEnv: {}, signalQueue: queue };
  watchers = [];
  clearTraceStoreCache();
});

afterEach(() => {
  for (const entry of watchers) entry.stop();
  queue.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearTraceStoreCache();
  rmSync(root, { recursive: true, force: true });
});

describe("the pass: one Inbox alert per stalled request, of every project", () => {
  it("a request of no mission: step 1 prompts its idle Worker once, then the alert 15 minutes later skips the Main; nothing repeats (ADR-053 decision 2)", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);

    // Step 1 at the stall: the Worker's last turn (10:00:45–10:03) ended with no report but `received`.
    const first = await stalls.pass();
    expect(first).toEqual({ ...QUIET, stalled: [alertOf()], prompted: [WORKER] });
    const prompt = sentTo(fake, WORKER);
    expect(prompt).toHaveLength(1);
    expect(prompt[0]!.text.split("\n")[0]).toBe("BM-SIGNAL stalled");
    expect(prompt[0]!.text).toContain(`request ${REQUEST_ID} has not moved for 17 minutes, and your last turn ended without a report`);
    expect(prompt[0]!.text).toContain("Send bm_report now for the phase you are in: finished, with its evidence, if the work is done; blocked, naming each wait by id");
    expect(isPluginNotice(prompt[0]!.text)).toBe(true);
    expect(alerts().list()).toEqual([]);

    // The prompt started a turn that ended with no report: the same stall, prompted no more.
    fake.byId(WORKER)!.status = "idle";
    clock = new Date(when(20).getTime() + STALL_MAIN_AFTER_MS - 1000);
    expect(await stalls.pass()).toEqual(QUIET);
    // Step 2 is passed over (no mission), step 3 raises the owner's alert at once.
    clock = new Date(when(20).getTime() + STALL_MAIN_AFTER_MS);
    expect(await stalls.pass()).toEqual({ ...QUIET, raised: [alertOf()] });
    expect(alerts().list({ open: true })).toEqual([
      {
        key: alertOf(),
        workspaceId: WORKSPACE_ID,
        kind: "request-stalled",
        subject: REQUEST_ID,
        since: when(35).toISOString(),
        clearedAt: null,
        detail: `idle-unfinished; Worker told at ${when(20).toISOString()}; Main not told: the request belongs to no mission`,
      },
    ]);
    // Later passes see the same stall: nothing raised, sent or prompted again.
    clock = minutesAfter(90);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(fake.sends).toHaveLength(1);
    expect(fake.creates).toEqual([]);
    // No timeline read, ever.
    expect(fake.refetches).toEqual([]);
  });

  it("a healthy running request, or one waiting on the owner, raises nothing", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith([...fakeAgentsFor({ worker: "running" }), orchestratorAgent()]);
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect(await stalls.pass()).toEqual(QUIET);

    await seed([relayed("blocked", at(4))]);
    // The Worker's question is open in the decision store: it waits in the Inbox.
    const question = makeDecision({ workspaceId: WORKSPACE_ID, requestId: REQUEST_ID, askedAt: at(4) });
    createDecisionStore(home).open(question);
    fake.byId(WORKER)!.status = "idle";
    clock = when(59);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(alerts().list()).toEqual([]);

    // Answered, and the Worker never went on: blocked on nothing — the stall the field met on 2026-10-01. Its
    // Worker reported blocked: it is not prompted, and with no mission's Main to tell, the owner's alert comes at once.
    createDecisionStore(home).transition(question.id, (decision) => answerDecision(decision, { optionKey: "c", via: "inbox", at: at(58) }), WORKSPACE_ID);
    expect(await stalls.pass()).toEqual({ ...QUIET, stalled: [alertOf()], raised: [alertOf()] });
    expect(alerts().get(alertOf())?.detail).toBe(
      `idle-unfinished; Worker not told: its Worker ${WORKER} reported blocked at ${at(4)}; Main not told: the request belongs to no mission`,
    );
    expect(fake.sends).toEqual([]);
  });

  it("keeps the alert while an agent only runs: a blocked request woken again and again no longer flips; a report clears it (delivery line design §8.4)", async () => {
    // Blocked on nothing the Inbox holds: it stalls.
    await seed([...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))]);
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect((await stalls.pass()).raised).toEqual([alertOf()]);

    // Woken every other minute for 20 minutes: each wake-up runs a turn that reports nothing.
    for (let minute = 21; minute <= 40; minute += 1) {
      const running = minute % 2 === 1;
      fake.byId(WORKER)!.status = running ? "running" : "idle";
      if (!running) {
        await seed([turn({ agentId: WORKER, role: "worker", turnId: `w-wake-${minute}`, requestId: REQUEST_ID, parentAgentId: MANAGER, startedAt: at(minute - 1), endedAt: at(minute - 1, 50), at: at(minute - 1, 50) })]);
      }
      clock = when(minute);
      expect(await stalls.pass(), `minute ${minute}`).toMatchObject({ raised: [], cleared: [] });
    }
    expect(alerts().list()).toMatchObject([{ key: alertOf(), since: when(20).toISOString(), clearedAt: null }]);

    // A report is progress: the alert clears, and a new stall starts its steps afresh once it holds again.
    await seed([relayed("received", at(40, 30), { turnId: "m-progress" })]);
    clock = when(41);
    expect(await stalls.pass()).toMatchObject({ raised: [], cleared: [alertOf()] });
    clock = when(46);
    expect(await stalls.pass()).toEqual({ ...QUIET, stalled: [alertOf()], prompted: [WORKER] });
    fake.byId(WORKER)!.status = "idle";
    clock = new Date(when(46).getTime() + STALL_MAIN_AFTER_MS);
    expect(await stalls.pass()).toMatchObject({ raised: [alertOf()] });
    expect(alerts().list({ open: true })).toMatchObject([{ since: clock.toISOString(), clearedAt: null }]);
  });

  it("clears the alert when the request moves again, never by age: past the 24-hour window it stays until its trace is gone", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect((await untilAlert(stalls, fake)).raised).toEqual([alertOf()]);
    await seed([relayed("finished", at(35, 30))]);
    clock = when(36);
    expect(await stalls.pass()).toMatchObject({ raised: [], cleared: [alertOf()] });

    // A fresh stall, then the window moves past it: the alert stays, and no step repeats.
    await seed([relayed("received", at(36, 10))]);
    clock = when(45);
    fake.byId(WORKER)!.status = "idle";
    expect((await untilAlert(stalls, fake)).raised).toEqual([alertOf()]);
    clock = new Date(when(36).getTime() + 24 * 3_600_000 + 60_000);
    expect(await stalls.pass()).toEqual(QUIET);
    clock = new Date(when(36).getTime() + 72 * 3_600_000);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(alerts().list({ open: true }).map((alert) => alert.key)).toEqual([alertOf()]);

    // Its trace deleted: no longer stalled.
    rmSync(join(home, "traces"), { recursive: true, force: true });
    clearTraceStoreCache();
    expect(await stalls.pass()).toMatchObject({ cleared: [alertOf()] });
    expect(createStallStore(home).get(WORKSPACE_ID, REQUEST_ID)?.stall).toBeNull();
  });

  // Delivery line design §5.3: the pass judges by the request's cap, of review.callsPerBatch — the constant 3 since
  // ADR-053 decision 8, whatever value an older settings file still stores.
  it("judges review-over-budget by the request's review cap, of the constant review.callsPerBatch 3: a file that still stores 4 is ignored (ADR-053 decision 8)", async () => {
    const reviewCall = (minute: number) =>
      turn({
        agentId: REVIEWER,
        role: "reviewer",
        at: at(minute, 30),
        turnId: `r-${minute}`,
        requestId: REQUEST_ID,
        parentAgentId: WORKER,
        startedAt: at(minute),
        endedAt: at(minute, 30),
        sent: [msg(REVIEWER, at(minute), `Review batch b1 of ${REQUEST_ID}, stage implementation, round ${minute}.`, "agent")],
        received: [msg(REVIEWER, at(minute, 30), `BM-REVIEW\nrequestId: ${REQUEST_ID}\nbatchId: b1\nverdict: changes-required`)],
      });
    // An older build's settings file still stores review.callsPerBatch 4: the cap stays 3.
    mkdirSync(join(home, "coordination"), { recursive: true });
    writeFileSync(createCoordinationStore(home).path, JSON.stringify({ version: 1, review: { callsPerBatch: 4 } }));
    // A Medium request with three review calls of one batch, its agents idle, a minute after the last: within the cap of 3.
    await seed([...handedOver(), relayed("received", at(1, 10)), reviewCall(4), reviewCall(5), reviewCall(6)]);
    const reviewer: FakeAgent = {
      id: REVIEWER,
      provider: "bm-reviewer",
      status: "idle",
      workspaceId: WORKSPACE_ID,
      labels: { "bm.role": "reviewer", "paseo.parent-agent-id": WORKER, "bm.requestId": REQUEST_ID },
      createdAt: at(4),
    };
    const fake = daemonWith([...fakeAgentsFor(), reviewer]);
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    clock = when(7, 30);
    expect(await stalls.pass()).toEqual(QUIET);
    // A fourth call, a minute before the pass: over the cap of 3 (it would be within the stored 4).
    await seed([reviewCall(8)]);
    clock = when(9, 30);
    expect(await stalls.pass()).toMatchObject({ stalled: [alertOf()], prompted: [WORKER] });
    fake.byId(WORKER)!.status = "idle";
    clock = new Date(clock.getTime() + STALL_MAIN_AFTER_MS);
    expect((await stalls.pass()).raised).toEqual([alertOf()]);
    expect(alerts().list({ open: true })).toMatchObject([{ detail: expect.stringMatching(/^idle-unfinished, review-over-budget; /) }]);
  });

  it("a request over its review cap whose owner's review-cap card is open waits on the owner: no stall, no notice", async () => {
    const reviewCall = (minute: number) =>
      turn({
        agentId: REVIEWER,
        role: "reviewer",
        at: at(minute, 30),
        turnId: `r-${minute}`,
        requestId: REQUEST_ID,
        parentAgentId: WORKER,
        startedAt: at(minute),
        endedAt: at(minute, 30),
        sent: [msg(REVIEWER, at(minute), `Review batch b1 of ${REQUEST_ID}, stage implementation, round ${minute}.`, "agent")],
        received: [msg(REVIEWER, at(minute, 30), `BM-REVIEW\nrequestId: ${REQUEST_ID}\nbatchId: b1\nverdict: changes-required`)],
      });
    // Four review calls: over the cap of 3 (review.callsPerBatch, the constant 3: ADR-053 decision 8).
    await seed([...handedOver(), relayed("received", at(1, 10)), reviewCall(4), reviewCall(5), reviewCall(6), reviewCall(7)]);
    // The owner's card for more review calls, open.
    createDecisionStore(home).open(makeDecision({ workspaceId: WORKSPACE_ID, requestId: REQUEST_ID, askedAt: at(7, 40), subject: "review-cap", ownerOnly: true }));
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    for (const minute of [8, 30, 90]) {
      clock = minutesAfter(minute);
      expect(await stalls.pass(), `minute ${minute}`).toEqual(QUIET);
    }
    expect(fake.sends).toEqual([]);
  });

  it("does nothing before a Paseo handle arrives", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const stalls = watcher();
    expect(await stalls.pass()).toMatchObject({ status: "no-paseo" });
    stalls.usePaseo({ not: "a handle" });
    expect(await stalls.pass()).toMatchObject({ status: "no-paseo" });
    expect(alerts().list()).toEqual([]);
  });
});

// ── The three steps (ADR-053 decision 2) ─────────────────────────────────────

describe("stuck work in three steps: the Worker, its Main, then the owner (ADR-053 decision 2)", () => {
  const MISSION = "mis-0123456789";
  const ON_FILE = "req-20260926T090000Z";

  /** The request of the seeded trace on an open mission's roster, its Main the Manager. */
  function onMission(): void {
    const made = createMissionStore(home, { newId: () => MISSION, env: {} }).create({ code: "INV", name: "Invoices", goal: "Fix dates", repos: [WORKSPACE_ID], createdBy: "owner", mainId: MANAGER });
    if (!made.ok) throw new Error(made.reasons.join("; "));
    createMissionRoster(home).add(MISSION, { requestId: REQUEST_ID, workspaceId: WORKSPACE_ID, topic: "dates", workerId: WORKER });
    clearRequestIndexCache();
  }

  /** `REQUEST_ID` in the registry, its Manager the Main, with `extra`. */
  function registered(extra: Partial<RegisteredRequest> = {}): void {
    mkdirSync(join(home, REQUESTS_DIR_NAME), { recursive: true, mode: 0o700 });
    const request = { requestId: REQUEST_ID, workspaceId: WORKSPACE_ID, createdAt: at(0), source: "tool", managerId: MANAGER, workerIds: [WORKER], tier: null, finishedAt: null, reviews: { batches: [], grants: [] }, ...extra };
    writeFileSync(join(home, REQUESTS_DIR_NAME, `${WORKSPACE_ID}.json`), JSON.stringify({ schemaVersion: 1, requests: [request] }), { mode: 0o600 });
    clearRequestRegistryCache();
  }

  it("a mission's request: the prompt at the stall, its Main 15 minutes later, the owner's alert 30 minutes after that — each once", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    onMission();
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);

    expect(await stalls.pass()).toEqual({ ...QUIET, stalled: [alertOf()], prompted: [WORKER] });
    fake.byId(WORKER)!.status = "idle";
    clock = new Date(when(20).getTime() + STALL_MAIN_AFTER_MS - 1000);
    expect(await stalls.pass()).toEqual(QUIET);

    clock = new Date(when(20).getTime() + STALL_MAIN_AFTER_MS);
    expect(await stalls.pass()).toEqual({ ...QUIET, mainsTold: [MANAGER] });
    const notice = sentTo(fake, MANAGER);
    expect(notice).toHaveLength(1);
    expect(notice[0]!.text.split("\n")[0]).toBe("BM-SIGNAL stalled");
    expect(notice[0]!.text).toContain(
      `request ${REQUEST_ID} (repo ${WORKSPACE_ID}) has not moved for 32 minutes. Its Worker ${WORKER} was prompted to report at ${when(20).toISOString()} and has not moved since.`,
    );
    expect(notice[0]!.text).toContain("It named nothing it waits on.");
    expect(notice[0]!.text).toContain("tell the Worker what it needs with bm_tell_worker");
    // Only what a Main can do: stopping a request is the owner's.
    expect(notice[0]!.text).toContain("ask the owner with bm_owner_question what only they can decide, stopping the request included.");
    expect(notice[0]!.text).not.toContain("or stop the request");
    expect(notice[0]!.text).toContain("The owner gets an Inbox alert in 30 minutes if it still has not moved.");
    expect(isPluginNotice(notice[0]!.text)).toBe(true);
    expect(alerts().list()).toEqual([]);

    fake.byId(MANAGER)!.status = "idle";
    clock = new Date(when(35).getTime() + STALL_OWNER_AFTER_MS - 1000);
    expect(await stalls.pass()).toEqual(QUIET);
    clock = new Date(when(35).getTime() + STALL_OWNER_AFTER_MS);
    expect(await stalls.pass()).toEqual({ ...QUIET, raised: [alertOf()] });
    expect(alerts().get(alertOf())).toMatchObject({
      since: minutesAfter(65).toISOString(),
      clearedAt: null,
      detail: `idle-unfinished; Worker told at ${when(20).toISOString()}; Main told at ${when(35).toISOString()}`,
    });

    clock = minutesAfter(120);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(fake.sends.map((sent) => sent.id)).toEqual([WORKER, MANAGER]);
  });

  it("a Worker that reported blocked is not prompted: its Main is told at once, with what the request waits on", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))]);
    onMission();
    // Waits on a question the decision store does not hold and on a request nobody took: neither holds the wait.
    registered({ waiting: { since: at(4), reportRecordId: "out-000000000001", wakeOn: "all", items: [{ kind: "question", id: "q:gone", settled: false }, { kind: "request", id: ON_FILE, settled: false }] } });
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);

    expect(await stalls.pass()).toEqual({ ...QUIET, stalled: [alertOf()], mainsTold: [MANAGER] });
    expect(sentTo(fake, WORKER)).toEqual([]);
    const text = sentTo(fake, MANAGER)[0]!.text;
    expect(text).toContain(`Its Worker ${WORKER} was not prompted: its Worker ${WORKER} reported blocked at ${at(4)}.`);
    expect(text).toContain(`It waits on: question q:gone (not known); request ${ON_FILE} (not known).`);

    fake.byId(MANAGER)!.status = "idle";
    clock = new Date(when(20).getTime() + STALL_OWNER_AFTER_MS);
    expect(await stalls.pass()).toEqual({ ...QUIET, raised: [alertOf()] });
  });

  it("a Worker waiting by structure, or on the owner's open question, is not stalled: nobody is prompted or told", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))]);
    onMission();
    const question = makeDecision({ workspaceId: WORKSPACE_ID, requestId: REQUEST_ID, askedAt: at(4) });
    createDecisionStore(home).open(question);
    registered({ waiting: { since: at(4), reportRecordId: "out-000000000001", wakeOn: "all", items: [{ kind: "question", id: question.id, settled: false }] } });
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    for (const minute of [20, 40, 90, 180]) {
      clock = minutesAfter(minute);
      expect(await stalls.pass(), `minute ${minute}`).toEqual(QUIET);
    }
    expect(fake.sends).toEqual([]);
    expect(alerts().list()).toEqual([]);
    expect(createStallStore(home).list()).toEqual([]);
  });

  it("no loop: the prompted Worker's own idle turns bring no second prompt, and a new stall after a report that ends no turn goes to its Main", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    onMission();
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect((await stalls.pass()).prompted).toEqual([WORKER]);

    // The prompt's turn ends with no report, and the Worker sits idle again: the same stall, no second prompt.
    await seed([turn({ agentId: WORKER, role: "worker", turnId: "w-prompted", requestId: REQUEST_ID, parentAgentId: MANAGER, startedAt: at(20), endedAt: at(21), at: at(21) })]);
    fake.byId(WORKER)!.status = "idle";
    clock = when(27);
    expect(await stalls.pass()).toEqual(QUIET);

    // It reports received (progress: the stall ends), then stops again. A new stall: the Worker was prompted and
    // sent nothing that ends a turn since, so it is not prompted again; its Main is told at once.
    await seed([relayed("received", at(28), { turnId: "m-received-2" })]);
    clock = when(29);
    expect(await stalls.pass()).toEqual(QUIET);
    clock = when(34);
    expect(await stalls.pass()).toEqual({ ...QUIET, stalled: [alertOf()], mainsTold: [MANAGER] });
    expect(sentTo(fake, WORKER)).toHaveLength(1);
    expect(sentTo(fake, MANAGER)[0]!.text).toContain(`was not prompted: its Worker ${WORKER} was prompted at ${when(20).toISOString()} and has not reported since.`);
  });

  it("a Worker that resumed on another input since its prompt is prompted again at a later stall; the prompt's own turn is no resumption", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    onMission();
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect((await stalls.pass()).prompted).toEqual([WORKER]);
    const prompt = sentTo(fake, WORKER)[0]!.text;

    // The prompt's own turn, with the prompt as its inbound message, ends with no report.
    await seed([turn({ agentId: WORKER, role: "worker", turnId: "w-prompted", requestId: REQUEST_ID, parentAgentId: MANAGER, startedAt: at(20), endedAt: at(21), at: at(21), sent: [msg(WORKER, at(20), prompt, "agent")] })]);
    fake.byId(WORKER)!.status = "idle";
    clock = when(27);
    expect(await stalls.pass()).toEqual(QUIET);

    // Its Main tells it what it needs: the Worker resumes on that input, reports received, then stops again.
    const told = `BM-DELIVERY message out-000000000009\nFrom your Main: do the CSV header first.`;
    await seed([
      turn({ agentId: WORKER, role: "worker", turnId: "w-resumed", requestId: REQUEST_ID, parentAgentId: MANAGER, startedAt: at(27, 30), endedAt: at(28), at: at(28), sent: [msg(WORKER, at(27, 30), told, "agent")] }),
      relayed("received", at(28), { turnId: "m-received-2" }),
    ]);
    clock = when(29);
    expect(await stalls.pass()).toEqual(QUIET);
    // A new stall: step 1 again, not passed over.
    clock = when(34);
    expect(await stalls.pass()).toEqual({ ...QUIET, stalled: [alertOf()], prompted: [WORKER] });
    expect(sentTo(fake, WORKER)).toHaveLength(2);
    expect(sentTo(fake, MANAGER)).toEqual([]);
  });

  it("resumedSinceOf: a later turn on another input is a resumption; the prompt's turn, a BM-UPDATES carrying it, an earlier turn and a turn with no inbound message are not", () => {
    const since = at(20);
    const prompt = stallPromptNoticeOf({ requestKey: REQUEST_ID, idleSince: at(5), now: when(20) });
    const workerTurn = (startedAt: string, sent: string[]) =>
      turn({ agentId: WORKER, role: "worker", turnId: `w-${startedAt}`, requestId: REQUEST_ID, startedAt, endedAt: startedAt, at: startedAt, sent: sent.map((text) => msg(WORKER, startedAt, text, "agent")) });
    const resumed = (records: TraceRecord[]) => resumedSinceOf({ records }, WORKER, since);
    expect(resumed([workerTurn(at(21), [prompt])])).toBe(false);
    expect(resumed([workerTurn(at(21), [updatesNoticeOf(["BM-DELIVERY message out-1\nx", prompt])])])).toBe(false);
    expect(resumed([workerTurn(at(21), [])])).toBe(false);
    expect(resumed([workerTurn(at(19), ["BM-DELIVERY message out-1\nx"])])).toBe(false);
    expect(resumed([workerTurn(at(21), ["BM-DELIVERY message out-1\nx"])])).toBe(true);
  });

  it("a Worker stopped on purpose (its last turn canceled) is not prompted, nor is its Main told; the owner's alert comes 45 minutes on if the request stays stalled", async () => {
    await seed([
      ...handedOver(),
      relayed("received", at(1, 10)),
      // The owner, or its Main with cancel_agent, stopped the Worker's next turn.
      turn({ agentId: WORKER, role: "worker", at: at(5), turnId: "w-stopped", requestId: REQUEST_ID, parentAgentId: MANAGER, startedAt: at(4), endedAt: at(5), outcome: "canceled" }),
    ]);
    onMission();
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect(await stalls.pass()).toEqual({ ...QUIET, stalled: [alertOf()] });
    for (const minute of [35, 50, 64]) {
      clock = minutesAfter(minute);
      expect(await stalls.pass(), `minute ${minute}`).toEqual(QUIET);
    }
    clock = minutesAfter(65);
    expect(await stalls.pass()).toEqual({ ...QUIET, raised: [alertOf()] });
    expect(alerts().get(alertOf())?.detail).toBe(
      `idle-unfinished; Worker not told: its Worker ${WORKER} was stopped: its last turn was canceled; Main not told: its Worker was stopped on purpose, by the owner or its Main`,
    );
    expect(fake.sends).toEqual([]);
  });

  it("a request its Main stopped on the mission's roster is no stall: nobody is prompted, told or alerted", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    onMission();
    createMissionRoster(home).setState(MISSION, REQUEST_ID, "stopped");
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    for (const minute of [20, 40, 90]) {
      clock = minutesAfter(minute);
      expect(await stalls.pass(), `minute ${minute}`).toEqual(QUIET);
    }
    expect(fake.sends).toEqual([]);
  });

  it("a question its mission's Main decides and leaves unanswered: no prompt, the Main told once 15 minutes after it was asked, then the owner's alert; answered, it ends", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))]);
    onMission();
    // A preference question with options free of effects: the mission's switch (technical) gives it to the Main.
    const question = makeDecision({
      workspaceId: WORKSPACE_ID,
      requestId: REQUEST_ID,
      askedAt: at(10),
      class: "preference",
      subject: "date-format",
      question: "Which date format?",
      options: [
        { key: "a", label: "dd/mm/yyyy", recommended: true, effects: ["none"] },
        { key: "b", label: "yyyy-mm-dd", recommended: false, effects: ["none"] },
      ],
    });
    createDecisionStore(home).open(question);
    registered({ waiting: { since: at(4), reportRecordId: "out-000000000001", wakeOn: "all", items: [{ kind: "question", id: question.id, settled: false }] } });
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);

    clock = when(20);
    expect(await stalls.pass()).toEqual({ ...QUIET, stalled: [alertOf()] });
    clock = when(24, 59);
    expect(await stalls.pass()).toEqual(QUIET);
    clock = when(25);
    expect(await stalls.pass()).toEqual({ ...QUIET, mainsTold: [MANAGER] });
    const text = sentTo(fake, MANAGER)[0]!.text;
    expect(text.split("\n")[0]).toBe("BM-SIGNAL stalled");
    expect(text).toContain(`request ${REQUEST_ID} (repo ${WORKSPACE_ID}) waits on your answer to ${question.id}, open for 15 minutes.`);
    expect(text).toContain("Answer it with bm_answer_worker, or, if only the owner can decide");
    expect(text).not.toContain("bm_answer_fallback");
    expect(sentTo(fake, WORKER)).toEqual([]);

    fake.byId(MANAGER)!.status = "idle";
    clock = when(55);
    expect(await stalls.pass()).toEqual({ ...QUIET, raised: [alertOf()] });
    expect(alerts().get(alertOf())?.detail).toBe(`waits on its Main's answer to ${question.id}; Worker not told: it waits on its Main's answer to ${question.id}; Main told at ${when(25).toISOString()}`);
    clock = minutesAfter(70);
    expect(await stalls.pass()).toEqual(QUIET);

    // Answered (here by the owner, who may answer any card): the question settles, and the stall and its alert end.
    createDecisionStore(home).transition(question.id, (decision) => answerDecision(decision, { optionKey: "a", via: "inbox", at: minutesAfter(71).toISOString() }), WORKSPACE_ID);
    expect(createDecisionStore(home).get(question.id)?.status).toBe("answered");
    clock = minutesAfter(71);
    expect(await stalls.pass()).toMatchObject({ cleared: [alertOf()], mainsTold: [], prompted: [] });
    expect(createStallStore(home).get(WORKSPACE_ID, REQUEST_ID)?.stall).toBeNull();
    expect(fake.sends.map((sent) => sent.id)).toEqual([MANAGER]);
  });

  it("the Main's notice names bm_answer_fallback for a fallback incident it decides, bm_answer_worker for a Worker's question", () => {
    const notice = (ids: string[]) =>
      stallMainQuestionNoticeOf({ requestKey: REQUEST_ID, workspaceId: WORKSPACE_ID, questions: ids.map((id) => ({ id, askedAt: at(10) })), now: when(25) });
    const fallback = notice(["f:fb-000000000001"]);
    expect(fallback).toContain("waits on your answer to f:fb-000000000001, open for 15 minutes.");
    expect(fallback).toContain("Resolve it with bm_answer_fallback, or, if only the owner can decide");
    expect(fallback).not.toContain("bm_answer_worker");
    expect(notice([`q:${REQUEST_ID}:Q1`])).toContain("Answer it with bm_answer_worker");
    expect(notice(["f:fb-000000000001", `q:${REQUEST_ID}:Q1`])).toContain(
      `Resolve f:fb-000000000001 with bm_answer_fallback and answer q:${REQUEST_ID}:Q1 with bm_answer_worker, or,`,
    );
  });

  it("closed records past the window are evicted, and never keep a workspace looked at", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect((await stalls.pass()).prompted).toEqual([WORKER]);
    // A report: the stall ends, its record stays closed for the prompt's guard.
    await seed([relayed("finished", at(20, 30), { turnId: "m-finished" })]);
    clock = when(21);
    await stalls.pass();
    expect(createStallStore(home).get(WORKSPACE_ID, REQUEST_ID)).toMatchObject({ stall: null, lastPrompt: { workerId: WORKER } });
    // A day on: the record is dropped, and the workspace, quiet for a day, is not read.
    clock = new Date(when(21).getTime() + 24 * 3_600_000 + 60_000);
    const list = fake.paseo.agents.list.mock.calls.length;
    expect(await stalls.pass()).toEqual(QUIET);
    expect(fake.paseo.agents.list.mock.calls.length).toBe(list + 1);
    expect(createStallStore(home).list()).toEqual([]);
  });

  it("a plugin restart repeats no step: the steps and their times are read back from the data folder", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    onMission();
    const fake = daemonWith(fakeAgentsFor());
    const before = watcher();
    before.usePaseo(fake.paseo);
    expect((await before.pass()).prompted).toEqual([WORKER]);
    before.stop();
    fake.byId(WORKER)!.status = "idle";

    // The plugin restarts: a new watcher on the same data folder.
    const after = watcher();
    after.usePaseo(fake.paseo);
    clock = when(21);
    expect(await after.pass()).toEqual(QUIET);
    clock = when(35);
    expect(await after.pass()).toEqual({ ...QUIET, mainsTold: [MANAGER] });
    after.stop();
    fake.byId(MANAGER)!.status = "idle";

    const again = watcher();
    again.usePaseo(fake.paseo);
    clock = minutesAfter(64);
    expect(await again.pass()).toEqual(QUIET);
    clock = minutesAfter(65);
    expect(await again.pass()).toEqual({ ...QUIET, raised: [alertOf()] });
    expect(fake.sends.map((sent) => sent.id)).toEqual([WORKER, MANAGER]);
    expect(createStallStore(home).get(WORKSPACE_ID, REQUEST_ID)).toMatchObject({
      stall: {
        since: when(20).toISOString(),
        workerId: WORKER,
        prompt: { at: when(20).toISOString(), outcome: "sent", to: WORKER },
        main: { at: when(35).toISOString(), outcome: "sent", to: MANAGER },
        alertedAt: minutesAfter(65).toISOString(),
      },
      lastPrompt: { workerId: WORKER, at: when(20).toISOString() },
    });
  });

  it("a step that cannot be written is never sent, so nothing can repeat", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    // The Inbox folder is a file: nothing below it can be written.
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "inbox"), "");
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect(await stalls.pass()).toEqual(QUIET);
    clock = when(21);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(fake.sends).toEqual([]);
  });

  it("an open alert an older build raised is step 3 done: nobody is prompted or told for it", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    onMission();
    alerts().raise({ workspaceId: WORKSPACE_ID, kind: "request-stalled", subject: REQUEST_ID, detail: "idle-unfinished" });
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect(await stalls.pass()).toEqual(QUIET);
    clock = minutesAfter(90);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(fake.sends).toEqual([]);
    expect(alerts().isOpen(alertOf())).toBe(true);
  });

  it("a stopped request is no stall: its Worker is not prompted, and an open alert clears", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10)), relayed("stopped", at(4))]);
    alerts().raise({ workspaceId: WORKSPACE_ID, kind: "request-stalled", subject: REQUEST_ID, detail: "idle-unfinished" });
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect(await stalls.pass()).toEqual({ ...QUIET, cleared: [alertOf()] });
    clock = minutesAfter(90);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(fake.sends).toEqual([]);
  });
});

describe("a Worker waiting on a Paseo permission: the owner's alert at once (ADR-053 decision 2)", () => {
  const permissionAlertOf = (workerId = WORKER) => alertKeyOf("permission-waiting", WORKSPACE_ID, workerId);
  const workerHook = { id: WORKER, provider: "bm-worker", workspaceId: WORKSPACE_ID };

  it("the pass raises it at first sight, with no step for its request, and clears it once the permission is answered", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith(fakeAgentsFor());
    fake.byId(WORKER)!["pendingPermissions"] = [{ id: "perm-1", name: "Bash", title: "Run a command", detail: { type: "shell", command: "curl https://example.com" } }];
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);

    expect(await stalls.pass()).toEqual({ ...QUIET, raised: [permissionAlertOf()] });
    expect(alerts().get(permissionAlertOf())).toMatchObject({
      kind: "permission-waiting",
      subject: WORKER,
      since: when(20).toISOString(),
      clearedAt: null,
      detail: "Waiting for the owner to allow: Run a command — curl https://example.com",
    });
    clock = when(40);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(fake.sends).toEqual([]);

    // Answered: the alert clears, and the idle request stalls as any other.
    fake.byId(WORKER)!["pendingPermissions"] = [];
    clock = when(41);
    expect(await stalls.pass()).toEqual({ ...QUIET, cleared: [permissionAlertOf()], stalled: [alertOf()], prompted: [WORKER] });
  });

  it("the hooks raise it at once and clear it when the permission is answered; another pending one keeps it", () => {
    const stalls = watcher();
    expect(stalls.permissionRequested({ agent: workerHook, request: { id: "perm-1", name: "Bash", detail: { command: "npm publish --token sk-hook-secret" } } })).toBe(permissionAlertOf());
    expect(alerts().get(permissionAlertOf())).toMatchObject({ since: when(20).toISOString(), detail: "Waiting for the owner to allow: Bash — npm publish --token [redacted]" });
    expect(stalls.permissionRequested({ agent: workerHook, request: { id: "perm-2", name: "Edit" } })).toBeNull();
    // A Manager's or a Reviewer's permission is not this alert's.
    expect(stalls.permissionRequested({ agent: { id: MANAGER, provider: "bm-manager", workspaceId: WORKSPACE_ID }, request: { id: "perm-3" } })).toBeNull();

    expect(stalls.permissionResolved({ agent: { id: WORKER }, requestId: "perm-1" })).toEqual([]);
    expect(alerts().isOpen(permissionAlertOf())).toBe(true);
    expect(stalls.permissionResolved({ agent: { id: WORKER }, requestId: "perm-2" })).toEqual([permissionAlertOf()]);
    expect(alerts().list({ open: true })).toEqual([]);
  });

  it("Claude's question box, which the plugin denies at once, raises no alert: neither at the hook nor in the pass", async () => {
    const stalls = watcher();
    const box = { id: "perm-box", name: "AskUserQuestion", title: "Which date format?" };
    expect(stalls.permissionRequested({ agent: workerHook, request: box })).toBeNull();
    // Its deny resolves it: nothing to clear, and a real request's alert stays.
    expect(stalls.permissionRequested({ agent: workerHook, request: { id: "perm-1", name: "Bash" } })).toBe(permissionAlertOf());
    expect(stalls.permissionResolved({ agent: { id: WORKER }, requestId: "perm-box" })).toEqual([]);
    expect(alerts().isOpen(permissionAlertOf())).toBe(true);
    expect(stalls.permissionResolved({ agent: { id: WORKER }, requestId: "perm-1" })).toEqual([permissionAlertOf()]);

    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith(fakeAgentsFor({ worker: "running" }));
    fake.byId(WORKER)!["pendingPermissions"] = [box];
    stalls.usePaseo(fake.paseo);
    clock = when(21);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(alerts().list({ open: true })).toEqual([]);
    // Beside a real request, only that one is the alert's.
    fake.byId(WORKER)!["pendingPermissions"] = [box, { id: "perm-2", name: "Bash", title: "Run a command" }];
    clock = when(22);
    expect(await stalls.pass()).toEqual({ ...QUIET, raised: [permissionAlertOf()] });
    expect(alerts().get(permissionAlertOf())?.detail).toBe("Waiting for the owner to allow: Run a command");
  });

  it("the Worker's turn end clears it", () => {
    const stalls = watcher();
    stalls.permissionRequested({ agent: workerHook, request: { id: "perm-1", name: "Bash" } });
    expect(stalls.workerTurnEnded({ id: WORKER, provider: "bm-worker" })).toEqual([permissionAlertOf()]);
  });

  // ADR-053 decision 4: there is no action boundary. The minute passes scan no permission for it: nothing is
  // answered, no held decision opens, and an old open `h:` card no longer hides the request from the owner's alert.
  it("the minute passes answer no permission and open no held decision; an old open h: card hides nothing (ADR-053 decision 4)", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const old = heldDecisionOf({ agentId: WORKER, permissionId: "perm-held", workspaceId: WORKSPACE_ID, requestId: REQUEST_ID, question: "The Worker asks to run `git push`.", findings: [], at: at(19) });
    createDecisionStore(home).open(old);
    const fake = daemonWith(fakeAgentsFor({ worker: "running" }));
    fake.byId(WORKER)!["pendingPermissions"] = [
      { id: "perm-held", name: "Bash", kind: "tool", detail: { type: "shell", command: "git push origin main" } },
      { id: "perm-new", name: "Bash", kind: "tool", detail: { type: "shell", command: "npm test" } },
    ];
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    expect(await stalls.pass()).toEqual({ ...QUIET, raised: [permissionAlertOf()] });
    expect(fake.permissions).toEqual([]);
    expect(createDecisionStore(home).list().map((decision) => decision.id)).toEqual([old.id]);
    expect((fake.byId(WORKER)!["pendingPermissions"] as Array<{ id: string }>).map((request) => request.id)).toEqual(["perm-held", "perm-new"]);
  });
});

describe("a retired Orchestrator (ADR-053 decision 1): the stall stays an Inbox alert", () => {
  it("one an older build left on the daemon is never told, woken, replaced or archived; none is ever created", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith([...fakeAgentsFor(), orchestratorAgent()]);
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);

    // The owner's alert (step 3), and nothing for the retired Orchestrator.
    expect((await untilAlert(stalls, fake)).raised).toEqual([alertOf()]);
    expect(sentTo(fake, ORCHESTRATOR)).toEqual([]);
    expect(queue.pending(ORCHESTRATOR)).toEqual([]);
    clock = when(40);
    await stalls.pass();
    expect(sentTo(fake, ORCHESTRATOR)).toEqual([]);
    expect(fake.creates).toEqual([]);
    expect(fake.byId(ORCHESTRATOR)?.archivedAt).toBeUndefined();
  });
});

describe("every request of a Manager is watched, and the shared Manager is left out (regression of 2026-09-28)", () => {
  it("a stalled request of a Manager that has a newer, running request is still raised; both stall on their own", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10)), ...secondRequest()]);
    const fake = daemonWith([...fakeAgentsFor({ manager: "running" }), secondWorker("running")]);
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);

    expect(await stalls.pass()).toMatchObject({ stalled: [alertOf()], prompted: [WORKER], cleared: [] });
    fake.byId(WORKER_2)!.status = "idle";
    fake.byId(MANAGER)!.status = "idle";
    clock = when(21);
    // The first Worker runs the turn its prompt started; the second request stalls on its own.
    expect(await stalls.pass()).toMatchObject({ stalled: [alertOf(REQUEST_2)], prompted: [WORKER_2], cleared: [] });
    expect(createStallStore(home).list().filter((record) => record.stall !== null).map((record) => record.requestKey)).toEqual([REQUEST_ID, REQUEST_2]);
  });
});

describe("the timer: always on (the Watch switch is gone)", () => {
  it("start() sets one unref'd pass a minute; stop() ends it and nothing more runs", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith(fakeAgentsFor());
    vi.useFakeTimers({ now: when(20) });
    const stalls = watcher({ now: undefined });
    stalls.usePaseo(fake.paseo);
    stalls.start();
    stalls.start();
    expect(vi.getTimerCount()).toBe(1);
    expect(stalls.isRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(STALL_PASS_MS - 1);
    expect(fake.paseo.agents.list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.paseo.agents.list).toHaveBeenCalledTimes(1);

    stalls.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(stalls.isRunning()).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * STALL_PASS_MS);
    expect(fake.paseo.agents.list).toHaveBeenCalledTimes(1);
  });

  it("a pass under way when the timer stops writes and sends nothing more", async () => {
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith([...fakeAgentsFor(), orchestratorAgent()]);
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    stalls.start();
    const list = fake.paseo.agents.list.getMockImplementation()!;
    fake.paseo.agents.list.mockImplementationOnce(async (options) => {
      stalls.stop();
      return list(options);
    });
    expect(await stalls.pass()).toMatchObject({ status: "off" });
    expect(fake.sends).toEqual([]);
    expect(alerts().list()).toEqual([]);
  });
});

describe("workerTurnEnded", () => {
  it("clears only the Worker's permission-waiting alert, and only a Beads Worker's (ADR-053 decision 2)", () => {
    const store = alerts();
    // Another alert of the Worker: the turn end leaves it.
    store.raise({ workspaceId: WORKSPACE_ID, kind: "turn-replaced", subject: WORKER });
    store.raise({ workspaceId: WORKSPACE_ID, kind: "permission-waiting", subject: WORKER });
    store.raise({ workspaceId: WORKSPACE_ID, kind: "permission-waiting", subject: WORKER_2 });
    const stalls = watcher();
    expect(stalls.workerTurnEnded({ id: WORKER, provider: "bm-manager" })).toEqual([]);
    expect(stalls.workerTurnEnded({ id: WORKER, provider: "bm-worker" })).toEqual([alertKeyOf("permission-waiting", WORKSPACE_ID, WORKER)]);
    expect(alerts().list({ open: true }).map((alert) => alert.key).sort()).toEqual(
      [alertKeyOf("turn-replaced", WORKSPACE_ID, WORKER), alertKeyOf("permission-waiting", WORKSPACE_ID, WORKER_2)].sort(),
    );
  });
});

// ── Waiting on another project (design §7.17.5) ─────────────────────────────

const PEER_WS = "wks_backend";
const PEER_REQUEST = "req-20260926T090000Z";
const PEER_WORKER = "agent-backend-worker";

/** A link `REQUEST_ID` asked of the backend project, as the store keeps it. */
function peerLink(overrides: Partial<PeerLink> = {}): PeerLink {
  return {
    linkId: "peer-000000000001",
    createdAt: at(2),
    kind: "work",
    from: { workspaceId: WORKSPACE_ID, requestId: REQUEST_ID, agentId: WORKER, role: "worker" },
    to: { workspaceId: PEER_WS, managerId: "agent-backend-manager", requestId: PEER_REQUEST, workerId: PEER_WORKER },
    chain: { workspaces: [WORKSPACE_ID], depth: 1 },
    waitingSince: at(4),
    text: "Add the /export endpoint.",
    state: "taken",
    takenAt: at(3),
    answeredAt: null,
    closedAt: null,
    closedBy: null,
    messages: [],
    ...overrides,
  };
}

const answerer = (minute: number): PeerLink["messages"][number] => ({
  recordId: "out-000000000001",
  workspaceId: PEER_WS,
  side: "answerer",
  agentId: PEER_WORKER,
  at: at(minute),
  kind: "peer-message",
  phase: null,
  gist: "On it.",
});

describe("progressSinceOf (pure, delivery line design §8.4)", () => {
  it("a report, a review result or a bead closed after the alert is progress; a turn that only ran is none", () => {
    const since = at(20);
    const ran = turn({ agentId: WORKER, role: "worker", turnId: "w-ran", endedAt: at(25), evidence: [{ ...shell("npm test", at(24)), status: "completed" }] });
    const quiet = { records: [ran], reports: [report({ at: at(10) })], reviews: [] };
    expect(progressSinceOf(quiet, since)).toBe(false);
    expect(progressSinceOf({ ...quiet, reports: [report({ at: at(21) })] }, since)).toBe(true);

    const review = { agentId: REVIEWER, at: at(22), batchId: "b1", verdict: "pass", blockingCount: 0 };
    expect(progressSinceOf({ ...quiet, reviews: [review] }, since)).toBe(true);
    expect(progressSinceOf({ ...quiet, reviews: [{ ...review, verdict: null }] }, since)).toBe(false);
    expect(progressSinceOf({ ...quiet, reviews: [{ ...review, at: at(19) }] }, since)).toBe(false);

    const closing = (status: string, endedAt: string) =>
      turn({ agentId: WORKER, role: "worker", turnId: `w-close-${status}`, endedAt, evidence: [{ ...shell("br close bm-1 --reason 'tests pass'", endedAt), status }] });
    expect(progressSinceOf({ ...quiet, records: [ran, closing("completed", at(26))] }, since)).toBe(true);
    // A failed close, or one before the alert, is none.
    expect(progressSinceOf({ ...quiet, records: [ran, closing("failed", at(26))] }, since)).toBe(false);
    expect(progressSinceOf({ ...quiet, records: [closing("completed", at(19))] }, since)).toBe(false);
  });
});

describe("the peer wait (pure, design §7.17.5)", () => {
  const blocked = () => traceOf([...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))], agentsWith()).trace;

  it("a blocked request waits on the live links it asked whose wait is from that report; waitingSinceOf counts it", () => {
    const trace = blocked();
    expect(waitedLinksOf(trace, WORKSPACE_ID, [peerLink()]).map((link) => link.linkId)).toEqual(["peer-000000000001"]);
    // bm_report notes the wait a moment before its record is stored.
    expect(waitedLinksOf(trace, WORKSPACE_ID, [peerLink({ waitingSince: new Date(when(4).getTime() - PEER_WAIT_SLACK_MS).toISOString() })])).toHaveLength(1);
    // An older wait, no wait, a link no longer live, another request's or another workspace's: no peer wait.
    expect(waitedLinksOf(trace, WORKSPACE_ID, [peerLink({ waitingSince: at(2) })])).toEqual([]);
    expect(waitedLinksOf(trace, WORKSPACE_ID, [peerLink({ waitingSince: null })])).toEqual([]);
    expect(waitedLinksOf(trace, WORKSPACE_ID, [peerLink({ state: "answered" }), peerLink({ state: "closed" })])).toEqual([]);
    expect(waitedLinksOf(trace, WORKSPACE_ID, [peerLink({ from: { ...peerLink().from, requestId: REQUEST_2 } })])).toEqual([]);
    expect(waitedLinksOf(trace, "wks_other", [peerLink()])).toEqual([]);
    // Not blocked: no wait.
    const working = traceOf([...handedOver(), relayed("received", at(1, 10))], agentsWith()).trace;
    expect(waitedLinksOf(working, WORKSPACE_ID, [peerLink()])).toEqual([]);
    expect(waitingSinceOf(trace)).toBe(at(4));
  });

  it("stallReasonsOf: a blocked request waiting on a peer is no idle-unfinished, even with its questions answered", () => {
    const { trace, facts } = traceOf([...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))], agentsWith());
    const flags = flagsOf(ruleInputOf(trace), factsWith());
    expect(stallReasonsOf(trace, facts, flags, when(59), false, true)).toEqual([]);
    expect(stallReasonsOf(trace, facts, flags, when(59), false, false).map((entry) => entry.reason)).toEqual(["idle-unfinished"]);
  });

  it("the ceiling: taken with no live agent of the answering request, or 2 hours without a word from the answering side", () => {
    expect(peerCeilingOf(peerLink(), when(59), () => true)).toBeNull();
    expect(peerCeilingOf(peerLink(), when(59), () => false)).toBe(
      `peer-000000000001: taken by request ${PEER_REQUEST} of project ${PEER_WS}, which has no live agent`,
    );
    const twoHours = new Date(when(4).getTime() + PEER_SILENT_MS);
    expect(peerCeilingOf(peerLink(), new Date(twoHours.getTime() - 1000), () => true)).toBeNull();
    expect(peerCeilingOf(peerLink(), twoHours, () => true)).toBe(`peer-000000000001: no word from project ${PEER_WS} for 2 hours`);
    // An open link waited on is only silent: nobody took it yet.
    expect(peerCeilingOf(peerLink({ state: "open" }), twoHours, () => false)).toMatch(/for 2 hours$/);
    // A word from the answering side restarts the clock; one from the asker does not.
    expect(peerCeilingOf(peerLink({ messages: [answerer(30)] }), twoHours, () => true)).toBeNull();
    expect(peerCeilingOf(peerLink({ messages: [{ ...answerer(30), side: "asker" }] }), twoHours, () => true)).not.toBeNull();
  });

  it("unansweredOf: open for 10 minutes with no word from the answering side; taken, answered on, or younger is fine", () => {
    const open = peerLink({ state: "open", waitingSince: null, to: { ...peerLink().to, requestId: null, workerId: null } });
    const tenMinutes = new Date(when(2).getTime() + PEER_UNANSWERED_MS);
    expect(unansweredOf(open, new Date(tenMinutes.getTime() - 1000))).toBeNull();
    expect(unansweredOf(open, tenMinutes)).toBe(`peer-000000000001: project ${PEER_WS} has not taken it for 10 minutes`);
    expect(unansweredOf({ ...open, state: "taken" }, tenMinutes)).toBeNull();
    expect(unansweredOf({ ...open, messages: [answerer(5)] }, tenMinutes)).toBeNull();
  });
});

describe("the pass: a request waiting on another project (design §7.17.5)", () => {
  const backendWorker = (): FakeAgent => ({
    id: PEER_WORKER,
    provider: "bm-worker",
    status: "idle",
    workspaceId: PEER_WS,
    labels: { "bm.role": "worker", "bm.requestId": PEER_REQUEST },
    createdAt: at(3),
  });
  const links = () => createPeerLinkStore(home, { now: () => clock, newId: () => "peer-000000000001", env: {} });
  const peerAlertOf = (requestId = REQUEST_ID) => alertKeyOf("peer-unanswered", WORKSPACE_ID, requestId);

  /** `REQUEST_ID` asks the backend at `clock`; `taken`: the backend's request took it. */
  function ask(taken: boolean): string {
    const made = links().createLink({
      kind: "work",
      from: { workspaceId: WORKSPACE_ID, requestId: REQUEST_ID, agentId: WORKER, role: "worker" },
      to: { workspaceId: PEER_WS, managerId: "agent-backend-manager" },
      text: "Add the /export endpoint.",
    });
    if (!made.ok) throw new Error(made.reasons.join("\n"));
    if (taken) links().takeLink(made.link.linkId, { workspaceId: PEER_WS, requestId: PEER_REQUEST, workerId: PEER_WORKER });
    return made.link.linkId;
  }

  async function waiting(): Promise<{ fake: ReturnType<typeof daemonWith>; stalls: StallWatcher; linkId: string }> {
    clock = when(2);
    const linkId = ask(true);
    await seed([...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))]);
    links().setWaiting(WORKSPACE_ID, REQUEST_ID, [linkId], at(4));
    const fake = daemonWith([...fakeAgentsFor(), backendWorker()]);
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    return { fake, stalls, linkId };
  }

  it("raises nothing while the answering request has a live agent; stalls and raises peer-unanswered once none is left", async () => {
    const { fake, stalls, linkId } = await waiting();
    clock = when(59);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(alerts().list()).toEqual([]);

    fake.byId(PEER_WORKER)!.archivedAt = at(58);
    expect(await stalls.pass()).toMatchObject({ raised: [alertOf(), peerAlertOf()], cleared: [] });
    expect(alerts().list({ open: true }).find((alert) => alert.kind === "peer-unanswered")).toMatchObject({
      workspaceId: WORKSPACE_ID,
      subject: REQUEST_ID,
      detail: `${linkId}: taken by request ${PEER_REQUEST} of project ${PEER_WS}, which has no live agent`,
    });

    // Closed by the asker: no wait any more, and nothing left unanswered.
    links().closeLink(linkId, "asker");
    expect((await stalls.pass()).cleared).toEqual([peerAlertOf()]);
    expect(alerts().list({ open: true }).map((alert) => alert.kind)).toEqual(["request-stalled"]);
  });

  it("after 2 hours without a word from the answering side the request stalls; a word clears both alerts", async () => {
    const { stalls, linkId } = await waiting();
    clock = new Date(when(4).getTime() + PEER_SILENT_MS);
    expect(await stalls.pass()).toMatchObject({ raised: [alertOf(), peerAlertOf()] });
    expect(alerts().list({ open: true }).find((alert) => alert.kind === "peer-unanswered")?.detail).toBe(`${linkId}: no word from project ${PEER_WS} for 2 hours`);

    links().appendMessage(linkId, { recordId: "out-000000000001", workspaceId: PEER_WS, side: "answerer", agentId: PEER_WORKER, kind: "peer-message", text: "Half done." });
    expect((await stalls.pass()).cleared.sort()).toEqual([alertOf(), peerAlertOf()].sort());
    expect(alerts().list({ open: true })).toEqual([]);
  });

  it("an ask nobody took for 10 minutes raises peer-unanswered, cleared when it is taken", async () => {
    clock = when(20);
    const linkId = ask(false);
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    clock = new Date(when(20).getTime() + PEER_UNANSWERED_MS - 1000);
    expect((await stalls.pass()).raised).toEqual([]);
    clock = new Date(when(20).getTime() + PEER_UNANSWERED_MS);
    expect((await stalls.pass()).raised).toEqual([peerAlertOf()]);
    expect(alerts().list({ open: true })).toMatchObject([{ kind: "peer-unanswered", detail: `${linkId}: project ${PEER_WS} has not taken it for 10 minutes` }]);
    // Later passes: raised once.
    expect((await stalls.pass()).raised).toEqual([]);

    links().takeLink(linkId, { workspaceId: PEER_WS, requestId: PEER_REQUEST, workerId: PEER_WORKER });
    expect((await stalls.pass()).cleared).toEqual([peerAlertOf()]);
    expect(fake.sends).toEqual([]);
  });

  it.each(["finished", "stopped"] as const)("an asking request whose newest report is %s raises no peer-unanswered, and clears the one it had", async (phase) => {
    clock = when(2);
    const linkId = ask(false);
    await seed([...handedOver(), relayed("received", at(1, 10))]);
    const fake = daemonWith(fakeAgentsFor());
    const stalls = watcher();
    stalls.usePaseo(fake.paseo);
    clock = new Date(when(2).getTime() + PEER_UNANSWERED_MS);
    expect((await stalls.pass()).raised).toContain(peerAlertOf());

    await seed([relayed(phase, at(11, 30))]);
    expect((await stalls.pass()).cleared).toContain(peerAlertOf());
    expect(alerts().list({ open: true }).map((alert) => alert.kind)).not.toContain("peer-unanswered");
    // Later passes raise it no more; the pass never changes the link.
    expect((await stalls.pass()).raised).toEqual([]);
    expect(links().get(linkId)!.state).toBe("open");
  });
});

// ── Waits by structure (delivery line design §6.5) ──────────────────────────

const waitOn = (items: Array<Pick<Waiting["items"][number], "kind" | "id">>, wakeOn: Waiting["wakeOn"] = "all"): Waiting => ({
  since: at(4),
  reportRecordId: "out-000000000001",
  wakeOn,
  items: items.map((item) => ({ ...item, settled: false })),
});

describe("structuralWaitOf (pure, delivery line design §6.5)", () => {
  const facts = (over: Partial<StructuralWaitFacts> = {}): StructuralWaitFacts => ({
    now: at(30),
    pendingMs: 10 * 60_000,
    question: (id) => (id === "q:open" ? "open" : id === "q:answered" ? "closed" : null),
    request: (id) =>
      id === REQUEST_2
        ? { headId: REQUEST_2, state: "active", workers: 1, liveWorker: true }
        : id === "req-20260926T090000Z"
          ? { headId: "req-20260926T095000Z", state: "active", workers: 1, liveWorker: false }
          : null,
    link: (id) => (id === "peer-live" ? { state: "taken", closedBy: null, ceiling: null } : null),
    isRunning: () => false,
    ...over,
  });
  const batch = (callAt: string, results: Array<{ at: string }> | undefined = undefined) => ({
    batchId: "b1",
    reviewerIds: [REVIEWER],
    calls: [{ at: callAt, reviewerId: REVIEWER }],
    ...(results === undefined ? {} : { results }),
  });

  it("holds while every unsettled item is live: an open question, a running Reviewer or a young call, an active request with a live Worker, a link under its ceiling", () => {
    const waiting = waitOn([
      { kind: "question", id: "q:open" },
      { kind: "request", id: REQUEST_2 },
      { kind: "link", id: "peer-live" },
      { kind: "batch", id: "b1" },
    ]);
    // The call is 5 minutes old: within the pending window.
    expect(structuralWaitOf({ waiting, reviews: { batches: [batch(at(25))] } }, facts())).toMatchObject({ holds: true, dead: [] });
    // An hour-old call whose Reviewer runs.
    expect(structuralWaitOf({ waiting, reviews: { batches: [batch(at(0))] } }, facts({ isRunning: (id) => id === REVIEWER })).holds).toBe(true);
    // A settled item is not judged; a wait that is met holds nothing.
    const met = { ...waiting, wakeOn: "any" as const, items: waiting.items.map((item, i) => (i === 0 ? { ...item, settled: true } : item)) };
    expect(structuralWaitOf({ waiting: met, reviews: { batches: [batch(at(25))] } }, facts())).toMatchObject({ holds: false, dead: [] });
  });

  it("each dead item kind carries its fact; an unknown item, or none at all, holds nothing", () => {
    const dead = (item: Pick<Waiting["items"][number], "kind" | "id">, over: Partial<StructuralWaitFacts> = {}, batches = [batch(at(0))]) =>
      structuralWaitOf({ waiting: waitOn([item]), reviews: { batches } }, facts(over));
    expect(dead({ kind: "batch", id: "b1" })).toMatchObject({ holds: false, dead: [{ item: { id: "b1" }, fact: "b1 got no verdict: no Reviewer of it is running" }] });
    // A verdict since the call: settled without a fact (its hook missed it).
    expect(dead({ kind: "batch", id: "b1" }, {}, [batch(at(0), [{ at: at(1) }])]).dead).toEqual([{ item: expect.objectContaining({ id: "b1" }) }]);
    expect(dead({ kind: "request", id: REQUEST_2 }, { request: () => ({ headId: REQUEST_2, state: "stopped", workers: 1, liveWorker: true }) }).dead[0]!.fact).toBe(`${REQUEST_2} stopped`);
    expect(dead({ kind: "request", id: REQUEST_2 }, { request: () => ({ headId: "req-20260926T110000Z", state: "finished", workers: 1, liveWorker: false }) }).dead[0]!.fact).toBe(
      `${REQUEST_2} finished as req-20260926T110000Z`,
    );
    expect(dead({ kind: "request", id: "req-20260926T090000Z" }).dead[0]!.fact).toBe("req-20260926T090000Z has no live Worker left (as req-20260926T095000Z)");
    expect(dead({ kind: "link", id: "peer-a" }, { link: () => ({ state: "taken", closedBy: null, ceiling: "peer-a: no word from project wks_backend for 2 hours" }) }).dead[0]!.fact).toBe(
      "peer-a: no word from project wks_backend for 2 hours",
    );
    expect(dead({ kind: "link", id: "peer-a" }, { link: () => ({ state: "closed", closedBy: "answerer", ceiling: null }) }).dead[0]!.fact).toBe("peer-a closed by the answering side");
    expect(dead({ kind: "question", id: "q:answered" }).dead).toEqual([{ item: expect.objectContaining({ id: "q:answered" }) }]);

    // Unknown: neither live nor dead.
    for (const item of [{ kind: "question", id: "q:gone" }, { kind: "request", id: "req-20260926T000000Z" }, { kind: "link", id: "peer-gone" }, { kind: "batch", id: "b9" }] as const) {
      expect(dead(item)).toMatchObject({ holds: false, dead: [] });
    }
    // A request no Worker took yet is not dead.
    expect(dead({ kind: "request", id: REQUEST_2 }, { request: () => ({ headId: REQUEST_2, state: "active", workers: 0, liveWorker: false }) })).toMatchObject({ holds: false, dead: [] });
    expect(structuralWaitOf({}, facts())).toEqual({ items: [], holds: false, dead: [] });
    expect(structuralWaitOf({ waiting: waitOn([]) }, facts())).toEqual({ items: [], holds: false, dead: [] });
  });

  it("stallReasonsOf: a blocked request whose wait holds by structure is no idle-unfinished, even with no question open", () => {
    const { trace, facts: agents } = traceOf([...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))], agentsWith());
    const flags = flagsOf(ruleInputOf(trace), factsWith());
    expect(stallReasonsOf(trace, agents, flags, when(59), false, false, true)).toEqual([]);
    expect(stallReasonsOf(trace, agents, flags, when(59), false, false, false).map((entry) => entry.reason)).toEqual(["idle-unfinished"]);
  });
});

describe("the pass: a Worker waiting by structure (delivery line design §6.5)", () => {
  const BACKEND_REQUEST = "req-20260926T090000Z";

  function writeRegistry(requests: Array<Partial<RegisteredRequest> & { requestId: string }>): void {
    mkdirSync(join(home, REQUESTS_DIR_NAME), { recursive: true, mode: 0o700 });
    const full = requests.map((request) => ({
      workspaceId: WORKSPACE_ID,
      createdAt: at(0),
      source: "tool",
      managerId: MANAGER,
      workerIds: [],
      tier: null,
      finishedAt: null,
      reviews: { batches: [], grants: [] },
      ...request,
    }));
    writeFileSync(join(home, REQUESTS_DIR_NAME, `${WORKSPACE_ID}.json`), JSON.stringify({ schemaVersion: 1, requests: full }), { mode: 0o600 });
    clearRequestRegistryCache();
  }

  /** `REQUEST_ID`, blocked at 10:04 on `items`, its Worker idle; the second request's Worker on the daemon too. */
  async function waitingOn(items: Array<Pick<Waiting["items"][number], "kind" | "id">>, extra: Partial<RegisteredRequest> = {}) {
    await seed([...handedOver(), relayed("received", at(1, 10)), relayed("blocked", at(4))]);
    writeRegistry([
      { requestId: REQUEST_ID, workerIds: [WORKER], waiting: waitOn(items), ...extra },
      { requestId: REQUEST_2, workerIds: [WORKER_2] },
    ]);
    const fake = daemonWith([...fakeAgentsFor(), secondWorker("idle"), orchestratorAgent()]);
    const wake = vi.fn<(settled: SettledWait[]) => void>();
    const stalls = watcher({ onWaitsSettled: (settled) => wake(settled) });
    stalls.usePaseo(fake.paseo);
    return { fake, stalls, wake };
  }

  it("live items: no idle-unfinished, no re-wake, however long it waits", async () => {
    const { fake, stalls, wake } = await waitingOn([{ kind: "request", id: REQUEST_2 }]);
    clock = when(59);
    expect(await stalls.pass()).toEqual(QUIET);
    clock = new Date(when(59).getTime() + 3_600_000);
    expect(await stalls.pass()).toEqual(QUIET);
    expect(alerts().list()).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
    expect(fake.sends).toEqual([]);
  });

  it("an open alert clears once the request waits by structure on live items", async () => {
    const { stalls } = await waitingOn([{ kind: "request", id: REQUEST_2 }]);
    alerts().raise({ workspaceId: WORKSPACE_ID, kind: "request-stalled", subject: REQUEST_ID, detail: "idle-unfinished" });
    clock = when(59);
    expect((await stalls.pass()).cleared).toEqual([alertOf()]);
  });

  it("an awaited request whose Worker Paseo closed after its idle hour still holds the wait (ADR-042)", async () => {
    const { fake, stalls, wake } = await waitingOn([{ kind: "request", id: REQUEST_2 }]);
    clock = when(59);
    await stalls.pass();
    const worker = fake.byId(WORKER_2)!;
    worker.status = "closed";
    worker["persistence"] = { sessionId: "session-1" };
    expect(await stalls.pass()).toEqual(QUIET);
    expect(wake).not.toHaveBeenCalled();
  });

  it("the awaited request loses its last live Worker: the item settles with its fact and wakes the Worker once", async () => {
    const { fake, stalls, wake } = await waitingOn([{ kind: "request", id: REQUEST_2 }]);
    clock = when(59);
    await stalls.pass();
    fake.byId(WORKER_2)!.archivedAt = at(58);
    const settled = await stalls.pass();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0]![0]).toMatchObject([
      { workspaceId: WORKSPACE_ID, requestId: REQUEST_ID, met: true, waiting: { items: [{ kind: "request", id: REQUEST_2, settled: true, fact: `${REQUEST_2} has no live Worker left` }] } },
    ]);
    // Nothing holds it any more, but the release is waking its Worker: no stall in this pass, nor within the next minute.
    expect(settled).toMatchObject({ stalled: [], prompted: [], mainsTold: [], raised: [] });
    expect(await stalls.pass()).toMatchObject({ stalled: [], raised: [] });
    expect(wake).toHaveBeenCalledTimes(1);
    // Its Worker never went on: a minute later it stalls as any other blocked request (no mission: the owner's alert at once).
    clock = new Date(when(59).getTime() + STALL_PASS_MS);
    expect(await stalls.pass()).toMatchObject({ stalled: [alertOf()], raised: [alertOf()] });
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "an awaited request stopped",
      [{ kind: "request" as const, id: REQUEST_2 }],
      {},
      () => {
        const roster = createMissionRoster(home, { env: {} });
        roster.add("mis-0123456789", { requestId: REQUEST_2, workspaceId: WORKSPACE_ID, topic: "rename", workerId: WORKER_2 });
        roster.setState("mis-0123456789", REQUEST_2, "stopped");
      },
      `${REQUEST_2} stopped`,
    ],
    [
      "a Reviewer gone with no verdict",
      [{ kind: "batch" as const, id: "b1" }],
      { reviews: { batches: [{ batchId: "b1", reviewerIds: [REVIEWER], brief: "", calls: [{ callId: "call-1", kind: "create" as const, reviewerId: REVIEWER, at: at(5) }] }], grants: [] } },
      () => {},
      "b1 got no verdict: no Reviewer of it is running",
    ],
    [
      "a link past its ceiling",
      [{ kind: "link" as const, id: "peer-000000000001" }],
      {},
      () => {
        const links = createPeerLinkStore(home, { now: () => when(2), newId: () => "peer-000000000001", env: {} });
        const made = links.createLink({
          kind: "work",
          from: { workspaceId: WORKSPACE_ID, requestId: REQUEST_ID, agentId: WORKER, role: "worker" },
          to: { workspaceId: PEER_WS, managerId: "agent-backend-manager" },
          text: "Add the /export endpoint.",
        });
        if (!made.ok) throw new Error(made.reasons.join("\n"));
        links.takeLink(made.link.linkId, { workspaceId: PEER_WS, requestId: BACKEND_REQUEST, workerId: PEER_WORKER });
      },
      `peer-000000000001: taken by request ${BACKEND_REQUEST} of project ${PEER_WS}, which has no live agent`,
    ],
  ])("%s settles as a fact and wakes the Worker once", async (_name, items, extra, arrange, fact) => {
    arrange();
    const { stalls, wake } = await waitingOn(items, extra);
    clock = when(59);
    await stalls.pass();
    await stalls.pass();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0]![0]).toMatchObject([{ requestId: REQUEST_ID, met: true, waiting: { items: [{ ...items[0], settled: true, fact }] } }]);
  });

  it("a review call within the pending window keeps the batch live", async () => {
    const reviews = { batches: [{ batchId: "b1", reviewerIds: [REVIEWER], brief: "", calls: [{ callId: "call-1", kind: "create" as const, reviewerId: REVIEWER, at: at(55) }] }], grants: [] };
    const { stalls, wake } = await waitingOn([{ kind: "batch", id: "b1" }], { reviews });
    clock = when(59);
    expect(await stalls.pass()).toMatchObject({ raised: [] });
    expect(wake).not.toHaveBeenCalled();
  });
});
