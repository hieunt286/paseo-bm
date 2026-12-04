import { describe, expect, it } from "vitest";
import {
  DASHBOARD_ERROR_CODES,
  DashboardError,
  TRACE_LIST_LIMIT,
  TRACE_STORE_SCHEMA_VERSION,
  beadStatsSchema,
  chatPeerSchema,
  traceDeleteScopeSchema,
  traceRecordSchema,
  traceRuntimeSchema,
  traceStoreMetaSchema,
  traceSummarySchema,
  traceWorkspaceMetaSchema,
  tracesDeleteRpc,
  tracesListRpc,
  tracesReassignRpc,
  usageSchema,
  checksVerdictSchema,
  claimLabelSchema,
  type TraceRecord,
  type TraceSummary,
} from "../plugin/shared/contracts";
import { CHECKS_VERDICTS, CLAIM_LABELS } from "../plugin/shared/evidence";

/**
 * WP-201: the Dashboard contracts and the persisted record schema.
 *
 * These are a public provider boundary *and* an on-disk format, so the tests
 * assert both directions: a valid sample parses, and a malformed one is
 * rejected. A silently accepted bad shape here becomes a migration later.
 */

const usage = {
  inputTokens: 1200,
  cachedInputTokens: 800,
  outputTokens: 350,
  costUsd: 0.0125,
  costBasis: "estimated" as const,
  model: "claude-opus-5",
  pricesUpdatedAt: "2026-06-24",
};

const summary: TraceSummary = {
  traceId: "agent-manager:42",
  requestId: "req-20260916T091500Z",
  turn: null,
  requestedAt: "2026-09-16T09:15:00.000Z",
  excerpt: "thêm màn hình xuất báo cáo theo tháng",
  state: "completed",
  workerIds: ["agent-worker"],
  reviewerIds: ["agent-reviewer-1", "agent-reviewer-2"],
  messageCount: 12,
  userMessageCount: 1,
  workerUsage: [{ agentId: "agent-worker", title: "Worker — màn báo cáo", usage }],
  reviewCalls: 3,
  guardrailReported: {
    batchId: "batch-1",
    batchReviews: 2,
    batchMax: 2,
    polish: 1,
    polishMax: 1,
    total: 3,
    budget: 6,
    userAllowedExtra: 0,
    raw: "batch batch-1 reviews 2/2; polish 1/1; total 3/6; userAllowedExtra 0",
  },
  durationMs: 742_000,
  usage,
  errors: { failedTurns: 1, agentErrors: 0, fallbacks: 1 },
  beadCounts: {
    created: { count: 2, confidence: "exact" },
    updated: { count: 1, confidence: "inferred" },
    closed: { count: 0, confidence: "unknown" },
    ready: { count: 1, confidence: "exact" },
  },
  tier: "Medium",
  linking: "exact",
  agentsMissing: [],
  workspaceState: "live",
  reassignedFrom: null,
  notices: [],
};

const report: TraceRecord["reports"][number] = {
  agentId: "agent-worker",
  at: "2026-09-16T09:18:00.000Z",
  requestId: summary.requestId,
  phase: "beads-done",
  tier: "Medium",
  filesChanged: ["docs/design/foo.md"],
  beadsCreated: ["bm-a1b"],
  beadsUpdated: [],
  beadsClosed: [],
  beadsReady: ["bm-a1b"],
  reviewFindingsOpen: null,
  buildAndTests: "npm test — pass",
  blockers: null,
  guardrail: summary.guardrailReported,
  unparsedFields: ["someFutureField"],
  incompleteFields: [],
  skillsUsed: [],
};

const record: TraceRecord = {
  v: TRACE_STORE_SCHEMA_VERSION,
  kind: "turn",
  at: "2026-09-16T09:18:00.000Z",
  workspaceId: "wks_1",
  agentId: "agent-worker",
  role: "worker",
  turnId: "turn-7",
  requestId: summary.requestId,
  parentAgentId: "agent-manager",
  agentCreatedAt: summary.requestedAt,
  startedAt: "2026-09-16T09:17:00.000Z",
  endedAt: "2026-09-16T09:18:00.000Z",
  outcome: "completed",
  sent: [],
  received: [],
  reports: [report],
  reviews: [],
  evidence: [],
  usage,
};

