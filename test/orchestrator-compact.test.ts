import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildRecord } from "../plugin/server/collector";
import {
  COMPACT_BATCH_NAME,
  COMPACT_FOCUS,
  SAFE_SEND_MS,
  STATE_BRIEF_MAX_CHARS,
  compactCommandOf,
  createCompactionRunner,
  crossingWordsOf,
  mainCrossingOf,
  stateBriefOf,
  type CompactionRunner,
} from "../plugin/server/compaction";
import { createMissionRoster } from "../plugin/server/mission-roster";
import { createMissionStore } from "../plugin/server/mission-store";
import { clearJsonFileCache } from "../plugin/server/data-files";
import {
  COMPACTIONS_FILE,
  COMPACTION_WAIT_MS,
  SAFE_POINT_WAIT_MS,
  SEND_LOG_MATCH,
  createCompactionStore,
  isPluginSent,
  pluginSentMatcher,
  sentTextHashOf,
} from "../plugin/server/compaction-store";
import { createCoordinationStore } from "../plugin/server/coordination-store";
import { clearDecisionStoreCache } from "../plugin/server/decision-store";
import { createNoticeQueue, type NoticeQueue } from "../plugin/server/notice-queue";
import { clearRequestRegistryCache } from "../plugin/server/request-registry";
import { ORCHESTRATOR_DIR_NAME } from "../plugin/server/data-home";
import { appendRecord, clearTraceStoreCache } from "../plugin/server/trace-store";
import type { Evidence, TraceRecord, Usage } from "../plugin/shared/contracts";
import { DEFAULT_COORDINATION_SETTINGS, MAINTENANCE_WAIT_MS } from "../plugin/shared/coordination";
import { STATE_NOTICE_MARKER, isPluginNotice } from "../plugin/shared/notices";
import { fakePaseo, type FakePaseo } from "./helpers/fake-paseo";
import { MANAGER, REVIEWER, WORKER, WORKSPACE_ID, msg, report, turn } from "./fixtures/orchestrator-traces";

/**
 * A Main's compaction, run by the plugin itself (mission runtime design §3.2,
 * §3.3; missions design §9.5; autonomy design §G.5; PRD REQ-134, REQ-195): a
 * recorded turn of an open mission's Main whose real context crosses the
 * owner's threshold starts it, and every rule that starts nothing writes
 * nothing; a Worker is never compacted (ADR-053 decision 6); the command per
 * provider; the sequence — held until the Main is idle with nothing queued
 * for it, the `/compact` sent once, the `BM-STATE` brief after the completed
 * compaction, never into a running turn — with the one fake of
 * `test/helpers/fake-paseo.ts`; the brief from the mission's state, bounded;
 * and the send log that makes the collector read the plugin's `/compact` as
 * the plugin's, never the owner's. A temporary data folder and a private
 * notice queue — never the real HOME or a daemon.
 */

const REQUEST = "req-20260930T100000Z";
const ORCHESTRATOR = "agent-orchestrator";
const OTHER_MANAGER = "agent-manager-2";
const MISSION = "mis-00000000aa";
const SECRET = "tok-compact-secret-42";
const T0 = Date.parse("2026-09-30T11:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

let root: string;
let home: string;
let clock: Date;
let queue: NoticeQueue;
let logs: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-orchestrator-compact-"));
  home = join(root, "data");
  clock = new Date(T0 + 30 * MIN);
  queue = createNoticeQueue({ log: () => {} });
  logs = [];
  clearTraceStoreCache();
  clearDecisionStoreCache();
});

afterEach(() => {
  clearTraceStoreCache();
  clearDecisionStoreCache();
  clearRequestRegistryCache();
  clearJsonFileCache();
  rmSync(root, { recursive: true, force: true });
});

const location = () => ({ tracesDir: join(home, "traces") });
const compactionsFile = () => join(home, ORCHESTRATOR_DIR_NAME, COMPACTIONS_FILE);
const compactions = () => createCompactionStore(home, { now: () => clock });
/** The retired Orchestrator's intervention log: a Main's compaction never writes one (ADR-053 decision 1). */
const interventionsFile = () => join(home, ORCHESTRATOR_DIR_NAME, "interventions.json");
const noInterventionWritten = () => expect(existsSync(interventionsFile())).toBe(false);

/** MANAGER the Main of an open mission over the workspace (mission runtime design §3.3). */
function mission(name = "Invoices", goal = "Bill every customer"): void {
  const made = createMissionStore(home, { newId: () => MISSION, env: {}, now: () => new Date(T0) }).create({ code: "INV", name, goal, repos: [WORKSPACE_ID], createdBy: "owner", mainId: MANAGER });
  if (!made.ok) throw new Error(made.reasons.join("; "));
}

type Provider = "claude" | "codex" | "opencode";
const MODEL: Record<Provider, string> = { claude: "claude-opus-5", codex: "gpt-5.6-luna", opencode: "opencode/big-pickle" };

/**
 * A turn's usage with a real context of `context` tokens (mission runtime
 * design §3.1): Claude reports no window, so its figure is
 * `main.contextTokens` (150,000); Codex and OpenCode report one (258,400), so
 * 160,000 is 62 % of it, past `main.contextShare` (60 %). The per-turn sum
 * read is never a Main's figure.
 */
