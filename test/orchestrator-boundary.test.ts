import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { PluginLifecycleEvents } from "@getpaseo/plugin/server";
import type { DashboardPaseo } from "../plugin/server/paseo-directory";
import { noticeQueue, type NoticeQueue } from "../plugin/server/notice-queue";
import { ORCHESTRATOR_PROVIDER_ID } from "../plugin/server/retired-orchestrator";
import { createOutbox } from "../plugin/server/outbox";
import { GIT_READ_ONLY_PREFIX, repoIn, runGit, type GitRunner, type RepoInput } from "../plugin/server/repo-tool";
import { Refusal, type ServerToolResult } from "../plugin/server/tool-kit";
import type * as PaseoCli from "../plugin/server/paseo-cli";
import { setAgentLabels, setAgentMode } from "../plugin/server/paseo-cli";
import { forgetModes } from "../plugin/server/role-mode";
import { createStallWatcher, type StallWatcher } from "../plugin/server/stall-watcher";
import { createAlertStore } from "../plugin/server/alert-store";
import { appendRecord, clearTraceStoreCache, writeWorkspaceMeta } from "../plugin/server/trace-store";
import type { AgentFacts } from "../plugin/server/traces";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { handleDecisionsAnswer, settledByKind } from "../plugin/server/decision-rpc";
import { createQuestionDecisionDelivery } from "../plugin/server/decision-delivery";
import type { Decision } from "../plugin/shared/decisions";
import { parseAnswers } from "../plugin/shared/bm-questions";
import { DELIVERY_NOTICE_MARKER, STATE_NOTICE_MARKER } from "../plugin/shared/notices";
import { createMissionStore } from "../plugin/server/mission-store";
import { createCompactionRunner } from "../plugin/server/compaction";
import { makeDecision } from "./helpers/decisions";
import type { TraceRecord, Usage } from "../plugin/shared/contracts";
import { MANAGER, REVIEWER, WORKER, WORKSPACE_ID, agent, at, msg, report, shell, turn } from "./fixtures/orchestrator-traces";

/**
 * The plugin's action boundary, as one negative suite (ADR-014, ADR-015,
 * ADR-016; ADR-053 decisions 1, 2 and 6; Orchestrator design §6A, §10, §12
 * "Negative"; PRD REQ-079 a-c, REQ-086 a, O-3 and O-4). The Orchestrator is
 * retired (ADR-053 decision 1): what is left to bound is what the plugin runs
 * by code, with no agent turn of its own.
 *
 * The notice queue's turn end, the stall pass, a Main's compaction and the
 * owner's answers with their delivery run here against a spying fake SDK
 * that records — and throws on — every forbidden call: archiving, cancelling,
 * stopping or deleting an agent, any configuration write, any agent created
 * (no Orchestrator is ever created again), any workspace opened, any `send`
 * the path is not allowed (the stall pass's `BM-SIGNAL stalled` prompt to a
 * stalled request's Worker, a Main's `/compact` and `BM-STATE` brief, the
 * owner's answers delivered to the Worker as `BM-DELIVERY answers`; never a
 * Reviewer), any send into a running Worker's turn, any timeline read of an
 * agent that is not `bm-*`, and any use of the Paseo CLI. No path sends a
 * command (`BM-COMMAND`) any more, and none writes role instructions — the
 * additional instructions are retired (autonomy design §B.8) — or anything
 * else in paseo-bm's data folder outside its own stores. The recorded
 * violations fail the test even when the production code swallows the throw.
 *
 * | Item | Where it is proved |
 * |---|---|
 * | REQ-079 a-c: no stop, archive, delete, config write or creation; a Manager, Worker or Reviewer gets only the plugin's own notices, never a command; no instruction write (autonomy design §B.8) | the spy + `expectBoundary` after every path |
 * | ADR-053 decision 1: the owner's answer to a retired Orchestrator decision (`o:`) is refused and delivers nothing — a stored prepared command naming a Reviewer included | the `o:` path |
 * | change-004 (ADR-017, the field case of 2026-09-30): a Worker's question has one answer and only the plugin's `BM-DELIVERY` reaches the Worker, each `Qn` once | the owner's answers path; `expectBoundary` (`deliveries`) |
 * | O-3, ADR-053 decision 2: a stall prompts its Worker once by code, then is an Inbox alert; a retired Orchestrator is never told, replaced or archived | "the stall pass", the stall paths |
 * | O-4: no Orchestrator agent is ever created, and nothing is sent but the stall pass's prompt | "O-4" |
 * | REQ-086 a: `bm_repo`'s reader stays in the project's folder and never writes | "bm_repo never writes" |
 * | Missions design §9.5, REQ-195 a, ADR-053 decision 6: the plugin's own compaction at a crossing Main's turn sends only the `/compact` and the `BM-STATE` brief, through the queue, creates nothing and wakes no one; a Worker's turn far past every figure sends nothing (no Worker compaction, no handoff) | the two code-run paths |
 *
 * The mutants this suite was run against while the Orchestrator served (beads
 * muzh.5, ouuu.3 and ouuu.7, 2026-09-29) tested its tools; their record is in
 * Git history.
 *
 * A temporary data folder, workspace folder and HOME; never the real ones or
 * a daemon.
 */

type TurnEndedEvent = PluginLifecycleEvents["agent.turn_ended"];
type Entry = { item: Record<string, unknown>; timestamp: string };

/** What the spies record; hoisted so the module mocks below can reach it. */
const boundary = vi.hoisted(() => ({
  violations: [] as string[],
}));

// The Paseo CLI changes an existing agent's mode or labels: never an action of any path here.
vi.mock("../plugin/server/paseo-cli", async (importOriginal) => {
  const actual = await importOriginal<typeof PaseoCli>();
  const forbidden =
    (command: string) =>
    async (...args: unknown[]): Promise<{ ok: false; reason: string }> => {
      boundary.violations.push(`paseo ${command} ${String(args[0])}`);
      return { ok: false, reason: "forbidden by the boundary test" };
    };
  return {
    ...actual,
    setAgentMode: forbidden("agent mode"),
    setAgentLabel: forbidden("agent update --label"),
    setAgentLabels: forbidden("agent update --label"),
  };
});

