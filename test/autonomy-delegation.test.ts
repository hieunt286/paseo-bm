import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authorityFactsOf } from "../plugin/server/authority-facts";
import { createQuestionDecisionDelivery } from "../plugin/server/decision-delivery";
import { clearMaterialiserMemory, materialiseTurn } from "../plugin/server/decision-materialiser";
import { handleDecisionsAnswer, settledByKind, type OnDecisionsSettled } from "../plugin/server/decision-rpc";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { createFallbackDecisionDelivery, syncFallbackDecisions, type FallbackAct } from "../plugin/server/fallback-decisions";
import { registerFallbackRpcs } from "../plugin/server/fallback-rpc";
import { ROLE_FALLBACK_FILE } from "../plugin/server/fallback-settings";
import { ROLE_FALLBACK_STATE_FILE, recordIncident } from "../plugin/server/fallback-state";
import { appendRecord, clearTraceStoreCache } from "../plugin/server/trace-store";
import { deciderOf } from "../plugin/shared/authority";
import type { FallbackIncident, TraceRecord } from "../plugin/shared/contracts";
import { MANAGER, WORKER, WORKSPACE_ID, at, msg, report as reportOf, turn } from "./fixtures/orchestrator-traces";

/**
 * Nothing answers a decision for the owner (ADR-053 decisions 1 and 3; the
 * Orchestrator, the repo policy and precedents are retired): a Worker's
 * question or a fallback incident stays open when it opens — nothing answers
 * it by code at open, the recommended predictor is gone —, and outside a
 * mission the authority resolver (`deciderOf`) names the owner; the owner's
 * own answer is delivered through the same hook as before.
 *
 * Every delivery runs for real (`settledByKind` over the question and
 * fallback deliveries) against a fake SDK and a spying notice queue: what
 * reaches an agent is exactly what `enqueue` saw. A temporary data folder
 * only; never the real HOME or a daemon.
 */

/** Five minutes after the fixture's first times (`at`), on the same day. */
const NOW = new Date("2026-09-26T10:05:00.000Z");
const REQUEST = "req-20260930T095000Z";

let root: string;
let home: string;
let logs: string[];
/** Every notice the plugin queued for an agent: the only way anything reaches one here. */
let enqueued: Array<{ target: string; kind: string; text: string }>;
/** Every direct `send` on the fake SDK (the queue is a spy, so there must be none). */
let sends: Array<{ id: string; text: string }>;
let acted: Array<{ incidentId: string; action: string }>;

const log = (message: string) => void logs.push(message);
const decisions = () => createDecisionStore(home);
const stored = (id: string) => decisions().get(id, WORKSPACE_ID)!;
const qid = (n: number, requestId = REQUEST) => `q:${requestId}:Q${n}`;
/** Who decides a stored decision, from the data folder (ADR-053 decision 3). */
const deciderOfStored = (id: string) => deciderOf(stored(id), authorityFactsOf(home));

const AGENTS = [
  { id: MANAGER, provider: "bm-manager", status: "idle", workspaceId: WORKSPACE_ID, labels: { "bm.role": "manager" } },
  { id: WORKER, provider: "bm-worker", status: "idle", workspaceId: WORKSPACE_ID, labels: { "bm.role": "worker", "bm.requestId": REQUEST, "paseo.parent-agent-id": MANAGER } },
];

/** A fake SDK: the two agents, idle; a direct send is recorded (and must never happen: the queue is the only path). */
const paseo = {
  agents: {
    list: async () => ({ entries: AGENTS.map((agent) => ({ agent })) }),
    ref: (id: string) => ({
      refresh: async () => ({ agent: AGENTS.find((agent) => agent.id === id) ?? null }),
      send: async (text: string) => void sends.push({ id, text }),
    }),
  },
  workspaces: { list: async () => ({ entries: [{ id: WORKSPACE_ID, directory: "/work/invoice-app" }] }) },
};

