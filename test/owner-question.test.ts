import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolCaller } from "../plugin/server/agent-bindings";
import { createMissionAutonomyStore } from "../plugin/server/mission-autonomy-store";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { handleDecisionsAnswer } from "../plugin/server/decision-rpc";
import { createMissionDecisionStore } from "../plugin/server/mission-decisions";
import { clearRequestIndexCache, createMissionRoster } from "../plugin/server/mission-roster";
import { createMissionStore } from "../plugin/server/mission-store";
import { applyMissionDecision, tellMainOfQuestions } from "../plugin/server/mission-tools";
import { createOutbox } from "../plugin/server/outbox";
import { createOwnerQuestionTools, settleOwnerQuestionAnswers } from "../plugin/server/owner-question";
import { createRequestRegistry } from "../plugin/server/request-registry";
import { answerDecision } from "../plugin/shared/decisions";
import { makeDecision } from "./helpers/decisions";
import { fakePaseo } from "./helpers/fake-paseo";

/**
 * Mission runtime design §4.4 and §4.6 (ADR-033 decision 3, REQ-204 d,
 * REQ-205): the Main is told at once of a question it decides; the Main asks
 * the owner with a stored decision, answered on the card or in its chat.
 * A temporary data folder — never the real HOME.
 */

const MISSION = "mis-0123456789";
const MAIN = "main-1";
const HOME_WS = "wks_home";
const REPO = "wks_repo";
const REQ = "req-20261010T033304Z";
const NOW = new Date("2026-10-10T05:00:00.000Z");
const TURN = "2026-10-10T05:00:00.000Z";
let root: string;
let home: string;
const logs: string[] = [];
const CALLER: ToolCaller = { agentId: MAIN, role: "manager", workspaceId: HOME_WS, requestId: null, parentId: null, batchId: null, missionId: MISSION };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-owner-question-"));
  home = join(root, "data");
  logs.length = 0;
  clearRequestIndexCache();
  clearDecisionStoreCache();
  const made = createMissionStore(home, { newId: () => MISSION, env: {}, now: () => NOW }).create({ code: "XAI", name: "XAI", goal: "g", repos: [REPO], createdBy: "owner", mainId: MAIN });
  if (!made.ok) throw new Error(made.reasons.join("; "));
  mkdirSync(join(home, "ui"), { recursive: true });
  writeFileSync(join(home, "ui", "missions-home.json"), JSON.stringify({ schemaVersion: 1, workspaceId: HOME_WS, directory: join(home, "missions", "home") }));
  createMissionRoster(home).add(MISSION, { requestId: REQ, workspaceId: REPO, topic: "G14", workerId: "w-1" });
  createRequestRegistry(home, { backfill: () => [] }).register(REPO, REQ, { source: "tool", managerId: MAIN, workerId: "w-1" });
});

afterEach(() => {
  clearRequestIndexCache();
  clearDecisionStoreCache();
  rmSync(root, { recursive: true, force: true });
});

const deps = () => ({ home, now: NOW, log: (message: string) => logs.push(message) });
const toMain = () => createOutbox(home).list(HOME_WS).filter((record) => record.to === MAIN && record.kind === "message");

describe("the Main is told at once of a question it decides (design §4.4)", () => {
  it("a question the mission's switch gives the Main tells it once; one for the owner tells it nothing", async () => {
    const store = createDecisionStore(home);
    const mine = makeDecision({ id: `q:${REQ}:Q1`, workspaceId: REPO, requestId: REQ, class: "scope", subject: "tools", question: "Which tool list?", options: [{ key: "a", label: "Backend catalogue", recommended: true, effects: ["none"] }, { key: "b", label: "Fixed list", recommended: false, effects: ["none"] }] });
    const owners = makeDecision({ id: `q:${REQ}:Q2`, workspaceId: REPO, requestId: REQ, class: "scope", subject: "login", ownerOnly: true, question: "Your login?" });
    store.open(mine);
    store.open(owners);
    expect(await tellMainOfQuestions([mine, owners], deps())).toBe(1);
    expect(toMain()).toHaveLength(1);
    expect(toMain()[0]).toMatchObject({ from: "plugin", requestId: REQ });
    expect(toMain()[0]!.text).toContain(`Q1 of ${REQ} (scope, tools) is yours to answer by the mission's switch: Which tool list?; options a — Backend catalogue (recommended); b — Fixed list. Answer with bm_answer_worker`);
    // At the owner position, nothing is the Main's: it is told nothing.
    createMissionAutonomyStore(home).setSwitch(MISSION, "owner");
    const later = makeDecision({ ...mine, id: `q:${REQ}:Q3`, subject: "other" });
    store.open(later);
    expect(await tellMainOfQuestions([later], deps())).toBe(0);
  });
});

