import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearBindingCache, type ToolCaller } from "../plugin/server/agent-bindings";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { answersMessageOf } from "../plugin/server/decision-delivery";
import { clearMaterialiserMemory, materialiseTurn } from "../plugin/server/decision-materialiser";
import { handleDecisionsAnswer } from "../plugin/server/decision-rpc";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { createMissionAutonomyStore } from "../plugin/server/mission-autonomy-store";
import { clearRequestIndexCache, createMissionRoster } from "../plugin/server/mission-roster";
import { createMissionStore } from "../plugin/server/mission-store";
import { createMissionTools } from "../plugin/server/mission-tools";
import { createOutbox } from "../plugin/server/outbox";
import { ensureMissionsHome, missionsHomeDirOf, type MissionsPaseo } from "../plugin/server/missions-home";
import { clearTraceStoreCache } from "../plugin/server/trace-store";
import { ANSWER_SWITCHES } from "../plugin/shared/autonomy";
import { deciderOf } from "../plugin/shared/authority";
import { authorityFactsOf } from "../plugin/server/authority-facts";
import {
  ANSWER_VIA,
  OWNER_FACT_PHRASES,
  answerDecision,
  decisionSchema,
  openingPrediction,
  ownerFactOf,
  ownerOnlyRefusalText,
  type Decision,
  type DecisionClass,
  type DecisionOption,
} from "../plugin/shared/decisions";
import { msg, turn } from "./fixtures/orchestrator-traces";
import { fakePaseo } from "./helpers/fake-paseo";

/**
 * WP-113 (missions design §2.4, §4, §5, §8; REQ-189), as ADR-053 decision 3
 * left it: one rule and the mission's switch — the repo policy is not
 * consulted — and the ownerOnly guarantee. A Worker's question of a mission
 * request is its Main's (`bm_answer_worker`) where the switch gives it, never the Orchestrator's; an
 * ownerOnly question only the owner answers, on every path. Temporary data
 * folders and fake Paseo handles only.
 */

const NOW = new Date("2026-10-09T10:00:00.000Z");
const ASKED = "2026-10-09T09:55:00.000Z";
const WS = "wks-a";
const REQ = "req-20261009T095000Z";
const MAIN = "main-1";
const WORKER = "wkr-1";

let root: string;
let home: string;
let logs: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-mission-routing-"));
  home = join(root, ".paseo-bm");
  vi.stubEnv("HOME", root);
  vi.stubEnv("PASEO_BM_HOME", home);
  logs = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearJsonFileCache();
  clearBindingCache();
  clearDecisionStoreCache();
  clearMaterialiserMemory();
  clearRequestIndexCache();
  clearTraceStoreCache();
  rmSync(root, { recursive: true, force: true });
});

const log = (line: string) => void logs.push(line);

function question(overrides: Partial<Decision> & { n?: number } = {}): Decision {
  const { n = 1, ...rest } = overrides;
  const options: DecisionOption[] = [
    { key: "a", label: "dd/mm/yyyy", recommended: true, effects: ["none"] },
    { key: "b", label: "yyyy-mm-dd", recommended: false, effects: ["commit"] },
  ];
  return {
    id: `q:${REQ}:Q${n}`,
    workspaceId: WS,
    requestId: REQ,
    askedBy: { role: "worker", agentId: WORKER },
    askedAt: ASKED,
    round: 1,
    question: "Which date format?",
    subject: "date-format",
    class: "scope",
    options,
    status: "open",
    settledAt: null,
    needsConfirmation: null,
    answer: null,
    grant: null,
    delivery: null,
    supersedes: null,
    supersededBy: null,
    prediction: openingPrediction(options),
    ...rest,
  };
}

/**
 * A repo policy cell as an earlier build stored it in
 * `<data folder>/autonomy/policy.json`. Nothing reads that file any more
 * (ADR-053 decision 3): a test writes it to prove it changes nothing.
 */
function delegateRepo(decisionClass: DecisionClass, mode: "shadow" | "delegate" = "delegate"): void {
  const file = join(home, "autonomy", "policy.json");
  const policy = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as { projects: Record<string, Record<string, unknown>> })
    : { version: 1, projects: { [WS]: {} as Record<string, unknown> }, challenger: { [WS]: true } };
  policy.projects[WS]![decisionClass] = { mode, at: ASKED };
  mkdirSync(join(home, "autonomy"), { recursive: true });
  writeFileSync(file, JSON.stringify(policy));
}