/** The plugin's notice queue as a spy: every notice is delivered at once. */
const queue = {
  enqueue: vi.fn(async (target: string, kind: string, text: string) => {
    enqueued.push({ target, kind, text });
    return "sent" as const;
  }),
  pending: () => [],
};

/** `fallback.act` as the plugin runs it, reduced to what it was asked. */
const act: FallbackAct = async (input) => {
  acted.push({ incidentId: input.incidentId, action: input.action });
  return { incident: { ...INCIDENT, status: input.action === "wait" ? "waiting" : "dismissed" } as FallbackIncident };
};

/** The settlement hook `index.server.ts` wires: one delivery per asker kind (autonomy design §A.6). */
function onSettledHook(): OnDecisionsSettled {
  return settledByKind(
    {
      question: createQuestionDecisionDelivery({ home: () => home, now: () => NOW, log, queue, workerOf: async () => WORKER }).onSettled,
      fallback: createFallbackDecisionDelivery(act, { home: () => home, now: () => NOW, log }),
    },
    log,
  );
}

/** A Worker's blocked report with its questions, as its Manager receives it. */
function report(questions: string, requestId = REQUEST): string {
  return ["BM-REPORT", `requestId: ${requestId}`, "phase: blocked", "tier: Medium", "blockers: see BM-QUESTIONS", "", "BM-QUESTIONS", `requestId: ${requestId}`, questions].join(
    "\n",
  );
}

/** The Manager's turn that received the Worker's questions, materialised with the plugin's real deliveries. */
async function ask(questions: string, requestId = REQUEST, when = at(2)) {
  const record: TraceRecord = turn({ agentId: MANAGER, role: "manager", workspaceId: WORKSPACE_ID, endedAt: at(5), sent: [msg(MANAGER, when, report(questions, requestId), "agent")] });
  return materialiseTurn(record, { home, paseo, now: () => NOW, log, onSettled: onSettledHook(), workerOf: async () => WORKER });
}

/** A scope question: the recommended option has no effect, the other commits. */
const SCOPE_Q1 = ["Q1: Which date format on the invoices? [subject: date-format] [class: scope]", "- a: dd/mm/yyyy (recommended)", "- b: yyyy-mm-dd [effects: commit]"].join("\n");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-autonomy-delegation-"));
  home = join(root, "data");
  logs = [];
  enqueued = [];
  sends = [];
  acted = [];
  queue.enqueue.mockClear();
  clearDecisionStoreCache();
  clearTraceStoreCache();
  clearMaterialiserMemory();
});

