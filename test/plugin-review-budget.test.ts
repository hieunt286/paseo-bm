import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BUDGET_TOLD_SCHEMA_VERSION, budgetToldPath, createBudgetTold, type BudgetTold } from "../plugin/server/budget-told";
import { looksLikeReport, parseReports, requestIdFromText } from "../plugin/server/bm-report";
import {
  BUDGET_NOTICE_MARKER,
  budgetNotice,
  checkReviewBudget,
  overrunOf,
  type BudgetOverrun,
  type BudgetPaseo,
} from "../plugin/server/review-budget";
import { appendRecord, clearTraceStoreCache } from "../plugin/server/trace-store";
import { buildRecord } from "../plugin/server/collector";
import { reconstructTraces, type ReconstructedTrace } from "../plugin/server/traces";
import { TRACE_STORE_SCHEMA_VERSION, type FallbackIncident, type TraceRecord } from "../plugin/shared/contracts";
import { fakePaseo } from "./helpers/fake-paseo";
import { createCoordinationStore } from "../plugin/server/coordination-store";
import { readCoordinationSettings } from "../plugin/server/coordination-rpc";
import { DEFAULT_COORDINATION_SETTINGS } from "../plugin/shared/coordination";
import { ruleInputOf } from "../plugin/server/request-trace";
import { flagsOf } from "../plugin/shared/review-cap";
import { createRequestRegistry } from "../plugin/server/request-registry";
import { reviewerBriefLineOf } from "../plugin/shared/notices";

/**
 * delta 20260917c §4.7 (REQ-037 errata): the plugin counts review calls and
 * tells the Manager once per request. It reports; it never stops an agent.
 */

const WS = "wks_budget";
const REQ = "req-20260917T010000Z";
/** A second request of the same Manager, over budget and finished yesterday. */
const OLD_REQ = "req-20260916T090000Z";
const MANAGER = "agent-manager";
const WORKER = "agent-worker";

let home: string;
let location: { tracesDir: string };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bm-budget-"));
  location = { tracesDir: join(home, "traces") };
  clearTraceStoreCache();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function trace(overrides: Partial<ReconstructedTrace> = {}): ReconstructedTrace {
  return {
    traceId: `req:${REQ}`,
    requestId: REQ,
    requestedAt: "2026-09-17T01:00:00.000Z",
    requestText: "Add a login screen.",
    managerAgentId: MANAGER,
    workerIds: [WORKER],
    reviewerIds: [],
    records: [],
    reports: [],
    reviews: [],
    reviewCalls: 1,
    guardrailReported: null,
    tier: "Small",
    state: "running",
    linking: "exact",
    agentsMissing: [],
    notices: [],
    segments: [],
    ...overrides,
  };
}

describe("overrunOf", () => {
  it("is null inside the request's review cap and at it (delivery line design §5.3)", () => {
    // Without the registry's batches: one milestone batch, a cap of review.callsPerBatch (3) at every tier.
    expect(overrunOf(trace({ tier: "Small", reviewCalls: 3 }))).toBeNull();
    expect(overrunOf(trace({ tier: "Large", reviewCalls: 3 }))).toBeNull();
    // With them: pooled across the batches, up to Mmax[tier].
    expect(overrunOf(trace({ tier: "Large", reviewCalls: 12 }), undefined, { calls: 0, milestones: 4 })).toBeNull();
    expect(overrunOf(trace({ tier: "Medium", reviewCalls: 6 }), undefined, { calls: 0, milestones: 3 })).toBeNull();
    expect(overrunOf(trace({ tier: "Medium", reviewCalls: 7 }), undefined, { calls: 0, milestones: 3 })).toMatchObject({ calls: 7, budget: 6 });
  });

  it("names the request, the count and the cap once it is passed", () => {
    expect(overrunOf(trace({ tier: "Medium", reviewCalls: 4 }))).toEqual({
      requestId: REQ,
      tier: "Medium",
      calls: 4,
      budget: 3,
      managerAgentId: MANAGER,
    });
  });

  it("never turns an unknown number into a notice", () => {
    expect(overrunOf(trace({ reviewCalls: null }))).toBeNull();
    expect(overrunOf(trace({ tier: null, reviewCalls: 9 }))).toBeNull();
    expect(overrunOf(trace({ requestId: null, reviewCalls: 9 }))).toBeNull();
    expect(overrunOf(trace({ managerAgentId: null, reviewCalls: 9 }))).toBeNull();
  });
});