const usageOf = (provider: Provider, context = 160_000, over: Partial<Usage> = {}): Usage => ({
  inputTokens: 1_000,
  cachedInputTokens: context * 3,
  outputTokens: 2_000,
  costUsd: null,
  costBasis: "unavailable",
  model: MODEL[provider],
  pricesUpdatedAt: null,
  contextUsed: context,
  ...(provider === "claude" ? {} : { contextMax: 258_400 }),
  ...over,
});

/** One recorded turn of `agentId` with a real context of `context` tokens, ending `minute` minutes after T0. */
function agentTurn(agentId: string, minute: number, provider: Provider = "claude", over: Partial<TraceRecord> = {}, context = 160_000): TraceRecord {
  const worker = agentId === WORKER;
  return turn({
    workspaceId: WORKSPACE_ID,
    agentId,
    role: worker ? "worker" : "manager",
    requestId: worker ? REQUEST : null,
    turnId: `${agentId}-${minute}`,
    at: iso(T0 + minute * MIN),
    startedAt: iso(T0 + (minute - 1) * MIN),
    endedAt: iso(T0 + minute * MIN),
    usage: usageOf(provider, context),
    runtime: { model: MODEL[provider], thinkingOptionId: null, modeId: null, provider: worker ? "bm-worker" : "bm-manager" },
    ...over,
  });
}
/** A Main's turn with `context` tokens of real context. */
const mainTurn = (minute: number, context = 160_000, provider: Provider = "claude", over: Partial<TraceRecord> = {}) => agentTurn(MANAGER, minute, provider, over, context);
/** A Main's turn below its threshold. */
const lightTurn = (minute: number) => mainTurn(minute, 100_000);
/** A Main's turn at more than twice its threshold: 310,000 over 150,000. */
const heavyTurn = (minute: number) => mainTurn(minute, 310_000);

const compactionEvidence = (agentId: string, at: string): Evidence => ({ kind: "compaction", detail: "manual", agentId, at, trigger: "manual", preTokens: null });
/** The Main's turn that holds its completed compaction (the figure right after understates, so it is never judged). */
const compactedTurn = (minute: number) => mainTurn(minute, 20_000, "claude", { evidence: [compactionEvidence(MANAGER, iso(T0 + minute * MIN))] });

async function store(...records: TraceRecord[]): Promise<void> {
  for (const record of records) await appendRecord(location(), record);
}

/** The daemon: an older build's retired Orchestrator, the Main, a Worker and its Reviewer, each alias extending `provider`. */
function daemon(options: { provider?: Provider; worker?: string; manager?: string; aliases?: boolean } = {}): FakePaseo<unknown> {
  const provider = options.provider ?? "claude";
  return fakePaseo({
    agents: [
      {
        id: ORCHESTRATOR,
        provider: "bm-orchestrator/claude-opus-5-5",
        status: "idle",
        workspaceId: "wks-own",
        labels: { "bm.role": "orchestrator", "bm.orchestrator": "main" },
        createdAt: iso(T0),
      },
      { id: MANAGER, provider: "bm-manager", status: options.manager ?? "idle", workspaceId: WORKSPACE_ID, labels: { "bm.role": "manager", "bm.missionId": MISSION }, createdAt: iso(T0) },
      { id: OTHER_MANAGER, provider: "bm-manager", status: "idle", workspaceId: WORKSPACE_ID, labels: { "bm.role": "manager" }, createdAt: iso(T0) },
      {
        id: WORKER,
        provider: "bm-worker",
        status: options.worker ?? "idle",
        workspaceId: WORKSPACE_ID,
        labels: { "bm.role": "worker", "bm.requestId": REQUEST, "paseo.parent-agent-id": MANAGER },
        createdAt: iso(T0),
      },
      {
        id: REVIEWER,
        provider: "bm-reviewer",
        status: "idle",
        workspaceId: WORKSPACE_ID,
        labels: { "bm.role": "reviewer", "bm.requestId": REQUEST, "paseo.parent-agent-id": WORKER },
        createdAt: iso(T0),
      },
    ],
    workspaces: [{ id: WORKSPACE_ID, directory: "/work/invoice-app" }],
    config:
      options.aliases === false
        ? {}
        : { providers: { "bm-worker": { extends: provider, label: "Beads Worker" }, "bm-manager": { extends: provider, label: "Beads Manager" } } },
  });
}

function runnerOf(): CompactionRunner {
  return createCompactionRunner({ home: () => home, now: () => clock, queue, log: (line) => logs.push(line), redactEnv: { PASEO_PASSWORD: SECRET } });
}

/** A turn-ended event of `agentId`. */
const ended = (agentId: string = MANAGER) => ({ agent: { id: agentId }, turnId: "t", timeline: [] });

/** A turn of `record`'s agent recorded and handed to the runner (the collector's `onRecorded`). */
async function recorded(fake: FakePaseo<unknown>, record: TraceRecord, runner: CompactionRunner = runnerOf()): Promise<CompactionRunner> {
  await store(record);
  await runner.turnRecorded(ended(record.agentId), record, fake.paseo);
  return runner;
}

