import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAlertStore } from "../plugin/server/alert-store";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { ORCHESTRATOR_DIR_NAME } from "../plugin/server/data-home";
import { handleDecisionsOverride } from "../plugin/server/decision-override";
import { handleDecisionsAnswer, handleDecisionsConfirm } from "../plugin/server/decision-rpc";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { createMissionDecisionStore } from "../plugin/server/mission-decisions";
import { createMissionStore } from "../plugin/server/mission-store";
import type { CliResult } from "../plugin/server/paseo-cli";
import {
  ORCHESTRATOR_RETIRED_TITLE,
  ORCHESTRATOR_RETIREMENT_RETRY_MS,
  createOrchestratorRetirement,
  isOrchestratorDecision,
  isRetiredOrchestrator,
  retireOrchestratorData,
  retireOrchestrators,
  retiredMissionCardRefusalOf,
  retiredOrchestratorDecisionRefusalOf,
  type OrchestratorAgentPaseo,
  type OrchestratorAgentSnapshot,
} from "../plugin/server/retired-orchestrator";
import { DashboardError } from "../plugin/shared/contracts";
import { overrideDecisionOf } from "../plugin/shared/decision-override";
import { answerDecision, type Decision, type PreparedAction } from "../plugin/shared/decisions";
import { dataFolder, removeDataFolders } from "./helpers/data-folder";
import { DECISION_WS, makeDecision } from "./helpers/decisions";

/**
 * The retired Orchestrator (ADR-053 decision 1; simplification plan §4 item 6):
 * the startup pass that withdraws its open `o:` decisions and the open split,
 * merge and arbitration cards and clears the retired alerts; the refusal to
 * apply any of them; and the pass that relabels live Orchestrators as retired,
 * idempotently. Temporary data folders and small fakes only; never a daemon.
 */

const NOW = new Date("2026-12-03T10:00:00.000Z");
const O1 = "o:3f2b1c9e-1d2a-4b5c-8d9e-0a1b2c3d4e5f";
const O2 = "o:7a1d2c3b-4e5f-4a6b-9c8d-1e2f3a4b5c6d";

afterEach(() => {
  clearDecisionStoreCache();
  clearJsonFileCache();
  removeDataFolders();
});

/** An Orchestrator decision as an earlier build stored it. */
function orchestratorDecision(id: string, over: Partial<Decision> = {}): Decision {
  return makeDecision({
    id,
    requestId: null,
    askedBy: { role: "orchestrator", agentId: "orch-1" },
    options: [
      { key: "a", label: "Tell the Main", recommended: true, effects: [], action: { kind: "command", to: "manager", agentId: "main-1", intent: "other", body: "Look at req-1.", effects: [] } },
      { key: "b", label: "Leave it", recommended: false, effects: [] },
    ],
    ...over,
  });
}

/**
 * `decision` stored answered for the owner by the policy, as an earlier build
 * did, and the override (`r:`) of it that build opened, open; both returned.
 */
function overriddenByAnEarlierBuild(home: string, decision: Decision, overrideId: string): { delegated: Decision; override: Decision } {
  const store = createDecisionStore(home);
  store.open(decision);
  const answered = store.transition(decision.id, (current) => answerDecision(current, { by: "policy", via: "inbox", optionKey: "b", class: "scope", reason: "The owner's policy.", at: "2026-12-01T00:00:00.000Z" }));
  if (answered.status !== "updated") throw new Error(`fixture: ${JSON.stringify(answered)}`);
  const override = store.open(overrideDecisionOf(answered.decision, { id: overrideId, at: "2026-12-01T00:05:00.000Z" })).decision;
  return { delegated: answered.decision, override };
}