describe("budgetNotice", () => {
  const text = budgetNotice({ requestId: REQ, tier: "Small", calls: 3, budget: 2, managerAgentId: MANAGER });

  it("carries the request id in the form that attributes the Manager's turn to that request", () => {
    expect(text.startsWith(BUDGET_NOTICE_MARKER)).toBe(true);
    expect(requestIdFromText(text)).toBe(REQ);
  });

  it("is not mistaken for a Worker report", () => {
    expect(looksLikeReport(text)).toBe(false);
  });

  // Design delta 20260924-qa-ledger §6 replaces delta 20260917c §4.7 here: one
  // side asks — since delivery line design §5.4 paseo-bm, at the review cap —
  // so the Manager asking again about the same calls would put one question to
  // the user twice (2026-09-23T05:59Z). The notice informs; it never cancels.
  it("is the text design delta 20260924-qa-ledger §6 decided, with paseo-bm asking at the cap (delivery line design §5.4): inform, do not ask, never cancel on it alone", () => {
    expect(text).toBe(
      `BM-BUDGET requestId: ${REQ}\n` +
        "The Worker has used 3 review calls; the Small review cap is 2. " +
        "For your information only: paseo-bm asks the owner itself, once, at the request's review cap, so do not ask the user about it. " +
        "Tell the user in one line. Do not cancel on this notice alone; if the user asks you to stop the Worker, cancel its run.",
    );
    expect(text).not.toMatch(/ask the user whether/i);
  });
});

// ── End to end over a real trace store ────────────────────────────────────

function turn(overrides: Partial<TraceRecord>): TraceRecord {
  return {
    v: TRACE_STORE_SCHEMA_VERSION,
    kind: "turn",
    at: "2026-09-17T01:00:00.000Z",
    workspaceId: WS,
    agentId: MANAGER,
    role: "manager",
    turnId: "turn-1",
    requestId: null,
    parentAgentId: null,
    agentCreatedAt: null,
    startedAt: null,
    endedAt: "2026-09-17T01:00:00.000Z",
    outcome: "completed",
    sent: [],
    received: [],
    reports: [],
    reviews: [],
    evidence: [],
    usage: null,
    ...overrides,
  };
}

const msg = (agentId: string, at: string, text: string) => ({ agentId, at, text, truncated: false });

/** A Worker report as it reaches the Manager's timeline; the tier comes from here. */
function report(requestId: string, at: string) {
  return {
    agentId: WORKER,
    at,
    requestId,
    phase: "received" as const,
    tier: "Small" as const,
    filesChanged: [],
    beadsCreated: [],
    beadsUpdated: [],
    beadsClosed: [],
    beadsReady: [],
    reviewFindingsOpen: null,
    buildAndTests: null,
    blockers: null,
    guardrail: null,
    unparsedFields: [],
    incompleteFields: [],
    skillsUsed: [],
  };
}

/**
 * A Small request: the Manager's turn carries the Worker's report, so the trace
 * knows its tier. It has already used TWO review calls, so each scenario's next
 * call reaches its cap of 3 (delivery line design §5.3: one milestone batch of
 * review.callsPerBatch 3) and the one after passes it — the same steps these
 * tests took when the Small budget was 1, and then 2.
 */
async function seedRequest(): Promise<void> {
  await appendRecord(
    location,
    turn({
      requestId: REQ,
      sent: [msg(MANAGER, "2026-09-17T01:00:00.000Z", "Fix the date format on the invoice screen.")],
      reports: [report(REQ, "2026-09-17T01:01:00.000Z")],
    }),
  );
  await appendRecord(
    location,
    turn({ agentId: WORKER, role: "worker", requestId: REQ, parentAgentId: MANAGER, at: "2026-09-17T01:02:00.000Z" }),
  );
  await reviewCall("agent-rev-1", 3);
  await reviewCall("agent-rev-1", 4);
}

/** One recorded Reviewer turn per review request it received. */
async function reviewCall(reviewerId: string, minute: number): Promise<void> {
  const at = `2026-09-17T01:${String(minute).padStart(2, "0")}:00.000Z`;
  await appendRecord(
    location,
    turn({
      agentId: reviewerId,
      role: "reviewer",
      turnId: `turn-${minute}`,
      requestId: REQ,
      parentAgentId: WORKER,
      at,
      sent: [msg(reviewerId, at, `Review batch b1 of ${REQ}.`)],
    }),
  );
}

/**
 * The shared fake SDK: the Manager, today's Worker and Reviewers, and
 * yesterday's. `reachable: false` is a host without per-agent access.
 */
function daemonWith(options: { managerStatus?: string; managerArchivedAt?: string; managerSession?: string; reachable?: boolean } = {}) {
  return fakePaseo<BudgetPaseo>({
    agents: [
      {
        id: MANAGER,
        workspaceId: WS,
        status: options.managerStatus ?? "idle",
        provider: "bm-manager",
        labels: { "bm.role": "manager" },
        ...(options.managerArchivedAt === undefined ? {} : { archivedAt: options.managerArchivedAt }),
        ...(options.managerSession === undefined ? {} : { persistence: { sessionId: options.managerSession } }),
      },
      { id: "agent-worker-old", workspaceId: WS, status: "closed", provider: "bm-worker", labels: { "bm.role": "worker", "bm.requestId": OLD_REQ, "paseo.parent-agent-id": MANAGER } },
      { id: WORKER, workspaceId: WS, status: "running", provider: "bm-worker", labels: { "bm.role": "worker", "bm.requestId": REQ, "paseo.parent-agent-id": MANAGER } },
      ...["agent-rev-1", "agent-rev-2"].map((id) => ({ id, workspaceId: WS, status: "idle", provider: "bm-reviewer", labels: { "bm.role": "reviewer", "bm.requestId": REQ, "paseo.parent-agent-id": WORKER } })),
      { id: "agent-rev-old", workspaceId: WS, status: "idle", provider: "bm-reviewer", labels: { "bm.role": "reviewer", "bm.requestId": OLD_REQ, "paseo.parent-agent-id": "agent-worker-old" } },
    ],
    omit: options.reachable === false ? ["agents.ref"] : [],
  });
}

