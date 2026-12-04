import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconstructTraces, type AgentFacts } from "../plugin/server/traces";
import { beadActionsOf, totalMsOf } from "../plugin/server/trace-timing";
import { summariseUsage, usageByModelOf, usageOfAgent, usageOfTrace } from "../plugin/server/trace-usage";
import { paginate, summarise, userMessagesOf } from "../plugin/server/trace-views";
import { priceUsage } from "../plugin/server/cost";
import { handleTracesList } from "../plugin/server/dashboard-rpc";
import type { DashboardPaseo } from "../plugin/server/paseo-directory";
import { appendRecord, clearTraceStoreCache } from "../plugin/server/trace-store";
import { clearBeadsCache } from "../plugin/server/beads-store";
import { TRACE_STORE_SCHEMA_VERSION, type TraceRecord } from "../plugin/shared/contracts";
import { fakePaseo } from "./helpers/fake-paseo";

/**
 * WP-206.1.2: timing, bead detail, summaries, pagination and the read RPCs.
 *
 * The rules under test: a running turn has no total, a missing mark is null and
 * never zero, and a bead claim carries the confidence of whatever produced it.
 */

const WS = "wks_1";
const MANAGER = "agent-manager";
let home: string;
let workspace: string;

/** The shared fake SDK with these agents and workspaces (the one at `workspace` by default); it honours the list filter, like the daemon. */
const daemonWith = (agents: Array<Record<string, unknown> & { id: string }>, workspaces: Array<Record<string, unknown>> = [{ id: WS, directory: workspace }]) =>
  fakePaseo<DashboardPaseo>({ agents, workspaces }).paseo;

function record(overrides: Partial<TraceRecord> = {}): TraceRecord {
  return {
    v: TRACE_STORE_SCHEMA_VERSION,
    kind: "turn",
    at: "2026-09-16T10:00:00.000Z",
    workspaceId: WS,
    agentId: MANAGER,
    role: "manager",
    turnId: "turn-1",
    requestId: "req-A",
    parentAgentId: null,
    agentCreatedAt: null,
    startedAt: "2026-09-16T10:00:00.000Z",
    endedAt: "2026-09-16T10:00:20.000Z",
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

const msg = (text: string, at = "2026-09-16T10:00:00.000Z") => ({ agentId: MANAGER, at, text, truncated: false });

function report(overrides: Record<string, unknown> = {}) {
  return {
    agentId: "w1",
    at: "2026-09-16T10:10:00.000Z",
    requestId: "req-A",
    phase: "finished" as const,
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
    ...overrides,
  };
}

function agent(overrides: Partial<AgentFacts> & { id: string }): AgentFacts {
  return {
    role: "worker",
    status: "idle",
    parentAgentId: MANAGER,
    createdAt: "2026-09-16T10:00:10.000Z",
    requestIdLabel: "req-A",
    batchIdLabel: null,
    archived: false,
    ...overrides,
  };
}

function trace(records: TraceRecord[], agents: AgentFacts[]) {
  const built = reconstructTraces({ records, agents });
  return { trace: built[0]!, agents: new Map(agents.map((a) => [a.id, a])) };
}

const baseRecords = () => [
  record({ sent: [msg("thêm màn hình báo cáo")] }),
  record({
    agentId: "w1",
    role: "worker",
    turnId: "w-turn",
    at: "2026-09-16T10:10:00.000Z",
    startedAt: "2026-09-16T10:00:30.000Z",
    endedAt: "2026-09-16T10:10:00.000Z",
    reports: [report()],
  }),
];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bm-detail-"));
  workspace = join(home, "repo");
  mkdirSync(join(workspace, ".beads"), { recursive: true });
  // From 0.4.0 the store is found with `resolveDataHome`, so the folder is
  // named here rather than through the plugin path in the fake configuration.
  process.env["PASEO_BM_HOME"] = home;
  clearTraceStoreCache();
  clearBeadsCache();
});

afterEach(() => {
  delete process.env["PASEO_BM_HOME"];
  rmSync(home, { recursive: true, force: true });
});

describe("timing", () => {
  it("measures the total from the request to the last activity", () => {
    const { trace: built } = trace(baseRecords(), [agent({ id: "w1" })]);
    expect(totalMsOf(built)).toBe(600_000);
  });

  it("returns null while anything is still running, instead of measuring against now", () => {
    const { trace: built } = trace(baseRecords(), [agent({ id: "w1", status: "running" })]);
    expect(built.state).toBe("running");
    expect(totalMsOf(built)).toBeNull();
  });
});