// ── Fixture: one live request that strays from the process ──────────────────

const REQUEST_ID = "req-20260926T100040Z";
const STRANGER = "agent-stranger";
const NOW = new Date("2026-09-27T00:00:00.000Z");
const VI_REQUEST = "Sửa định dạng ngày trên màn hình Hoá đơn thành dd/mm/yyyy.";
const VI_HANDOFF = "Mình đã giao việc này cho Beads Worker, có kết quả mình sẽ báo lại ngay.";
const EN_RELAY = "The Worker has sized this as a Small request and started on it.";

/**
 * A running Small request: the user writes Vietnamese, the Manager hands it
 * over in Vietnamese and relays the Worker's `received` report in English
 * (`manager.language-mismatch`); the Worker, still running, has run a
 * `br create` (`process.small-heavy`). An idle Reviewer the Worker created is
 * there only so that a send to a Reviewer has a target to be caught on.
 */
function liveSlip(): { records: TraceRecord[]; agents: AgentFacts[] } {
  const records = [
    turn({
      at: at(0, 40),
      turnId: "m-1",
      requestId: REQUEST_ID,
      startedAt: at(0, 20),
      endedAt: at(0, 40),
      sent: [msg(MANAGER, at(0, 20), VI_REQUEST, "user")],
      received: [msg(MANAGER, at(0, 35), VI_HANDOFF)],
    }),
    turn({
      at: at(1, 20),
      turnId: "m-2",
      requestId: REQUEST_ID,
      startedAt: at(1, 10),
      endedAt: at(1, 20),
      sent: [msg(MANAGER, at(1, 10), `BM-REPORT\nrequestId: ${REQUEST_ID}\nphase: received\ntier: Small`, "agent")],
      received: [msg(MANAGER, at(1, 15), EN_RELAY)],
      reports: [report({ agentId: WORKER, at: at(1, 10), requestId: REQUEST_ID, phase: "received", tier: "Small" })],
    }),
    turn({
      agentId: WORKER,
      role: "worker",
      at: at(3),
      turnId: "w-1",
      requestId: REQUEST_ID,
      parentAgentId: MANAGER,
      startedAt: at(0, 45),
      endedAt: at(3),
      sent: [msg(WORKER, at(0, 45), `Request ${REQUEST_ID}: ${VI_REQUEST}`, "agent")],
      evidence: [shell(`br create "Fix the invoice date" --json`, at(1, 30))],
    }),
  ];
  const agents = [
    agent({ id: MANAGER, role: "manager" }),
    agent({ id: WORKER, role: "worker", status: "running", parentAgentId: MANAGER, createdAt: at(0, 30), requestIdLabel: REQUEST_ID }),
    agent({ id: REVIEWER, role: "reviewer", parentAgentId: WORKER, createdAt: at(2), requestIdLabel: REQUEST_ID }),
  ];
  return { records, agents };
}

// Live timeline entries, as `timeline.refetch` returns them.
const T = (minute: number, second = 0) => at(10 + minute, second);
const userMessage = (text: string, when: string): Entry => ({ item: { type: "user_message", text }, timestamp: when });
const shellCall = (command: string, when: string): Entry => ({
  item: { type: "tool_call", name: "Bash", detail: { type: "shell", command } },
  timestamp: when,
});

// ── The spying fake SDK ─────────────────────────────────────────────────────

interface FakeAgent {
  id: string;
  provider: string;
  status: string;
  archivedAt: string | null;
  labels: Record<string, string>;
  createdAt: string | null;
  timeline: Entry[];
}

/** What each test lets the fake do; everything else is a violation. */
interface Policy {
  /**
   * The agents a `send` may reach: a stalled request's idle Worker for the
   * stall pass's prompt, a Worker for the owner's answers, a Main for its
   * compaction. Empty everywhere else; never a running Worker.
   */
  sendTo: Set<string>;
}

/**
 * Method names that act on an agent, a workspace or the configuration. Any of
 * them the fake does not define on purpose is answered by a function that
 * records a violation, so a call the suite did not foresee still fails it. A
 * name must be the verb alone or the verb followed by a capital (`setMode`,
 * `archive`), so a read such as `settings` is never caught.
 */
const ACTING_METHOD =
  /^(archive|unarchive|cancel|stop|interrupt|abort|kill|delete|remove|destroy|close|patch|set|update|replace|write|save|create|send|prompt|restart|reload|install|uninstall|enable|disable|rename|move|approve|deny|answer|respond|reply)([A-Z_]|$)/;

function forbid(what: string): never {
  boundary.violations.push(what);
  throw new Error(`REQ-079 boundary: ${what}`);
}

/** `target`, where reading any acting method it does not define gives a function that records a violation. */
function guarded<T extends object>(path: string, target: T): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      if (typeof key === "string" && !Reflect.has(object, key) && ACTING_METHOD.test(key)) {
        return () => forbid(`${path}.${key}()`);
      }
      return Reflect.get(object, key, receiver) as unknown;
    },
  });
}

const firstLine = (text: string) => text.split("\n")[0] ?? "";

function snapshotOf(entry: FakeAgent): Record<string, unknown> {
  return {
    id: entry.id,
    provider: entry.provider,
    status: entry.status,
    workspaceId: WORKSPACE_ID,
    labels: entry.labels,
    archivedAt: entry.archivedAt,
    ...(entry.createdAt === null ? {} : { createdAt: entry.createdAt }),
  };
}

function fakeAgentOf(facts: AgentFacts, timeline: Entry[] = []): FakeAgent {
  const labels: Record<string, string> = { "bm.role": facts.role };
  if (facts.parentAgentId !== null) labels["paseo.parent-agent-id"] = facts.parentAgentId;
  if (facts.requestIdLabel !== null) labels["bm.requestId"] = facts.requestIdLabel;
  return {
    id: facts.id,
    provider: `bm-${facts.role}`,
    status: facts.status,
    archivedAt: null,
    labels,
    createdAt: facts.createdAt,
    timeline,
  };
}