const ended = (id: string, provider: string) =>
  ({ agent: { id, workspaceId: WS, parentAgentId: null, provider, cwd: "/repo", title: null }, turnId: "t", outcome: { kind: "completed" }, timeline: [] }) as never;

// Delivery line design §5.3: the cap is made of the review settings, constants since ADR-053 decision 8.
describe("the review settings, constants since ADR-053 decision 8", () => {
  const store = () => createCoordinationStore(home);
  /** A settings file an older build wrote, still storing review.callsPerBatch 4. */
  const storeOldCallsPerBatch = () => {
    mkdirSync(dirname(store().path), { recursive: true });
    writeFileSync(store().path, JSON.stringify({ version: 1, review: { callsPerBatch: 4 } }));
  };

  it("review.callsPerBatch is the constant 3 in the notice: set() refuses it, and a file that still stores 4 is ignored, so the notice names 3", async () => {
    expect(() => store().set({ key: "review.callsPerBatch", value: 4 })).toThrow("review.callsPerBatch is no longer a setting: it is fixed at 3");
    storeOldCallsPerBatch();
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    const { paseo, sends } = daemonWith();
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told, pending })).toBe("within");
    await reviewCall("agent-rev-1", 7);
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told, pending })).toBe("sent");
    expect(sends.map((send) => send.text)).toEqual([budgetNotice({ requestId: REQ, tier: "Small", calls: 4, budget: 3, managerAgentId: MANAGER })]);
    expect(sends[0]!.text).toContain("the Small review cap is 3.");
  });

  it("review.callsPerBatch is the constant 3 in the review.over-budget rule the stall pass reads: a file that still stores 4 is ignored", () => {
    const review = () => readCoordinationSettings({ home }).review;
    const rule = (calls: number) =>
      flagsOf(ruleInputOf(trace({ tier: "Large", reviewCalls: calls, reviewerIds: ["agent-rev-1"] }), { calls: 0, milestones: 2 }), { review: review() }).find(
        (flag) => flag.rule === "review.over-budget",
      )?.state;
    // A Large request of two milestone batches: a cap of 6, with or without the stored 4.
    for (const stored of [false, true]) {
      if (stored) storeOldCallsPerBatch();
      expect(review(), `stored ${stored}`).toEqual({ maxRereviews: 3, callsPerBatch: 3 });
      expect(rule(6), `stored ${stored}`).toBeUndefined();
      expect(rule(7), `stored ${stored}`).toBe("raised");
      expect(overrunOf(trace({ tier: "Large", reviewCalls: 6 }), review(), { calls: 0, milestones: 2 })).toBeNull();
      expect(overrunOf(trace({ tier: "Large", reviewCalls: 7 }), review(), { calls: 0, milestones: 2 })).toMatchObject({ calls: 7, budget: 6 });
    }
  });

  it("an unreadable store reads the default review settings, with one log line; a missing one, silently", () => {
    const log = vi.fn();
    const review = (deps: Parameters<typeof readCoordinationSettings>[0]) => readCoordinationSettings(deps).review;
    expect(review({ home, log })).toEqual(DEFAULT_COORDINATION_SETTINGS.review);
    expect(log).not.toHaveBeenCalled();
    const elsewhere = mkdtempSync(join(tmpdir(), "bm-budget-elsewhere-"));
    try {
      symlinkSync(elsewhere, join(home, "coordination"));
      expect(review({ home, log })).toEqual({ maxRereviews: 3, callsPerBatch: 3 });
      expect(log).toHaveBeenCalledOnce();
    } finally {
      rmSync(join(home, "coordination"), { force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
    // A file from a newer paseo-bm reads as the defaults too.
    mkdirSync(join(home, "coordination"), { recursive: true });
    writeFileSync(join(home, "coordination", "settings.json"), JSON.stringify({ version: 99, review: { callsPerBatch: 5 } }));
    expect(review({ home, log: () => {} })).toEqual(DEFAULT_COORDINATION_SETTINGS.review);
  });
});

describe("checkReviewBudget", () => {
  it("stays quiet while the request is inside its budget", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    const { paseo, sends } = daemonWith();
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer/gpt"), { location, paseo, told, pending })).toBe("within");
    expect(sends).toEqual([]);
    // "within" is also what an unattributed agent would get; one more call on
    // the same data proves the request really was found and counted.
    await reviewCall("agent-rev-1", 6);
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer/gpt"), { location, paseo, told, pending })).toBe("sent");
  });

  it("tells the Manager once when a Small request passes its cap of three review calls", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    const { paseo, sends } = daemonWith();
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told, pending })).toBe("sent");
    expect(sends).toHaveLength(1);
    expect(sends[0]!.text).toBe(budgetNotice({ requestId: REQ, tier: "Small", calls: 4, budget: 3, managerAgentId: MANAGER }));

    // A later turn of the Worker or of a new Reviewer does not repeat it.
    await reviewCall("agent-rev-2", 9);
    expect(await checkReviewBudget(ended(WORKER, "bm-worker/claude"), { location, paseo, told, pending })).toBe("already-told");
    expect(sends).toHaveLength(1);
  });

  it("never interrupts a Manager that is running, and sends at a later turn end instead", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    const { paseo, sends, byId } = daemonWith({ managerStatus: "running" });
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told, pending })).toBe("deferred");
    expect(sends).toEqual([]);
    byId(MANAGER)!.status = "idle";
    expect(await checkReviewBudget(ended(WORKER, "bm-worker"), { location, paseo, told, pending })).toBe("sent");
    expect(sends).toHaveLength(1);
  });

  it("ignores agents that are not paseo-bm's, and agents with no workspace", async () => {
    const { paseo, sends } = daemonWith();
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    expect(await checkReviewBudget(ended("x", "claude"), { location, paseo, told, pending })).toBe("ignored");
    expect(await checkReviewBudget(ended("y", "bm-workers"), { location, paseo, told, pending })).toBe("ignored");
    expect(await checkReviewBudget(ended("z", "bm-worker-fallback-4"), { location, paseo, told, pending })).toBe("ignored");
    expect(
      await checkReviewBudget(
        { agent: { id: WORKER, workspaceId: null, provider: "bm-worker" } } as never,
        { location, paseo, told, pending },
      ),
    ).toBe("ignored");
    expect(sends).toEqual([]);
  });

  it("ignores the Orchestrator's assessment agent: no trace rebuilt, nothing counted or sent (orchestrator design §3.2)", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    const { paseo, sends } = daemonWith();
    const list = vi.spyOn(paseo.agents, "list");
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    for (const provider of ["bm-orchestrator", "bm-orchestrator/claude-opus-5"]) {
      expect(await checkReviewBudget(ended("agent-orc", provider), { location, paseo, told, pending })).toBe("ignored");
    }
    expect(list).not.toHaveBeenCalled();
    expect(pending.size).toBe(0);
    expect(sends).toEqual([]);
    // The same over-budget request is still announced at the Reviewer's turn end.
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told, pending })).toBe("sent");
  });

  it("sends at the Manager's own turn end when the Worker's last report woke it (review b1, B2)", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    // The Worker's `finished` report woke the Manager, then the Worker's turn ended.
    const { paseo, sends, byId } = daemonWith({ managerStatus: "running" });
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    expect(await checkReviewBudget(ended(WORKER, "bm-worker"), { location, paseo, told, pending })).toBe("deferred");
    // No Worker or Reviewer turn follows; only the Manager finishes answering.
    byId(MANAGER)!.status = "idle";
    expect(await checkReviewBudget(ended(MANAGER, "bm-manager/claude"), { location, paseo, told, pending })).toBe("sent");
    expect(sends).toHaveLength(1);
  });

  it("never announces an old request on its own: a Manager turn end only flushes what was found in this process (review b2)", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    // A second request of the same Manager, also over budget and long finished.
    await appendRecord(
      location,
      turn({
        requestId: OLD_REQ,
        at: "2026-09-16T09:00:00.000Z",
        sent: [msg(MANAGER, "2026-09-16T09:00:00.000Z", "Yesterday's request.")],
        reports: [report(OLD_REQ, "2026-09-16T09:01:00.000Z")],
      }),
    );
    await appendRecord(location, turn({ agentId: "agent-worker-old", role: "worker", requestId: OLD_REQ, parentAgentId: MANAGER, at: "2026-09-16T09:02:00.000Z" }));
    for (const minute of [10, 12]) {
      const at = `2026-09-16T09:${String(minute).padStart(2, "0")}:00.000Z`;
      await appendRecord(location, turn({ agentId: "agent-rev-old", role: "reviewer", turnId: `old-${minute}`, requestId: OLD_REQ, parentAgentId: "agent-worker-old", at, sent: [msg("agent-rev-old", at, `Review batch b1 of ${OLD_REQ}.`)] }));
    }

    const { paseo, sends } = daemonWith();
    // A fresh process: nothing was found here yet, so a Manager turn end is silent.
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    expect(await checkReviewBudget(ended(MANAGER, "bm-manager"), { location, paseo, told, pending })).toBe("within");
    expect(sends).toEqual([]);

    // Only after a Reviewer turn end finds today's overrun can the Manager flush it.
    const busy = daemonWith({ managerStatus: "running" });
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo: busy.paseo, told, pending })).toBe("deferred");
    busy.byId(MANAGER)!.status = "idle";
    expect(await checkReviewBudget(ended(MANAGER, "bm-manager"), { location, paseo: busy.paseo, told, pending })).toBe("sent");
    expect(busy.sends).toHaveLength(1);
    expect(busy.sends[0]!.text).toContain(REQ);
    expect(busy.sends[0]!.text).not.toContain(OLD_REQ);
    // And never twice.
    expect(await checkReviewBudget(ended(MANAGER, "bm-manager"), { location, paseo: busy.paseo, told, pending })).toBe("within");
    expect(busy.sends).toHaveLength(1);
  });

  it("sends once when two turn ends of the same request are handled at the same time (review b2)", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    const { paseo, sends } = daemonWith();
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    const results = await Promise.all([
      checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told, pending }),
      checkReviewBudget(ended("agent-rev-2", "bm-reviewer"), { location, paseo, told, pending }),
    ]);
    expect(results.filter((outcome) => outcome === "sent")).toHaveLength(1);
    expect(sends).toHaveLength(1);
  });

  it("leaves an archived Manager alone (ADR-005): send() would un-archive and start a turn", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    const log = vi.fn();
    const { paseo, sends } = daemonWith({ managerArchivedAt: "2026-09-17T02:00:00.000Z" });
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    // Recognised at the Reviewer's own turn end: nothing is deferred, so no
    // later turn end tries to wake an agent the user archived.
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told, pending, log })).toBe("ignored");
    expect(pending.size).toBe(0);
    expect(await checkReviewBudget(ended(MANAGER, "bm-manager"), { location, paseo, told, pending, log })).toBe("within");
    expect(sends).toEqual([]);
    expect(String(log.mock.calls[0]?.[0])).toContain("archived");
  });

  it("resumes a Manager Paseo closed after its idle hour (ADR-042)", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    const { paseo, sends } = daemonWith({ managerStatus: "closed", managerSession: "session-1" });
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told: createBudgetTold(() => {}), pending: new Map<string, BudgetOverrun>() })).toBe("sent");
    expect(sends).toHaveLength(1);
  });

  it("leaves alone a closed Manager with no session to resume", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    const { paseo, sends } = daemonWith({ managerStatus: "closed" });
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told: createBudgetTold(() => {}), pending: new Map<string, BudgetOverrun>(), log: vi.fn() })).toBe("ignored");
    expect(sends).toEqual([]);
  });

  it("logs and retries later when the notice cannot be sent, without throwing", async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
    const log = vi.fn();
    const failing = daemonWith();
    failing.handle(MANAGER).send.mockRejectedValue(new Error("socket closed"));
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    await expect(checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo: failing.paseo, told, pending, log })).resolves.toBe("deferred");
    expect(String(log.mock.calls[0]?.[0])).toContain("socket closed");
    // The claim was released, so a later turn end may try the same overrun again.

    const unreachable = daemonWith({ reachable: false });
    await expect(checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo: unreachable.paseo, told, pending, log })).resolves.toBe("deferred");
    expect(String(log.mock.calls[1]?.[0])).toContain("cannot reach the Manager");
  });

  it("survives a malformed event", async () => {
    const { paseo } = daemonWith();
    await expect(checkReviewBudget(undefined as never, { location, paseo, told: createBudgetTold(() => {}), pending: new Map() })).resolves.toBe("ignored");
  });
});

