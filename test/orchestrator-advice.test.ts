import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleCoordinationSet, readCoordinationSettings } from "../plugin/server/coordination-rpc";
import { handleDecisionsAnswer } from "../plugin/server/decision-rpc";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { DashboardError } from "../plugin/shared/contracts";
import { COORDINATION_KEYS, DEFAULT_COORDINATION_SETTINGS, ownerCoordinationOf } from "../plugin/shared/coordination";
import { decisionSchema, type Decision } from "../plugin/shared/decisions";
import { makeDecision } from "./helpers/decisions";

/**
 * Changes of the owner's coordination settings after the Orchestrator
 * (ADR-053 decisions 1 and 6; autonomy design §G.4, §G.7; delivery line
 * design §5.6). The Orchestrator's advice, `bm_findings` and the prepared
 * changes on its `bm_ask_owner` options are retired with it: the owner's own
 * `coordination.set` is the one way a setting changes. A decision stored
 * before, whose option carries a `coordination.set` change on a retired key or
 * switch, still parses; the owner's answer to it is refused and applies
 * nothing. A temporary data folder only: never the real HOME or a daemon.
 */

const NOW = new Date("2026-09-30T12:00:00.000Z");
const WS = "wks_invoice";

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-advice-"));
  home = join(root, "data");
  clearDecisionStoreCache();
});

afterEach(() => {
  clearDecisionStoreCache();
  rmSync(root, { recursive: true, force: true });
});

const deps = () => ({ home, now: () => NOW, log: () => {} });
const coordinationNow = () => readCoordinationSettings({ home, log: () => {} });
/** `coordination.set` as the owner calls it from Settings. */
const set = (key: string, value: unknown) => handleCoordinationSet({ key, value }, deps());

/** The refusal `coordination.set` throws for this change: its code and its message. */
function refusalOf(key: string, value: unknown): { code: string | null; message: string } {
  try {
    set(key, value);
  } catch (error) {
    return { code: error instanceof DashboardError ? error.code : null, message: String((error as Error).message) };
  }
  throw new Error(`expected ${key} ${JSON.stringify(value)} to be refused`);
}

/** An Orchestrator decision a build before ADR-053 stored, whose option `a` carries the change of `key` to `value`. */
function storedOrchestratorDecision(key: string, value: number | boolean, id = "o:advice-1"): Decision {
  return makeDecision({
    id,
    workspaceId: WS,
    requestId: null,
    askedBy: { role: "orchestrator", agentId: "agent-orchestrator" },
    askedAt: NOW.toISOString(),
    question: "Change this setting?",
    subject: null,
    options: [
      // Typed as stored: a decision written before ADR-053 may carry any of these keys.
      { key: "a", label: "Change it", recommended: true, effects: ["none"], action: { kind: "coordination.set", change: { key, value } as never } },
      { key: "b", label: "Keep it as it is", recommended: false, effects: ["none"] },
    ],
  });
}

/** The owner's answer to a stored decision through `decisions.answer`: refused for a retired Orchestrator decision. */
async function ownerAnswerOf(decision: Decision): Promise<unknown> {
  const opened = createDecisionStore(home).open(decision);
  expect(opened).toMatchObject({ created: true, decision: { status: "open" } });
  return handleDecisionsAnswer({ id: decision.id, optionKey: "a" }, null, deps());
}