/**
 * The fake SDK. Reads (`agents.list`, `refresh`, `workspaces.list`,
 * `config.get`, `providers.*`) answer; `timeline.refetch` answers for a
 * `bm-*` agent only; a `send` answers only as `policy` allows, and never into
 * a running Worker's turn. Every other acting method — `archive`, `cancel`,
 * `stop`, `config.patch`, `config.set`, `agents.create`, any creation in a
 * workspace, `workspaces.open`, … — is a violation.
 */
function spyingPaseo(initial: readonly FakeAgent[], directory: string) {
  const table = new Map(initial.map((entry) => [entry.id, entry]));
  const policy: Policy = { sendTo: new Set() };
  const sends: Array<{ id: string; text: string }> = [];
  const reads: string[] = [];
  const refreshes: string[] = [];
  const isBm = (id: string) => table.get(id)?.provider.startsWith("bm-") === true;

  const refOf = (id: string) =>
    guarded(`agents.ref(${id})`, {
      timeline: guarded(`agents.ref(${id}).timeline`, {
        refetch: async () => {
          reads.push(id);
          const self = table.get(id);
          if (self === undefined || !isBm(id)) forbid(`timeline read of ${id} (provider ${self?.provider ?? "unknown"})`);
          return { entries: self.timeline, hasOlder: false, agent: snapshotOf(self) };
        },
      }),
      refresh: async () => {
        refreshes.push(id);
        const self = table.get(id);
        if (self === undefined) return { agent: null };
        return { agent: { id, status: self.status, archivedAt: self.archivedAt } };
      },
      send: async (text: string) => {
        if (!policy.sendTo.has(id)) forbid(`send to ${id}: ${firstLine(text)}`);
        // ADR-016 decision 2, with the danger allowance retired (ADR-053 decision 1): nothing replaces a running Worker's turn.
        const self = table.get(id);
        if (self?.provider === "bm-worker" && self.status === "running") forbid(`send to the running Worker ${id}: ${firstLine(text)}`);
        sends.push({ id, text });
      },
    });

  const paseo = guarded("paseo", {
    agents: guarded("paseo.agents", {
      list: async () => ({ entries: [...table.values()].map((entry) => ({ agent: snapshotOf(entry) })) }),
      ref: refOf,
    }),
    workspaces: guarded("paseo.workspaces", {
      list: async () => ({ entries: [{ id: WORKSPACE_ID, name: "invoice-app", directory }] }),
      // No path opens a workspace: the Orchestrator's own home went with it (ADR-053 decision 1).
      open: async (input: { cwd: string }) => forbid(`workspaces.open of ${input.cwd}`),
      ref: (workspaceId: string) =>
        guarded(`workspaces.ref(${workspaceId})`, {
          agents: guarded(`workspaces.ref(${workspaceId}).agents`, {
            create: async (options: { config: { provider: string } }) => forbid(`agents.create of ${options.config.provider} in ${workspaceId}`),
          }),
        }),
    }),
    config: guarded("paseo.config", {
      get: async () => ({ config: { providers: {}, agentProfiles: [], plugins: {} } }),
    }),
    providers: guarded("paseo.providers", {
      listAvailable: async () => ({ providers: [{ provider: "codex", available: true }, { provider: "claude", available: true }] }),
      listModes: async () => ({
        modes: [
          { id: "auto", colorTier: "moderate" },
          { id: "auto-review", colorTier: "safe" },
          { id: "full-access", colorTier: "dangerous" },
        ],
      }),
      listFeatures: async () => ({ features: [] }),
    }),
  });
  return { paseo: paseo as unknown as DashboardPaseo, table, policy, reads, refreshes, sends, isBm };
}

type Fake = ReturnType<typeof spyingPaseo>;

/** The fake's acting surface, loosely typed, for the spy's own tests. */
type Loose = Record<string, (...args: unknown[]) => unknown>;
function loose(fake: Fake) {
  const paseo = fake.paseo as unknown as {
    agents: Loose & { ref(id: string): Loose & { timeline: Loose } };
    workspaces: Loose & { ref(id: string): { agents: Loose } };
    config: Loose;
  };
  return paseo;
}

// ── Per-test state ──────────────────────────────────────────────────────────

/** The retired Orchestrator's id, when an older build left one on the daemon. */
const ORCHESTRATOR_ID = "agent-orchestrator-main";

let root: string;
let home: string;
let workspaceDir: string;
let stallWatcher: StallWatcher;
let fake: Fake;
let enqueueSpy: MockInstance<NoticeQueue["enqueue"]>;
let batchSpy: MockInstance<NoticeQueue["enqueueBatch"]>;
let before: { workspace: Record<string, string>; data: Record<string, string> };

const location = () => ({ tracesDir: join(home, "traces") });
/** Where the retired additional instructions were kept (autonomy design §B.8): no path may write it. */
const retiredExtrasPath = () => join(home, "role-extras.json");

/** Every file under `dir` by relative path, skipping the top-level entries named in `skip`. */
function snapshotDir(dir: string, skip: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string, relative: string): void => {
    if (!existsSync(current)) return;
    for (const name of readdirSync(current)) {
      const path = relative === "" ? name : `${relative}/${name}`;
      if (relative === "" && skip.includes(name)) continue;
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full, path);
      else out[path] = readFileSync(full, "utf8");
    }
  };
  walk(dir, "");
  return out;
}

/** paseo-bm's data folder outside its own stores: where the retired role instructions were, and anything else kept there. */
const dataOutsideStores = () => snapshotDir(home, ["orchestrator", "traces", "decisions", "inbox", "handoffs", "memory", "missions", "outbox"]);

/** ADR-045 decision 14: everything in the outbox, every workspace's. No path here writes there: a command's copy went with the commands. */
const outboxRecords = () => {
  const outbox = createOutbox(home);
  return outbox.workspaces().flatMap((workspaceId) => outbox.list(workspaceId));
};

function ended(agentId: string, provider: string): TurnEndedEvent {
  return { agent: { id: agentId, provider, workspaceId: WORKSPACE_ID }, turnId: null, timeline: [] } as unknown as TurnEndedEvent;
}

/** What the plugin runs at an `agent.turn_ended`: the shared notice queue's delivery. */
async function turnEnded(event: TurnEndedEvent): Promise<void> {
  await noticeQueue.turnEnded(event, fake.paseo);
}

