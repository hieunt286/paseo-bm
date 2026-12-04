import { describe, expect, it } from "vitest";
import { deciderOf, type AuthorityFacts } from "../plugin/shared/authority";
import { ANSWER_SWITCHES, type AnswerSwitch } from "../plugin/shared/autonomy";
import { DECISION_CLASSES, type Decision, type DecisionClass, type DecisionOption } from "../plugin/shared/decisions";
import { makeDecision } from "./helpers/decisions";

/**
 * The authority resolver (ADR-053 decision 3): one rule and the mission's
 * switch. Every class at every position, the owner's kinds, fallback in and
 * out of a mission, the forge. Pure.
 */

const MISSION = "mis-0123456789";
const REQ = "req-20260929T073348Z";

function facts(answers: AnswerSwitch, over: { inMission?: boolean } = {}): AuthorityFacts {
  return {
    missionOf: (requestId) => (over.inMission === false || requestId === null ? null : MISSION),
    answersOf: () => answers,
  };
}

const NONE: DecisionOption[] = [
  { key: "a", label: "A", recommended: true, effects: ["none"] },
  { key: "b", label: "B", recommended: false, effects: ["none"] },
];
const question = (over: Partial<Decision> = {}): Decision => makeDecision({ requestId: REQ, class: "scope", subject: "tools", options: NONE, ...over });

/** Who answers each class at each position (ADR-053 decision 3). */
const EXPECTED: Readonly<Record<AnswerSwitch, Readonly<Record<DecisionClass, "main" | "owner">>>> = {
  owner: { security: "owner", data: "owner", release: "owner", cost: "owner", dependency: "owner", environment: "owner", scope: "owner", preference: "owner", "reversible-technical": "owner" },
  technical: { security: "owner", data: "owner", release: "owner", cost: "owner", dependency: "owner", environment: "owner", scope: "main", preference: "main", "reversible-technical": "main" },
  effects: { security: "main", data: "main", release: "main", cost: "main", dependency: "main", environment: "main", scope: "main", preference: "main", "reversible-technical": "main" },
};