/** A mission and its decision store, with one card per retired action and one transfer card, all open. */
function missions(home: string) {
  const store = createMissionStore(home, { now: () => NOW });
  const make = (code: string) => {
    const made = store.create({ code, name: code, goal: "Ship it.", repos: ["wks_shop"], createdBy: "owner", mainId: `main-${code}` });
    if (!made.ok) throw new Error(made.reasons.join("; "));
    return made.mission.missionId;
  };
  const pay = make("PAY");
  const shop = make("SHOP");
  const cards = createMissionDecisionStore(home);
  const card = (action: PreparedAction | null, status: Decision["status"] = "open"): string => {
    const id = cards.nextId(pay);
    cards.open({
      ...makeDecision({ id, workspaceId: pay, requestId: null, askedBy: { role: "plugin", agentId: null }, subject: null, class: "scope" }),
      options: [
        { key: "apply", label: "Apply", recommended: true, effects: [], ...(action === null ? {} : { action }) },
        { key: "keep", label: "Keep as is", recommended: false, effects: [] },
      ],
      status,
    });
    return id;
  };
  const split = card({ kind: "mission-split", missionId: pay, split: { name: "Refunds", code: "REF", goal: "Refunds.", repos: ["wks_shop"], requestIds: [], reason: "Too big." } });
  const merge = card({ kind: "mission-merge", missionId: pay, from: shop });
  const arbitration = card({ kind: "arbitration", missionId: pay, arbitrationId: "arb-0123456789", goal: "Payments only." });
  const transfer = card({ kind: "mission-transfer", missionId: pay, to: shop, requestIds: ["req-20261201T090000Z"], reason: "It is SHOP's work." });
  const plain = card(null);
  return { store, cards, pay, shop, split, merge, arbitration, transfer, plain };
}