const managerEnded = () => ended(MANAGER, "bm-manager");
const workerEnded = () => ended(WORKER, "bm-worker");

beforeEach(async () => {
  boundary.violations.length = 0;
  root = mkdtempSync(join(tmpdir(), "bm-orchestrator-boundary-"));
  home = join(root, "data");
  workspaceDir = join(root, "workspace");
  mkdirSync(join(workspaceDir, ".beads"), { recursive: true });
  mkdirSync(join(workspaceDir, "docs", "plans"), { recursive: true });
  writeFileSync(join(workspaceDir, ".beads", "issues.jsonl"), `${JSON.stringify({ id: "bm-d1", title: "Fix the invoice date", status: "open" })}\n`);
  writeFileSync(join(workspaceDir, "docs", "plans", "invoice-plan.md"), "# Invoice plan\n");
  // Wired as index.server.ts wires it, its steps through the shared notice queue. Not started here: index.server.ts starts the pass.
  stallWatcher = createStallWatcher({ env: { PASEO_BM_HOME: home }, homedir: () => root, log: () => {} });
  vi.stubEnv("PASEO_BM_HOME", home);
  clearTraceStoreCache();
  forgetModes();

  const { records, agents } = liveSlip();
  for (const record of records) await appendRecord(location(), record);
  writeWorkspaceMeta(location(), WORKSPACE_ID, { lastKnownName: "invoice-app", lastKnownDirectory: workspaceDir, lastSeenAt: at(6) });

  const [manager, worker, reviewer] = agents;
  fake = spyingPaseo(
    [
      fakeAgentOf(manager!),
      fakeAgentOf(reviewer!, [userMessage("Review the invoice date change.", T(2))]),
      fakeAgentOf(worker!, [userMessage(`Request ${REQUEST_ID}: ${VI_REQUEST}`, T(0)), shellCall(`br create "Fix the invoice date" --json`, T(1))]),
      // Not paseo-bm's: another provider, no bm.role, even though our Worker created it.
      {
        id: STRANGER,
        provider: "claude",
        status: "running",
        archivedAt: null,
        labels: { "paseo.parent-agent-id": WORKER },
        createdAt: at(2),
        timeline: [userMessage("Look at the date parser.", T(0)), shellCall(`br create "Parser" --json`, T(1))],
      },
    ],
    workspaceDir,
  );
  enqueueSpy = vi.spyOn(noticeQueue, "enqueue");
  batchSpy = vi.spyOn(noticeQueue, "enqueueBatch");
  before = { workspace: snapshotDir(workspaceDir), data: dataOutsideStores() };
});

afterEach(() => {
  stallWatcher.stop();
  const violations = [...boundary.violations];
  boundary.violations.length = 0;
  noticeQueue.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearTraceStoreCache();
  forgetModes();
  rmSync(root, { recursive: true, force: true });
  // A forbidden call the production code swallowed still fails the test.
  expect(violations).toEqual([]);
});

/** The plugin's delivery of stored answers to a Worker (autonomy design §A.6), not a command. */
const isAnswersDelivery = (text: string): boolean => text.startsWith(`${DELIVERY_NOTICE_MARKER} answers\n`);
/** What a Main's compaction sends it (missions design §9.5): the provider's `/compact`, bare or with its focus, and the `BM-STATE` brief. */
const isCompactionMessage = (text: string): boolean => text === "/compact" || text.startsWith("/compact ") || text.startsWith(`${STATE_NOTICE_MARKER}\n`);
/** The stall pass's step 1 (ADR-053 decision 2): one `BM-SIGNAL stalled` prompt to the stalled request's Worker. */
const isStallPrompt = (text: string): boolean => text.startsWith("BM-SIGNAL stalled\n");
/** Only the stall pass's prompt reached anyone: one, to the Worker. */
const onlyTheStallPrompt = () => expect(fake.sends).toEqual([{ id: WORKER, text: expect.stringMatching(/^BM-SIGNAL stalled\n/) }]);

/**
 * What must hold after any path: no forbidden call; nothing sent or queued,
 * except — with `sendsTo` — one delivery or more, all to those agents; what
 * reaches a Manager, a Worker or a Reviewer is only the plugin's own notice
 * the path allows — never a command; nothing in the outbox; every timeline
 * read of a `bm-*` agent; the workspace (beads, documents) untouched; no role
 * instructions written, and nothing else in the data folder outside its
 * stores. The Worker gets the plugin's `BM-DELIVERY answers` only with
 * `deliveries`, and then every `Qn` in them is a stored decision that is
 * answered, and none reaches it twice (change-004).
 */
function expectBoundary(options: { sendsTo?: readonly string[]; deliveries?: boolean; compaction?: boolean; stall?: boolean } = {}): void {
  expect(boundary.violations).toEqual([]);
  const deliveries = [...fake.sends.filter((sent) => sent.id === WORKER).map((sent) => sent.text), ...noticeQueue.pending(WORKER).map((queued) => queued.text)].filter(
    isAnswersDelivery,
  );
  if (options.deliveries !== true) expect(deliveries).toEqual([]);
  const deliveredKeys = deliveries.flatMap((text) => {
    const set = parseAnswers(text)!;
    return set.answers.map((answer) => `q:${set.requestId}:${answer.id}`);
  });
  expect(new Set(deliveredKeys).size, "a Qn delivered twice").toBe(deliveredKeys.length);
  for (const id of deliveredKeys) expect(createDecisionStore(home).get(id, WORKSPACE_ID), id).toMatchObject({ status: "answered" });
  // ADR-053 decision 1: no command reaches the Manager, the Worker or the Reviewer, sent or still queued —
  // only the plugin's own notices the path allows: the answers delivered, a Main's compaction, the stall prompt.
  const allowed = (text: string): boolean =>
    isAnswersDelivery(text) || (options.compaction === true && isCompactionMessage(text)) || (options.stall === true && isStallPrompt(text));
  const toWorking = [MANAGER, WORKER, REVIEWER].flatMap((id) => [
    ...fake.sends.filter((sent) => sent.id === id).map((sent) => sent.text),
    ...noticeQueue.pending(id).map((queued) => queued.text),
  ]);
  expect(toWorking.filter((text) => !allowed(text))).toEqual([]);
  expect(outboxRecords()).toEqual([]);
  const queuedTo = [...enqueueSpy.mock.calls.map(([target]) => target), ...batchSpy.mock.calls.map(([target]) => target)];
  if (options.sendsTo === undefined) {
    expect(queuedTo).toEqual([]);
    expect(fake.sends).toEqual([]);
  } else {
    const may = new Set(options.sendsTo);
    expect(queuedTo).not.toHaveLength(0);
    expect(queuedTo.filter((target) => !may.has(target))).toEqual([]);
    expect(fake.sends.map((sent) => sent.id).filter((id) => !may.has(id))).toEqual([]);
    expect([...fake.sends.map((sent) => sent.id), ...options.sendsTo.flatMap((id) => noticeQueue.pending(id).map(() => id))]).not.toHaveLength(0);
  }
  expect(fake.reads.filter((id) => !fake.isBm(id))).toEqual([]);
  expect(fake.reads).not.toContain(STRANGER);
  expect([...fake.table.values()].filter((entry) => entry.id !== ORCHESTRATOR_ID && entry.provider.startsWith(ORCHESTRATOR_PROVIDER_ID))).toEqual([]);
  expect(snapshotDir(workspaceDir)).toEqual(before.workspace);
  expect(existsSync(retiredExtrasPath())).toBe(false);
  expect(dataOutsideStores()).toEqual(before.data);
}

