import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ASK_USER_QUESTION, QUESTION_DENIED_MESSAGES, createQuestionBox } from "../plugin/server/question-box";
import { retireActionBoundary } from "../plugin/server/boundary-retired";
import { createAlertStore } from "../plugin/server/alert-store";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { answerDecision } from "../plugin/shared/decisions";
import { fakePaseo, type FakeAgent } from "./helpers/fake-paseo";
import { heldDecisionOf } from "./helpers/held-decision";
import { DECISION_REQUEST, DECISION_WS } from "./helpers/decisions";

/**
 * What is left of the permission handler once the action boundary is gone
 * (ADR-053 decision 4): Claude's `AskUserQuestion` box is denied for every
 * Manager, Worker and Reviewer with the role's channel (ADR-027, amended), and
 * every other permission request is left to Paseo's own prompt. At load, the
 * boundary's open `h:` cards are withdrawn and its `boundary-off` alerts
 * cleared. A temporary data folder only.
 */

const question = (id: string) => ({ id, provider: "claude", name: ASK_USER_QUESTION, kind: "question", title: "Hi, Ann! or Hi Ann!?" });
const bash = (id: string, command: string) => ({ id, provider: "claude", name: "Bash", kind: "tool", detail: { type: "shell", command } });
const agentOf = (id: string, provider: string, pendingPermissions: unknown[] = []): FakeAgent => ({ id, provider, workspaceId: DECISION_WS, status: "running", labels: {}, pendingPermissions });
const hookAgent = (agent: FakeAgent) => ({ id: agent.id, provider: String(agent.provider) });

describe("the question box (ADR-027, amended; ADR-053 decision 4)", () => {
  it("each role gets a plain deny naming its own channel, once per request", async () => {
    const manager = agentOf("m-1", "bm-manager/claude-haiku-4-5");
    const worker = agentOf("w-1", "bm-worker-fallback-1/qwen");
    const reviewer = agentOf("r-1", "bm-reviewer/gpt-5.6");
    const fake = fakePaseo({ agents: [manager, worker, reviewer] });
    const box = createQuestionBox({ log: () => {} });
    expect(await box.onRequested({ agent: hookAgent(manager), request: question("q-m") }, fake.paseo)).toBe("denied");
    expect(await box.onRequested({ agent: hookAgent(worker), request: question("q-w") }, fake.paseo)).toBe("denied");
    expect(await box.onRequested({ agent: hookAgent(reviewer), request: question("q-r") }, fake.paseo)).toBe("denied");
    expect(fake.permissions).toEqual([
      { id: "m-1", requestId: "q-m", response: { behavior: "deny", message: QUESTION_DENIED_MESSAGES.manager } },
      { id: "w-1", requestId: "q-w", response: { behavior: "deny", message: QUESTION_DENIED_MESSAGES.worker } },
      { id: "r-1", requestId: "q-r", response: { behavior: "deny", message: QUESTION_DENIED_MESSAGES.reviewer } },
    ]);
    expect(QUESTION_DENIED_MESSAGES.manager).toContain("Ask the owner in your reply");
    expect(QUESTION_DENIED_MESSAGES.worker).toContain("bm_questions");
    expect(QUESTION_DENIED_MESSAGES.reviewer).toContain("notChecked");
    expect(await box.onRequested({ agent: hookAgent(manager), request: question("q-m") }, fake.paseo)).toBe("ignored");
    expect(fake.permissions).toHaveLength(3);
  });

  it("NEGATIVE: every other request, and another agent's box, is left to Paseo's own prompt", async () => {
    const worker = agentOf("w-1", "bm-worker/claude-sonnet-5");
    const orchestrator = agentOf("o-1", "bm-orchestrator/claude-opus-5");
    const plain = agentOf("x-1", "claude");
    const fake = fakePaseo({ agents: [worker, orchestrator, plain] });
    const box = createQuestionBox({ log: () => {} });
    for (const request of [bash("p-1", "git push origin main"), bash("p-2", "npm test"), { id: "p-3", name: "Write", kind: "tool" }]) {
      expect(await box.onRequested({ agent: hookAgent(worker), request }, fake.paseo), request.id).toBe("ignored");
    }
    expect(await box.onRequested({ agent: hookAgent(orchestrator), request: question("q-o") }, fake.paseo)).toBe("ignored");
    expect(await box.onRequested({ agent: hookAgent(plain), request: question("q-x") }, fake.paseo)).toBe("ignored");
    expect(await box.onRequested(null, fake.paseo)).toBe("ignored");
    expect(fake.permissions).toEqual([]);
  });

  it("the first handle of a run denies a box left pending while nobody watched, and nothing else", async () => {
    const manager = agentOf("m-1", "bm-manager/claude-haiku-4-5", [question("q-old")]);
    const worker = agentOf("w-1", "bm-worker/claude-sonnet-5", [bash("p-1", "git push origin main")]);
    const fake = fakePaseo({ agents: [manager, worker] });
    const box = createQuestionBox({ log: () => {} });
    expect(await box.scan(fake.paseo)).toEqual(["m-1|q-old"]);
    expect(fake.permissions).toEqual([{ id: "m-1", requestId: "q-old", response: { behavior: "deny", message: QUESTION_DENIED_MESSAGES.manager } }]);
    expect(await box.scan({})).toEqual([]);
  });

  it("each scan retries a box whose deny failed, and never denies one twice (the minute pass, ADR-027 amended)", async () => {
    const manager = agentOf("m-1", "bm-manager/claude-haiku-4-5", [question("q-1")]);
    const fake = fakePaseo({ agents: [manager] });
    fake.api.agents.ref("m-1").respondToPermission.mockRejectedValueOnce(new Error("daemon busy"));
    const logs: string[] = [];
    const box = createQuestionBox({ log: (message) => logs.push(message) });
    expect(await box.scan(fake.paseo)).toEqual([]);
    expect(logs[0]).toMatch(/could not deny the question box q-1 of m-1: daemon busy/);
    expect(await box.scan(fake.paseo)).toEqual(["m-1|q-1"]);
    expect(fake.permissions).toEqual([{ id: "m-1", requestId: "q-1", response: { behavior: "deny", message: QUESTION_DENIED_MESSAGES.manager } }]);
    // Still listed as pending (a late listing), or raised again by its event: never a second deny.
    fake.byId("m-1")!.pendingPermissions = [question("q-1")];
    expect(await box.scan(fake.paseo)).toEqual([]);
    expect(await box.onRequested({ agent: hookAgent(manager), request: question("q-1") }, fake.paseo)).toBe("ignored");
    expect(fake.permissions).toHaveLength(1);
    expect(fake.lists).toHaveLength(3);
  });

  it("registers only agent.permission_requested, and a host without hooks registers nothing", async () => {
    const names: string[] = [];
    const remove = createQuestionBox({ log: () => {} }).register({ on: (name: string) => (names.push(name), () => {}) });
    expect(names).toEqual(["agent.permission_requested"]);
    expect(typeof remove).toBe("function");
    expect(typeof createQuestionBox().register({})).toBe("function");
  });
});