describe("at load: the retired Orchestrator's open decisions and the retired mission cards are withdrawn", () => {
  it("withdraws open o: decisions and open split, merge and arbitration cards only; answered ones, q: decisions, transfer and plain cards are untouched", () => {
    const home = dataFolder("bm-retired-");
    const decisions = createDecisionStore(home);
    decisions.open(orchestratorDecision(O1));
    decisions.open(orchestratorDecision(O2));
    expect(decisions.transition(O2, (decision) => answerDecision(decision, { via: "inbox", optionKey: "b", words: null, at: "2026-12-01T00:00:00.000Z" })).status).toBe("updated");
    decisions.open(makeDecision());
    const m = missions(home);
    const alerts = createAlertStore(home, { now: () => NOW });
    alerts.raise({ workspaceId: DECISION_WS, kind: "request-stalled", subject: "req-20261201T090000Z" });

    const done = retireOrchestratorData(home, { now: () => NOW, log: () => {} });

    expect(done.withdrawn).toEqual([O1]);
    expect([...done.cards].sort()).toEqual([m.split, m.merge, m.arbitration].sort());
    expect(createDecisionStore(home).get(O1)).toMatchObject({ status: "withdrawn", settledAt: NOW.toISOString(), answer: null });
    expect(createDecisionStore(home).get(O2)?.status).toBe("answered");
    expect(createDecisionStore(home).get(makeDecision().id)?.status).toBe("open");
    for (const id of [m.split, m.merge, m.arbitration]) expect(m.cards.get(id)?.status).toBe("withdrawn");
    for (const id of [m.transfer, m.plain]) expect(m.cards.get(id)?.status).toBe("open");
    // A withdrawn card stays readable as it was: its retired action still parses.
    expect(m.cards.get(m.split)?.options[0]?.action?.kind).toBe("mission-split");
    expect(createAlertStore(home).list({ open: true }).map((alert) => alert.kind)).toEqual(["request-stalled"]);
  });

  it("withdraws an open override (r:) of an o: decision; an override of a Worker's question and an answered one are untouched", () => {
    const home = dataFolder("bm-retired-");
    const ofOrchestrator = overriddenByAnEarlierBuild(home, orchestratorDecision(O1), "r:override-o1").override;
    const ofQuestion = overriddenByAnEarlierBuild(home, makeDecision(), "r:override-q1").override;
    const answeredOfOrchestrator = overriddenByAnEarlierBuild(home, orchestratorDecision(O2), "r:override-o2").override;
    const settled = createDecisionStore(home).transition(answeredOfOrchestrator.id, (current) => answerDecision(current, { via: "inbox", optionKey: "a", at: "2026-12-02T00:00:00.000Z" }));
    expect(settled.status).toBe("updated");
    expect([ofOrchestrator, answeredOfOrchestrator].map(isOrchestratorDecision)).toEqual([true, true]);
    expect(isOrchestratorDecision(ofQuestion)).toBe(false);

    const done = retireOrchestratorData(home, { now: () => NOW, log: () => {} });

    expect(done.withdrawn).toEqual([ofOrchestrator.id]);
    expect(createDecisionStore(home).get(ofOrchestrator.id)).toMatchObject({ status: "withdrawn", settledAt: NOW.toISOString(), answer: null });
    expect(createDecisionStore(home).get(ofQuestion.id)?.status).toBe("open");
    expect(createDecisionStore(home).get(answeredOfOrchestrator.id)?.status).toBe("answered");
    // The o: decisions it overrides stay as they were stored: answered.
    for (const id of [O1, O2]) expect(createDecisionStore(home).get(id)?.status).toBe("answered");
  });

  it("is idempotent: a second pass withdraws, clears and writes nothing", () => {
    const home = dataFolder("bm-retired-");
    createDecisionStore(home).open(orchestratorDecision(O1));
    missions(home);
    retireOrchestratorData(home, { now: () => NOW, log: () => {} });
    const decisionsDir = join(home, "decisions");
    const before = readdirSync(decisionsDir).map((name) => readFileSync(join(decisionsDir, name), "utf8"));
    expect(retireOrchestratorData(home, { now: () => new Date(NOW.getTime() + 60_000), log: () => {} })).toEqual({ withdrawn: [], cards: [] });
    expect(readdirSync(decisionsDir).map((name) => readFileSync(join(decisionsDir, name), "utf8"))).toEqual(before);
  });

  it("no data folder does nothing; the orchestrator/ folder an earlier build wrote is never moved, changed or deleted", () => {
    expect(retireOrchestratorData(null)).toEqual({ withdrawn: [], cards: [] });
    const home = dataFolder("bm-retired-");
    const dir = join(home, ORCHESTRATOR_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    const files = { "interventions.json": '{"version":1,"entries":[]}\n', "proposals.json": '{"version":1,"commands":[{"id":"c1"}]}\n' };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    createDecisionStore(home).open(orchestratorDecision(O1));
    createAlertStore(home).raise({ workspaceId: DECISION_WS, kind: "permission-waiting", subject: "w1" });
    expect(retireOrchestratorData(home, { now: () => NOW, log: () => {} }).withdrawn).toEqual([O1]);
    expect(readdirSync(dir).sort()).toEqual(Object.keys(files).sort());
    for (const [name, text] of Object.entries(files)) expect(readFileSync(join(dir, name), "utf8")).toBe(text);
  });
});

describe("a retired card or decision is never applied, whatever the answer", () => {
  const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
    try {
      await run();
      return "none";
    } catch (error) {
      return error instanceof DashboardError ? error.code : String(error);
    }
  };

  it("decisions.answer and decisions.confirm of an o: decision are refused with E_DECISION_SETTLED; nothing is written or handed over", async () => {
    const home = dataFolder("bm-retired-");
    createDecisionStore(home).open(orchestratorDecision(O1));
    const settled: string[] = [];
    const deps = { env: { PASEO_BM_HOME: home }, now: () => NOW, onSettled: (decisions: Decision[]) => void settled.push(...decisions.map((entry) => entry.id)) };
    expect(retiredOrchestratorDecisionRefusalOf(O1)).toMatch(/withdrawn: the Orchestrator is retired/);
    expect(retiredOrchestratorDecisionRefusalOf(makeDecision().id)).toBeNull();
    expect(await codeOf(() => handleDecisionsAnswer({ id: O1, optionKey: "a" }, null, deps))).toBe("E_DECISION_SETTLED");
    expect(await codeOf(() => handleDecisionsAnswer({ id: O1, words: "do it" }, null, deps))).toBe("E_DECISION_SETTLED");
    expect(await codeOf(() => handleDecisionsConfirm({ id: O1, answered: true }, null, deps))).toBe("E_DECISION_SETTLED");
    expect(createDecisionStore(home).get(O1)).toMatchObject({ status: "open", answer: null, delivery: null });
    expect(settled).toEqual([]);
  });

  it("an open override (r:) of an o: decision is refused on decisions.answer and decisions.confirm with E_DECISION_SETTLED; nothing is written or handed over", async () => {
    const home = dataFolder("bm-retired-");
    const { override } = overriddenByAnEarlierBuild(home, orchestratorDecision(O1), "r:override-o1");
    const settled: string[] = [];
    const deps = { env: { PASEO_BM_HOME: home }, now: () => NOW, onSettled: (decisions: Decision[]) => void settled.push(...decisions.map((entry) => entry.id)) };
    expect(retiredOrchestratorDecisionRefusalOf(override)).toMatch(/^r:override-o1 is withdrawn: the Orchestrator is retired/);
    // A bare id overrides nothing, so it reads as no Orchestrator decision.
    expect(retiredOrchestratorDecisionRefusalOf(override.id)).toBeNull();
    expect(await codeOf(() => handleDecisionsAnswer({ id: override.id, optionKey: "a" }, null, deps))).toBe("E_DECISION_SETTLED");
    expect(await codeOf(() => handleDecisionsAnswer({ id: override.id, words: "do it" }, null, deps))).toBe("E_DECISION_SETTLED");
    expect(await codeOf(() => handleDecisionsConfirm({ id: override.id, answered: true }, null, deps))).toBe("E_DECISION_SETTLED");
    expect(createDecisionStore(home).get(override.id)).toMatchObject({ status: "open", answer: null, delivery: null });
    expect(settled).toEqual([]);
  });

  it("decisions.override refuses a new override of an o: decision answered for the owner with E_DECISION_SETTLED, writing nothing; a Worker's question still can be", async () => {
    const home = dataFolder("bm-retired-");
    const store = createDecisionStore(home);
    const delegate = (decision: Decision) => {
      store.open(decision);
      const moved = store.transition(decision.id, (current) => answerDecision(current, { by: "policy", via: "inbox", optionKey: "b", class: "scope", reason: "The owner's policy.", at: "2026-12-01T00:00:00.000Z" }));
      if (moved.status !== "updated") throw new Error(`fixture: ${JSON.stringify(moved)}`);
    };
    delegate(orchestratorDecision(O1));
    delegate(makeDecision());
    const deps = { env: { PASEO_BM_HOME: home }, now: () => NOW, newId: () => "override-1" };
    const before = JSON.stringify(createDecisionStore(home).list());
    expect(await codeOf(async () => handleDecisionsOverride({ id: O1 }, deps))).toBe("E_DECISION_SETTLED");
    expect(JSON.stringify(createDecisionStore(home).list())).toBe(before);
    expect(createDecisionStore(home).get(O1)?.reversals ?? []).toEqual([]);
    expect(handleDecisionsOverride({ id: makeDecision().id }, deps).decision).toMatchObject({ id: "r:override-1", status: "open", supersedes: makeDecision().id });
  });

  it("an open split, merge or arbitration card is refused with E_MISSION_INVALID on every option; nothing is answered or applied", async () => {
    const home = dataFolder("bm-retired-");
    const m = missions(home);
    const before = JSON.stringify(m.store.list());
    for (const id of [m.split, m.merge, m.arbitration]) {
      expect(retiredMissionCardRefusalOf(m.cards.get(id)!)).toMatch(/is withdrawn: mission splits, merges and arbitrations are retired, so nothing was applied/);
      for (const optionKey of ["apply", "keep"]) {
        expect(await codeOf(() => handleDecisionsAnswer({ id, optionKey }, null, { env: { PASEO_BM_HOME: home }, now: () => NOW }))).toBe("E_MISSION_INVALID");
      }
      expect(m.cards.get(id)).toMatchObject({ status: "open", answer: null });
    }
    // No mission was created, closed or changed.
    expect(JSON.stringify(createMissionStore(home).list())).toBe(before);
    expect(retiredMissionCardRefusalOf(m.cards.get(m.transfer)!)).toBeNull();
  });
});