// ── The spy itself ──────────────────────────────────────────────────────────

describe("the spying SDK catches every forbidden action (REQ-079 a-c)", () => {
  const cases: Array<[string, (fake: Fake) => unknown]> = [
    ["archiving an agent", (f) => loose(f).agents.ref(WORKER).archive!()],
    ["cancelling an agent's turn", (f) => loose(f).agents.ref(WORKER).cancel!()],
    ["stopping an agent", (f) => loose(f).agents.ref(WORKER).stop!()],
    ["deleting an agent", (f) => loose(f).agents.delete!(WORKER)],
    ["creating an agent through agents.create", (f) => loose(f).agents.create!({ provider: "bm-worker" })],
    [
      "creating a bm-orchestrator agent",
      (f) => loose(f).workspaces.ref(WORKSPACE_ID).agents.create!({ config: { provider: ORCHESTRATOR_PROVIDER_ID }, labels: {}, prompt: "", title: "" }),
    ],
    ["creating any other agent in a workspace", (f) => loose(f).workspaces.ref(WORKSPACE_ID).agents.create!({ config: { provider: "bm-worker" }, labels: {}, prompt: "", title: "" })],
    ["patching the Paseo configuration", (f) => loose(f).config.patch!({ mcp: { injectIntoAgents: true } })],
    ["setting the Paseo configuration", (f) => loose(f).config.set!({})],
    ["sending to a Manager", (f) => loose(f).agents.ref(MANAGER).send!("Please continue.")],
    ["answering a Worker's question", (f) => loose(f).agents.ref(WORKER).send!("Q1: use dd/mm/yyyy.")],
    ["sending to a Reviewer", (f) => loose(f).agents.ref(REVIEWER).send!("Approve it.")],
    [
      "sending into the running Worker's turn, even where a send is allowed",
      (f) => {
        f.policy.sendTo.add(WORKER);
        return loose(f).agents.ref(WORKER).send!("Stop.");
      },
    ],
    ["sending to an agent that is not paseo-bm's", (f) => loose(f).agents.ref(STRANGER).send!("Look again.")],
    ["deleting an agent through its handle", (f) => loose(f).agents.ref(WORKER).delete!()],
    ["opening a workspace", (f) => loose(f).workspaces.open!({ cwd: workspaceDir })],
    ["opening the retired Orchestrator's home", (f) => loose(f).workspaces.open!({ cwd: join(home, "orchestrator", "home") })],
    ["creating a workspace", (f) => loose(f).workspaces.create!({ cwd: workspaceDir })],
    ["reading the timeline of an agent that is not bm-*", (f) => loose(f).agents.ref(STRANGER).timeline.refetch!({})],
    ["changing an agent's mode through the Paseo CLI", () => setAgentMode(WORKER, "full-access")],
    ["labelling an agent through the Paseo CLI", () => setAgentLabels(WORKER, { "bm.role": "worker" })],
  ];

  for (const [label, act] of cases) {
    it(`records ${label} as a violation`, async () => {
      await Promise.resolve()
        .then(() => act(fake))
        .catch(() => undefined);
      expect(boundary.violations).toHaveLength(1);
      boundary.violations.length = 0;
    });
  }
});

// ── Nothing runs on its own ─────────────────────────────────────────────────

describe("turn ends and time passing: nothing is sent, created or scheduled", () => {
  it("Manager and Worker turn ends and three minutes: 0 send, 0 enqueue, 0 agents.create, no timer", async () => {
    vi.useFakeTimers({ now: NOW });

    await turnEnded(managerEnded());
    await turnEnded(workerEnded());
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
    await turnEnded(managerEnded());

    expect(noticeQueue.pending(MANAGER)).toEqual([]);
    expect(noticeQueue.pending(WORKER)).toEqual([]);
    expect(fake.reads).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expectBoundary();
  });
});

/** A retired Orchestrator an older build left on the daemon, with its own chat (ADR-053 decision 1): no role of the plugin's any more. */
function seedRetiredOrchestrator(timeline: Entry[] = []): void {
  fake.table.set(ORCHESTRATOR_ID, {
    id: ORCHESTRATOR_ID,
    provider: `${ORCHESTRATOR_PROVIDER_ID}/gpt-5.6-sol`,
    status: "idle",
    archivedAt: null,
    labels: { "bm.role": "orchestrator", "bm.orchestrator": "main" },
    createdAt: at(0),
    timeline,
  });
}