// ── A Reviewer that replaced a stopped one (delta 20260921 §4.5.1) ─────────

/** `agent-rev-1` stopped on its plan; the user chose Switch and `agent-rev-2` replaced it. */
const reviewerIncident = (overrides: Partial<FallbackIncident> = {}): FallbackIncident => ({
  id: "fb-00000000000b",
  role: "reviewer",
  workspaceId: WS,
  requestId: REQ,
  agentId: "agent-rev-1",
  agentProvider: "bm-reviewer/gpt-5",
  agentModel: "gpt-5",
  parentId: WORKER,
  managerId: MANAGER,
  class: "L1",
  signal: "failed",
  message: "You've hit your usage limit.",
  perModelWindow: false,
  resetsAt: null,
  candidate: null,
  status: "switched",
  detectedAt: "2026-09-17T01:06:00.000Z",
  decidedAt: "2026-09-17T01:06:30.000Z",
  waitUntil: null,
  replacementId: "agent-rev-2",
  error: null,
  ...overrides,
});

const writeIncidents = (dir: string, incidents: FallbackIncident[]): void =>
  writeFileSync(join(dir, "role-fallback-state.json"), `${JSON.stringify({ version: 1, incidents }, null, 2)}\n`);

/**
 * Fault L5 of the 2026-09-23 diagnosis: the told-state lived in a Set inside
 * `contribute()`'s closure, so a plugin reload or a daemon restart wiped it and
 * the same overrun was announced again. req-20260923T021315Z was told at
 * "5 review calls" twice, 47 minutes and one daemon restart (pid 95805 -> 6971)
 * apart, with the count unchanged.
 */