/** A Paseo that lists `agents` (honouring the label filter only when asked to) and records the CLI's relabels into them. */
function orchestrators(agents: OrchestratorAgentSnapshot[], options: { ignoreFilter?: boolean; failList?: number } = {}) {
  let failures = options.failList ?? 0;
  const lists: unknown[] = [];
  const paseo: OrchestratorAgentPaseo = {
    agents: {
      async list(query) {
        lists.push(query.filter);
        if (failures > 0) {
          failures -= 1;
          throw new Error("daemon not ready");
        }
        const wanted = query.filter.labels ?? {};
        const matched = agents.filter((agent) => options.ignoreFilter === true || Object.entries(wanted).every(([key, value]) => agent.labels?.[key] === value));
        return { entries: matched.map((agent) => ({ agent: { ...agent, labels: { ...agent.labels } } })) };
      },
    },
  };
  const titles: Array<[string, string]> = [];
  const relabels: Array<[string, Record<string, string>]> = [];
  let failLabel = new Set<string>();
  const deps = {
    log: () => {},
    setTitle: async (id: string, title: string): Promise<CliResult> => {
      titles.push([id, title]);
      return { ok: true } as CliResult;
    },
    setLabels: async (id: string, labels: Readonly<Record<string, string>>): Promise<CliResult> => {
      relabels.push([id, { ...labels }]);
      if (failLabel.has(id)) return { ok: false, reason: "paseo said no" } as CliResult;
      const agent = agents.find((entry) => entry.id === id);
      if (agent !== undefined) agent.labels = { ...agent.labels, ...labels };
      return { ok: true } as CliResult;
    },
  };
  return { paseo, deps, titles, relabels, lists, failLabelOf: (ids: string[]) => (failLabel = new Set(ids)) };
}