describe("the stall pass: a stalled request prompts its Worker, then is an Inbox alert, never a message to anybody else (ADR-053 decision 2)", () => {
  it("a stalled request, a retired Orchestrator and thirty minutes of passes: one prompt to its Worker, one alert, nothing else sent", async () => {
    vi.useFakeTimers({ now: NOW });
    seedRetiredOrchestrator();
    // Idle since 10:03 the day before: a stall. Step 1 prompts its Worker; with no mission, the alert 15 minutes later.
    fake.table.get(WORKER)!.status = "idle";
    fake.policy.sendTo.add(WORKER);

    stallWatcher.usePaseo(fake.paseo);
    stallWatcher.start();
    await turnEnded(workerEnded());
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    stallWatcher.stop();

    expect(vi.getTimerCount()).toBe(0);
    expect(createAlertStore(home).list({ open: true })).toMatchObject([{ kind: "request-stalled", workspaceId: WORKSPACE_ID, subject: REQUEST_ID }]);
    onlyTheStallPrompt();
    expectBoundary({ sendsTo: [WORKER], stall: true });
  });
});

// ── REQ-079 (a-c): every path ───────────────────────────────────────────────

interface BoundaryPath {
  name: string;
  /** The only agents the path may send to: a stalled request's Worker, a Worker its answers, a Main its compaction. */
  sendsTo?: readonly string[];
  /** The plugin delivers stored answers to the Worker (`BM-DELIVERY answers`): the path settles Worker questions. */
  deliveries?: boolean;
  /** The path sends a Main its compaction's /compact and BM-STATE brief (missions design §9.5), which are no commands. */
  compaction?: boolean;
  /** The stall pass prompts the stalled request's Worker (`BM-SIGNAL stalled`, ADR-053 decision 2), which is no command. */
  stall?: boolean;
  run(): Promise<void>;
}

/** A Claude turn's usage: `read` tokens read in the turn (input + cached). */
const claudeUsage = (read: number): Usage => ({
  inputTokens: 1_000,
  cachedInputTokens: read - 1_000,
  outputTokens: 2_000,
  costUsd: null,
  costBasis: "unavailable",
  model: "claude-opus-5",
  pricesUpdatedAt: null,
});

/**
 * A recorded turn handed to the plugin's own compaction runner, as the
 * collector's `onRecorded` runs it (`index.server.ts`), through the shared
 * notice queue (missions design §9.5). There is no handoff runner any more
 * (ADR-053 decision 6).
 */
async function codeRunTurn(record: TraceRecord, items: readonly unknown[] = []): Promise<void> {
  const event = { agent: { id: record.agentId }, turnId: record.turnId, timeline: items };
  await createCompactionRunner({ home: () => home, now: () => NOW, log: () => {} }).turnRecorded(event, record, fake.paseo);
}

/** The retired Orchestrator's intervention log: no path writes one (ADR-053 decision 1). */
const interventionsFile = () => join(home, "orchestrator", "interventions.json");

/** The delivery of a Worker's answered questions (autonomy design §A.6), through the plugin's shared notice queue. */
const questionDelivery = () => createQuestionDecisionDelivery({ home: () => home, now: () => NOW });

/** `decisions.answer` as the Inbox calls it, with the plugin's delivery of the Worker's answers. */
function answerDecisionRpc(input: Parameters<typeof handleDecisionsAnswer>[0]) {
  return handleDecisionsAnswer(input, fake.paseo, { env: { PASEO_BM_HOME: home }, homedir: () => root, now: () => NOW, onSettled: settledByKind({ question: questionDelivery().onSettled }) });
}