describe("the start: a Main's recorded turn crossing the owner's threshold, else nothing written (mission runtime design §3.1–§3.3)", () => {
  const nothingWritten = () => {
    expect(existsSync(compactionsFile())).toBe(false);
    noInterventionWritten();
  };

  it("judges a Main's turn by its real context — main.contextTokens, or main.contextShare where a window is reported — never a turn holding a compaction", () => {
    const settings = DEFAULT_COORDINATION_SETTINGS;
    expect(mainCrossingOf(mainTurn(10), settings)).toEqual({ figure: "contextTokens", value: 160_000, threshold: 150_000 });
    expect(mainCrossingOf(mainTurn(10, 160_000, "codex"), settings)).toMatchObject({ figure: "contextShare", threshold: 0.6 });
    expect(mainCrossingOf(lightTurn(10), settings)).toBeNull();
    // The XAI turn: 427,000 tokens read over a real context of 110,000 is no crossing.
    expect(mainCrossingOf(mainTurn(10, 110_000, "claude", { usage: usageOf("claude", 110_000, { cachedInputTokens: 426_000 }) }), settings)).toBeNull();
    expect(mainCrossingOf(mainTurn(10, 160_000, "claude", { evidence: [compactionEvidence(MANAGER, iso(T0 + 10 * MIN))] }), settings)).toBeNull();
    expect(crossingWordsOf({ figure: "contextTokens", value: 160_000, threshold: 150_000 })).toBe("its context reached 160,000 tokens (threshold 150,000)");
    expect(crossingWordsOf({ figure: "contextShare", value: 0.62, threshold: 0.6 })).toBe("its context filled 62 % of its window (threshold 60 %)");
  });

  it("starts nothing for a Reviewer's or a retired Orchestrator's turn, a Manager that is no open mission's Main, below the threshold, or for a turn holding a compaction", async () => {
    mission();
    const fake = daemon();
    const runner = runnerOf();
    await recorded(fake, agentTurn(REVIEWER, 10, "claude", { role: "reviewer" }, 900_000), runner);
    await recorded(fake, agentTurn(ORCHESTRATOR, 10, "claude", { role: "orchestrator" }, 900_000), runner);
    await recorded(fake, agentTurn(OTHER_MANAGER, 10, "claude", {}, 900_000), runner);
    await recorded(fake, lightTurn(11), runner);
    await recorded(fake, mainTurn(13, 160_000, "claude", { evidence: [compactionEvidence(MANAGER, iso(T0 + 13 * MIN))] }), runner);
    nothingWritten();
    expect(fake.sends).toEqual([]);
  });

  it("starts nothing for a Main whose mission is closed", async () => {
    mission();
    createMissionStore(home, { env: {}, now: () => clock }).update(MISSION, (current) => ({ ...current, state: "closed", closedAt: clock.toISOString() }));
    const fake = daemon();
    await recorded(fake, mainTurn(10));
    nothingWritten();
  });

  it("starts nothing when its provider cannot compact on request", async () => {
    mission();
    const fake = daemon({ aliases: false });
    await recorded(fake, mainTurn(10, 160_000, "claude", { usage: usageOf("claude", 160_000, { model: "mystery-1" }), runtime: { model: "mystery-1", thinkingOptionId: null, modeId: null, provider: "bm-manager" } }));
    nothingWritten();
  });

  it("starts one while one is pending, logged as no intervention; after it ran, the next crossing starts another — no cap for a Main", async () => {
    mission();
    const fake = daemon({ manager: "running" });
    const runner = await recorded(fake, mainTurn(10));
    const written = compactions().list();
    expect(written).toMatchObject([{ agentId: MANAGER, role: "manager", requestId: null, interventionId: null, state: "waiting", reason: "its context reached 160,000 tokens (threshold 150,000)" }]);
    // A second crossing turn while it waits: the same compaction, nothing more written.
    await recorded(fake, mainTurn(12), runner);
    expect(compactions().list()).toEqual(written);
    // Its /compact went out and the brief followed; three more crossings, each after the last ran, are compacted too.
    for (const minute of [14, 16, 18]) {
      for (const entry of compactions().list()) {
        compactions().update(entry.id, (current) => (current.state === "done" ? current : { ...current, state: "done", sentAt: clock.toISOString(), endedAt: clock.toISOString() }));
      }
      await recorded(fake, mainTurn(minute), runner);
    }
    expect(compactions().list().map((entry) => entry.state)).toEqual(["done", "done", "done", "waiting"]);
    noInterventionWritten();
  });
});

describe("a Worker is never compacted (ADR-053 decision 6: rollover keeps its session small)", () => {
  it("a Worker's turn far past any figure, with a report, starts nothing and sends nothing", async () => {
    mission();
    const fake = daemon();
    const heavyWorker = agentTurn(WORKER, 10, "claude", {
      usage: usageOf("claude", 900_000, { cachedInputTokens: 50_000_000 }),
      reports: [report({ agentId: WORKER, at: iso(T0 + 10 * MIN), requestId: REQUEST, phase: "beads-done" })],
    }, 900_000);
    await recorded(fake, heavyWorker);
    await recorded(fake, agentTurn(WORKER, 11, "codex", { usage: usageOf("codex", 250_000) }, 250_000));
    expect(existsSync(compactionsFile())).toBe(false);
    noInterventionWritten();
    expect(fake.sends).toEqual([]);
    expect(queue.pending(WORKER)).toEqual([]);
  });

  it("an older build's entry: a Worker's is left alone at its turns; a Manager's that is no Main ends off at its next turn, nothing sent", async () => {
    mission();
    const fake = daemon();
    const workerEntry = compactions().add({ workspaceId: WORKSPACE_ID, requestId: REQUEST, agentId: WORKER, role: "worker", provider: "claude", interventionId: null, reason: "older build" });
    const managerEntry = compactions().add({ workspaceId: WORKSPACE_ID, requestId: null, agentId: OTHER_MANAGER, role: "manager", provider: "claude", interventionId: null, reason: "older build" });
    const runner = runnerOf();
    await recorded(fake, agentTurn(WORKER, 10, "claude", { reports: [report({ agentId: WORKER, at: iso(T0 + 10 * MIN), requestId: REQUEST, phase: "finished" })] }), runner);
    expect(compactions().get(workerEntry.id)).toMatchObject({ state: "waiting", sentAt: null });
    await recorded(fake, agentTurn(OTHER_MANAGER, 11, "claude", {}, 100_000), runner);
    expect(compactions().get(managerEntry.id)).toMatchObject({ state: "dropped", ending: "off" });
    expect(compactions().get(workerEntry.id)).toMatchObject({ state: "waiting" });
    expect(fake.sends).toEqual([]);
  });
});