describe("bead actions and confidence", () => {
  it("is exact when a report names the beads", () => {
    const records = [
      record({ sent: [msg("x")] }),
      record({
        agentId: "w1",
        role: "worker",
        at: "2026-09-16T10:10:00.000Z",
        reports: [report({ beadsCreated: ["bm-a1"], beadsClosed: ["bm-a1"], beadsReady: ["bm-b2"] })],
      }),
    ];
    const { trace: built } = trace(records, [agent({ id: "w1" })]);
    const actions = beadActionsOf(built);
    expect(actions.created).toEqual({ ids: ["bm-a1"], confidence: "exact" });
    expect(actions.closed.ids).toEqual(["bm-a1"]);
    expect(actions.ready.ids).toEqual(["bm-b2"]);
    expect(actions.evidenceById.get("bm-a1")?.[0]?.kind).toBe("report");
  });

  it("is inferred when only a br command was seen", () => {
    const records = [
      record({ sent: [msg("x")] }),
      record({
        agentId: "w1",
        role: "worker",
        at: "2026-09-16T10:10:00.000Z",
        evidence: [
          { kind: "shell", detail: "br update bm-c3 --status=in_progress", agentId: "w1", at: "2026-09-16T10:09:00.000Z" },
        ],
      }),
    ];
    const { trace: built } = trace(records, [agent({ id: "w1" })]);
    const actions = beadActionsOf(built);
    expect(actions.updated).toEqual({ ids: ["bm-c3"], confidence: "inferred" });
    expect(actions.evidenceById.get("bm-c3")?.[0]?.kind).toBe("shell");
  });

  it("takes ready from the latest report, since ready is a state (delta 20260917-workflow-skills §5.2)", () => {
    const records = [
      record({ sent: [msg("x")] }),
      record({
        agentId: "w1",
        role: "worker",
        turnId: "w-1",
        at: "2026-09-16T10:10:00.000Z",
        reports: [report({ phase: "beads-done", at: "2026-09-16T10:10:00.000Z", beadsCreated: ["bm-a1", "bm-a2", "bm-a3"], beadsReady: ["bm-a1", "bm-a2", "bm-a3"] })],
      }),
      record({
        agentId: "w1",
        role: "worker",
        turnId: "w-2",
        at: "2026-09-16T10:30:00.000Z",
        reports: [report({ phase: "finished", at: "2026-09-16T10:30:00.000Z", beadsClosed: ["bm-a1", "bm-a2", "bm-a3"] })],
      }),
    ];
    const { trace: built } = trace(records, [agent({ id: "w1" })]);
    const actions = beadActionsOf(built);
    expect(actions.ready).toEqual({ ids: [], confidence: "exact" });
    expect(actions.created.ids).toHaveLength(3);
    expect(actions.closed.ids).toHaveLength(3);
  });

  it("keeps ready from a beads-done report when nothing came after it", () => {
    const records = [
      record({ sent: [msg("x")] }),
      record({
        agentId: "w1",
        role: "worker",
        at: "2026-09-16T10:10:00.000Z",
        reports: [report({ phase: "beads-done", beadsReady: ["bm-a1", "bm-a2", "bm-a3"] })],
      }),
    ];
    const { trace: built } = trace(records, [agent({ id: "w1" })]);
    expect(beadActionsOf(built).ready).toEqual({ ids: ["bm-a1", "bm-a2", "bm-a3"], confidence: "exact" });
  });

  it("marks a count inferred when its list was reported incomplete, and only that count (delta 20260917-workflow-skills §5.1)", () => {
    const records = [
      record({ sent: [msg("x")] }),
      record({
        agentId: "w1",
        role: "worker",
        at: "2026-09-16T10:10:00.000Z",
        reports: [report({ beadsCreated: ["bm-a1"], beadsClosed: ["bm-a1"], incompleteFields: ["beadsCreated"] })],
      }),
    ];
    const { trace: built } = trace(records, [agent({ id: "w1" })]);
    const actions = beadActionsOf(built);
    expect(actions.created).toEqual({ ids: ["bm-a1"], confidence: "inferred" });
    expect(actions.closed.confidence).toBe("exact");
    expect(actions.updated.confidence).toBe("exact");
    expect(actions.ready.confidence).toBe("exact");
  });

  it("is unknown when there is neither a report nor a command", () => {
    const { trace: built } = trace([record({ sent: [msg("x")] })], []);
    const actions = beadActionsOf(built);
    expect(actions.created).toEqual({ ids: [], confidence: "unknown" });
  });

  /**
   * WP-214 acceptance, defect 7: the real `br` lines below made one request
   * that created one bead and closed it report 2 created and 6 closed, with
   * `single-line`, `non-empty`, `bm-reviewer` and `gpt-5.6-sol` among the ids.
   *
   * Every string here is verbatim from
   * `~/.paseo-bm/traces/wks_1a215b77cbcfd5e7/events-202609.jsonl`.
   */
  describe("a bead id is a positional argument, not any hyphenated word on the line", () => {
    const shell = (detail: string) => ({
      kind: "shell" as const,
      detail,
      agentId: "w1",
      at: "2026-09-16T10:09:00.000Z",
    });

    const fromCommands = (details: string[]) => {
      const records = [
        record({ sent: [msg("x")] }),
        record({
          agentId: "w1",
          role: "worker",
          at: "2026-09-16T10:10:00.000Z",
          evidence: details.map(shell),
        }),
      ];
      const { trace: built } = trace(records, [agent({ id: "w1" })]);
      return beadActionsOf(built);
    };

    it("ignores the label list of br create, which names no id at all", () => {
      const actions = fromCommands([
        'br create "Them docstring cho ham format_date" -t task -p 2 -l "feature:format-date,component:invoice"',
      ]);
      expect(actions.created.ids).toEqual([]);
      // A create still happened, so the count is an inference, not a denial.
      expect(actions.created.confidence).toBe("inferred");
    });

    it("ignores the prose of a --reason and keeps only the bead being closed", () => {
      const actions = fromCommands([
        'br close repo-37g -r "Acceptance criteria met. Added a single-line docstring \\"Format a date value as a dd/mm/yyyy string.\\" to format_date in src/invoice.py, reviewed by bm-reviewer gpt-5.6-sol, non-empty and one-line."',
      ]);
      expect(actions.closed.ids).toEqual(["repo-37g"]);
    });

    it("reads the id of br update before its flags", () => {
      expect(fromCommands(['br update repo-37g -d "$(cat <<\'EOF\' ## Objective ... EOF)"']).updated.ids).toEqual([
        "repo-37g",
      ]);
      expect(fromCommands(["br update repo-37g -s in_progress"]).updated.ids).toEqual(["repo-37g"]);
    });

    it("does not treat a help page as an action", () => {
      const actions = fromCommands(["br create --help 2>&1 | head -40", "br close --help 2>&1 | head -25"]);
      expect(actions.created.ids).toEqual([]);
      expect(actions.created.confidence).toBe("unknown");
    });
  });

  it("is an exact empty list when a finished report says none", () => {
    const records = [
      record({ sent: [msg("x")] }),
      record({ agentId: "w1", role: "worker", at: "2026-09-16T10:10:00.000Z", reports: [report({ beadsCreated: [] })] }),
    ];
    const { trace: built } = trace(records, [agent({ id: "w1" })]);
    // This is the only shape that lets the UI say "this request created no beads".
    expect(beadActionsOf(built).created).toEqual({ ids: [], confidence: "exact" });
  });
});