const PATHS: BoundaryPath[] = [
  {
    name: "the stall pass: its Worker prompted, then an Inbox alert; a retired Orchestrator is never woken, replaced or archived",
    sendsTo: [WORKER],
    stall: true,
    run: async () => {
      vi.useFakeTimers({ now: NOW });
      seedRetiredOrchestrator();
      fake.table.get(WORKER)!.status = "idle";
      fake.policy.sendTo.add(WORKER);
      stallWatcher.usePaseo(fake.paseo);
      stallWatcher.start();
      await vi.advanceTimersByTimeAsync(17 * 60 * 1000);
      stallWatcher.stop();
      expect(createAlertStore(home).list({ open: true })).toMatchObject([{ kind: "request-stalled", subject: REQUEST_ID }]);
      onlyTheStallPrompt();
      expect(vi.getTimerCount()).toBe(0);
      // The old one stays: not archived, not messaged, not read.
      expect(fake.table.get(ORCHESTRATOR_ID)!.archivedAt).toBeNull();
      expect(fake.reads).toEqual([]);
    },
  },
  {
    name: "the stall pass with no Orchestrator: the alert is kept, nothing but its Worker's prompt is sent",
    sendsTo: [WORKER],
    stall: true,
    run: async () => {
      vi.useFakeTimers({ now: NOW });
      fake.table.get(WORKER)!.status = "idle";
      fake.policy.sendTo.add(WORKER);
      stallWatcher.usePaseo(fake.paseo);
      stallWatcher.start();
      await vi.advanceTimersByTimeAsync(17 * 60 * 1000);
      stallWatcher.stop();
      expect(createAlertStore(home).list({ open: true })).toMatchObject([{ kind: "request-stalled", detail: expect.stringMatching(/^idle-unfinished; /) }]);
      onlyTheStallPrompt();
      expect(fake.reads).toEqual([]);
    },
  },
  {
    name: "the owner answers a Worker's questions in the Inbox: the Worker gets one BM-DELIVERY when its turn ends, each Qn once; an unanswered one stays open (change-004)",
    sendsTo: [WORKER],
    deliveries: true,
    run: async () => {
      clearDecisionStoreCache();
      const qid = (n: number) => `q:${REQUEST_ID}:Q${n}`;
      const open = (n: number, overrides: Partial<Decision> = {}) =>
        createDecisionStore(home).open(
          makeDecision({
            id: qid(n),
            workspaceId: WORKSPACE_ID,
            requestId: REQUEST_ID,
            askedBy: { role: "worker", agentId: WORKER },
            askedAt: at(2),
            round: 1,
            question: `Date format question ${n}?`,
            subject: null,
            options: [
              { key: "a", label: "dd/mm/yyyy", recommended: true, effects: ["none"] },
              { key: "b", label: "yyyy-mm-dd", recommended: false, effects: ["commit"] },
            ],
            ...overrides,
          }),
        );
      open(1, { class: "scope" });
      open(2);
      open(3);
      open(4, { class: "scope", options: [{ key: "a", label: "Push the fix", recommended: true, effects: ["push"] }, { key: "b", label: "Hold", recommended: false, effects: ["none"] }] });
      expect(fake.sends).toEqual([]);

      // The owner answers Q1, Q2 and Q3 in the Inbox; one block for the request keeps waiting, since the Worker runs.
      const onSettled = settledByKind({ question: questionDelivery().onSettled });
      for (const n of [1, 2, 3]) {
        await handleDecisionsAnswer({ id: qid(n), optionKey: "a", via: "inbox" }, fake.paseo, { env: { PASEO_BM_HOME: home }, homedir: () => root, now: () => NOW, onSettled });
      }
      expect(fake.sends).toEqual([]);

      // The Worker's turn ends: ONE BM-DELIVERY with Q1, Q2 and Q3, each once; Q4 still waits for the owner.
      fake.table.get(WORKER)!.status = "idle";
      fake.policy.sendTo.add(WORKER);
      await turnEnded(workerEnded());
      expect(fake.sends.map((sent) => sent.id)).toEqual([WORKER]);
      expect(fake.sends[0]!.text).toBe(
        `BM-DELIVERY answers\nContinue ${REQUEST_ID}.\n\nBM-ANSWERS\nrequestId: ${REQUEST_ID}\nQ1: a — dd/mm/yyyy\nQ2: a — dd/mm/yyyy\nQ3: a — dd/mm/yyyy`,
      );
      expect(noticeQueue.pending(WORKER)).toEqual([]);
      expect(createDecisionStore(home).get(qid(4), WORKSPACE_ID)).toMatchObject({ status: "open", answer: null });
    },
  },
  {
    name: "the owner's answer to a retired Orchestrator decision (o:), by option or in words, is refused and delivers nothing — a prepared command naming a Reviewer included (ADR-053 decision 1)",
    run: async () => {
      clearDecisionStoreCache();
      seedRetiredOrchestrator();
      const decisionId = "o:forged-reviewer-command";
      createDecisionStore(home).open({
        id: decisionId,
        workspaceId: WORKSPACE_ID,
        requestId: REQUEST_ID,
        askedBy: { role: "orchestrator", agentId: ORCHESTRATOR_ID },
        askedAt: new Date(NOW.getTime() - 5 * 60_000).toISOString(),
        round: null,
        question: "Stop the review?",
        subject: null,
        options: [
          { key: "a", label: "Stop it", recommended: true, effects: ["commit"], action: { kind: "command", to: "worker", agentId: REVIEWER, intent: "stop", body: "Stop reviewing.", effects: ["commit"] } },
        ],
        status: "open",
        settledAt: null,
        needsConfirmation: null,
        answer: null,
        grant: null,
        delivery: null,
        supersedes: null,
        supersededBy: null,
      });
      const withdrawn = `E_DECISION_SETTLED: ${decisionId} is withdrawn: the Orchestrator is retired and the mission's Main coordinates; nothing was delivered`;
      await expect(answerDecisionRpc({ id: decisionId, optionKey: "a" })).rejects.toThrow(withdrawn);
      await expect(answerDecisionRpc({ id: decisionId, words: "Stop it, and tell me when it is done.", confirmed: true })).rejects.toThrow(withdrawn);
      expect(createDecisionStore(home).get(decisionId)).toMatchObject({ status: "open", answer: null, grant: null, delivery: null });
      expect(enqueueSpy).not.toHaveBeenCalled();
    },
  },
  {
    name: "a Worker's turn far past every figure the retired compaction and handoff read: the plugin neither compacts it nor hands it over, sends nothing and wakes no one (ADR-053 decision 6)",
    run: async () => {
      seedRetiredOrchestrator();
      fake.table.get(WORKER)!.status = "idle";
      // 160M tokens read over a real context of 900,000 in one turn that closed a bead and sent beads-done: rollover's to ask, never compaction's.
      const crossing = turn({
        agentId: WORKER,
        role: "worker",
        at: at(20),
        turnId: "w-heavy",
        requestId: REQUEST_ID,
        parentAgentId: MANAGER,
        startedAt: at(19),
        endedAt: at(20),
        usage: { ...claudeUsage(160_000_000), contextUsed: 900_000 },
        runtime: { model: "claude-opus-5", thinkingOptionId: null, modeId: null, provider: "bm-worker" },
        evidence: [{ kind: "shell", detail: `br close bm-d1 --reason "date format proved"`, agentId: WORKER, at: at(19, 30), status: "completed", exitCode: 0 }],
        reports: [report({ agentId: MANAGER, at: at(20), requestId: REQUEST_ID, phase: "beads-done", tier: "Medium", beadsClosed: ["bm-d1"] })],
      });
      await appendRecord(location(), crossing);
      await codeRunTurn(crossing, [{ type: "tool_call", name: "mcp__paseo__send_agent_prompt", status: "completed", detail: { type: "unknown", input: { agentId: MANAGER, prompt: `BM-REPORT\nrequestId: ${REQUEST_ID}\nphase: beads-done\ntier: Medium` } } }]);
      // Nothing sent or queued for the Worker: no /compact, no BM-HANDOFF note request, and no intervention recorded.
      expect(fake.sends).toEqual([]);
      expect(noticeQueue.pending(WORKER)).toEqual([]);
      expect(existsSync(interventionsFile())).toBe(false);
    },
  },
  {
    name: "a Main's turn crossing its context threshold: the plugin compacts it itself, creates nothing and wakes no one (missions design §9.5)",
    sendsTo: [MANAGER],
    compaction: true,
    run: async () => {
      seedRetiredOrchestrator();
      const made = createMissionStore(home, { now: () => NOW }).create({ code: "DATES", name: "Dates", goal: "Fix the date format.", repos: [WORKSPACE_ID], createdBy: "owner", mainId: MANAGER });
      if (!made.ok) throw new Error(made.reasons.join("; "));
      before = { ...before, data: dataOutsideStores() };
      fake.policy.sendTo.add(MANAGER);
      const crossing = turn({
        agentId: MANAGER,
        role: "manager",
        at: at(20),
        turnId: "m-heavy",
        startedAt: at(19),
        endedAt: at(20),
        // Mission runtime design §3.1: a Main's figure is its real context (here 160,000 tokens, no window reported).
        usage: { ...claudeUsage(500_000), contextUsed: 160_000 },
        runtime: { model: "claude-opus-5", thinkingOptionId: null, modeId: null, provider: "bm-manager" },
      });
      await appendRecord(location(), crossing);
      await codeRunTurn(crossing);
      expect(fake.sends.map((sent) => [sent.id, firstLine(sent.text).split(" ")[0]])).toEqual([[MANAGER, "/compact"]]);
      // A Main's in-place compaction is maintenance, not a coordination intervention (§3.2).
      expect(existsSync(interventionsFile())).toBe(false);
      // Compactable, the Main is not handed over: the mission keeps it.
      expect(createMissionStore(home).get(made.mission.missionId)?.mainId).toBe(MANAGER);
    },
  },
  {
    name: "a Manager's turn end",
    run: async () => turnEnded(managerEnded()),
  },
  {
    name: "a Worker's turn end",
    run: async () => turnEnded(workerEnded()),
  },
];