describe("the review-budget notice survives a reload", () => {
  const overBudget = async () => {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-1", 7);
  };

  it("a store built afresh from the same home does not repeat the notice", async () => {
    await overBudget();
    const { paseo, sends } = daemonWith();
    expect(
      await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told: createBudgetTold(() => {}), pending: new Map() }),
    ).toBe("sent");
    expect(sends).toHaveLength(1);

    // The reload: everything in memory is gone, only the file is left.
    expect(
      await checkReviewBudget(ended(WORKER, "bm-worker"), { location, paseo, told: createBudgetTold(() => {}), pending: new Map() }),
    ).toBe("already-told");
    expect(sends).toHaveLength(1);
    expect(JSON.parse(readFileSync(budgetToldPath(location), "utf8")).told).toEqual([
      { key: `${WS}::${REQ}`, calls: 4, at: expect.any(String) },
    ]);
  });

  /**
   * Review b3 caught this: dropping the old `told.has(...)` early return left an
   * already-told overrun sitting in `pending`, and the Manager branch takes the
   * FIRST pending entry of its own — so one stale entry blocked the flush of
   * every later over-budget request for as long as the process lived.
   */
  it("an already-told overrun leaves nothing behind in pending", async () => {
    await overBudget();
    const { paseo, sends } = daemonWith();
    const pending = new Map<string, BudgetOverrun>();
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told: createBudgetTold(() => {}), pending })).toBe("sent");
    expect(pending.size).toBe(0);

    expect(await checkReviewBudget(ended(WORKER, "bm-worker"), { location, paseo, told: createBudgetTold(() => {}), pending })).toBe("already-told");
    expect(pending.size).toBe(0);
    expect(sends).toHaveLength(1);
  });

  it("a notice that did not go out is not remembered", async () => {
    await overBudget();
    const failing = daemonWith();
    failing.handle(MANAGER).send.mockRejectedValue(new Error("socket closed"));
    const told = createBudgetTold(() => {});
    expect(
      await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo: failing.paseo, told, pending: new Map(), log: () => {} }),
    ).toBe("deferred");
    const { paseo, sends } = daemonWith();
    expect(await checkReviewBudget(ended(WORKER, "bm-worker"), { location, paseo, told, pending: new Map() })).toBe("sent");
    expect(sends).toHaveLength(1);
  });

  it("refuses a symlinked ui directory without throwing into the turn", async () => {
    await overBudget();
    const elsewhere = mkdtempSync(join(tmpdir(), "bm-budget-elsewhere-"));
    try {
      symlinkSync(elsewhere, join(home, "ui"));
      const notices: string[] = [];
      const { paseo, sends } = daemonWith();
      // The notice still goes out — a warning lost is worse than one repeated —
      // and nothing is written through the link.
      expect(
        await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told: createBudgetTold((m) => notices.push(m)), pending: new Map() }),
      ).toBe("sent");
      expect(sends).toHaveLength(1);
      expect(notices.join(" ")).toContain("review-budget");
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      rmSync(join(home, "ui"), { force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  /**
   * The b3 re-review caught this: `claim` refuses for two different reasons,
   * and treating them alike erased the deferral another turn end had left for
   * the Manager to flush — so the warning was never delivered at all.
   */
  it("a turn end that overlaps a deferral does not erase it", async () => {
    await overBudget();
    const busy = daemonWith({ managerStatus: "running" });
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    // Both turn ends are in flight while the Manager is running: the first
    // claims, sees `running` and defers; the second finds it `sending`.
    const outcomes = await Promise.all([
      checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo: busy.paseo, told, pending }),
      checkReviewBudget(ended(WORKER, "bm-worker"), { location, paseo: busy.paseo, told, pending }),
    ]);
    expect(outcomes.sort()).toEqual(["already-told", "deferred"]);
    expect(pending.size).toBe(1);

    // No Worker or Reviewer turn follows; the Manager's own turn end must still deliver it.
    busy.byId(MANAGER)!.status = "idle";
    expect(await checkReviewBudget(ended(MANAGER, "bm-manager"), { location, paseo: busy.paseo, told, pending })).toBe("sent");
    expect(busy.sends).toHaveLength(1);
  });

  it("a corrupt or unreadable file means untold, never a lost warning", async () => {
    await overBudget();
    mkdirSync(dirname(budgetToldPath(location)), { recursive: true });
    writeFileSync(budgetToldPath(location), "{ this is not json");
    const notices: string[] = [];
    const { paseo, sends } = daemonWith();
    expect(
      await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told: createBudgetTold((m) => notices.push(m)), pending: new Map() }),
    ).toBe("sent");
    expect(sends).toHaveLength(1);
    expect(notices.join(" ")).toContain("cannot be used (not JSON");
  });

  it("a file from a newer version is never overwritten", async () => {
    await overBudget();
    mkdirSync(dirname(budgetToldPath(location)), { recursive: true });
    const future = `${JSON.stringify({ schemaVersion: BUDGET_TOLD_SCHEMA_VERSION + 1, told: [] }, null, 2)}\n`;
    writeFileSync(budgetToldPath(location), future);
    const notices: string[] = [];
    const { paseo, sends } = daemonWith();
    expect(
      await checkReviewBudget(ended("agent-rev-1", "bm-reviewer"), { location, paseo, told: createBudgetTold((m) => notices.push(m)), pending: new Map() }),
    ).toBe("sent");
    expect(sends).toHaveLength(1);
    expect(readFileSync(budgetToldPath(location), "utf8")).toBe(future);
    expect(notices.join(" ")).toContain("newer than this plugin understands");
    // Not written, and not a failure either: the refusal costs no second line (code review 2026-09-30 §3.1).
    expect(notices.join(" ")).not.toContain("could not record");
  });
});