describe("Dashboard data contracts", () => {
  it("parses a full TraceSummary", () => {
    expect(traceSummarySchema.parse(summary)).toEqual(summary);
  });

  it("parses BeadStats including the empty-store shape", () => {
    const stats = {
      total: 0,
      open: 0,
      inProgress: 0,
      blocked: 0,
      closed: 0,
      ready: 0,
      readAt: "2026-09-16T09:00:00.000Z",
      source: "/repo/.beads/issues.jsonl",
      skippedLines: 0,
      present: false,
    };
    expect(beadStatsSchema.parse(stats).present).toBe(false);
  });

  it("reads a row written before the error count as no errors, and keeps a real one (delta 20260925 §3.4)", () => {
    const older: Record<string, unknown> = { ...summary };
    delete older.errors;
    const parsed = traceSummarySchema.parse(older);
    expect(parsed.errors).toBeUndefined();
    const withErrors = traceSummarySchema.parse({ ...summary, errors: { failedTurns: 2, agentErrors: 1, fallbacks: 0 } });
    expect(withErrors.errors).toEqual({ failedTurns: 2, agentErrors: 1, fallbacks: 0 });
    // A count is a count: no negative, no fraction.
    expect(() => traceSummarySchema.parse({ ...summary, errors: { failedTurns: -1, agentErrors: 0, fallbacks: 0 } })).toThrow();
    expect(() => traceSummarySchema.parse({ ...summary, errors: { failedTurns: 0.5, agentErrors: 0, fallbacks: 0 } })).toThrow();
    // Every part must be there when the field is: a half-filled count would read as zero.
    expect(() => traceSummarySchema.parse({ ...summary, errors: { failedTurns: 1 } })).toThrow();
  });

  it("carries a request's finish as an optional, additive field (autonomy design §C.6; bead 7gxw.4)", () => {
    const verification = {
      reportAt: "2026-09-16T09:18:00.000Z",
      checks: "self-reported",
      named: [{ check: "npm test", label: "self-reported" }],
      files: [{ path: "src/a.ts", label: "detected" }],
      beads: [{ id: "bd-1", label: "detected" }],
      changedFiles: true,
      unverified: true,
    };
    expect(traceSummarySchema.parse({ ...summary, verification }).verification).toEqual(verification);
    // Without it, a row parses as before; the state keeps its values.
    expect(traceSummarySchema.parse(summary)).not.toHaveProperty("verification");
    expect(() => traceSummarySchema.parse({ ...summary, state: "finished-unverified" })).toThrow();
    expect(() => traceSummarySchema.parse({ ...summary, verification: { ...verification, checks: "probably" } })).toThrow();
    // The contract's enums are the ones shared/evidence.ts labels with.
    expect(checksVerdictSchema.options).toEqual([...CHECKS_VERDICTS]);
    expect(claimLabelSchema.options).toEqual([...CLAIM_LABELS]);
  });

  it("rejects a summary that is missing a required field", () => {
    const withoutLinking: Record<string, unknown> = { ...summary };
    delete withoutLinking.linking;
    expect(() => traceSummarySchema.parse(withoutLinking)).toThrow();
  });

  it("rejects an unknown enum value instead of passing it through", () => {
    expect(() => traceSummarySchema.parse({ ...summary, state: "almost-done" })).toThrow();
    expect(() => traceSummarySchema.parse({ ...summary, linking: "probably" })).toThrow();
    expect(() => traceSummarySchema.parse({ ...summary, workspaceState: "deleted" })).toThrow();
  });

  it("rejects a negative or fractional token count", () => {
    expect(() => usageSchema.parse({ ...usage, inputTokens: -1 })).toThrow();
    expect(() => usageSchema.parse({ ...usage, outputTokens: 1.5 })).toThrow();
  });

  it("keeps costUsd nullable so an unknown model can report tokens only", () => {
    const unknownModel = { ...usage, costUsd: null, costBasis: "unavailable" as const, model: "mystery" };
    expect(usageSchema.parse(unknownModel).costUsd).toBeNull();
  });
});