describe("the command per provider (design §G.5 Verified)", () => {
  it("Claude gets /compact with the fixed focus; Codex and OpenCode a bare /compact", () => {
    expect(compactCommandOf("claude")).toBe(`/compact ${COMPACT_FOCUS}`);
    expect(compactCommandOf("codex")).toBe("/compact");
    expect(compactCommandOf("opencode")).toBe("/compact");
    // The focus keeps what the design names and drops tool output, on one line.
    for (const part of ["owner's request", "every word the owner wrote", "decisions taken", "bead state", "open review findings", "files changed", "Drop: tool output"]) {
      expect(COMPACT_FOCUS).toContain(part);
    }
    expect(COMPACT_FOCUS).not.toContain("\n");
  });

  it.each([
    ["claude", `/compact ${COMPACT_FOCUS}`],
    ["codex", "/compact"],
    ["opencode", "/compact"],
  ] as const)("an idle %s Main with nothing queued gets its command at the end of its crossing turn, through the notice queue", async (provider, command) => {
    mission();
    const fake = daemon({ provider });
    await recorded(fake, mainTurn(10, 160_000, provider));
    expect(fake.sends).toEqual([{ id: MANAGER, text: command }]);
    expect(compactions().list()).toMatchObject([{ agentId: MANAGER, role: "manager", provider, state: "compacting", sentAt: clock.toISOString(), requestId: null, interventionId: null }]);
    // The send log keeps the agent, the time and the text's hash, never the text.
    expect(compactions().sent()).toEqual([{ agentId: MANAGER, at: clock.toISOString(), hash: sentTextHashOf(command), compactionId: compactions().list()[0]!.id }]);
    // A Main's in-place compaction is maintenance, not a coordination intervention; no model asked for it.
    noInterventionWritten();
    expect(fake.sends.filter((sent) => sent.id === ORCHESTRATOR)).toEqual([]);
  });

  it("the provider comes from the turn's model", async () => {
    mission();
    const fake = daemon({ aliases: false });
    await recorded(fake, mainTurn(10, 160_000, "codex"));
    expect(fake.sends).toEqual([{ id: MANAGER, text: "/compact" }]);
    expect(compactions().list()[0]).toMatchObject({ provider: "codex" });
  });
});