// Design §16.8: a bound request's tools refuse every call past its ceiling; the notice compares the same way.
describe("a bound request (design §16.8)", () => {
  it("the ceiling is the cap plus the calls granted; no call is exempt (delivery line design §5.6)", () => {
    const review = { callsPerBatch: 3 };
    expect(overrunOf(trace({ tier: "Small", reviewCalls: 5 }), review, { calls: 2, milestones: 1 })).toBeNull();
    expect(overrunOf(trace({ tier: "Small", reviewCalls: 6 }), review, { calls: 2, milestones: 1 })).toMatchObject({ calls: 6, budget: 5 });
    // A Small request's cap stays at one batch, whatever its batches.
    expect(overrunOf(trace({ tier: "Small", reviewCalls: 4 }), review, { calls: 0, milestones: 2 })).toMatchObject({ calls: 4, budget: 3 });
  });

  it("still sends BM-BUDGET for an overrun on a bound request: tool calls and hand-sent messages, by the one counter", async () => {
    await seedRequest();
    // The registry beside the traces: one tool call and a grant of one more.
    const registry = createRequestRegistry(home, { backfill: () => [] });
    registry.register(WS, REQ, { source: "tool", managerId: MANAGER, workerId: WORKER });
    registry.addReviewCall(WS, REQ, "b1", { callId: "out-0000000000b1", kind: "create", reviewerId: "agent-rev-2", at: "2026-09-17T01:04:00.000Z" }, "brief");
    registry.addGrant(WS, REQ, { decisionId: `q:${REQ}:Q1`, calls: 1, untilCleanBatch: null });
    // The tool call's own prompt, counted once with its record.
    await appendRecord(
      location,
      turn({ agentId: "agent-rev-2", role: "reviewer", turnId: "turn-4", requestId: REQ, parentAgentId: WORKER, at: "2026-09-17T01:04:30.000Z", sent: [msg("agent-rev-2", "2026-09-17T01:04:30.000Z", `${reviewerBriefLineOf(REQ, "b1", "out-0000000000b1")}\nReview batch b1.`)] }),
    );
    const { paseo, sends } = daemonWith();
    const told = createBudgetTold(() => {});
    const pending = new Map<string, BudgetOverrun>();
    // Two hand calls (seedRequest's) and one tool call: 3 of a ceiling of 4 (one batch: a cap of 3, plus 1 granted).
    expect(await checkReviewBudget(ended("agent-rev-2", "bm-reviewer/gpt"), { location, paseo, told, pending })).toBe("within");
    // Two more messages sent to a Reviewer by hand: off-tool, past the ceiling.
    await reviewCall("agent-rev-1", 6);
    await reviewCall("agent-rev-1", 7);
    expect(await checkReviewBudget(ended("agent-rev-1", "bm-reviewer/gpt"), { location, paseo, told, pending })).toBe("sent");
    expect(sends[0]!.text).toBe(budgetNotice({ requestId: REQ, tier: "Small", calls: 5, budget: 4, managerAgentId: MANAGER }));
  });
});