describe("usage", () => {
  it("sums tokens and leaves the price to WP-209", () => {
    const usage = { inputTokens: 10, cachedInputTokens: 5, outputTokens: 2, costUsd: null, costBasis: "unavailable" as const, model: "claude-opus-5", pricesUpdatedAt: null };
    const records = [
      record({ sent: [msg("x")], usage }),
      record({ agentId: "w1", role: "worker", at: "2026-09-16T10:10:00.000Z", usage }),
    ];
    const { trace: built } = trace(records, [agent({ id: "w1" })]);
    expect(summariseUsage(built)).toMatchObject({
      inputTokens: 20,
      cachedInputTokens: 10,
      outputTokens: 4,
      costUsd: null,
      costBasis: "unavailable",
      model: "claude-opus-5",
    });
  });

  describe("Codex's cached tokens, which its input already holds (run note 2026-09-30 §4)", () => {
    const codexTurn = { inputTokens: 400_000, cachedInputTokens: 300_000, outputTokens: 3_000, costUsd: null, costBasis: "unavailable" as const, model: "gpt-5.6-sol", pricesUpdatedAt: null };

    it("sums a Codex turn's input without its cached part, so nothing is counted twice", () => {
      const { trace: built } = trace([record({ sent: [msg("x")], usage: codexTurn })], []);
      expect(summariseUsage(built)).toMatchObject({ inputTokens: 100_000, cachedInputTokens: 300_000, outputTokens: 3_000 });
    });

    it("prices a Codex turn's cached part at the cache rate only", () => {
      const listed = new Map([["gpt-5.6-sol", { price: { inputUsdPerMTok: 2, cacheReadUsdPerMTok: 0.2, outputUsdPerMTok: 10 }, updatedAt: "2026-10-02" }]]);
      const { trace: built } = trace([record({ sent: [msg("x")], usage: codexTurn })], []);
      // 100k fresh × $2 + 300k cached × $0.2 + 3k out × $10 = $0.2 + $0.06 + $0.03.
      expect(usageOfTrace(built, (usage) => priceUsage(usage, listed)).usage.costUsd).toBe(0.29);
    });

    it("keeps a Claude turn's input as reported: Claude counts the cache apart", () => {
      const claudeTurn = { ...codexTurn, model: "claude-opus-5" };
      const { trace: built } = trace([record({ sent: [msg("x")], usage: claudeTurn })], []);
      expect(summariseUsage(built)).toMatchObject({ inputTokens: 400_000, cachedInputTokens: 300_000 });
    });

    it("never goes below zero on a Codex turn that reports more cached than input", () => {
      const { trace: built } = trace([record({ sent: [msg("x")], usage: { ...codexTurn, inputTokens: 10 } })], []);
      expect(summariseUsage(built).inputTokens).toBe(0);
    });
  });

  describe("a total priced per model (delta 20260917-workflow-skills §5.4)", () => {
    const tokens = (model: string | null, inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
      inputTokens,
      cachedInputTokens,
      outputTokens,
      costUsd: null,
      costBasis: "unavailable" as const,
      model,
      pricesUpdatedAt: null,
    });
    // Opus: 1M in ($5) + 2M cached ($1) + 0.1M out ($2.5) = $8.5; Codex model not in the table,
    // and its 400k input already holds its 300k cached: 100k fresh + 300k cached + 3k out = 403k.
    const opus = tokens("claude-opus-5", 1_000_000, 2_000_000, 100_000);
    const codex = tokens("gpt-5.6-sol", 400_000, 300_000, 3_000);
    const mixed = (reviewerLast: boolean) => {
      const worker = record({ agentId: "w1", role: "worker", turnId: "w", at: "2026-09-16T10:10:00.000Z", usage: opus });
      const reviewer = record({ agentId: "r1", role: "reviewer", turnId: "r", at: "2026-09-16T10:05:00.000Z", usage: codex });
      const records = [record({ sent: [msg("x")] }), ...(reviewerLast ? [worker, { ...reviewer, at: "2026-09-16T10:20:00.000Z" }] : [reviewer, worker])];
      return trace(records, [agent({ id: "w1" }), agent({ id: "r1", role: "reviewer", parentAgentId: "w1", batchIdLabel: "b1" })]);
    };

    it.each([false, true])("prices only the priced model and names the rest (reviewer last: %s)", (reviewerLast) => {
      const { trace: built } = mixed(reviewerLast);
      const { usage, notice } = usageOfTrace(built, priceUsage);
      expect(usage).toMatchObject({
        inputTokens: 1_100_000,
        cachedInputTokens: 2_300_000,
        outputTokens: 103_000,
        costUsd: 8.5,
        costBasis: "estimated",
        model: null,
      });
      expect(usage.pricesUpdatedAt).not.toBeNull();
      expect(notice).toBe("Cost excludes 403000 tokens from models without a price: gpt-5.6-sol.");
    });

    it("makes the total equal the sum of the per-agent costs, and the row shows the notice", () => {
      const { trace: built, agents } = mixed(true);
      const shown = summarise(built, { agents, workspaceState: "live", reassignedFrom: null, priceUsage });
      const agentIds = [...new Set(built.records.map((entry) => entry.agentId))];
      const perAgent = agentIds.reduce((sum, agentId) => sum + (usageOfAgent(built, agentId, priceUsage).costUsd ?? 0), 0);
      expect(agentIds.length).toBeGreaterThanOrEqual(2);
      expect(shown.usage.costUsd).toBe(perAgent);
      expect(shown.notices).toContain("Cost excludes 403000 tokens from models without a price: gpt-5.6-sol.");
    });

    it("treats a provider-qualified model id as the same model (review bm-wp-220-nvk.1)", () => {
      const records = [
        record({ sent: [msg("x")], usage: opus }),
        record({ agentId: "w1", role: "worker", at: "2026-09-16T10:10:00.000Z", usage: { ...opus, model: "bm-worker/claude-opus-5" } }),
      ];
      const { trace: built } = trace(records, [agent({ id: "w1" })]);
      const { usage, notice } = usageOfTrace(built, priceUsage);
      expect(usage).toMatchObject({ model: "claude-opus-5", costUsd: 17, costBasis: "estimated" });
      expect(notice).toBeNull();
    });

    it("keeps the plain result for a trace whose records carry no tokens", () => {
      const records = [record({ sent: [msg("x")], usage: tokens("claude-opus-5", 0, 0, 0) })];
      const { trace: built } = trace(records, []);
      expect(usageOfTrace(built, priceUsage).usage).toEqual(priceUsage(summariseUsage(built)));
    });

    it("prices an agent that switched models per model (review bm-wp-220-nvk.1)", () => {
      const sonnet = tokens("claude-sonnet-5", 1_000_000, 0, 0); // $2
      const records = [
        record({ sent: [msg("x")] }),
        record({ agentId: "w1", role: "worker", turnId: "w-a", at: "2026-09-16T10:10:00.000Z", usage: opus }),
        record({ agentId: "w1", role: "worker", turnId: "w-b", at: "2026-09-16T10:20:00.000Z", usage: sonnet }),
      ];
      const { trace: built, agents } = trace(records, [agent({ id: "w1" })]);
      const summary = summarise(built, { agents, workspaceState: "live", reassignedFrom: null, priceUsage });
      expect(summary.workerUsage[0]?.usage.costUsd).toBe(10.5);
      expect(summary.usage.costUsd).toBe(10.5);
    });

    it("keeps a single-model trace exactly as before, with no notice", () => {
      const records = [record({ sent: [msg("x")], usage: opus }), record({ agentId: "w1", role: "worker", at: "2026-09-16T10:10:00.000Z", usage: opus })];
      const { trace: built } = trace(records, [agent({ id: "w1" })]);
      const { usage, notice } = usageOfTrace(built, priceUsage);
      expect(usage).toEqual(priceUsage(summariseUsage(built)));
      expect(notice).toBeNull();
    });

    it("reports no money when no part has a price", () => {
      const records = [record({ sent: [msg("x")], usage: codex })];
      const { trace: built } = trace(records, []);
      const { usage, notice } = usageOfTrace(built, priceUsage);
      expect(usage).toMatchObject({ costUsd: null, costBasis: "unavailable", model: "gpt-5.6-sol" });
      expect(notice).toBe("Cost excludes 403000 tokens from models without a price: gpt-5.6-sol.");
    });
  });

  describe("tokens by model (delta 20260918 §4.3)", () => {
    const tokens = (model: string | null, inputTokens: number) => ({
      inputTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: null,
      costBasis: "unavailable" as const,
      model,
      pricesUpdatedAt: null,
    });
    const ran = (model: string | null, thinkingOptionId: string | null, modeId: string | null) => ({ model, thinkingOptionId, modeId });
    const workerTurn = (n: number, overrides: Partial<TraceRecord>) =>
      record({ agentId: "w1", role: "worker", turnId: `w-${n}`, at: `2026-09-16T10:1${n}:00.000Z`, ...overrides });

    it("tokens by model add up to the request's tokens, and their money to its cost", () => {
      const built = trace(
        [
          record({ sent: [msg("x")], usage: tokens("claude-opus-5", 1_000_000), runtime: ran("claude-opus-5", null, "bypassPermissions") }),
          workerTurn(1, { usage: tokens("claude-opus-5", 1_000_000) }),
          record({ agentId: "r1", role: "reviewer", turnId: "r", at: "2026-09-16T10:20:00.000Z", usage: tokens("gpt-5.6-sol", 300_000), runtime: ran("gpt-5.6-sol", null, "auto") }),
        ],
        [agent({ id: "w1" }), agent({ id: "r1", role: "reviewer", parentAgentId: "w1", batchIdLabel: "b1" })],
      );
      const total = usageOfTrace(built.trace, priceUsage).usage;

      const byModel = usageByModelOf(built.trace, priceUsage);
      expect(byModel.map((entry) => entry.model)).toEqual(["claude-opus-5", "gpt-5.6-sol"]);
      expect(byModel.reduce((sum, entry) => sum + entry.usage.inputTokens, 0)).toBe(total.inputTokens);
      expect(byModel[0]!.usage).toMatchObject({ costUsd: 10, costBasis: "estimated" });
      // No price for the Codex model: tokens only.
      expect(byModel[1]!.usage).toMatchObject({ inputTokens: 300_000, costUsd: null });
      expect(total.costUsd).toBe(byModel.reduce((sum, entry) => sum + (entry.usage.costUsd ?? 0), 0));
    });

    it("a summary splits its tokens by role and model, and the parts add up (REQ-058e)", () => {
      const records = [
        record({ sent: [msg("x")], usage: tokens("claude-opus-5", 1_000_000), runtime: ran("claude-opus-5", null, "bypassPermissions") }),
        workerTurn(1, { usage: tokens("claude-opus-5", 2_000_000) }),
        record({ agentId: "r1", role: "reviewer", turnId: "r", at: "2026-09-16T10:20:00.000Z", usage: tokens("gpt-5.6-sol", 300_000) }),
      ];
      const built = trace(records, [agent({ id: "w1" }), agent({ id: "r1", role: "reviewer", parentAgentId: "w1", batchIdLabel: "b1" })]);
      const summary = summarise(built.trace, { agents: built.agents, workspaceState: "live", reassignedFrom: null, priceUsage });

      expect(summary.usageByModelRole?.map((entry) => [entry.role, entry.model, entry.usage.inputTokens, entry.usage.costUsd])).toEqual([
        ["manager", "claude-opus-5", 1_000_000, 5],
        ["worker", "claude-opus-5", 2_000_000, 10],
        ["reviewer", "gpt-5.6-sol", 300_000, null],
      ]);
      expect(summary.usageByModelRole!.reduce((sum, entry) => sum + entry.usage.inputTokens, 0)).toBe(summary.usage.inputTokens);
    });

    it("a profile that names no model is priced as the model that actually ran (Q38)", () => {
      // `usage.model` is the configured model (null here); `runtime.model` is what ran.
      const records = [record({ sent: [msg("x")], usage: tokens(null, 1_000_000), runtime: ran("claude-opus-5", null, "bypassPermissions") })];
      const { trace: built } = trace(records, []);

      const { usage, notice } = usageOfTrace(built, priceUsage);

      expect(usage).toMatchObject({ model: "claude-opus-5", costUsd: 5, costBasis: "estimated" });
      expect(notice).toBeNull();
    });
  });
});