describe("the sequence (design §G.5): idle with nothing queued, the /compact once, the brief after the compaction, never into a running turn", () => {
  it("a running Main waits; held past its moment it is dropped; its next idle turn end sends the /compact once; the brief follows the completed compaction", async () => {
    mission();
    const fake = daemon({ manager: "running" });
    // Its crossing turn: the compaction starts; the Main runs, so the queue holds the /compact.
    const runner = await recorded(fake, mainTurn(10));
    expect(fake.sends).toEqual([]);
    const [waiting] = compactions().list();
    expect(waiting).toMatchObject({ state: "waiting", sentAt: null });
    expect(queue.pending(MANAGER)).toEqual([{ kind: `${COMPACT_BATCH_NAME}:${waiting!.id}`, text: compactCommandOf("claude") }]);
    // Held past its moment, it is dropped at that turn's end and waits for the next idle moment.
    fake.byId(MANAGER)!.status = "idle";
    clock = new Date(T0 + 30 * MIN + SAFE_SEND_MS + 1);
    await queue.turnEnded({ agent: { id: MANAGER } }, fake.paseo);
    expect(fake.sends).toEqual([]);
    expect(compactions().list()[0]).toMatchObject({ state: "waiting" });

    // The next turn end, idle with nothing queued: the /compact goes, once.
    clock = new Date(T0 + 40 * MIN);
    await runner.turnRecorded(ended(), lightTurn(40), fake.paseo);
    expect(fake.sends).toEqual([{ id: MANAGER, text: compactCommandOf("claude") }]);
    expect(compactions().list()[0]).toMatchObject({ state: "compacting", sentAt: clock.toISOString() });
    // One send-log entry for it, at the moment it went out (its held attempt moved, not doubled).
    expect(compactions().sent()).toMatchObject([{ agentId: MANAGER, at: clock.toISOString(), hash: sentTextHashOf(compactCommandOf("claude")) }]);

    // The compaction's turn ends with the item still loading: no brief yet, nothing more sent.
    fake.byId(MANAGER)!.status = "idle";
    clock = new Date(T0 + 41 * MIN);
    await runner.turnRecorded(ended(), mainTurn(41, 20_000), fake.paseo);
    expect(fake.sends).toHaveLength(1);

    // The completed compaction item: the BM-STATE brief goes, after it, and the compaction is done.
    clock = new Date(T0 + 42 * MIN);
    await runner.turnRecorded(ended(), compactedTurn(42), fake.paseo);
    expect(fake.sends.map((sent) => [sent.id, sent.text.split("\n")[0]])).toEqual([
      [MANAGER, compactCommandOf("claude")],
      [MANAGER, STATE_NOTICE_MARKER],
    ]);
    expect(compactions().list()[0]).toMatchObject({ state: "done", compactedAt: iso(T0 + 42 * MIN), briefAt: clock.toISOString() });
    // The brief is logged too; nothing went to a Worker, the Reviewer or the Orchestrator.
    expect(compactions().sent().map((sent) => sent.hash)).toEqual([sentTextHashOf(compactCommandOf("claude")), sentTextHashOf(fake.sends[1]!.text)]);
    // A later turn below its threshold sends nothing more; one crossing again starts the next compaction.
    fake.byId(MANAGER)!.status = "idle";
    await runner.turnRecorded(ended(), lightTurn(45), fake.paseo);
    expect(fake.sends).toHaveLength(2);
    await runner.turnRecorded(ended(), mainTurn(46), fake.paseo);
    expect(fake.sends.map((sent) => sent.text.split("\n")[0])).toEqual([compactCommandOf("claude"), STATE_NOTICE_MARKER, compactCommandOf("claude")]);
    expect(compactions().list().map((entry) => entry.state)).toEqual(["done", "compacting"]);
  });

  it("a /compact held while the Main turned busy is replaced, not doubled, at its next idle turn end", async () => {
    mission();
    const fake = daemon({ manager: "running" });
    const runner = await recorded(fake, mainTurn(10));
    expect(queue.pending(MANAGER)).toHaveLength(1);
    // Its next turn end, idle: the runner looks first; the held one is replaced and the /compact goes once.
    fake.byId(MANAGER)!.status = "idle";
    clock = new Date(T0 + 50 * MIN);
    await runner.turnRecorded(ended(), lightTurn(50), fake.paseo);
    await queue.turnEnded({ agent: { id: MANAGER } }, fake.paseo);
    expect(fake.sends).toEqual([{ id: MANAGER, text: compactCommandOf("claude") }]);
    expect(queue.pending(MANAGER)).toEqual([]);
    expect(compactions().list()[0]).toMatchObject({ state: "compacting", sentAt: clock.toISOString() });
  });

  it("a Codex Main compacts in a turn of its own: the brief follows that turn's completed item", async () => {
    mission();
    const fake = daemon({ provider: "codex" });
    const runner = await recorded(fake, mainTurn(10, 160_000, "codex"));
    expect(fake.sends).toEqual([{ id: MANAGER, text: "/compact" }]);
    fake.byId(MANAGER)!.status = "idle";
    clock = new Date(T0 + 31 * MIN);
    const autonomous = mainTurn(31, 20_000, "codex", { turnId: "autonomous-b94b2632", evidence: [compactionEvidence(MANAGER, iso(T0 + 31 * MIN))] });
    await runner.turnRecorded(ended(), autonomous, fake.paseo);
    expect(fake.sends.map((sent) => sent.text.split("\n")[0])).toEqual(["/compact", STATE_NOTICE_MARKER]);
  });

  it("an idle Main with a notice queued for it waits; at a later turn end with none queued, the /compact goes", async () => {
    mission();
    const fake = daemon();
    const runner = runnerOf();
    await queue.enqueue(MANAGER, "BM-TEST", "BM-TOOLS a notice first", fake.paseo as never);
    expect(fake.sends).toEqual([{ id: MANAGER, text: "BM-TOOLS a notice first" }]);
    // Something is still queued for it: the notice queue holds a second one while it runs.
    fake.byId(MANAGER)!.status = "running";
    await queue.enqueue(MANAGER, "BM-OTHER", "BM-SETTINGS second", fake.paseo as never);
    fake.byId(MANAGER)!.status = "idle";
    await recorded(fake, mainTurn(10), runner);
    expect(compactions().list()).toMatchObject([{ agentId: MANAGER, state: "waiting" }]);
    expect(fake.sends).toHaveLength(1);
    // The queued notice goes at its turn end; the next one, with nothing queued, sends the /compact.
    await queue.turnEnded({ agent: { id: MANAGER } }, fake.paseo);
    expect(fake.sends.map((sent) => sent.text)).toEqual(["BM-TOOLS a notice first", "BM-SETTINGS second"]);
    fake.byId(MANAGER)!.status = "idle";
    clock = new Date(T0 + 35 * MIN);
    await runner.turnRecorded(ended(), lightTurn(35), fake.paseo);
    expect(fake.sends.map((sent) => sent.text)).toEqual(["BM-TOOLS a notice first", "BM-SETTINGS second", compactCommandOf("claude")]);
    expect(compactions().list()).toMatchObject([{ agentId: MANAGER, role: "manager", requestId: null, state: "compacting" }]);
  });

  it("no longer the mission's Main while it waits: dropped at the next turn end, nothing sent; waiting past its bound, or compacting past its bound, ends it", async () => {
    mission();
    const fake = daemon({ manager: "running" });
    const runner = await recorded(fake, mainTurn(10));
    expect(compactions().list()).toMatchObject([{ state: "waiting" }]);
    // ADR-053 decision 8: a Main's compaction is a constant (on); an agent that is no open mission's Main is not compacted.
    expect(createMissionStore(home).setMain(MISSION, "agent-other-main", "owner").ok).toBe(true);
    queue.clear();
    fake.byId(MANAGER)!.status = "idle";
    await runner.turnRecorded(ended(), lightTurn(32), fake.paseo);
    expect(fake.sends).toEqual([]);
    expect(compactions().list()[0]).toMatchObject({ state: "dropped", ending: "off" });

    // The Main again: the next crossing turn starts a new one; with no idle moment within its bound it is dropped, and the next starts again.
    expect(createMissionStore(home).setMain(MISSION, MANAGER, "owner").ok).toBe(true);
    fake.byId(MANAGER)!.status = "running";
    await recorded(fake, mainTurn(33), runner);
    expect(compactions().list()).toHaveLength(2);
    queue.clear();
    clock = new Date(clock.getTime() + SAFE_POINT_WAIT_MS + 1);
    expect(compactions().expire()).toMatchObject([{ state: "dropped", ending: "no-safe-point" }]);
    await recorded(fake, mainTurn(100), runner);
    expect(compactions().list()).toHaveLength(3);
    queue.clear();
    // Sent, and no compaction seen within its bound: failed.
    const sent = compactions().list().at(-1)!;
    compactions().update(sent.id, (current) => ({ ...current, state: "compacting", sentAt: clock.toISOString() }));
    clock = new Date(clock.getTime() + COMPACTION_WAIT_MS + 1);
    await runner.turnRecorded(ended(), lightTurn(200), fake.paseo);
    expect(compactions().get(sent.id)).toMatchObject({ state: "failed", ending: "no-compaction" });
    expect(fake.sends).toEqual([]);
  });
});