/** A mission of MAIN with REQ of WS in its roster. */
function mission() {
  const created = createMissionStore(home, { now: () => NOW }).create({ code: "WEB", name: "Website", goal: "Ship v2", repos: [WS], createdBy: "owner", mainId: MAIN });
  if (!created.ok) throw new Error(created.reasons.join("; "));
  createMissionRoster(home).add(created.mission.missionId, { requestId: REQ, workspaceId: WS, topic: "dates", workerId: WORKER });
  return created.mission;
}

// ---------------------------------------------------------------------------
// ownerOnly (§5).
// ---------------------------------------------------------------------------

describe("ownerOnly: the guard and the answer (missions design §5)", () => {
  it("the guard marks options that assert something about the owner, in English and Vietnamese", () => {
    const owner = [
      "I have logged in to npm",
      "I've set the token",
      "I’ve run npm login",
      "the owner has a staging account",
      "I am logged in",
      "Tôi đã đăng nhập npm",
      "Tôi đã chạy npm login".normalize("NFD"),
      "tôi có tài khoản staging",
      "Tôi đang dùng cổng 5433",
      "Đã điền mật khẩu",
      "Đã đăng nhập rồi",
      "Dùng tài khoản của tôi",
    ];
    for (const label of owner) expect(ownerFactOf([{ label: "Hold" }, { label }]), label).toBe(label);
    for (const label of ["Use the users table", "Hold until the review", "Chi have a look", "Tôi không biết"]) expect(ownerFactOf([{ label }]), label).toBeNull();
    expect(OWNER_FACT_PHRASES).toContain("của tôi");
  });

  it("only the owner answers an ownerOnly question, never through a Manager's chat; the field is stored", () => {
    const asked = question({ ownerOnly: true });
    expect(decisionSchema.parse(asked).ownerOnly).toBe(true);
    const refusal = { ok: false, refusal: "invalid-answer", message: ownerOnlyRefusalText(asked.id) };
    const at = NOW.toISOString();
    expect(answerDecision(asked, { by: "policy", via: "inbox", optionKey: "a", at })).toEqual(refusal);
    expect(answerDecision(asked, { by: "precedent", precedentId: "p-1", via: "inbox", optionKey: "a", at })).toEqual(refusal);
    expect(answerDecision(asked, { by: "main", via: "main", optionKey: "a", at })).toEqual(refusal);
    expect(answerDecision(asked, { via: "chat-manager", optionKey: "a", at })).toEqual(refusal);
    for (const via of ["inbox", "chat-card", "chat-worker"] as const) {
      expect(answerDecision(asked, { via, optionKey: "a", at }), via).toMatchObject({ ok: true, decision: { answer: { by: "owner", via } } });
    }
  });

  it("no position of the mission's switch gives it to the Main (ADR-053 decision 3)", () => {
    const created = mission();
    delegateRepo("scope");
    const asked = question({ ownerOnly: true });
    for (const answers of ANSWER_SWITCHES) {
      createMissionAutonomyStore(home).setSwitch(created.missionId, answers);
      expect(deciderOf(asked, authorityFactsOf(home)), answers).toMatchObject({ decider: "owner", rule: "owner-only" });
    }
    // Without it, the switch gives it to the Main as before.
    expect(deciderOf(question(), authorityFactsOf(home))).toMatchObject({ decider: "main", rule: "mission-switch" });
  });

  it("a question opened through a BM-QUESTIONS block with an owner fact is ownerOnly, logged, and nothing answers it", async () => {
    const block = ["BM-QUESTIONS", `requestId: ${REQ}`, "Q1: Is npm logged in? [subject: npm-login] [class: environment]", "- a: Tôi đã đăng nhập npm (recommended)", "- b: Not yet"].join("\n");
    const record = turn({ agentId: MAIN, role: "manager", workspaceId: WS, sent: [msg(MAIN, ASKED, block, "agent")] });
    const outcome = await materialiseTurn(record, { home, now: () => NOW, log, workerOf: async () => WORKER });
    expect(outcome.answered).toEqual([]);
    expect(createDecisionStore(home).get(`q:${REQ}:Q1`, WS)).toMatchObject({ status: "open", ownerOnly: true });
    expect(logs.some((line) => line.includes(`q:${REQ}:Q1 is the owner's to answer`))).toBe(true);
  });

  it("a Main-written BM-ANSWERS does not answer it, even in a turn with the owner's message; the owner's words in the Worker's chat do", async () => {
    createDecisionStore(home).open(question({ ownerOnly: true }));
    const answers = ["BM-ANSWERS", `requestId: ${REQ}`, "Q1: a — dd/mm/yyyy"].join("\n");
    const main = turn({ agentId: MAIN, role: "manager", workspaceId: WS, sent: [msg(MAIN, "2026-10-09T09:58:00.000Z", "a", "user")], received: [msg(MAIN, "2026-10-09T09:59:00.000Z", answers)] });
    expect((await materialiseTurn(main, { home, now: () => NOW, log })).answered).toEqual([]);
    expect(createDecisionStore(home).get(`q:${REQ}:Q1`, WS)?.status).toBe("open");
    expect(logs.some((line) => line.includes(`the chat-manager answer to q:${REQ}:Q1 was not recorded`) && line.includes("ownerOnly"))).toBe(true);
    const worker = turn({ agentId: WORKER, role: "worker", workspaceId: WS, requestId: REQ, sent: [msg(WORKER, "2026-10-09T09:59:30.000Z", answers, "user")] });
    expect((await materialiseTurn(worker, { home, now: () => NOW, log })).answered).toEqual([expect.objectContaining({ answer: expect.objectContaining({ by: "owner", via: "chat-worker" }) })]);
  });
});