describe("summary", () => {
  it("builds a row with the excerpt, counts and workspace state", () => {
    const { trace: built, agents } = trace(baseRecords(), [agent({ id: "w1" })]);
    const summary = summarise(built, { agents, workspaceState: "archived", reassignedFrom: null });
    expect(summary).toMatchObject({
      requestId: "req-A",
      excerpt: "thêm màn hình báo cáo",
      state: "completed",
      workerIds: ["w1"],
      tier: "Small",
      workspaceState: "archived",
      reassignedFrom: null,
    });
    expect(summary.durationMs).toBe(600_000);
  });

  it("holds a successor named by its bm.handoffFrom label to its own checks, with no brief marker in its first message (autonomy design §G.6; live check F2)", () => {
    const shell = (agentId: string, at: string) => ({ kind: "shell" as const, detail: "npm test", agentId, at, status: "completed", exitCode: 0 });
    const records = [
      record({ sent: [msg("thêm màn hình báo cáo")] }),
      record({
        agentId: "w1",
        role: "worker",
        turnId: "w1-turn",
        at: "2026-09-16T10:05:00.000Z",
        startedAt: "2026-09-16T10:00:30.000Z",
        endedAt: "2026-09-16T10:05:00.000Z",
        sent: [msg("Your task\nrequestId: req-A", "2026-09-16T10:00:30.000Z")],
        evidence: [{ kind: "file", detail: "src/a.ts", agentId: "w1", at: "2026-09-16T10:01:00.000Z" }, shell("w1", "2026-09-16T10:02:00.000Z")],
      }),
      record({
        agentId: "w2",
        role: "worker",
        turnId: "w2-turn",
        at: "2026-09-16T10:10:00.000Z",
        startedAt: "2026-09-16T10:06:00.000Z",
        endedAt: "2026-09-16T10:10:00.000Z",
        sent: [msg("requestId: req-A\nrequest: thêm màn hình báo cáo", "2026-09-16T10:06:00.000Z")],
        reports: [report({ agentId: "w2", filesChanged: ["src/a.ts"], buildAndTests: "`npm test` pass" })],
      }),
    ];
    const facts = [agent({ id: "w1", replacedBy: "w2" }), agent({ id: "w2", createdAt: "2026-09-16T10:06:00.000Z", handoffFrom: "w1" })];
    const { trace: built, agents } = trace(records, facts);
    const row = summarise(built, { agents, workspaceState: "live", reassignedFrom: null });
    expect(row.verification).toMatchObject({ checks: "self-reported", unverified: true });
    // Without the label the predecessor's run after the last edit counts.
    const plain = trace(records, [agent({ id: "w1" }), agent({ id: "w2", createdAt: "2026-09-16T10:06:00.000Z" })]);
    const unlabelled = summarise(plain.trace, { agents: plain.agents, workspaceState: "live", reassignedFrom: null });
    expect(unlabelled.verification).toMatchObject({ checks: "detected", unverified: false });
  });
});