describe("the maintenance ceiling (delivery line design §6.6)", () => {
  const firstLines = (fake: FakePaseo<unknown>) => fake.sends.map((sent) => sent.text.split("\n")[0]);
  /** Two deliveries queued for the Main while it runs; then it is idle. */
  async function queuedItems(fake: FakePaseo<unknown>): Promise<void> {
    fake.byId(MANAGER)!.status = "running";
    await queue.enqueue(MANAGER, "BM-DELIVERY:a", "BM-DELIVERY a", fake.paseo as never);
    await queue.enqueue(MANAGER, "BM-DELIVERY:b", "BM-DELIVERY b", fake.paseo as never);
    fake.byId(MANAGER)!.status = "idle";
  }

  it("at twice its threshold the /compact goes at that turn end with items queued, ahead of them; BM-STATE goes first after the compaction, then the items", async () => {
    mission();
    const fake = daemon();
    await queuedItems(fake);
    const runner = await recorded(fake, heavyTurn(10));
    expect(fake.sends).toEqual([{ id: MANAGER, text: compactCommandOf("claude") }]);
    expect(queue.pending(MANAGER).map((notice) => notice.kind)).toEqual(["BM-DELIVERY:a", "BM-DELIVERY:b"]);
    expect(compactions().list()).toMatchObject([{ state: "compacting" }]);
    // The compaction's turn: the brief goes before what waited.
    fake.byId(MANAGER)!.status = "idle";
    clock = new Date(T0 + 32 * MIN);
    await runner.turnRecorded(ended(), compactedTurn(32), fake.paseo);
    expect(firstLines(fake)).toEqual([compactCommandOf("claude"), STATE_NOTICE_MARKER]);
    // Then the items, in order, one turn apart.
    for (let n = 0; n < 2; n += 1) {
      fake.byId(MANAGER)!.status = "idle";
      await queue.turnEnded({ agent: { id: MANAGER } }, fake.paseo);
    }
    expect(firstLines(fake)).toEqual([compactCommandOf("claude"), STATE_NOTICE_MARKER, "BM-DELIVERY a", "BM-DELIVERY b"]);
  });

  it("below it, with items queued, it still waits", async () => {
    mission();
    const fake = daemon();
    await queuedItems(fake);
    // 160,000: over the threshold, under twice it.
    const runner = await recorded(fake, mainTurn(10));
    expect(fake.sends).toEqual([]);
    await runner.turnRecorded(ended(), mainTurn(12), fake.paseo);
    expect(fake.sends).toEqual([]);
    expect(compactions().list()).toMatchObject([{ state: "waiting" }]);
  });

  it("waiting 30 minutes, half its window, it goes at the next turn end, ahead of what is queued", async () => {
    expect(MAINTENANCE_WAIT_MS.compact).toBe(30 * MIN);
    expect(MAINTENANCE_WAIT_MS.compact).toBe(SAFE_POINT_WAIT_MS / 2);
    mission();
    const fake = daemon();
    await queuedItems(fake);
    const runner = await recorded(fake, mainTurn(10));
    clock = new Date(T0 + 59 * MIN);
    await runner.turnRecorded(ended(), lightTurn(59), fake.paseo);
    expect(fake.sends).toEqual([]);
    clock = new Date(T0 + 60 * MIN);
    await runner.turnRecorded(ended(), lightTurn(60), fake.paseo);
    expect(fake.sends).toEqual([{ id: MANAGER, text: compactCommandOf("claude") }]);
    expect(queue.pending(MANAGER).map((notice) => notice.kind)).toEqual(["BM-DELIVERY:a", "BM-DELIVERY:b"]);
  });

  it("queued at its ceiling behind a notice sent at that turn end, the /compact still goes at the next turn end, past SAFE_SEND_MS", async () => {
    mission();
    // The queue ran first at this turn end and started another turn: the Main reads running.
    const fake = daemon({ manager: "running" });
    await recorded(fake, heavyTurn(10));
    const [entry] = compactions().list();
    expect(entry).toMatchObject({ state: "waiting", ceilingAt: clock.toISOString() });
    expect(queue.pending(MANAGER).map((notice) => notice.kind)).toEqual([`${COMPACT_BATCH_NAME}:${entry!.id}`]);
    clock = new Date(clock.getTime() + SAFE_SEND_MS + 2 * MIN);
    fake.byId(MANAGER)!.status = "idle";
    await queue.turnEnded({ agent: { id: MANAGER } }, fake.paseo);
    expect(fake.sends).toEqual([{ id: MANAGER, text: compactCommandOf("claude") }]);
    expect(compactions().list()).toMatchObject([{ state: "compacting" }]);
  });

  it("reached once, its ceiling holds until it runs: a lighter next turn with items queued still sends it first", async () => {
    mission();
    const fake = daemon({ manager: "running" });
    const runner = await recorded(fake, heavyTurn(10));
    // A reload forgets the queued /compact; deliveries queue meanwhile.
    queue.clear();
    await queuedItems(fake);
    clock = new Date(clock.getTime() + MIN);
    // 160,000: under twice the threshold.
    await runner.turnRecorded(ended(), mainTurn(12), fake.paseo);
    expect(fake.sends).toEqual([{ id: MANAGER, text: compactCommandOf("claude") }]);
    expect(queue.pending(MANAGER).map((notice) => notice.kind)).toEqual(["BM-DELIVERY:a", "BM-DELIVERY:b"]);
  });

  it("the ceiling factor is a constant, 2 (ADR-053 decision 8): the key is refused and a stored 3 is not read", async () => {
    expect(() => createCoordinationStore(home).set({ key: "maintenance.ceilingFactor", value: 3 })).toThrow("maintenance.ceilingFactor is no longer a setting: it is fixed at 2");
    mkdirSync(join(home, "coordination"), { recursive: true });
    writeFileSync(join(home, "coordination", "settings.json"), JSON.stringify({ version: 1, maintenance: { ceilingFactor: 3 } }));
    mission();
    const fake = daemon();
    await queuedItems(fake);
    // 310,000 is past twice 150,000: sent at once, ahead of the queued deliveries.
    await recorded(fake, heavyTurn(10));
    expect(fake.sends.map((sent) => sent.text)).toEqual([compactCommandOf("claude")]);
  });
});