describe("persisted trace schema v1", () => {
  it("parses a record and both meta shapes", () => {
    expect(traceRecordSchema.parse(record)).toEqual(record);
    expect(
      traceStoreMetaSchema.parse({
        schemaVersion: TRACE_STORE_SCHEMA_VERSION,
        createdAt: record.at,
        updatedAt: record.at,
      }).schemaVersion,
    ).toBe(1);
    expect(
      traceWorkspaceMetaSchema.parse({
        lastKnownName: "paseo-bm",
        lastKnownDirectory: "/repo",
        lastSeenAt: record.at,
      }).lastKnownName,
    ).toBe("paseo-bm");
  });

  it("requires the turn kind and a known outcome", () => {
    expect(() => traceRecordSchema.parse({ ...record, kind: "message" })).toThrow();
    expect(() => traceRecordSchema.parse({ ...record, outcome: "interrupted" })).toThrow();
  });

  it("accepts a record whose optional links are null", () => {
    const sparse = { ...record, turnId: null, requestId: null, parentAgentId: null, agentCreatedAt: null, startedAt: null, usage: null };
    expect(traceRecordSchema.parse(sparse).usage).toBeNull();
  });

  // delta 20260918 §4.2 / §7: `runtime` is an ADDED optional field, so the
  // store's version does not move and nothing migrates.
  describe("the added runtime field", () => {
    const runtime = { model: "claude-opus-5", thinkingOptionId: null, modeId: "bypassPermissions" };
    const withoutRuntimeField = traceRecordSchema.omit({ runtime: true });

    it("a new record parses with a reader that predates the field, which drops it", () => {
      const parsed = withoutRuntimeField.parse({ ...record, runtime });
      expect(parsed).not.toHaveProperty("runtime");
      expect(parsed.usage).toEqual(record.usage);
    });

    it("an old record without it parses with the new reader; null is accepted too", () => {
      expect(traceRecordSchema.parse(record)).not.toHaveProperty("runtime");
      expect(traceRecordSchema.parse({ ...record, runtime: null }).runtime).toBeNull();
      expect(traceRecordSchema.parse({ ...record, runtime }).runtime).toEqual(runtime);
    });

    it("leaves the record and store version at 1", () => {
      expect(TRACE_STORE_SCHEMA_VERSION).toBe(1);
      expect(traceRecordSchema.parse({ ...record, runtime }).v).toBe(1);
    });
  });

  // delta 20260921 §4.2.7 (F7): `runtime.provider` is ADDED the same way, as an
  // optional key inside `runtime`; the version still does not move.
  describe("the added runtime.provider field", () => {
    const oldRuntime = { model: "claude-opus-5", thinkingOptionId: null, modeId: "auto" };
    const newRuntime = { ...oldRuntime, provider: "bm-worker" };
    /** The reader that shipped with delta 20260918: `runtime` without `provider`. */
    const oldReader = traceRecordSchema.extend({
      runtime: traceRuntimeSchema.omit({ provider: true }).nullable().optional(),
    });

    it("a new record parses with the older reader, which drops the provider", () => {
      const parsed = oldReader.parse({ ...record, runtime: newRuntime });
      expect(parsed.runtime).toEqual(oldRuntime);
      expect(parsed.runtime).not.toHaveProperty("provider");
      expect(parsed.v).toBe(1);
    });

    it("an old record without it parses with the new reader; null is accepted too", () => {
      const parsed = traceRecordSchema.parse({ ...record, runtime: oldRuntime });
      expect(parsed.runtime).toEqual(oldRuntime);
      expect(parsed.runtime).not.toHaveProperty("provider");
      expect(traceRecordSchema.parse({ ...record, runtime: { ...oldRuntime, provider: null } }).runtime?.provider).toBeNull();
      expect(traceRecordSchema.parse({ ...record, runtime: newRuntime }).runtime).toEqual(newRuntime);
    });

    it("rejects a provider that is not a string", () => {
      expect(() => traceRecordSchema.parse({ ...record, runtime: { ...oldRuntime, provider: 42 } })).toThrow();
    });
  });
});

describe("Dashboard RPC contracts", () => {
  it("names the three RPCs", () => {
    expect([tracesListRpc.name, tracesDeleteRpc.name, tracesReassignRpc.name]).toEqual([
      "traces.list",
      "traces.delete",
      "traces.reassign",
    ]);
  });

  it("caps the trace page at the agreed limit", () => {
    expect(TRACE_LIST_LIMIT).toBe(50);
    expect(tracesListRpc.input.parse({ workspaceId: "wks_1", limit: 50 }).limit).toBe(50);
    expect(() => tracesListRpc.input.parse({ workspaceId: "wks_1", limit: 51 })).toThrow();
    expect(() => tracesListRpc.input.parse({ workspaceId: "wks_1", limit: 0 })).toThrow();
  });

  it("requires exactly one delete scope shape", () => {
    expect(traceDeleteScopeSchema.parse({ traceId: "t-1" })).toEqual({ traceId: "t-1" });
    expect(traceDeleteScopeSchema.parse({ before: "2026-09-01T00:00:00.000Z" })).toBeTruthy();
    expect(traceDeleteScopeSchema.parse({ allOfWorkspace: true })).toBeTruthy();
    expect(() => traceDeleteScopeSchema.parse({})).toThrow();
    expect(() => traceDeleteScopeSchema.parse({ allOfWorkspace: false })).toThrow();
    expect(() => traceDeleteScopeSchema.parse({ traceId: "" })).toThrow();
  });

  it("requires both workspace ids to reassign", () => {
    expect(() => tracesReassignRpc.input.parse({ fromWorkspaceId: "wks_1" })).toThrow();
    expect(
      tracesReassignRpc.input.parse({ fromWorkspaceId: "wks_1", toWorkspaceId: "wks_2", dryRun: true }).dryRun,
    ).toBe(true);
  });

  it("rejects an empty workspace id", () => {
    expect(() => tracesListRpc.input.parse({ workspaceId: "" })).toThrow();
  });
});