describe("pagination", () => {
  it("pages with an opaque cursor and reports truncation", () => {
    const rows = [1, 2, 3, 4, 5];
    const first = paginate(rows, 2);
    expect(first).toMatchObject({ page: [1, 2], nextCursor: "2", truncated: true });
    const second = paginate(rows, 2, first.nextCursor!);
    expect(second).toMatchObject({ page: [3, 4], nextCursor: "4", truncated: true });
    const third = paginate(rows, 2, second.nextCursor!);
    expect(third).toMatchObject({ page: [5], nextCursor: null, truncated: false });
    expect(paginate(rows, 2, "nonsense").page).toEqual([1, 2]);
  });
});

describe("read RPC handlers", () => {
  async function seed(): Promise<void> {
    const location = { tracesDir: join(home, "traces") };
    for (const entry of baseRecords()) await appendRecord(location, entry);
    clearTraceStoreCache();
  }

  it("lists traces newest first with the store size and notices", async () => {
    await seed();
    const paseo = daemonWith([
      { id: "w1", workspaceId: WS, status: "idle", createdAt: "2026-09-16T10:00:10.000Z", provider: "bm-worker", labels: { "bm.role": "worker", "bm.requestId": "req-A" } },
    ]);
    const result = await handleTracesList({ workspaceId: WS }, paseo);
    expect(result.traces).toHaveLength(1);
    expect(result.traces[0]).toMatchObject({ requestId: "req-A", workerIds: ["w1"], state: "completed" });
    expect(result.truncated).toBe(false);
    expect(result.store.workspaceBytes).toBeGreaterThan(0);
  });

  it("carries each request's chain from the registry (delivery line design §2.7)", async () => {
    const ROOT = "req-20261020T105259Z";
    const HEAD = "req-20261020T124012Z";
    const location = { tracesDir: join(home, "traces") };
    await appendRecord(location, record({ requestId: ROOT, turnId: "t-root", sent: [msg("Review and propose the feature")] }));
    await appendRecord(location, record({ requestId: HEAD, turnId: "t-head", at: "2026-09-16T11:00:00.000Z", startedAt: "2026-09-16T11:00:00.000Z", endedAt: "2026-09-16T11:00:20.000Z", sent: [msg("Widget flows W13", "2026-09-16T11:00:00.000Z")] }));
    await appendRecord(location, record({ requestId: "req-A", turnId: "t-other", at: "2026-09-16T12:00:00.000Z", sent: [msg("unrelated", "2026-09-16T12:00:00.000Z")] }));
    clearTraceStoreCache();
    const entry = (requestId: string, over: Record<string, unknown>) => ({ requestId, workspaceId: WS, createdAt: "2026-09-16T10:00:00.000Z", source: "tool", managerId: MANAGER, workerIds: [], tier: "Small", finishedAt: null, reviews: { batches: [], grants: [] }, ...over });
    mkdirSync(join(home, "requests"), { recursive: true });
    writeFileSync(
      join(home, "requests", `${WS}.json`),
      JSON.stringify({ schemaVersion: 1, requests: [entry(ROOT, { continuedBy: HEAD, rollover: { reason: "size", figure: "beads 15", at: "2026-09-16T10:59:00.000Z" } }), entry(HEAD, { continuationOf: ROOT, chainRootId: ROOT })] }),
    );
    const result = await handleTracesList({ workspaceId: WS }, daemonWith([]));
    const byId = new Map(result.traces.map((row) => [row.requestId, row]));
    expect(byId.get(HEAD)).toMatchObject({ continuationOf: ROOT, chainRootId: ROOT, chainPosition: 2 });
    expect(byId.get(HEAD)).not.toHaveProperty("continuedBy");
    expect(byId.get(ROOT)).toMatchObject({ continuedBy: HEAD });
    expect(byId.get(ROOT)).not.toHaveProperty("chainPosition");
    for (const key of ["continuationOf", "chainRootId", "continuedBy", "chainPosition"]) expect(byId.get("req-A"), key).not.toHaveProperty(key);
  });

  it("caps the page at the agreed limit", async () => {
    await seed();
    const result = await handleTracesList({ workspaceId: WS, limit: 999 }, daemonWith([]));
    expect(result.traces.length).toBeLessThanOrEqual(50);
  });

  it("survives an agents.list failure by reporting no agents rather than throwing", async () => {
    await seed();
    const fake = fakePaseo<DashboardPaseo>({ workspaces: [{ id: WS, directory: workspace }] });
    fake.api.agents.list.mockRejectedValue(new Error("no daemon"));
    const result = await handleTracesList({ workspaceId: WS }, fake.paseo);
    expect(result.traces[0]?.workerIds).toEqual([]);
  });
});