describe("the BM-STATE brief, from the stores (design §G.5 step 4, mission runtime design §2.2)", () => {
  const mainEntry = () => compactions().add({ workspaceId: WORKSPACE_ID, requestId: null, agentId: MANAGER, role: "manager", provider: "claude", interventionId: null, reason: "" });

  it("a Main's renders its open mission's state after the intro, with no word a reader takes as a stop", async () => {
    mission("Invoices", "Bill every customer");
    createMissionRoster(home).add(MISSION, { requestId: REQUEST, workspaceId: WORKSPACE_ID, topic: "Fix the date format", workerId: WORKER });
    const brief = stateBriefOf(mainEntry(), home, { PASEO_PASSWORD: SECRET });
    expect(isPluginNotice(brief)).toBe(true);
    const lines = brief.split("\n");
    expect(lines[0]).toBe(STATE_NOTICE_MARKER);
    expect(lines[1]).toMatch(/^From the paseo-bm plugin, not the owner: your context was just compacted/);
    expect(lines[1]).toContain("reply `noted` in one line and end this turn");
    expect(lines[1]).not.toMatch(/\b(stop|halt|pause|cancel|wait)\b/i);
    expect(lines[2]).toBe("role: manager, the Main of mission INV");
    expect(lines[3]).toMatch(new RegExp(`^Mission INV — Invoices \\(${MISSION}\\), open; Main ${MANAGER}\\.`));
    expect(brief).toContain(`- ${REQUEST} in `);
    expect(brief).toContain("asked: Fix the date format");
    expect(brief.length).toBeLessThanOrEqual(STATE_BRIEF_MAX_CHARS);
  });

  it("a Manager's that is no open mission's Main lists its newest requests and the owner's newest words, never as a request id the collector would take", async () => {
    await store(
      agentTurn(MANAGER, 1, "claude", { requestId: REQUEST, sent: [msg(MANAGER, iso(T0 + MIN), "Fix the date format.", "user")] }),
      agentTurn(MANAGER, 5, "claude", { requestId: REQUEST, reports: [report({ at: iso(T0 + 5 * MIN), requestId: REQUEST, phase: "received" })] }),
      agentTurn(WORKER, 6, "claude"),
    );
    const entry = compactions().add({ workspaceId: WORKSPACE_ID, requestId: null, agentId: MANAGER, role: "manager", provider: "codex", interventionId: null, reason: "" });
    const brief = stateBriefOf(entry, home, {});
    expect(brief.split("\n").slice(2)).toEqual([
      "role: manager",
      "requests (newest first):",
      `- ${REQUEST}: received, Worker ${WORKER}, open decisions 0; asked: Fix the date format.`,
      "ownerSaid (newest last):",
      `- ${iso(T0 + MIN)}: Fix the date format.`,
    ]);
    expect(brief).not.toMatch(/requestId\s*:/);
  });

  it("the fallback masks the owner's words", async () => {
    await store(agentTurn(MANAGER, 1, "claude", { requestId: REQUEST, sent: [msg(MANAGER, iso(T0 + MIN), `Sửa định dạng ngày, mật khẩu ${SECRET}`, "user")] }));
    const brief = stateBriefOf(mainEntry(), home, { PASEO_PASSWORD: SECRET });
    expect(brief).toContain("Sửa định dạng ngày, mật khẩu [redacted]");
    expect(brief).not.toContain(SECRET);
  });

  it("is at most 6,000 characters, whatever the stores hold", async () => {
    const long = "x".repeat(1_500);
    mission(`Invoices ${long}`, long);
    for (let n = 0; n < 40; n += 1) {
      const requestId = `req-20260930T1${String(n).padStart(5, "0")}Z`;
      createMissionRoster(home).add(MISSION, { requestId, workspaceId: WORKSPACE_ID, topic: `${n} ${long}`, workerId: `${WORKER}-${n}` });
    }
    const brief = stateBriefOf(mainEntry(), home, {});
    expect(brief.length).toBeLessThanOrEqual(STATE_BRIEF_MAX_CHARS);
    expect(brief.startsWith(`${STATE_NOTICE_MARKER}\n`)).toBe(true);
    // The fallback too.
    await store(...Array.from({ length: 8 }, (_, n) => agentTurn(OTHER_MANAGER, n + 1, "claude", { requestId: `req-20260930T10000${n}Z`, sent: [msg(OTHER_MANAGER, iso(T0 + (n + 1) * MIN), `${n} ${long}`, "user")] })));
    const fallback = stateBriefOf(compactions().add({ workspaceId: WORKSPACE_ID, requestId: null, agentId: OTHER_MANAGER, role: "manager", provider: "claude", interventionId: null, reason: "" }), home, {});
    expect(fallback.length).toBeLessThanOrEqual(STATE_BRIEF_MAX_CHARS);
  });
});