describe("bm_owner_question (design §4.6)", () => {
  const tools = () => createOwnerQuestionTools({ home: () => home, log: (message) => logs.push(message), now: () => NOW, turnStartOf: () => TURN });

  it("asks the owner with a stored m: question, refusing a malformed one", async () => {
    const refused = await tools().call("bm_owner_question", { question: "Commit .env.serve.local?", options: [{ label: "Commit", recommended: true }, { label: "Leave it", recommended: true }], class: "release" }, CALLER);
    expect(refused).toMatchObject({ ok: false, text: expect.stringContaining("exactly one must be recommended") });
    const asked = await tools().call("bm_owner_question", { question: "Commit .env.serve.local?", options: [{ label: "Commit", recommended: true }, { label: "Leave it untracked" }], class: "release", subject: "env-serve-local" }, CALLER);
    expect(asked.ok).toBe(true);
    const { decisionId } = JSON.parse(asked.text.split("\n").find((line) => line.startsWith("{"))!) as { decisionId: string };
    expect(decisionId).toBe(`m:${MISSION}:1`);
    expect(createMissionDecisionStore(home).get(decisionId)).toMatchObject({
      status: "open",
      class: "release",
      askedBy: { role: "plugin", agentId: MAIN },
      options: [
        { key: "a", label: "Commit", recommended: true },
        { key: "b", label: "Leave it untracked", recommended: false },
      ],
    });
    expect(createMissionStore(home).journal(MISSION, 5).at(-1)).toMatchObject({ kind: "decision", by: "main", text: `The Main asked the owner (${decisionId}): Commit .env.serve.local?` });
    // A caller that is no Main of a mission is refused.
    expect((await tools().call("bm_owner_question", { question: "x", options: [{ label: "a", recommended: true }, { label: "b" }], class: "scope" }, { ...CALLER, agentId: "other", missionId: null })).ok).toBe(false);
  });

  it("an answer typed in the Main's chat is settled at the turn's end only with the owner's words in it, and not told back", async () => {
    await tools().call("bm_owner_question", { question: "Open the MR?", options: [{ label: "Open it", recommended: true }, { label: "Wait" }], class: "release" }, CALLER);
    const id = `m:${MISSION}:1`;
    expect((await tools().call("bm_owner_question", { answered: id, option: "a" }, CALLER)).ok).toBe(true);
    expect(await settleOwnerQuestionAnswers(MAIN, TURN, false, { home, log: (message) => logs.push(message), now: () => NOW })).toEqual([]);
    expect(createMissionDecisionStore(home).get(id)?.status).toBe("open");
    expect((await tools().call("bm_owner_question", { answered: id, words: "mở luôn" }, CALLER)).ok).toBe(true);
    const settled = await settleOwnerQuestionAnswers(MAIN, TURN, true, { home, log: (message) => logs.push(message), now: () => NOW });
    expect(settled.map((decision) => decision.answer)).toEqual([expect.objectContaining({ by: "owner", via: "chat-manager", words: "mở luôn" })]);
    expect(createMissionStore(home).journal(MISSION, 5).at(-1)?.text).toBe(`The owner answered the Main's question ${id}: in words: mở luôn`);
    expect(toMain()).toEqual([]);
    // Refused: both an option and words, or an unknown question.
    expect((await tools().call("bm_owner_question", { answered: id, option: "a", words: "x" }, CALLER)).ok).toBe(false);
    expect((await tools().call("bm_owner_question", { answered: `m:${MISSION}:9`, option: "a" }, CALLER)).ok).toBe(false);
  });

  describe("one card per question (delivery line design §7.2)", () => {
    const workerQuestion = (over: Partial<Parameters<typeof makeDecision>[0]> = {}) =>
      makeDecision({
        id: `q:${REQ}:Q3`,
        workspaceId: REPO,
        requestId: REQ,
        class: "release",
        subject: "env-serve-local",
        question: "Commit .env.serve.local?",
        options: [
          { key: "a", label: "Commit", recommended: true, effects: ["commit"] },
          { key: "b", label: "Leave it untracked", recommended: false, effects: ["none"] },
        ],
        ...over,
      });
    const nothingStored = () => expect(createMissionDecisionStore(home).get(`m:${MISSION}:1`)).toBeNull();

    it("a Main question of the same subject as an open Worker question is refused, the Main's recommendation attached to it", async () => {
      createDecisionStore(home).open(workerQuestion());
      const result = await tools().call("bm_owner_question", { question: "Should the env file be committed?", options: [{ label: "Commit" }, { label: "Leave it untracked", recommended: true }], class: "release", subject: "env-serve-local" }, CALLER);
      expect(result).toEqual({ ok: false, text: `Refused: the Worker's question q:${REQ}:Q3 already asks the owner this. Your recommendation (b — Leave it untracked) is attached to it. Nothing new was stored.` });
      expect(createDecisionStore(home).get(`q:${REQ}:Q3`, REPO)?.prediction?.main).toEqual({ optionKey: "b", reason: "Leave it untracked", at: NOW.toISOString() });
      nothingStored();
      // Asked again: the first recommendation stays.
      const again = await tools().call("bm_owner_question", { question: "Commit .env.serve.local?", options: [{ label: "Commit", recommended: true }, { label: "No" }], class: "release" }, CALLER);
      expect(again.text).toBe(`Refused: the Worker's question q:${REQ}:Q3 already asks the owner this. Your earlier recommendation (b — Leave it untracked) stays attached to it. Nothing new was stored.`);
      expect(createDecisionStore(home).get(`q:${REQ}:Q3`, REPO)?.prediction?.main?.optionKey).toBe("b");
      nothingStored();
    });

    it("the same text, or the question named by about.decisionId, is the same question; an option matches by label, else by key", async () => {
      createDecisionStore(home).open(workerQuestion({ subject: null }));
      const byText = await tools().call("bm_owner_question", { question: "commit  .ENV.serve.local", options: [{ label: "Yes, commit", recommended: true }, { label: "No" }], class: "release", subject: "other" }, CALLER);
      expect(byText.text).toContain("Your recommendation (a — Yes, commit) is attached to it.");
      createDecisionStore(home).open(workerQuestion({ id: `q:${REQ}:Q4`, subject: null, question: "Which branch?", options: [{ key: "a", label: "main", recommended: true, effects: ["none"] }, { key: "b", label: "dev", recommended: false, effects: ["none"] }] }));
      const named = await tools().call("bm_owner_question", { question: "Where should the work land?", options: [{ label: "On main" }, { label: "On a feature branch", recommended: true }, { label: "On dev" }], class: "scope", about: { decisionId: `q:${REQ}:Q4` } }, CALLER);
      expect(named.text).toBe(`Refused: the Worker's question q:${REQ}:Q4 already asks the owner this. Your recommendation (b — On a feature branch) is attached to it. Nothing new was stored.`);
      expect(createDecisionStore(home).get(`q:${REQ}:Q4`, REPO)?.prediction?.main).toMatchObject({ optionKey: "b", reason: "On a feature branch" });
      nothingStored();
    });

    it("a question no open Worker question asks is stored as before; an about naming nothing of the mission is refused", async () => {
      createDecisionStore(home).open(workerQuestion());
      const asked = await tools().call("bm_owner_question", { question: "Deploy now?", options: [{ label: "Deploy", recommended: true }, { label: "Wait" }], class: "release", subject: "deploy" }, CALLER);
      expect(asked.ok).toBe(true);
      expect(createMissionDecisionStore(home).get(`m:${MISSION}:1`)).toMatchObject({ status: "open", subject: "deploy" });
      expect(createDecisionStore(home).get(`q:${REQ}:Q3`, REPO)?.prediction?.main ?? null).toBeNull();
      const stranger = await tools().call("bm_owner_question", { question: "x?", options: [{ label: "a", recommended: true }, { label: "b" }], class: "scope", about: { requestId: "req-20260101T000000Z" } }, CALLER);
      expect(stranger).toMatchObject({ ok: false, text: expect.stringContaining("about.requestId: req-20260101T000000Z is not a request of mission XAI") });
    });
  });

  it("an answer on the card is journaled and told to the Main", async () => {
    await tools().call("bm_owner_question", { question: "Open the MR?", options: [{ label: "Open it", recommended: true }, { label: "Wait" }], class: "release" }, CALLER);
    const id = `m:${MISSION}:1`;
    const mutation = createMissionDecisionStore(home).transition(id, (decision) => answerDecision(decision, { via: "inbox", optionKey: "b", at: NOW.toISOString() }));
    if (mutation.status !== "updated") throw new Error("not answered");
    await applyMissionDecision(mutation.decision, deps());
    expect(toMain().map((record) => record.text.split("\n")[0])).toEqual([`The owner answered your question ${id}: b — Wait.`]);
  });

  it("an answer on the card wakes a resting Main of a mission with no active request: it is never settled as a silent note", async () => {
    await tools().call("bm_owner_question", { question: "Open the MR?", options: [{ label: "Open it", recommended: true }, { label: "Wait" }], class: "release" }, CALLER);
    createMissionRoster(home).setState(MISSION, REQ, "finished");
    const id = `m:${MISSION}:1`;
    const mutation = createMissionDecisionStore(home).transition(id, (decision) => answerDecision(decision, { via: "inbox", optionKey: "b", at: NOW.toISOString() }));
    if (mutation.status !== "updated") throw new Error("not answered");
    const fake = fakePaseo({ agents: [{ id: MAIN, workspaceId: HOME_WS, status: "closed", persistence: { sessionId: "session-1" } }] });
    await applyMissionDecision(mutation.decision, { ...deps(), paseo: fake.paseo });
    expect(fake.sends.map((send) => send.text)).toEqual([expect.stringContaining(`The owner answered your question ${id}: b — Wait.`)]);
    expect(toMain()).toMatchObject([{ state: "delivered", reason: null, from: "owner" }]);
  });
});