/**
 * WP-214 acceptance: two robustness rules that keep one bad record from
 * poisoning a trace. Both were found on the real store.
 */
describe("a report belongs to the request it names", () => {
  it("ignores a report for another request, even inside a record of this one", () => {
    // Defect 10 produced exactly this: one record carrying F-1's requestId and
    // holding F-2's reports. F-1 then read `stopped` at tier Medium off F-2's
    // report, while its own last report was a clean finish at tier Small.
    const records = [
      record({ requestId: "req-A", sent: [msg("làm giúp tôi việc A")] }),
      record({
        agentId: "w1",
        role: "worker",
        at: "2026-09-16T10:10:00.000Z",
        requestId: "req-A",
        reports: [
          report({ requestId: "req-A", phase: "finished", tier: "Small", blockers: null, at: "2026-09-16T10:09:00.000Z" }),
          report({ requestId: "req-B", phase: "finished", tier: "Medium", blockers: "STOPPED", at: "2026-09-16T10:10:00.000Z" }),
        ],
      }),
    ];
    const { trace: built } = trace(records, [agent({ id: "w1" })]);
    expect(built.reports.map((r) => r.requestId)).toEqual(["req-A"]);
    expect(built.tier).toBe("Small");
    expect(built.state).toBe("completed");
  });

  it("counts a report quoted twice only once", () => {
    const twice = (at: string) =>
      report({ requestId: "req-A", phase: "beads-done", agentId: "w1", at, beadsCreated: ["bm-a1"] });
    const records = [
      record({ requestId: "req-A", sent: [msg("làm giúp tôi việc A")] }),
      record({
        agentId: "w1",
        role: "worker",
        at: "2026-09-16T10:10:00.000Z",
        requestId: "req-A",
        // The same milestone, parsed from the Worker's turn and from the
        // Manager turn that quoted it: two objects, one report.
        reports: [twice("2026-09-16T10:09:00.000Z"), twice("2026-09-16T10:09:00.000Z")],
      }),
    ];
    const { trace: built } = trace(records, [agent({ id: "w1" })]);
    expect(built.reports).toHaveLength(1);
    expect(beadActionsOf(built).created.ids).toEqual(["bm-a1"]);
  });
});