// ---------------------------------------------------------------------------
// §8: the rule, pure.
// ---------------------------------------------------------------------------

describe("one rule and the mission's switch (ADR-053 decision 3), over the data folder", () => {
  it("the repo policy is not consulted: a delegate or shadow repo cell changes nothing, the switch decides", () => {
    const created = mission();
    const asked = question();
    const release = question({ n: 2, class: "release", subject: "release" });
    const decided = (decision: Decision) => deciderOf(decision, authorityFactsOf(home));
    // A mission never set reads as technical: scope is the Main's, release the owner's.
    expect(decided(asked)).toMatchObject({ decider: "main", rule: "mission-switch", recommend: false });
    expect(decided(release)).toMatchObject({ decider: "owner", rule: "owner" });
    // Every class delegated in the repo: the owner still decides release at technical, and scope at owner.
    for (const decisionClass of ["scope", "release", "security"] as const) delegateRepo(decisionClass);
    expect(decided(release)).toMatchObject({ decider: "owner" });
    createMissionAutonomyStore(home).setSwitch(created.missionId, "owner");
    expect(decided(asked)).toMatchObject({ decider: "owner", rule: "owner" });
    // A shadow cell names no recommender.
    delegateRepo("scope", "shadow");
    expect(decided(asked)).toMatchObject({ decider: "owner", recommend: false });
    // At effects the Main answers release too.
    createMissionAutonomyStore(home).setSwitch(created.missionId, "effects");
    expect(decided(release)).toMatchObject({ decider: "main", rule: "mission-switch" });
    expect(decided(question({ ownerOnly: true }))).toMatchObject({ decider: "owner", rule: "owner-only" });
  });

  it("a mission stored by 0.9.0 is read by the conversion: level 2 answers technical, level 4 effects, level 1 owner", () => {
    const created = mission();
    const decided = (decision: Decision) => deciderOf(decision, authorityFactsOf(home)).decider;
    createMissionAutonomyStore(home).setLevel(created.missionId, 2);
    expect([decided(question()), decided(question({ n: 2, class: "data" }))]).toEqual(["main", "owner"]);
    createMissionAutonomyStore(home).setLevel(created.missionId, 4);
    expect([decided(question()), decided(question({ n: 2, class: "data" }))]).toEqual(["main", "main"]);
    createMissionAutonomyStore(home).setLevel(created.missionId, 1);
    expect([decided(question()), decided(question({ n: 2, class: "data" }))]).toEqual(["owner", "owner"]);
  });

  it("a Main's answer is an option via main, grants nothing, and answers only a Worker's question", () => {
    const answered = answerDecision(question(), { by: "main", via: "main", optionKey: "b", reason: "ISO sorts", at: NOW.toISOString() });
    expect(answered).toMatchObject({ ok: true, decision: { status: "answered", grant: null, answer: { by: "main", via: "main", optionKey: "b", reason: "ISO sorts" } } });
    expect(ANSWER_VIA).toContain("main");
    expect(answerDecision(question(), { by: "main", via: "inbox", optionKey: "a", at: NOW.toISOString() })).toMatchObject({ ok: false });
    expect(answerDecision(question(), { via: "main", optionKey: "a", at: NOW.toISOString() })).toMatchObject({ ok: false });
    expect(answerDecision(question({ id: "o:abc", requestId: REQ }), { by: "main", via: "main", optionKey: "a", at: NOW.toISOString() })).toMatchObject({ ok: false });
    expect(answerDecision(question(), { by: "main", via: "main", words: "whatever", at: NOW.toISOString() })).toMatchObject({ ok: false });
    if (!answered.ok) throw new Error(answered.message);
    expect(decisionSchema.parse(answered.decision).answer?.by).toBe("main");
    // Delivered to the Worker as the Main's answer, never the owner's.
    expect(answersMessageOf(REQ, [answered.decision])).toContain("Q1 was answered by your mission's Main, not the owner (ISO sorts)");
  });
});