describe("deciderOf (ADR-053 decision 3)", () => {
  describe("a Worker's q: of a mission request goes by the mission's switch", () => {
    for (const answers of ANSWER_SWITCHES) {
      for (const decisionClass of DECISION_CLASSES) {
        const expected = EXPECTED[answers][decisionClass];
        it(`${answers} × ${decisionClass} → ${expected}`, () => {
          const decided = deciderOf(question({ class: decisionClass }), facts(answers));
          expect(decided).toMatchObject({ decider: expected, rule: expected === "main" ? "mission-switch" : "owner", recommend: false });
          if (expected === "main") expect(decided.withoutEffects).toBe(true);
        });
      }
    }
  });

  it("always the owner's, whatever the switch: ownerOnly, the Main's m:, o:, r:, h: and a prepared change", () => {
    const all = facts("effects");
    expect(deciderOf(question({ ownerOnly: true }), all)).toMatchObject({ decider: "owner", rule: "owner-only" });
    expect(deciderOf(question({ id: `m:${MISSION}:1` }), all)).toMatchObject({ decider: "owner", rule: "owner-kind" });
    expect(deciderOf(question({ id: "o:3b823408-382c-45b2-8d7d-9551cd9ff058" }), all)).toMatchObject({ decider: "owner", rule: "owner-kind" });
    expect(deciderOf(question({ id: "r:3b823408-382c-45b2-8d7d-9551cd9ff058" }), all)).toMatchObject({ decider: "owner", rule: "owner-kind" });
    expect(deciderOf(question({ id: "h:3b823408-382c-45b2-8d7d-9551cd9ff058" }), all)).toMatchObject({ decider: "owner", rule: "owner-kind" });
    const change = question({ options: [{ key: "a", label: "Raise", recommended: true, effects: ["none"], action: { kind: "coordination.set", key: "review.smallBudget", value: 4 } as never }] });
    expect(deciderOf(change, all)).toMatchObject({ decider: "owner", rule: "prepared-change" });
  });

  it("the review cap's question is ownerOnly: the owner's at every position", () => {
    const cap = question({ class: "cost", subject: "review-cap", ownerOnly: true, options: [{ key: "a", label: "One more round", recommended: true, effects: ["cost"], grant: { calls: 3 } }, { key: "b", label: "Finish", recommended: false, effects: ["none"] }] });
    for (const answers of ANSWER_SWITCHES) expect(deciderOf(cap, facts(answers))).toMatchObject({ decider: "owner", rule: "owner-only" });
  });

  it("the Main answers only with an option without effect (its answer grants none): every option with an effect, a push included, is the owner's", () => {
    const push: DecisionOption = { key: "a", label: "Push", recommended: true, effects: ["push"] };
    const migrate: DecisionOption = { key: "b", label: "Run the migration", recommended: false, effects: ["migration"] };
    const hold: DecisionOption = { key: "c", label: "Hold", recommended: false, effects: ["none"] };
    // At effects: an effect-class question with one option of no effect is the Main's, restricted to it.
    expect(deciderOf(question({ class: "data", options: [push, migrate, hold] }), facts("effects"))).toMatchObject({ decider: "main", rule: "mission-switch", withoutEffects: true, recommend: false });
    // Every option carries an effect: the owner's, whatever the switch.
    for (const answers of ANSWER_SWITCHES) {
      expect(deciderOf(question({ class: "data", options: [push, migrate] }), facts(answers))).toMatchObject({ decider: "owner", recommend: false });
    }
    expect(deciderOf(question({ class: "data", options: [push, migrate] }), facts("effects")).rule).toBe("mission-effects");
    // A command that approves a push is an effect too.
    const commanded: DecisionOption = { key: "a", label: "Push", recommended: true, effects: ["none"], action: { kind: "command", to: "worker", agentId: "w-1", intent: "release", body: "push", effects: ["push"] } as never };
    expect(deciderOf(question({ class: "release", options: [commanded, { ...push, key: "b", recommended: false }] }), facts("effects")).rule).toBe("mission-effects");
    // At technical the same narrowing holds: a commit is an effect the Main's answer does not cover.
    const commit: DecisionOption = { key: "a", label: "Commit it", recommended: true, effects: ["commit"] };
    expect(deciderOf(question({ options: [commit, hold] }), facts("technical"))).toMatchObject({ decider: "main", withoutEffects: true });
    expect(deciderOf(question({ options: [commit, { ...commit, key: "b", recommended: false }] }), facts("technical"))).toMatchObject({ decider: "owner", rule: "mission-effects" });
    // At technical an effect-class question stays the owner's even with an option of no effect.
    expect(deciderOf(question({ class: "data", options: [push, hold] }), facts("technical"))).toMatchObject({ decider: "owner", rule: "owner" });
  });

  it("a legacy review-budget question goes as any question of its class: cost is the Main's only at effects", () => {
    const budget = question({ class: "cost", subject: "review-budget", options: [{ key: "a", label: "More", recommended: true, effects: ["none"], grant: { calls: 2 } }, { key: "b", label: "Commit", recommended: false, effects: ["commit"] }] });
    expect(deciderOf(budget, facts("effects"))).toMatchObject({ decider: "main" });
    expect(deciderOf(budget, facts("technical")).decider).toBe("owner");
  });

  it("an f: incident of a mission request is its Main's at every position (ADR-040); outside a mission it is the owner's, never the Orchestrator's", () => {
    const incident = question({ id: "f:fallback-1", class: "environment" });
    for (const answers of ANSWER_SWITCHES) {
      expect(deciderOf(incident, facts(answers))).toMatchObject({ decider: "main", rule: "mission-fallback", withoutEffects: true });
      expect(deciderOf(incident, facts(answers, { inMission: false }))).toMatchObject({ decider: "owner", rule: "owner" });
      expect(deciderOf({ ...incident, requestId: null }, facts(answers))).toMatchObject({ decider: "owner", rule: "owner" });
    }
  });

  it("a q: outside a mission is the owner's at every position", () => {
    for (const answers of ANSWER_SWITCHES) {
      expect(deciderOf(question(), facts(answers, { inMission: false }))).toMatchObject({ decider: "owner", rule: "owner" });
      expect(deciderOf(question({ requestId: null, id: "q:req-20260929T073348Z:Q2" }), facts(answers))).toMatchObject({ decider: "owner" });
    }
  });
});