describe("the send log: the plugin's /compact is never the owner's words (design §G.5 Verified)", () => {
  it("matches the agent, the text's hash and the time; a leading /compact alone decides nothing", () => {
    const at = iso(T0);
    const log = [{ agentId: WORKER, at, hash: sentTextHashOf("/compact"), compactionId: "c-1" }];
    expect(isPluginSent(log, WORKER, "/compact", iso(T0 + 1_000))).toBe(true);
    expect(isPluginSent(log, WORKER, " /compact \n", iso(T0 + 1_000))).toBe(true);
    // Another agent, another text, or long after it: the owner's.
    expect(isPluginSent(log, MANAGER, "/compact", iso(T0 + 1_000))).toBe(false);
    expect(isPluginSent(log, WORKER, "/compact keep the tests", iso(T0 + 1_000))).toBe(false);
    expect(isPluginSent(log, WORKER, "/compact", iso(T0 + SEND_LOG_MATCH.afterMs + 1))).toBe(false);
    expect(isPluginSent(log, WORKER, "/compact", iso(T0 - SEND_LOG_MATCH.beforeMs - 1))).toBe(false);
    expect(isPluginSent([], WORKER, "/compact", at)).toBe(false);
    // A missing log or data folder reads as empty.
    expect(pluginSentMatcher(null)(WORKER, "/compact", at)).toBe(false);
    expect(pluginSentMatcher(join(root, "nowhere"))(WORKER, "/compact", at)).toBe(false);
  });

  it.each(["claude", "codex"] as const)(
    "the collector records the plugin's %s /compact as the plugin's, and the same text typed by the owner — no log entry — as the owner's",
    async (provider) => {
      mission();
      const fake = daemon({ provider });
      await recorded(fake, mainTurn(10, 160_000, provider));
      const command = compactCommandOf(provider);
      expect(fake.sends).toEqual([{ id: MANAGER, text: command }]);
      // As the Paseo app and the SDK store it: a user_message with a clientMessageId.
      const event = (agentId: string) =>
        ({
          agent: { id: agentId, workspaceId: WORKSPACE_ID, parentAgentId: null, provider: "bm-manager", cwd: "/work/invoice-app", title: null },
          turnId: null,
          outcome: { kind: "completed" },
          timeline: [{ type: "user_message", text: command, messageId: "m1", clientMessageId: "c1" }],
        }) as never;
      const plugin = await buildRecord(event(MANAGER), { location: location(), now: () => new Date(clock.getTime() + 20_000) });
      expect(plugin?.record.sent).toMatchObject([{ text: command, origin: "agent" }]);
      // The owner types the same text: to another agent, or hours later — no log entry matches.
      const other = await buildRecord(event(OTHER_MANAGER), { location: location(), now: () => new Date(clock.getTime() + 20_000) });
      expect(other?.record.sent).toMatchObject([{ text: command, origin: "user" }]);
      const later = await buildRecord(event(MANAGER), { location: location(), now: () => new Date(clock.getTime() + 3 * 3_600_000) });
      expect(later?.record.sent).toMatchObject([{ text: command, origin: "user" }]);
      // With no send log at all it is the owner's too.
      const elsewhere = await buildRecord(event(MANAGER), { location: { tracesDir: join(root, "elsewhere", "traces") }, now: () => clock });
      expect(elsewhere?.record.sent).toMatchObject([{ text: command, origin: "user" }]);
    },
  );
});