// ---------------------------------------------------------------------------
// bm_answer_worker (§4).
// ---------------------------------------------------------------------------

describe("bm_answer_worker (missions design §4, §8)", () => {
  async function setup(recordDelivery?: (decision: Decision) => void) {
    const fake = fakePaseo<MissionsPaseo>({ workspaces: [{ id: WS, directory: "/repo/api" }, { id: "wks-own", directory: missionsHomeDirOf(home) }] });
    await ensureMissionsHome(fake.paseo, { home });
    const settled: Decision[][] = [];
    const onSettled = (decisions: Decision[]): void => {
      settled.push(decisions);
      for (const decision of decisions) recordDelivery?.(decision);
    };
    const tools = createMissionTools({ paseo: () => fake.paseo, home: () => home, log, now: () => NOW, onSettled });
    const created = mission();
    const who: ToolCaller = { agentId: MAIN, role: "manager", workspaceId: "wks-own", requestId: null, parentId: null, batchId: null, missionId: created.missionId };
    const call = (answers: unknown, requestId = REQ) => tools.call("bm_answer_worker", { requestId, answers }, who);
    return { call, settled, mission: created };
  }
  const stored = (n = 1) => createDecisionStore(home).get(`q:${REQ}:Q${n}`, WS)!;

  it("answers a question the mission's switch gives it as the Main, grants nothing, delivers it and journals it", async () => {
    const { call, settled, mission: created } = await setup();
    delegateRepo("scope");
    createDecisionStore(home).open(question());
    const result = await call([{ qn: "Q1", option: "a", why: "The plan says ISO dates." }]);
    expect(result.ok, result.text).toBe(true);
    // Delivery line design §7.3: said from the store after the delivery ran — here a delivery that recorded nothing yet.
    expect(JSON.parse(result.text)).toEqual([
      { qn: "Q1", decisionId: `q:${REQ}:Q1`, state: "answered", said: "recorded as your answer, not the owner's; not delivered to the Worker yet; it grants nothing" },
    ]);
    expect(stored()).toMatchObject({ status: "answered", grant: null, answer: { by: "main", via: "main", optionKey: "a", class: "scope", reason: "The plan says ISO dates." } });
    expect(settled.flat().map((decision) => decision.id)).toEqual([`q:${REQ}:Q1`]);
    expect(createMissionStore(home).journal(created.missionId).at(-1)).toMatchObject({ kind: "decision", by: "main", text: `The Main answered Q1 of request ${REQ}.` });
  });

  it("says what the delivery recorded: delivered, or queued for the Worker's turn end (delivery line design §7.3)", async () => {
    let outcome: "sent" | "queued" = "sent";
    const { call } = await setup((decision) => {
      createDecisionStore(home).transition(decision.id, (current) => ({ ok: true, decision: { ...current, delivery: { to: WORKER, kind: `answers:${REQ}`, at: NOW.toISOString(), outcome } } }), WS);
    });
    delegateRepo("scope");
    createDecisionStore(home).open(question());
    createDecisionStore(home).open(question({ n: 2, subject: "other" }));
    const sent = await call([{ qn: "Q1", option: "a", why: "ISO sorts." }]);
    expect(JSON.parse(sent.text)).toEqual([expect.objectContaining({ qn: "Q1", said: "delivered to the Worker as your answer, not the owner's; it grants nothing" })]);
    outcome = "queued";
    const queued = await call([{ qn: "Q2", option: "a", why: "Fits." }]);
    expect(JSON.parse(queued.text)).toEqual([
      expect.objectContaining({ qn: "Q2", said: "queued for the Worker as your answer, not the owner's: it gets it when its current turn ends; it grants nothing" }),
    ]);
  });

  it("answers only what the mission's switch gives the Main", async () => {
    const { call, mission: created } = await setup();
    createDecisionStore(home).open(question());
    createDecisionStore(home).open(question({ n: 2, class: "release", subject: "push" }));
    createMissionAutonomyStore(home).setSwitch(created.missionId, "owner");
    const refused = await call([{ qn: "Q1", option: "a", why: "x" }]);
    expect(refused.ok).toBe(false);
    expect(refused.text).toContain("Q1 is the owner's (the mission's switch (owner) leaves scope questions to the owner)");
    // As the Manager role says: a recommendation goes through bm_owner_question about the question.
    expect(refused.text).toContain(`recommend an option with bm_owner_question, about: { decisionId: "q:${REQ}:Q1" }`);
    expect(refused.text).not.toContain("in your reply to the owner");
    createMissionAutonomyStore(home).setSwitch(created.missionId, "technical");
    expect((await call([{ qn: "Q2", option: "a", why: "x" }])).text).toContain("Q2 is the owner's (the mission's switch (technical) leaves release questions to the owner)");
    expect((await call([{ qn: "Q1", option: "a", why: "Fits the plan." }])).ok).toBe(true);
    expect(stored(1).answer).toMatchObject({ by: "main" });
    expect(stored(2).status).toBe("open");
    createMissionAutonomyStore(home).setSwitch(created.missionId, "effects");
    expect((await call([{ qn: "Q2", option: "a", why: "Keep it." }])).ok).toBe(true);
    expect(stored(2).answer).toMatchObject({ by: "main", optionKey: "a" });
  });

  it("at effects, answers an effect-class question only with an option without effects (its answer grants none); every option with an effect is the owner's", async () => {
    const { call, settled, mission: created } = await setup();
    createMissionAutonomyStore(home).setSwitch(created.missionId, "effects");
    const options: DecisionOption[] = [
      { key: "a", label: "Push and open the MR", recommended: true, effects: ["push"] },
      { key: "b", label: "Run the migration locally", recommended: false, effects: ["migration"] },
      { key: "c", label: "Hold until the review", recommended: false, effects: ["none"] },
    ];
    createDecisionStore(home).open(question({ class: "data", options, prediction: openingPrediction(options) }));
    for (const option of ["a", "b"]) {
      const refused = await call([{ qn: "Q1", option, why: "Ship it." }]);
      expect(refused.ok).toBe(false);
      expect(refused.text).toContain(`Refused: option ${option} of Q1 declares ${option === "a" ? "push" : "migration"}, which only the owner's answer covers here; choose an option without effects or leave it to the owner. Nothing was answered.`);
    }
    expect(stored()).toMatchObject({ status: "open", answer: null });
    expect(settled).toEqual([]);
    expect((await call([{ qn: "Q1", option: "c", why: "Wait for the review." }])).ok).toBe(true);
    expect(stored().answer).toMatchObject({ by: "main", optionKey: "c" });
    expect(stored().grant).toBeNull();
    // Every option with an effect: the owner's, and the Main is not named.
    const effects: DecisionOption[] = [options[0]!, options[1]!];
    createDecisionStore(home).open(question({ n: 2, class: "release", subject: "ship", options: effects, prediction: openingPrediction(effects) }));
    expect((await call([{ qn: "Q2", option: "b", why: "x" }])).text).toContain("Q2 is the owner's (every option of this data question carries an effect only the owner's answer covers)");
  });

  it("at technical, refuses a commit option too: the Main's answer covers no effect", async () => {
    const { call } = await setup();
    createDecisionStore(home).open(question());
    const refused = await call([{ qn: "Q1", option: "b", why: "ISO sorts." }]);
    expect(refused.ok).toBe(false);
    expect(refused.text).toContain("Refused: option b of Q1 declares commit, which only the owner's answer covers here; choose an option without effects or leave it to the owner. Nothing was answered.");
    expect((await call([{ qn: "Q1", option: "a", why: "As the plan says." }])).ok).toBe(true);
  });

  it("a shadow repo cell is not consulted: the Main answers by the switch, and records no recommendation", async () => {
    const { call, settled } = await setup();
    delegateRepo("scope", "shadow");
    createDecisionStore(home).open(question());
    const result = await call([{ qn: "Q1", option: "a", why: "ISO sorts." }]);
    expect(JSON.parse(result.text)).toEqual([expect.objectContaining({ state: "answered" })]);
    expect(stored()).toMatchObject({ status: "answered", answer: { by: "main", optionKey: "a" } });
    expect(stored().prediction?.main ?? null).toBeNull();
    expect(settled.flat().map((decision) => decision.id)).toEqual([`q:${REQ}:Q1`]);
  });

  it("refuses an ownerOnly question, a settled one, the review cap's question, and a request outside the mission; a late one is still the Main's; a refusal writes nothing", async () => {
    const { call } = await setup();
    delegateRepo("scope");
    delegateRepo("cost");
    const store = createDecisionStore(home);
    store.open(question({ ownerOnly: true }));
    // Mission runtime design §4.1: no time window — a question asked an hour ago is still the Main's.
    store.open(question({ n: 2, subject: "late", askedAt: new Date(NOW.getTime() - 60 * 60_000).toISOString() }));
    store.open(question({ n: 3, subject: "done" }));
    store.transition(`q:${REQ}:Q3`, (current) => answerDecision(current, { via: "inbox", optionKey: "a", at: ASKED }), WS);
    // Delivery line design §5.4: the review cap's one decision is ownerOnly, whatever is delegated.
    const granting = question({ n: 4, subject: "review-cap", class: "cost", ownerOnly: true });
    store.open({ ...granting, options: [{ ...granting.options[0]!, grant: { calls: 3 } }, granting.options[1]!] });
    store.open(question({ n: 5, subject: "fine" }));

    const result = await call([
      { qn: "Q1", option: "a", why: "x" },
      { qn: "Q2", option: "a", why: "x" },
      { qn: "Q3", option: "b", why: "x" },
      { qn: "Q4", option: "a", why: "x" },
      { qn: "Q5", option: "a", why: "x" },
    ]);
    expect(result.ok).toBe(false);
    expect(result.text).toContain(`input.answers[0]: ${ownerOnlyRefusalText(`q:${REQ}:Q1`)}`);
    expect(result.text).not.toContain("input.answers[1]");
    expect(result.text).toContain("input.answers[2]: Q3 was already answered by the owner");
    expect(result.text).toContain(`input.answers[3]: ${ownerOnlyRefusalText(`q:${REQ}:Q4`)}`);
    expect(stored(5).status).toBe("open");
    expect((await call([{ qn: "Q1", option: "a", why: "x" }], "req-20261009T090000Z")).text).toContain("is not one of mission WEB");
  });
});