describe("checkReviewBudget with a replacement Reviewer", () => {
  /** The Small request's review calls, then the last one resent to the replacement. */
  async function resent(): Promise<void> {
    await seedRequest();
    await reviewCall("agent-rev-1", 5);
    await reviewCall("agent-rev-2", 7);
  }
  /**
   * Each call below is its own scenario over the SAME request, so each needs a
   * clean told-state. A real `createBudgetTold` would not give one: it now
   * remembers on disk, under this shared `location`, which is the point of
   * bead bm-ngan-sach-song-qua-nap-lai-qyag. What these cases check is the
   * review-call COUNT with a replacement Reviewer, so they isolate the memory.
   */
  const isolatedTold = (): BudgetTold => {
    const seen = new Set<string>();
    return {
      claim: (_location, key) => (seen.has(key) ? "told" : (seen.add(key), "claimed")),
      commit: () => {},
      release: (key) => void seen.delete(key),
    };
  };
  const check = (paseo: BudgetPaseo, home?: string | null) =>
    checkReviewBudget(ended("agent-rev-2", "bm-reviewer"), { location, paseo, told: isolatedTold(), pending: new Map(), ...(home === undefined ? {} : { home }) });

  it("stays within budget: the resend is the same review call; the next message counts", async () => {
    await resent();
    writeIncidents(home, [reviewerIncident()]);
    const { paseo, sends } = daemonWith();
    expect(await check(paseo, home)).toBe("within");
    expect(sends).toEqual([]);

    // A second message to the replacement is a new call, and over a Small cap.
    await reviewCall("agent-rev-2", 9);
    expect(await check(paseo, home)).toBe("sent");
    expect(sends[0]!.text).toBe(budgetNotice({ requestId: REQ, tier: "Small", calls: 4, budget: 3, managerAgentId: MANAGER }));
  });

  it("counts the resend as today when the replacement is not recorded, or the file cannot be used", async () => {
    await resent();
    // Each check is its own scenario, with a Manager that is idle: a send starts its turn.
    const idle = () => daemonWith().paseo;
    // No home, no file: over budget, exactly as before fallback existed.
    expect(await check(idle(), null)).toBe("sent");
    expect(await check(idle(), home)).toBe("sent");
    // A Worker incident, or a Reviewer incident with no replacement yet, names no replacement Reviewer.
    writeIncidents(home, [reviewerIncident({ role: "worker" }), reviewerIncident({ id: "fb-00000000000c", replacementId: null })]);
    expect(await check(idle(), home)).toBe("sent");
    writeFileSync(join(home, "role-fallback-state.json"), "{ not json");
    expect(await check(idle(), home)).toBe("sent");
  });

  it("finds the data folder itself when none is given, as the plugin runs", async () => {
    await resent();
    // No `install.json` and no plugin entry in the configuration: from 0.4.0
    // the folder is found with `resolveDataHome` alone (design §5.1).
    process.env["PASEO_BM_HOME"] = home;
    try {
      const { paseo } = daemonWith();
      // The request is found and counted: over budget until the incident names the replacement.
      expect(await check(paseo)).toBe("sent");
      writeIncidents(home, [reviewerIncident()]);
      expect(await check(paseo)).toBe("within");
    } finally {
      delete process.env["PASEO_BM_HOME"];
    }
  });
});