describe("another mission's work goes to the owner (ADR-053 decision 5)", () => {
  const OPS = "mis-00000000ab";
  const ASK = "Expose GET /orders for our page.\nWe need { id, total }.";
  const tools = () => createOwnerQuestionTools({ home: () => home, log: (message) => logs.push(message), now: () => NOW, turnStartOf: () => TURN });
  const answerDeps = () => ({ home, now: () => NOW, log: (message: string) => logs.push(message) });
  const messagesTo = (agentId: string) => createOutbox(home).list(HOME_WS).filter((record) => record.to === agentId && record.kind === "message");
  const idOf = (text: string) => (JSON.parse(text) as { decisionId: string }).decisionId;
  const daemon = () =>
    fakePaseo({
      agents: [
        { id: MAIN, workspaceId: HOME_WS, status: "idle" },
        { id: "main-2", workspaceId: HOME_WS, status: "idle" },
      ],
      workspaces: [
        { id: REPO, directory: "/repo/xai" },
        { id: "wks_ops", directory: "/repo/ops" },
        { id: "wks_db", directory: "/repo/db" },
      ],
    });

  beforeEach(() => {
    const made = createMissionStore(home, { newId: () => OPS, env: {}, now: () => NOW }).create({ code: "OPS", name: "Ops", goal: "Run", repos: ["wks_ops", "wks_db"], createdBy: "owner", mainId: "main-2" });
    if (!made.ok) throw new Error(made.reasons.join("; "));
  });

  /** The Main of XAI asks for OPS's work about wks_ops: the card's id. */
  const ask = async (): Promise<string> => {
    const asked = await tools().call("bm_owner_question", { question: ASK, otherMission: { mission: "OPS", repo: "wks_ops" } }, CALLER);
    expect(asked.ok, asked.text).toBe(true);
    return idOf(asked.text);
  };

  it("opens one card that names the other mission and its repo, with three options paseo-bm carries out", async () => {
    const asked = await tools().call("bm_owner_question", { question: ASK, otherMission: { mission: "OPS", repo: "wks_ops" } }, CALLER);
    expect(JSON.parse(asked.text)).toEqual({ decisionId: `m:${MISSION}:1`, mission: "OPS", repo: "wks_ops" });
    const card = createMissionDecisionStore(home).get(`m:${MISSION}:1`)!;
    expect(card).toMatchObject({
      status: "open",
      class: "scope",
      subject: "other-mission",
      requestId: null,
      askedBy: { role: "plugin", agentId: MAIN },
      question: "Mission XAI (XAI): its Main needs work or an answer from mission OPS (Ops), repo wks_ops:\n> Expose GET /orders for our page.\n> We need { id, total }.",
    });
    expect(card.options).toEqual([
      { key: "send", label: "Send it to mission OPS's Main as a request", recommended: false, effects: [], action: { kind: "mission-ask", missionId: MISSION, to: OPS, repo: "wks_ops", text: ASK } },
      { key: "add", label: "Add wks_ops to mission XAI", recommended: false, effects: [], action: { kind: "mission-change", missionId: MISSION, change: { addRepos: ["wks_ops"] } } },
      { key: "not-now", label: "Not now", recommended: false, effects: [] },
    ]);
    expect(createMissionStore(home).journal(MISSION, 5).at(-1)).toMatchObject({ kind: "decision", by: "main", text: `The Main asked the owner (m:${MISSION}:1) for mission OPS's work: Expose GET /orders for our page.` });
    // Only the owner answers it: the Main cannot record an answer to it.
    expect((await tools().call("bm_owner_question", { answered: `m:${MISSION}:1`, option: "send" }, CALLER)).text).toContain(`is not a question of yours on mission XAI`);
    // The one repo outside the Main's mission needs no name.
    createMissionStore(home).update(OPS, (mission) => ({ ...mission, charter: { ...mission.charter, repos: ["wks_ops", REPO] } }));
    const single = await tools().call("bm_owner_question", { question: "Which port does ops use?", otherMission: { mission: "OPS" } }, CALLER);
    expect(JSON.parse(single.text)).toMatchObject({ mission: "OPS", repo: "wks_ops" });
  });

  it("refuses what the card cannot carry, storing nothing", async () => {
    const refusal = async (input: Record<string, unknown>) => {
      const result = await tools().call("bm_owner_question", input, CALLER);
      expect(result.ok, result.text).toBe(false);
      return result.text;
    };
    expect(await refusal({ question: ASK, otherMission: { mission: "OPS" } })).toContain("otherMission.repo: mission OPS works in wks_ops, wks_db; name the one the ask is about");
    expect(await refusal({ question: ASK, otherMission: { mission: "NOPE" } })).toContain("otherMission.mission: unknown mission NOPE (bm_peers lists the missions)");
    expect(await refusal({ question: ASK, otherMission: { mission: "XAI" } })).toContain("otherMission.mission: XAI is your own mission; give the work a Worker with bm_create_worker");
    expect(await refusal({ question: ASK, otherMission: { mission: "OPS", repo: REPO } })).toContain(`otherMission.repo: ${REPO} is a repo of your mission`);
    expect(await refusal({ question: ASK, otherMission: { mission: "OPS", repo: "wks_web" } })).toContain("otherMission.repo: wks_web is not a repo of mission OPS (wks_ops, wks_db)");
    expect(await refusal({ question: ASK, options: [{ label: "a", recommended: true }, { label: "b" }], class: "scope", otherMission: { mission: "OPS", repo: "wks_ops" } })).toContain("options: leave it out with otherMission");
    expect(await refusal({ otherMission: { mission: "OPS", repo: "wks_ops" } })).toContain("question: required with otherMission");
    expect(createMissionDecisionStore(home).list(MISSION)).toEqual([]);
    const id = await ask();
    expect(await refusal({ question: "expose GET  /orders for our page. we need { id, total }.", otherMission: { mission: "OPS", repo: "wks_ops" } })).toBe(`Refused: your card ${id} already asks the owner this. Nothing was recorded.`);
    createMissionStore(home).update(OPS, (mission) => ({ ...mission, state: "closed" }));
    expect(await refusal({ question: "Anything else?", otherMission: { mission: "OPS", repo: "wks_ops" } })).toContain("otherMission.mission: mission OPS is closed");
    expect(createMissionDecisionStore(home).list(MISSION)).toHaveLength(1);
  });

  it("send: the ask goes to that mission's Main as the owner's request, naming the asking mission and the card; both journals note it, the asking Main is told", async () => {
    const id = await ask();
    const fake = daemon();
    const answered = await handleDecisionsAnswer({ id, optionKey: "send" }, fake.paseo, answerDeps());
    expect(answered.decision).toMatchObject({ status: "answered", answer: { by: "owner", optionKey: "send" } });
    expect(messagesTo("main-2")).toMatchObject([{ from: "owner", requestId: OPS, state: "delivered" }]);
    expect(fake.sends.filter((sent) => sent.id === "main-2")).toHaveLength(1);
    expect(messagesTo("main-2")[0]!.text).toBe(
      [
        `The owner sends you a request from mission XAI "XAI" (their card ${id}, about wks_ops):`,
        "> Expose GET /orders for our page.",
        "> We need { id, total }.",
        "It is the owner's request to your mission: give it a Worker, or tell the owner in one line why not. When it is done, tell the owner, naming mission XAI: its Main hears of it from them.",
        "bm_mission shows the mission as it stands.",
      ].join("\n"),
    );
    expect(toMain().map((record) => record.text.split("\n")[0])).toEqual([`The owner sent your ask on card ${id} to mission OPS's Main as their request; you hear of the result from the owner.`]);
    expect(createMissionStore(home).journal(OPS, 5).at(-1)).toMatchObject({ kind: "decision", by: "owner", text: `The owner sent a request from mission XAI (${id}): Expose GET /orders for our page. We need { id, total }.`, ref: id });
    expect(createMissionStore(home).journal(MISSION, 5).at(-1)).toMatchObject({ kind: "decision", by: "owner", text: `The owner sent the ask ${id} to mission OPS's Main.` });
    // The asking mission's charter is as it was.
    expect(createMissionStore(home).get(MISSION)!.charter.repos).toEqual([REPO]);
  });

  it("the card shows the ask whole: an ask the card would cut is refused, naming the limit; one that fits is stored and sent exactly as shown", async () => {
    const header = "Mission XAI (XAI): its Main needs work or an answer from mission OPS (Ops), repo wks_ops:\n> ";
    const fits = "x".repeat(1_000 - header.length);
    const long = await tools().call("bm_owner_question", { question: `${fits}y`, otherMission: { mission: "OPS", repo: "wks_ops" } }, CALLER);
    expect(long.ok).toBe(false);
    expect(long.text).toContain("question: the owner's card shows your ask whole in at most 1000 characters with its header and quote marks; this one needs 1001. Shorten the ask by 1 characters");
    expect(createMissionDecisionStore(home).list(MISSION)).toEqual([]);
    const asked = await tools().call("bm_owner_question", { question: fits, otherMission: { mission: "OPS", repo: "wks_ops" } }, CALLER);
    expect(asked.ok, asked.text).toBe(true);
    const id = idOf(asked.text);
    const card = createMissionDecisionStore(home).get(id)!;
    expect(card.question).toBe(`${header}${fits}`);
    expect(card.question).toHaveLength(1_000);
    expect(card.options[0]!.action).toMatchObject({ kind: "mission-ask", text: fits });
    await handleDecisionsAnswer({ id, optionKey: "send" }, daemon().paseo, answerDeps());
    expect(messagesTo("main-2")[0]!.text.split("\n")[1]).toBe(`> ${fits}`);
  });

  it("send is refused when the card does not show the ask it would send: the owner approves only what they read", async () => {
    const id = await ask();
    // A card whose question no longer shows the whole ask (an older build cut it).
    createMissionDecisionStore(home).transition(id, (decision) => ({ ok: true, decision: { ...decision, question: decision.question.replace("> We need { id, total }.", "> We need …") } }));
    await expect(handleDecisionsAnswer({ id, optionKey: "send" }, daemon().paseo, answerDeps())).rejects.toMatchObject({ code: "E_MISSION_INVALID", message: expect.stringContaining("this card does not show the whole ask it would send") });
    expect(createMissionDecisionStore(home).get(id)!.status).toBe("open");
    expect(messagesTo("main-2")).toEqual([]);
    // Not now still answers it.
    await handleDecisionsAnswer({ id, optionKey: "not-now" }, daemon().paseo, answerDeps());
    expect(createMissionDecisionStore(home).get(id)!.status).toBe("answered");
  });

  it("send is refused while that mission is closed or has no Main: nothing is written, the card stays open", async () => {
    const id = await ask();
    createMissionStore(home).update(OPS, (mission) => ({ ...mission, state: "closed" }));
    await expect(handleDecisionsAnswer({ id, optionKey: "send" }, null, answerDeps())).rejects.toMatchObject({ code: "E_MISSION_INVALID", message: expect.stringContaining("mission OPS is closed; choose another option") });
    createMissionStore(home).update(OPS, (mission) => ({ ...mission, state: "open", mainId: null }));
    await expect(handleDecisionsAnswer({ id, optionKey: "send" }, null, answerDeps())).rejects.toMatchObject({ code: "E_MISSION_INVALID", message: expect.stringContaining("mission OPS has no Main right now; try again in a moment") });
    expect(createMissionDecisionStore(home).get(id)!.status).toBe("open");
    expect(messagesTo("main-2")).toEqual([]);
  });

  it("add: the repo joins this mission as the owner's mission change; the other mission's Main hears nothing", async () => {
    const id = await ask();
    const fake = daemon();
    await handleDecisionsAnswer({ id, optionKey: "add" }, fake.paseo, answerDeps());
    expect(createMissionStore(home).get(MISSION)!.charter.repos).toEqual([REPO, "wks_ops"]);
    expect(createMissionStore(home).journal(MISSION, 5).at(-1)).toMatchObject({ kind: "charter", by: "owner", ref: id });
    expect(toMain()).toHaveLength(1);
    expect(toMain()[0]!.text).toContain("add the repos wks_ops");
    expect(messagesTo("main-2")).toEqual([]);
  });

  it("not now: nothing changes; the journal and the asking Main read the owner's choice", async () => {
    const id = await ask();
    await handleDecisionsAnswer({ id, optionKey: "not-now" }, daemon().paseo, answerDeps());
    expect(createMissionStore(home).get(MISSION)!.charter.repos).toEqual([REPO]);
    expect(createMissionStore(home).journal(MISSION, 5).at(-1)).toMatchObject({ kind: "decision", by: "owner", text: `The owner chose "Not now" (${id}).` });
    expect(toMain().map((record) => record.text.split("\n")[0])).toEqual([`The owner chose "Not now" on your card ${id}.`]);
    expect(messagesTo("main-2")).toEqual([]);
  });
});