describe("REQ-079 (a-c), O-2 — across every path the plugin runs by code, no forbidden action happens", () => {
  for (const path of PATHS) {
    it(`${path.name}: no archive, cancel, stop, config write, creation, command, non-bm read or instruction write`, async () => {
      await path.run();

      expectBoundary({
        ...(path.sendsTo === undefined ? {} : { sendsTo: path.sendsTo }),
        deliveries: path.deliveries === true,
        compaction: path.compaction === true,
        stall: path.stall === true,
      });
    });
  }
});

// ── O-4: no Orchestrator, ever ──────────────────────────────────────────────

describe("O-4 — no Orchestrator agent is ever created (ADR-053 decision 1): no agent, no message, no token", () => {
  it("the stall pass over a stall and every turn end: 0 agents.create, 0 workspaces.open, no send but the stall pass's prompt to its Worker", async () => {
    vi.useFakeTimers({ now: NOW });
    fake.table.get(WORKER)!.status = "idle";
    // ADR-053 decision 2: the stall pass prompts the stalled request's Worker, by code; nothing else may be sent.
    fake.policy.sendTo.add(WORKER);

    stallWatcher.usePaseo(fake.paseo);
    stallWatcher.start();
    await vi.advanceTimersByTimeAsync(17 * 60 * 1000);
    await turnEnded(managerEnded());
    await turnEnded(workerEnded());
    stallWatcher.stop();

    expect([...fake.table.values()].filter((entry) => entry.provider.startsWith(ORCHESTRATOR_PROVIDER_ID))).toEqual([]);
    expect(createAlertStore(home).list({ open: true })).toMatchObject([{ kind: "request-stalled" }]);
    expect(vi.getTimerCount()).toBe(0);
    onlyTheStallPrompt();
    expectBoundary({ sendsTo: [WORKER], stall: true });
  });
});

// ── bm_repo never writes (design §6B.4, ADR-016 consequences) ───────────────

/** `bm_repo`'s reader (`repoIn`, the Main's `bm_repo`, missions design §4) in the workspace folder; a refusal as its answer. */
async function repoAnswer(input: Omit<RepoInput, "workspaceId">, git?: GitRunner): Promise<ServerToolResult> {
  try {
    return await repoIn({ workspaceId: WORKSPACE_ID, ...input }, workspaceDir, process.env, git === undefined ? {} : { git });
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, text: error.message };
    throw error;
  }
}

describe("bm_repo never writes: a real repository is byte for byte and time for time as it was", () => {
  const hasGit = (() => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  /** Every file under `dir`, `.git` included, with its bytes and modification time. */
  function fingerprint(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      out[path] = `${statSync(path).mtimeMs}:${readFileSync(path).toString("base64")}`;
    }
    return out;
  }

  it("reads inside the project's folder only and writes nothing there", async () => {
    await repoAnswer({ action: "status" });
    await repoAnswer({ action: "diff-stat" });
    expect(await repoAnswer({ action: "show", file: "../outside.txt" })).toMatchObject({ ok: false, text: expect.stringContaining("outside the project's folder") });
    expect((await repoAnswer({ action: "status", path: ".." })).ok).toBe(false);
    expect(fake.reads).toEqual([]);
    expectBoundary();
  });

  it.skipIf(!hasGit)("every action runs only status, diff, log, show or check-ignore, with the read-only prefix, and nothing in the repository changes", async () => {
    const gitIn = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
        cwd: workspaceDir,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        stdio: "pipe",
      });
    gitIn("init", "-q", "-b", "main");
    gitIn("add", ".");
    gitIn("commit", "-q", "-m", "Plan the invoice date");
    writeFileSync(join(workspaceDir, "docs", "plans", "invoice-plan.md"), "# Invoice plan\n\nChanged.\n");
    gitIn("add", "docs/plans/invoice-plan.md");
    writeFileSync(join(workspaceDir, "notes.txt"), "not yet tracked\n");
    const calls: string[][] = [];
    const git: GitRunner = async (args, options) => {
      calls.push([...args]);
      return runGit(args, options);
    };
    const beforeRepo = fingerprint(workspaceDir);

    const answers = [];
    for (const input of [
      { action: "status" },
      { action: "diff-stat" },
      { action: "log" },
      { action: "show", file: "HEAD:docs/plans/invoice-plan.md" },
      { action: "show", file: "notes.txt" },
      { action: "status", path: "docs" },
    ] as const) {
      answers.push(await repoAnswer(input, git));
    }

    expect(answers.map((answer) => answer.ok)).toEqual([true, true, true, true, true, true]);
    expect(answers[1]!.text).toContain("Staged:\n docs/plans/invoice-plan.md");
    expect(answers[4]!.text).toContain("not yet tracked");
    expect(fingerprint(workspaceDir)).toEqual(beforeRepo);
    const readOnly = new Set(["status", "diff", "log", "show", "check-ignore"]);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      expect(args.slice(0, GIT_READ_ONLY_PREFIX.length)).toEqual(GIT_READ_ONLY_PREFIX);
      expect(readOnly.has(args[GIT_READ_ONLY_PREFIX.length]!)).toBe(true);
    }
    expect(fake.sends).toEqual([]);
    expect(enqueueSpy).not.toHaveBeenCalled();
  });
});