// ── BM-REPORT without the self-reported guardrail (absorbed from bm-wp-228-nszk) ──

const REPORT_BODY = [
  "BM-REPORT",
  `requestId: ${REQ}`,
  "phase: finished",
  "tier: Small (changed: no)",
  "filesChanged: src/invoice.ts",
  "beadsCreated: bm-1",
  "beadsUpdated: none",
  "beadsClosed: bm-1",
  "beadsReady: none",
  "reviewFindingsOpen: none",
  "buildAndTests: npm test pass",
  "skillsUsed: none",
  "blockers: none",
];

describe("BM-REPORT without a guardrail line", () => {
  const context = { agentId: WORKER, at: "2026-09-17T01:10:00.000Z" };

  it("parses cleanly: no guardrail, nothing incomplete, nothing unparsed", () => {
    const [report] = parseReports(REPORT_BODY.join("\n"), context);
    expect(report).toBeDefined();
    expect(report!.guardrail).toBeNull();
    expect(report!.incompleteFields).toEqual([]);
    expect(report!.unparsedFields).toEqual([]);
    expect(report!.beadsClosed).toEqual(["bm-1"]);
  });

  it("still reads a stored report that carries one", () => {
    const text = [...REPORT_BODY, "guardrail: batch b1 reviews 2/2; total 3/4; userAllowedExtra 0"].join("\n");
    const [report] = parseReports(text, context);
    expect(report!.guardrail).toMatchObject({ batchId: "b1", batchReviews: 2, batchMax: 2, total: 3, budget: 4 });
  });

});

// ── The plugin's own notices are not the user's words (review b2) ──────────

describe("plugin notices in the timeline", () => {
  it("records a BM-BUDGET notice as an agent message, not as the user's", async () => {
    // One turn starts at the last user message, so each case is its own turn.
    const build = async (text: string) =>
      (
        await buildRecord(
          {
            agent: { id: MANAGER, workspaceId: WS, parentAgentId: null, provider: "bm-manager/claude", cwd: "/repo", title: null },
            turnId: "t1",
            outcome: { kind: "completed" },
            timeline: [{ type: "user_message", text, clientMessageId: "id-the-sdk-always-adds" }],
          } as never,
          { location, paseo: undefined, log: () => {} } as never,
        )
      )?.record.sent[0]?.origin;
    const notice = budgetNotice({ requestId: REQ, tier: "Small", calls: 3, budget: 2, managerAgentId: MANAGER });
    expect(await build(notice)).toBe("agent");
    expect(await build("Please add a login screen.")).toBe("user");
  });

  it("never takes a notice for the request text of a row", () => {
    const notice = budgetNotice({ requestId: REQ, tier: "Small", calls: 3, budget: 2, managerAgentId: MANAGER });
    const [trace] = reconstructTraces({
      records: [
        turn({ requestId: REQ, sent: [{ agentId: MANAGER, at: "2026-09-17T01:00:00.000Z", text: notice, truncated: false }] }),
        turn({
          requestId: REQ,
          turnId: "turn-2",
          at: "2026-09-17T01:05:00.000Z",
          sent: [{ agentId: MANAGER, at: "2026-09-17T01:05:00.000Z", text: "Add a login screen.", truncated: false }],
        }),
      ],
      agents: [],
    });
    expect(trace?.requestText).toBe("Add a login screen.");
  });
});