// ---------------------------------------------------------------------------
// The Main told of the owner's card (§4.1).
// ---------------------------------------------------------------------------

describe("the Main is told of the owner's answer on its card (missions design §4.1)", () => {
  it("delivers a message to the mission's current Main when the owner applies or keeps an m: card", async () => {
    const fake = fakePaseo<MissionsPaseo>({
      agents: [{ id: MAIN, provider: "bm-manager", status: "idle", workspaceId: "wks-own", labels: { "bm.role": "manager" } }],
      workspaces: [{ id: WS, directory: "/repo/api" }, { id: "wks-own", directory: missionsHomeDirOf(home) }],
    });
    await ensureMissionsHome(fake.paseo, { home });
    const tools = createMissionTools({ paseo: () => fake.paseo, home: () => home, log, now: () => NOW });
    const created = mission();
    const who: ToolCaller = { agentId: MAIN, role: "manager", workspaceId: "wks-own", requestId: null, parentId: null, batchId: null, missionId: created.missionId };
    const cli = { find: () => "/bin/paseo", run: async () => ({ code: 0, output: "", timedOut: false }) };
    const open = async (goal: string) => JSON.parse((await tools.call("bm_mission_update", { goal }, who)).text).decisionId as string;

    const applied = await open("Ship v3");
    await handleDecisionsAnswer({ id: applied, optionKey: "apply" }, fake.paseo, { home, now: () => NOW, cli, log });
    const kept = await open("Ship v4");
    await handleDecisionsAnswer({ id: kept, optionKey: "keep" }, fake.paseo, { home, now: () => NOW, cli, log });
    // Both stored in the Main's workspace's outbox, from the owner; the first reached the idle Main at once (the second waits for its turn end).
    const records = createOutbox(home).list("wks-own");
    expect(records.map((record) => [record.kind, record.from, record.to, record.requestId])).toEqual([
      ["message", "owner", MAIN, applied],
      ["message", "owner", MAIN, kept],
    ]);
    expect(records[0]!.text).toContain(`The owner applied your card ${applied}: set its goal`);
    expect(records[1]!.text).toContain(`The owner kept the mission as it is on your card ${kept}.`);
    const told = fake.sends.filter((send) => send.id === MAIN).map((send) => send.text);
    expect(told[0]).toMatch(/^BM-DELIVERY message out-/);
    expect(told[0]).toContain(`The owner applied your card ${applied}`);
  });
});