afterEach(() => {
  clearTraceStoreCache();
  rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// A fallback incident (f:), through the fallback decisions' pass.
// ---------------------------------------------------------------------------

const INCIDENT: FallbackIncident = {
  id: "fb-000000000d01",
  role: "worker",
  workspaceId: WORKSPACE_ID,
  requestId: REQUEST,
  agentId: WORKER,
  agentProvider: "bm-worker/claude-opus-5",
  agentModel: "claude-opus-5",
  parentId: MANAGER,
  managerId: MANAGER,
  class: "L1",
  signal: "failed",
  message: "You've hit your usage limit.",
  perModelWindow: false,
  // Ten minutes away: the `auto` policy would wait, so Wait is the recommended option.
  resetsAt: "2026-09-26T10:15:00.000Z",
  candidate: null,
  status: "pending",
  detectedAt: "2026-09-26T10:00:00.000Z",
  decidedAt: null,
  waitUntil: null,
  replacementId: null,
  error: null,
};

describe("a fallback incident (f:) opening outside a mission", () => {
  const FID = `f:${INCIDENT.id}`;
  const writeIncident = () => writeFileSync(join(home, ROLE_FALLBACK_STATE_FILE), JSON.stringify({ version: 1, incidents: [INCIDENT] }));
  beforeEach(() => mkdirSync(home, { recursive: true }));

  it("is not answered at open: the pass only opens it, and it is the owner's (ADR-053 decision 3)", () => {
    writeIncident();
    expect(syncFallbackDecisions(home, { now: () => NOW, log }).opened).toEqual([FID]);
    expect(stored(FID)).toMatchObject({ status: "open", answer: null });
    expect(stored(FID)).toMatchObject({ requestId: REQUEST, askedBy: { agentId: null } });
    expect(deciderOfStored(FID)).toMatchObject({ decider: "owner", why: "a fallback incident outside a mission is the owner's" });
    expect(acted).toEqual([]);
  });

  it("stays open pass after pass, opened afresh after its decisions were deleted, and nothing acts on its incident", () => {
    writeIncident();
    syncFallbackDecisions(home, { now: () => NOW, log });
    expect(syncFallbackDecisions(home, { now: () => NOW, log }).opened).toEqual([]);
    expect(stored(FID)).toMatchObject({ status: "open" });

    rmSync(join(home, "decisions"), { recursive: true });
    clearDecisionStoreCache();
    syncFallbackDecisions(home, { now: () => NOW, log });
    expect(stored(FID)).toMatchObject({ status: "open", answer: null });
    expect(acted).toEqual([]);
    expect(sends).toEqual([]);
  });

  it("a new incident's listener hands its open decision to onDecisionsOpened, as stored, and sends nothing", async () => {
    writeFileSync(join(home, ROLE_FALLBACK_FILE), JSON.stringify({ version: 1, roles: { worker: { policy: "ask", entries: [] } } }));
    const opened: Array<{ ids: string[]; paseo: unknown }> = [];
    const daemon = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, labels: { "bm.role": "worker", "bm.requestId": REQUEST, "paseo.parent-agent-id": MANAGER } } }),
          send: async (text: string) => void sends.push({ id, text }),
        }),
      },
      providers: { listAvailable: async () => ({ providers: [] }) },
      config: { get: async () => ({ config: { providers: { "bm-worker": { extends: "claude" } } } }) },
    };
    const remove = registerFallbackRpcs({ handle: vi.fn() } as never, {}, {
      onDecisionsOpened: (decisions, handle) => void opened.push({ ids: decisions.map((decision) => decision.id), paseo: handle }),
    });
    try {
      await recordIncident(
        { agent: { id: WORKER, provider: "bm-worker/claude-opus-5", workspaceId: WORKSPACE_ID } },
        { class: "L2", signal: "failed", message: "credit balance too low" },
        { paseo: daemon, home, log, now: () => NOW, randomHex: () => "000000000d02" },
      );
    } finally {
      remove();
    }
    expect(opened).toEqual([{ ids: ["f:fb-000000000d02"], paseo: daemon }]);
    const decision = stored("f:fb-000000000d02");
    expect(decision).toMatchObject({ status: "open", answer: null });
    expect(deciderOfStored(decision.id)).toMatchObject({ decider: "owner" });
    expect(sends).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A Worker's question (q:), materialised from its Manager's turn.
// ---------------------------------------------------------------------------