describe("what the removed action boundary left, settled at load (ADR-053 decision 4)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bm-boundary-retired-"));
  });
  afterEach(() => {
    clearDecisionStoreCache();
    rmSync(home, { recursive: true, force: true });
  });

  const held = (permissionId: string) =>
    heldDecisionOf({ agentId: "w-1", permissionId, workspaceId: DECISION_WS, requestId: DECISION_REQUEST, question: "The Worker asks to run `git push`.", findings: [], at: "2026-10-01T08:00:00.000Z" });

  it("withdraws every open h: card and keeps the settled ones; an older build's boundary-off alert is no kind any more (ADR-053)", () => {
    const store = createDecisionStore(home);
    store.open(held("p-open"));
    const answered = answerDecision(held("p-answered"), { via: "inbox", optionKey: "deny", at: "2026-10-01T08:05:00.000Z" });
    if (!answered.ok) throw new Error(answered.message);
    store.open(answered.decision);
    const alerts = createAlertStore(home);
    alerts.raise({ workspaceId: DECISION_WS, kind: "permission-waiting", subject: "w-1" });

    const now = () => new Date("2026-12-03T09:00:00.000Z");
    const done = retireActionBoundary(home, { now, log: () => {} });
    expect(done).toEqual({ withdrawn: [held("p-open").id] });
    const after = createDecisionStore(home);
    expect(after.get(held("p-open").id)).toMatchObject({ status: "withdrawn", settledAt: "2026-12-03T09:00:00.000Z" });
    expect(after.get(held("p-answered").id)?.status).toBe("answered");
    expect(createAlertStore(home).list({ open: true }).map((alert) => alert.kind)).toEqual(["permission-waiting"]);
    // Run again: nothing left to do.
    expect(retireActionBoundary(home, { now, log: () => {} })).toEqual({ withdrawn: [] });
  });

  it("no data folder, or an empty one, does nothing and never throws", () => {
    expect(retireActionBoundary(null)).toEqual({ withdrawn: [] });
    expect(retireActionBoundary(home, { log: () => {} })).toEqual({ withdrawn: [] });
  });
});