// Phase 3 (bead 7gxw.9): the compaction and handoff settings were the owner's too — the Orchestrator proposed, the owner's tap applied.
// ADR-053 decision 6 retired Worker compaction and handoff: their keys are no change to make, and a stored one applies nothing.
describe("coordination.set on the retired compaction and handoff keys (design §G.4, §G.7; ADR-053 decision 6)", () => {
  it("is no change to make: the thresholds no longer exist, the switches cannot be turned on; nothing is written", () => {
    for (const key of ["handoff.requestTokens", "compact.contextShare", "compact.maxPerAgent", "compact.workerTokensPerTurn"]) {
      expect(refusalOf(key, 1), key).toEqual({ code: "E_COORDINATION_INVALID", message: `E_COORDINATION_INVALID: ${key} no longer exists: a Worker's session is kept small by rollover; nothing was saved` });
    }
    for (const key of ["compact.enabled", "handoff.enabled"]) {
      expect(refusalOf(key, true), key).toEqual({
        code: "E_COORDINATION_INVALID",
        message: `E_COORDINATION_INVALID: ${key} is retired and stays false (off): a Worker's session is kept small by rollover; nothing was saved`,
      });
    }
    // integration.ci became a constant (ADR-053 decision 8): refused whatever its value.
    expect(refusalOf("integration.ci", "maybe").message).toContain('integration.ci is no longer a setting: it is fixed at "off"');
    // The switches and the thresholds are not among the keys; the rollover size is.
    expect(COORDINATION_KEYS.filter((key) => key.startsWith("compact.") || key.startsWith("handoff."))).toEqual([]);
    expect(COORDINATION_KEYS).toEqual(expect.arrayContaining(["rollover.contextTokens"]));
    expect(coordinationNow()).toEqual(DEFAULT_COORDINATION_SETTINGS);
    expect(existsSync(join(home, "coordination"))).toBe(false);
  });

  it("a decision stored before that turns compaction back on, or sets a retired threshold, still parses; the owner's answer is refused and applies nothing", async () => {
    const legacy = [
      storedOrchestratorDecision("compact.enabled", true, "o:advice-1"),
      storedOrchestratorDecision("handoff.enabled", true, "o:advice-2"),
      storedOrchestratorDecision("handoff.requestTokens", 200_000_000, "o:advice-3"),
    ];
    for (const decision of legacy) {
      expect(decisionSchema.safeParse(JSON.parse(JSON.stringify(decision))).success, decision.id).toBe(true);
      await expect(ownerAnswerOf(decision)).rejects.toThrow(`E_DECISION_SETTLED: ${decision.id} is withdrawn: the Orchestrator is retired and the mission's Main coordinates; nothing was delivered`);
      expect(createDecisionStore(home).get(decision.id, WS)).toMatchObject({ status: "open", answer: null });
    }
    expect(coordinationNow().compact.enabled).toBe(false);
    expect(coordinationNow().handoff.enabled).toBe(false);
    expect(existsSync(join(home, "coordination"))).toBe(false);
  });

  it("checks a change against the settings in effect: a retired threshold no longer exists, a retired switch takes only off, a constant is refused, the owner's threshold is checked as before", () => {
    expect(refusalOf("compact.workerTokensPerTurn", 8_000_000).message).toContain("compact.workerTokensPerTurn no longer exists");
    expect(refusalOf("handoff.enabled", true).message).toContain("handoff.enabled is retired and stays false (off): a Worker's session is kept small by rollover");
    // Off is what it is already: it changes nothing.
    expect(set("handoff.enabled", false).settings).toEqual(ownerCoordinationOf(DEFAULT_COORDINATION_SETTINGS));
    expect(coordinationNow().handoff.enabled).toBe(false);
    // ADR-053 decision 8: the Main's context size is a constant.
    expect(refusalOf("main.contextTokens", 200_000).message).toContain("main.contextTokens is no longer a setting: it is fixed at 150000");
    expect(refusalOf("rollover.contextTokens", 99_999).code).toBe("E_COORDINATION_INVALID");
    expect(set("rollover.contextTokens", 200_000).settings.rollover.contextTokens).toBe(200_000);
    expect(coordinationNow()).toEqual({ ...DEFAULT_COORDINATION_SETTINGS, rollover: { ...DEFAULT_COORDINATION_SETTINGS.rollover, contextTokens: 200_000 } });
  });
});

// Delivery line design §5.6: the review cap is review.callsPerBatch and review.maxRereviews. ADR-053 decision 8 made
// both constants; the retired review.*Budget keys change nothing.
describe("coordination.set on the review settings (delivery line design §5.6; ADR-053 decision 8)", () => {
  const reviewNow = () => coordinationNow().review;

  it("a retired key is no change to make, whatever its value", () => {
    expect(refusalOf("review.largeBudget", 6)).toEqual({
      code: "E_COORDINATION_INVALID",
      message: "E_COORDINATION_INVALID: review.largeBudget no longer exists: the review cap is fixed, and review of Medium and Large work is always on; nothing was saved",
    });
    expect(COORDINATION_KEYS).not.toEqual(expect.arrayContaining(["review.maxRereviews"]));
    expect(COORDINATION_KEYS).not.toEqual(expect.arrayContaining(["review.callsPerBatch"]));
    expect(COORDINATION_KEYS).not.toEqual(expect.arrayContaining(["review.largeBudget"]));
  });

  it("refuses the review cap's keys, which became constants, and a retired key, writing nothing", () => {
    expect(refusalOf("review.callsPerBatch", 4).message).toContain("review.callsPerBatch is no longer a setting: it is fixed at 3");
    expect(refusalOf("review.maxRereviews", 2).message).toContain("review.maxRereviews is no longer a setting: it is fixed at 3");
    expect(refusalOf("review.largeBudget", 6).code).toBe("E_COORDINATION_INVALID");
    expect(reviewNow()).toEqual({ maxRereviews: 3, callsPerBatch: 3 });
    expect(existsSync(join(home, "coordination"))).toBe(false);
  });

  it("a stored Orchestrator decision carrying review.callsPerBatch applies nothing", async () => {
    const decision = storedOrchestratorDecision("review.callsPerBatch", 4);
    await expect(ownerAnswerOf(decision)).rejects.toThrow("E_DECISION_SETTLED");
    expect(reviewNow()).toEqual({ maxRereviews: 3, callsPerBatch: 3 });
    expect(existsSync(join(home, "coordination"))).toBe(false);
  });

  it("a decision stored with a retired review.*Budget change still parses, and the owner's answer applies nothing: this setting no longer exists", async () => {
    const legacy = storedOrchestratorDecision("review.largeBudget", 6);
    expect(decisionSchema.safeParse(JSON.parse(JSON.stringify(legacy))).success).toBe(true);
    await expect(ownerAnswerOf(legacy)).rejects.toThrow("E_DECISION_SETTLED");
    expect(existsSync(join(home, "coordination"))).toBe(false);
    expect(reviewNow()).toEqual({ maxRereviews: 3, callsPerBatch: 3 });
  });
});