describe("a Worker's question (q:) opening outside a mission", () => {
  it("is not answered at open, and is its owner's (missions design §9.1; ADR-053 decision 3)", async () => {
    const outcome = await ask(SCOPE_Q1);
    expect(stored(qid(1))).toMatchObject({ status: "open", answer: null, grant: null, delivery: null });
    expect(outcome.answered).toEqual([]);
    expect(deciderOfStored(qid(1))).toMatchObject({ decider: "owner", why: "a question outside a mission is the owner's" });
    expect(enqueued).toEqual([]);
    expect(sends).toEqual([]);
  });

  it("a push question is not answered at open either: the owner's", async () => {
    await ask(
      [
        "Q1: Push the date fix to origin/dev? [class: reversible-technical]",
        "- a: Push it (recommended) [effects: push]",
        "- b: Hold",
      ].join("\n"),
    );
    expect(stored(qid(1))).toMatchObject({ status: "open", answer: null, grant: null });
    expect(deciderOfStored(qid(1))).toMatchObject({ decider: "owner" });
    expect(enqueued).toEqual([]);
    expect(sends).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A finished-unverified request: its decisions are answered as any other (the unverified-finish guard retired by ADR-051).
// ---------------------------------------------------------------------------

describe("a finished-unverified request: its decisions are answered as any other (ADR-051)", () => {
  const traces = () => ({ tracesDir: join(home, "traces") });

  /**
   * The request's Worker edited a file, then its Manager got a `finished`
   * report naming `npm test`, at `minute`. `checked`: the Worker ran `npm test`
   * after the edit and it passed (detected); else it never ran (self-reported).
   */
  async function finish(checked: boolean, minute: number): Promise<void> {
    await appendRecord(
      traces(),
      turn({
        agentId: WORKER,
        role: "worker",
        workspaceId: WORKSPACE_ID,
        requestId: REQUEST,
        at: at(minute),
        endedAt: at(minute),
        evidence: [
          { kind: "file", detail: "src/invoice.ts", agentId: WORKER, at: at(minute - 1) },
          ...(checked ? [{ kind: "shell" as const, detail: "npm test", agentId: WORKER, at: at(minute - 1, 30), status: "completed" }] : []),
        ],
      }),
    );
    await appendRecord(
      traces(),
      turn({
        agentId: MANAGER,
        role: "manager",
        workspaceId: WORKSPACE_ID,
        requestId: REQUEST,
        at: at(minute, 30),
        endedAt: at(minute, 30),
        reports: [reportOf({ agentId: MANAGER, at: at(minute, 10), requestId: REQUEST, phase: "finished", filesChanged: ["src/invoice.ts"], buildAndTests: "`npm test` pass" })],
      }),
    );
  }

  /** The Worker's questions alone (no report), reaching its Manager after the finish: the finish still stands. */
  async function askAfterFinish(questions: string, when = at(4, 40)) {
    const text = ["BM-QUESTIONS", `requestId: ${REQUEST}`, questions].join("\n");
    const record: TraceRecord = turn({ agentId: MANAGER, role: "manager", workspaceId: WORKSPACE_ID, endedAt: at(5), sent: [msg(MANAGER, when, text, "agent")] });
    return materialiseTurn(record, { home, paseo, now: () => NOW, log, onSettled: onSettledHook(), workerOf: async () => WORKER });
  }

  const COMMIT_Q = (n: number) =>
    [`Q${n}: Commit the invoice fix on the branch? [class: reversible-technical]`, "- a: Commit it (recommended) [effects: commit]", "- b: Hold"].join("\n");

  const ownerAnswers = (id: string, optionKey: string) =>
    handleDecisionsAnswer({ id, optionKey }, paseo, { env: { PASEO_BM_HOME: home }, homedir: () => root, now: () => NOW, onSettled: onSettledHook() });
  it("(a) at open: nothing answers it, a question with a subject included (ADR-053 decision 3): the question stays open", async () => {
    await finish(false, 3);
    await askAfterFinish([`Q1: Commit the invoice fix on the branch? [subject: commit-invoice-fix] [class: reversible-technical]`, "- a: Commit it (recommended) [effects: commit]", "- b: Hold"].join("\n"));
    expect(stored(qid(1))).toMatchObject({ status: "open", answer: null });
  });

  it("(a) the Worker's commit question is the owner's; the owner's own answer is accepted and delivered", async () => {
    await finish(false, 3);
    await askAfterFinish(COMMIT_Q(1));
    expect(stored(qid(1))).toMatchObject({ status: "open", answer: null, grant: null, delivery: null });
    expect(deciderOfStored(qid(1))).toMatchObject({ decider: "owner" });
    expect(enqueued).toEqual([]);
    expect(sends).toEqual([]);

    expect((await ownerAnswers(qid(1), "a")).decision).toMatchObject({ status: "answered", answer: { by: "owner", optionKey: "a" } });
    expect(enqueued.map(({ target, kind }) => [target, kind])).toEqual([[WORKER, `answers:${REQUEST}`]]);
  });
});