describe("the request shown in the row", () => {
  it("is the request text, not a report that happens to come first", () => {
    const records = [
      record({ turnId: "t0", at: "2026-09-16T09:59:00.000Z", sent: [msg("BM-REPORT\nrequestId: req-A\nphase: received", "2026-09-16T09:59:00.000Z")] }),
      record({ turnId: "t1", sent: [msg("thêm docstring cho format_date")] }),
    ];
    const { trace: built, agents } = trace(records, []);
    const row = summarise(built, { agents, workspaceState: "live", reassignedFrom: null });
    expect(row.excerpt).toBe("thêm docstring cho format_date");
  });
});

describe("user messages in a trace", () => {
  it("lists only messages marked as the user's, never unmarked old ones", () => {
    const records = [
      record({ sent: [msg("x")] }),
      record({
        agentId: "w1",
        role: "worker",
        at: "2026-09-16T10:10:00.000Z",
        sent: [
          { agentId: "w1", at: "2026-09-16T10:09:00.000Z", text: "typed by you", truncated: false, origin: "user" },
          { agentId: "w1", at: "2026-09-16T10:08:00.000Z", text: "relayed", truncated: false, origin: "agent" },
          { agentId: "w1", at: "2026-09-16T10:07:00.000Z", text: "written before origin existed", truncated: false },
        ],
      }),
    ];
    const { trace: built, agents } = trace(records, [agent({ id: "w1" })]);
    expect(userMessagesOf(built).map((message) => message.text)).toEqual(["typed by you"]);
    expect(summarise(built, { agents, workspaceState: "live", reassignedFrom: null }).userMessageCount).toBe(1);
  });
});