describe("Dashboard error codes", () => {
  it("registers exactly the approved codes", () => {
    expect([...DASHBOARD_ERROR_CODES]).toEqual([
      "E_BEADS_STORE_UNREADABLE",
      "E_TRACE_NOT_FOUND",
      "E_TRACE_STORE_UNWRITABLE",
      "E_TRACE_STORE_SCHEMA_TOO_NEW",
      "E_TRACE_REASSIGN_INVALID",
      // Beads screen delta, 2026-09-16.
      "E_BEAD_NOT_FOUND",
      // Setup screen delta, 2026-09-16.
      "E_TOOL_PRESENT",
      "E_TOOL_INSTALL_FAILED",
      // Worker-fallback-and-role-settings delta 20260921 §5 (ADR-008).
      "E_ROLE_SETTINGS_INVALID",
      "E_ROLE_SETTINGS_CONFLICT",
      "E_ROLE_SETTINGS_WRITE_FAILED",
      "E_FALLBACK_NOT_FOUND",
      "E_FALLBACK_NOT_PENDING",
      "E_FALLBACK_NO_CANDIDATE",
      "E_FALLBACK_NO_RESET",
      "E_FALLBACK_CREATE_FAILED",
      // 0.4.0 single source (ADR-012 decision 3, design §7.13.9).
      "E_DATA_HOME_UNAVAILABLE",
      "E_SETUP_ROLES_FAILED",
      "E_SETUP_WRITE_FAILED",
      "E_SKILLS_PRESENT",
      "E_SKILLS_INSTALL_FAILED",
      // Orchestrator design §8: a failed write of the Orchestrator's store.
      "E_ORCHESTRATOR_WRITE_FAILED",
      // Orchestrator design §3.3, §8: no bm-orchestrator profile, or its provider is not available.
      "E_ORCHESTRATOR_UNAVAILABLE",
      // Autonomy design §A.4, §A.6 (ADR-017): the decisions.* RPCs.
      "E_DECISION_NOT_FOUND",
      "E_DECISION_SETTLED",
      "E_DECISION_ANSWER_INVALID",
      "E_DECISION_NOT_CONFIRMED",
      "E_DECISION_NOT_NEEDS_CONFIRMATION",
      "E_DECISION_WRITE_FAILED",
      // Autonomy design §G.7: coordination.set.
      "E_COORDINATION_INVALID",
      "E_COORDINATION_WRITE_FAILED",
      // Autonomy design §B.2, §B.9: autonomy.set and autonomy.reset.
      "E_AUTONOMY_NOT_CONFIRMED",
      "E_AUTONOMY_INVALID",
      "E_AUTONOMY_WRITE_FAILED",
      // Autonomy design §B.6, §B.9: the precedents.
      "E_PRECEDENT_INVALID",
      "E_PRECEDENT_NOT_FOUND",
      "E_PRECEDENT_WRITE_FAILED",
      // Autonomy design §B.7: the Inbox's Decided for you and its last-opened time.
      "E_DECISION_NOT_DELEGATED",
      "E_INBOX_WRITE_FAILED",
      // Change-014 outcome 3: decisions.ask (Ask back).
      "E_DECISION_NOT_ASKABLE",
      "E_DECISION_ASK_INVALID",
      // Missions design §3.3, §3.4: missions.create and mission.ensure.
      "E_MISSION_INVALID",
      "E_MISSION_WRITE_FAILED",
    ]);
  });

  it("puts the code at the start of the message so a transport that only forwards message keeps it", () => {
    const error = new DashboardError("E_TRACE_NOT_FOUND", "trace t-9 is gone");
    expect(error.message).toBe("E_TRACE_NOT_FOUND: trace t-9 is gone");
    expect(error.code).toBe("E_TRACE_NOT_FOUND");
    expect(error.name).toBe("DashboardError");
  });
});

describe("chat.peers carries whether an agent is archived (delta 20260918f F12)", () => {
  const peer = { id: "w1", role: "worker", title: null, status: "idle", parentId: null, requestId: "req-1", batchId: null };
  it("requires the archived flag", () => {
    expect(chatPeerSchema.parse({ ...peer, archived: true }).archived).toBe(true);
    expect(chatPeerSchema.safeParse(peer).success).toBe(false);
  });
});
