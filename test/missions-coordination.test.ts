import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearBindingCache } from "../plugin/server/agent-bindings";
import { createCompactionRunner } from "../plugin/server/compaction";
import { createCompactionStore } from "../plugin/server/compaction-store";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { createMissionRoster } from "../plugin/server/mission-roster";
import { createMissionStore } from "../plugin/server/mission-store";
import type { MissionsPaseo } from "../plugin/server/missions-home";
import { createNoticeQueue, type NoticeQueue } from "../plugin/server/notice-queue";
import { createRequestRegistry } from "../plugin/server/request-registry";
import type { TraceRecord, Usage } from "../plugin/shared/contracts";
import { turn } from "./fixtures/orchestrator-traces";
import { fakePaseo, type FakeAgent } from "./helpers/fake-paseo";
import { roleAliases, roleProfiles } from "./helpers/roles";

/**
 * Missions design §9.5, mission runtime design §3.2–§3.5: a Main whose real
 * context crosses the owner's threshold is compacted in place, without an
 * intervention, and judged by its real context, never the per-turn token sum.
 * Nothing hands a Main over in code any more (ADR-053 decision 6: the
 * handoff is removed): whatever its context, the mission keeps its Main and
 * nothing is created. A fake Paseo and a temporary data folder; no daemon.
 */

const MISSION = "mis-0123456789";
const MAIN = "main-1";
const WORKER = "worker-1";
const REPO = "wks-a";
const REQUEST = "req-20261009T100000Z";
const T0 = Date.parse("2026-10-09T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

let root: string;
let home: string;
let queue: NoticeQueue;
let logs: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-missions-coordination-"));
  home = join(root, ".paseo-bm");
  vi.stubEnv("HOME", root);
  vi.stubEnv("PASEO_BM_HOME", home);
  queue = createNoticeQueue({ log: () => {} });
  logs = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearJsonFileCache();
  clearBindingCache();
  rmSync(root, { recursive: true, force: true });
});

function daemon() {
  const agents: FakeAgent[] = [
    { id: MAIN, workspaceId: "wks-own", provider: "bm-manager", status: "idle", createdAt: iso(T0), labels: { "bm.role": "manager", "bm.missionId": MISSION }, archivedAt: null },
    { id: WORKER, workspaceId: REPO, provider: "bm-worker", status: "idle", createdAt: iso(T0), labels: { "bm.role": "worker", "bm.requestId": REQUEST, "paseo.parent-agent-id": MAIN }, archivedAt: null },
  ];
  return fakePaseo<MissionsPaseo>({
    agents,
    workspaces: [{ id: REPO, directory: "/repo/api" }],
    config: { providers: roleAliases("claude", ["manager", "worker"]), agentProfiles: roleProfiles("claude-opus-5", ["manager", "worker"]) },
    omit: ["providers"],
  });
}

/** The mission with its Main and one open request of its Worker in the repo. */
function seeded(): void {
  const created = createMissionStore(home, { newId: () => MISSION }).create({ code: "WEB", name: "Website", goal: "Ship it", repos: [REPO], createdBy: "owner", mainId: MAIN });
  if (!created.ok) throw new Error(created.reasons.join("; "));
  createMissionRoster(home).add(MISSION, { requestId: REQUEST, workspaceId: REPO, topic: "Login page", workerId: WORKER });
  createRequestRegistry(home).register(REPO, REQUEST, { source: "tool", managerId: MAIN, workerId: WORKER });
}

/**
 * A Claude turn of the Main with a real context of `context` tokens (mission
 * runtime design §3.1): the window not reported, so the Main's figure is
 * `main.contextTokens` (150,000). `read` is the turn's token sum, never a
 * Main's figure: the XAI turn read 427,000 over a context of 110,000.
 */