const main = (id: string, over: Partial<OrchestratorAgentSnapshot> = {}): OrchestratorAgentSnapshot => ({
  id,
  createdAt: "2026-11-01T00:00:00.000Z",
  labels: { "bm.role": "orchestrator", "bm.orchestrator": "main" },
  archivedAt: null,
  ...over,
});

describe("live Orchestrators are relabelled retired (ADR-053 decision 1)", () => {
  it("retitles then relabels every unarchived Orchestrator labelled main, and only those, even on a host that ignores the label filter", async () => {
    const agents = [
      main("orch-1"),
      main("orch-2"),
      main("orch-archived", { archivedAt: "2026-11-20T00:00:00.000Z" }),
      main("worker-1", { labels: { "bm.role": "worker" } }),
      main("orch-retired", { labels: { "bm.role": "orchestrator", "bm.orchestrator": "retired" } }),
    ];
    const fake = orchestrators(agents, { ignoreFilter: true });
    const done = await retireOrchestrators(fake.paseo, fake.deps);
    expect(done).toEqual({ retired: ["orch-1", "orch-2"], failed: [] });
    expect(fake.titles).toEqual([
      ["orch-1", ORCHESTRATOR_RETIRED_TITLE],
      ["orch-2", ORCHESTRATOR_RETIRED_TITLE],
    ]);
    expect(fake.relabels).toEqual([
      ["orch-1", { "bm.orchestrator": "retired" }],
      ["orch-2", { "bm.orchestrator": "retired" }],
    ]);
    // Only unarchived agents labelled as the one Orchestrator are asked for.
    expect(fake.lists).toEqual([{ labels: { "bm.role": "orchestrator", "bm.orchestrator": "main" }, includeArchived: false }]);
  });

  it("is idempotent: a second pass finds nobody labelled main and changes nothing", async () => {
    const agents = [main("orch-1")];
    const fake = orchestrators(agents);
    expect((await retireOrchestrators(fake.paseo, fake.deps)).retired).toEqual(["orch-1"]);
    expect(await retireOrchestrators(fake.paseo, fake.deps)).toEqual({ retired: [], failed: [] });
    expect(fake.relabels).toHaveLength(1);
    expect(fake.titles).toHaveLength(1);
  });

  it("a retired agent is what the archiving pass recognises: labelled retired by the retirement, whatever its provider; one still labelled main is not", async () => {
    const agents = [main("orch-1")];
    const fake = orchestrators(agents);
    expect(isRetiredOrchestrator({ provider: "bm-orchestrator", labels: agents[0]!.labels })).toBe(false);
    expect(isRetiredOrchestrator({ provider: "claude", labels: agents[0]!.labels })).toBe(false);
    await retireOrchestrators(fake.paseo, fake.deps);
    expect(isRetiredOrchestrator({ provider: "bm-orchestrator", labels: agents[0]!.labels })).toBe(true);
    // The retirement relabels an Orchestrator on any provider, so the archiving pass takes it on any provider.
    for (const provider of ["claude", "codex/gpt-5.5", "bm-worker", undefined]) expect(isRetiredOrchestrator({ provider, labels: agents[0]!.labels }), String(provider)).toBe(true);
    expect(isRetiredOrchestrator({ provider: "bm-orchestrator", labels: null })).toBe(false);
    expect(isRetiredOrchestrator({ provider: "claude", labels: { "bm.role": "worker", "bm.orchestrator": "retired" } })).toBe(false);
  });

  it("start runs once per plugin run, and again at a handle a minute on when the list or a relabel failed — never sooner", async () => {
    const agents = [main("orch-1"), main("orch-2")];
    const fake = orchestrators(agents, { failList: 1 });
    let clock = new Date("2026-12-03T10:00:00.000Z");
    const later = (ms: number) => (clock = new Date(clock.getTime() + ms));
    const retirement = createOrchestratorRetirement({ ...fake.deps, now: () => clock });
    expect(await retirement.start({ not: "a paseo" })).toEqual([]);
    expect(await retirement.start(fake.paseo)).toEqual([]);
    expect(fake.lists).toHaveLength(1);
    // Handles within the minute after the failure ask the daemon nothing.
    later(ORCHESTRATOR_RETIREMENT_RETRY_MS - 1);
    expect(await retirement.start(fake.paseo)).toEqual([]);
    expect(fake.lists).toHaveLength(1);
    later(1);
    fake.failLabelOf(["orch-2"]);
    expect(await retirement.start(fake.paseo)).toEqual(["orch-1"]);
    expect(await retirement.start(fake.paseo)).toEqual([]);
    expect(fake.lists).toHaveLength(2);
    later(ORCHESTRATOR_RETIREMENT_RETRY_MS);
    fake.failLabelOf([]);
    expect(await retirement.start(fake.paseo)).toEqual(["orch-2"]);
    // Every Orchestrator is retired now: start is done for this run and lists nothing more.
    const listed = fake.lists.length;
    expect(await retirement.start(fake.paseo)).toEqual([]);
    expect(fake.lists).toHaveLength(listed);
  });

  it("agentCreated retires a new bm-orchestrator agent even before the list shows it; any other provider changes nothing", async () => {
    const created = main("orch-new");
    const fake = orchestrators([]);
    const paseo = {
      ...fake.paseo,
      agents: { ...fake.paseo.agents, ref: (id: string) => ({ refresh: async () => ({ agent: id === created.id ? created : null }) }) },
    };
    const retirement = createOrchestratorRetirement(fake.deps);
    expect(await retirement.agentCreated({ id: "worker-1", provider: "bm-worker" }, paseo)).toEqual([]);
    expect(await retirement.agentCreated({ id: created.id, provider: "bm-orchestrator" }, paseo)).toEqual(["orch-new"]);
    expect(fake.relabels).toEqual([["orch-new", { "bm.orchestrator": "retired" }]]);
  });
});