const usageOf = (context: number, read = context * 4): Usage => ({
  inputTokens: 1_000,
  cachedInputTokens: read - 1_000,
  outputTokens: 2_000,
  costUsd: null,
  costBasis: "unavailable",
  model: "claude-opus-5",
  pricesUpdatedAt: null,
  contextUsed: context,
});
const mainTurn = (context = 160_000, at = T0, read?: number): TraceRecord =>
  turn({ workspaceId: "wks-own", agentId: MAIN, role: "manager", turnId: `m-${context}-${at}`, at: iso(at), startedAt: iso(at), endedAt: iso(at), usage: usageOf(context, read) });

const runnerOf = () => createCompactionRunner({ home: () => home, now: () => new Date(T0), queue, log: (line) => logs.push(line) });

const ended = (record: TraceRecord) => ({ agent: { id: record.agentId }, timeline: [] });

describe("a Main's context in code (missions design §9.5; mission runtime design §3.2–§3.5)", () => {
  it("the XAI turn — 427,000 tokens read over a real context of 110,000 — compacts nothing", async () => {
    seeded();
    const fake = daemon();
    const xai = mainTurn(110_000, T0, 427_000);
    await runnerOf().turnRecorded(ended(xai), xai, fake.paseo);
    expect(createCompactionStore(home).list()).toEqual([]);
    expect(fake.creates).toEqual([]);
    expect(fake.sends).toEqual([]);
  });

  it("a crossing turn is compacted in place, without an intervention; the mission keeps its Main", async () => {
    seeded();
    const fake = daemon();
    await runnerOf().turnRecorded(ended(mainTurn()), mainTurn(), fake.paseo);
    expect(createCompactionStore(home).list()).toMatchObject([{ agentId: MAIN, role: "manager", requestId: null, interventionId: null }]);
    expect(fake.sends.map((sent) => sent.id)).toEqual([MAIN]);
    expect(fake.creates).toEqual([]);
    expect(createMissionStore(home).get(MISSION)).toMatchObject({ mainId: MAIN });
  });

  it("no Main is handed over (ADR-053 decision 6): not at the hard figure right after a compaction, nor after two compactions that did not compact", async () => {
    seeded();
    const fake = daemon();
    const store = createCompactionStore(home, { now: () => new Date(T0) });
    // A compaction that ran, then the first turn after it still at the hard figure (150,000 / 0.6 × 0.85 = 212,500).
    const done = store.add({ workspaceId: "wks-own", requestId: null, agentId: MAIN, role: "manager", provider: "claude", interventionId: null, reason: "r0" });
    store.update(done.id, (entry) => ({ ...entry, state: "done", sentAt: iso(T0), compactedAt: iso(T0 + 1_000), briefAt: iso(T0 + 2_000), endedAt: iso(T0 + 2_000) }));
    await runnerOf().turnRecorded(ended(mainTurn(220_000, T0 + 6_000)), mainTurn(220_000, T0 + 6_000), fake.paseo);
    // Two compactions in a row that did not compact.
    for (const id of [1, 2]) {
      const entry = store.add({ workspaceId: "wks-own", requestId: null, agentId: MAIN, role: "manager", provider: "claude", interventionId: null, reason: `r${id}` });
      store.update(entry.id, (current) => ({ ...current, state: "failed", ending: "no-compaction", endedAt: iso(T0) }));
    }
    await runnerOf().turnRecorded(ended(mainTurn(100_000, T0 + 7_000)), mainTurn(100_000, T0 + 7_000), fake.paseo);
    // ADR-053 decision 8: a Main's compaction is a constant (on); it cannot be turned off.
    expect(fake.creates).toEqual([]);
    expect(fake.archives).toEqual([]);
    const mission = createMissionStore(home).get(MISSION)!;
    expect(mission).toMatchObject({ mainId: MAIN, state: "open" });
    expect(mission.mainHistory.map((entry) => [entry.agentId, entry.reason])).toEqual([[MAIN, "created"]]);
    expect(createRequestRegistry(home).get(REPO, REQUEST)).toMatchObject({ managerId: MAIN });
    expect(createMissionRoster(home).get(MISSION, REQUEST)).toMatchObject({ state: "active", workerIds: [WORKER] });
    expect(logs.filter((line) => line.includes("handed over"))).toEqual([]);
  });
});
