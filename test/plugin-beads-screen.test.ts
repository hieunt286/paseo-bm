import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionMessage, getBeadDetail, listBeadRows, runBeadAction } from "../plugin/server/bead-actions";
import { clearBeadsCache } from "../plugin/server/beads-store";
import { appendRecord, clearTraceStoreCache } from "../plugin/server/trace-store";
import {
  handleBeadsAction,
  handleBeadsGet,
  handleBeadsList,
  handleWorkspacesOverview,
} from "../plugin/server/dashboard-rpc";
import type { DashboardPaseo } from "../plugin/server/paseo-directory";
import { fakePaseo } from "./helpers/fake-paseo";
import {
  actionSpec,
  sortBeads,
  actionsFor,
  beadActionResults,
  beadEmphasis,
  beadResultKey,
  emphasisTone,
  statusBadge,
  statusBucket,
  workSummary,
} from "../plugin/client/bead-row-model";
import { TRACE_STORE_SCHEMA_VERSION, type BeadRow } from "../plugin/shared/contracts";
import { localTimeText } from "../plugin/client/format";

/**
 * Beads read for the screens (design delta 20260916-beads-screen): the server's
 * list, detail and three actions that go to the Manager, and what a bead row
 * says and offers (`bead-row-model.ts`) — the rows of a mission's beads and of
 * "Beads in this chat". The Beads board, its overview, filters and columns are
 * retired (ADR-053 decision 8).
 */
let workspace: string;
const WS = "wks_beads";

const bead = (overrides: Record<string, unknown>) => ({
  id: "demo-a",
  title: "A bead",
  description: "## Acceptance Criteria\n- works",
  status: "open",
  priority: 2,
  issue_type: "task",
  created_at: "2026-09-10T10:00:00.000Z",
  updated_at: "2026-09-10T10:00:00.000Z",
  closed_at: null,
  close_reason: "",
  labels: ["feature:demo"],
  dependencies: [],
  ...overrides,
});

function writeStore(lines: unknown[]): void {
  mkdirSync(join(workspace, ".beads"), { recursive: true });
  writeFileSync(join(workspace, ".beads", "issues.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  clearBeadsCache();
}

/** The shared fake SDK: the workspace at `workspace` and these agents (none by default). */
function daemonWith(options: { agents?: Array<Record<string, unknown> & { id: string }>; workspaces?: Array<Record<string, unknown>> } = {}) {
  return fakePaseo<DashboardPaseo>({ agents: options.agents ?? [], workspaces: options.workspaces ?? [{ id: WS, directory: workspace }] });
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "bm-beads-screen-"));
  writeStore([
    bead({ id: "demo-epic", issue_type: "epic", title: "Epic", priority: 1 }),
    bead({
      id: "demo-a",
      status: "closed",
      closed_at: "2026-09-12T10:00:00.000Z",
      updated_at: "2026-09-12T10:00:00.000Z",
      close_reason: "done with evidence",
      dependencies: [{ issue_id: "demo-a", depends_on_id: "demo-epic", type: "parent-child" }],
    }),
    bead({
      id: "demo-b",
      title: "Blocked one",
      priority: "1",
      issue_type: "bug",
      labels: ["feature:demo", "wp:wp-2"],
      dependencies: [{ issue_id: "demo-b", depends_on_id: "demo-c", type: "blocks" }],
    }),
    bead({ id: "demo-c", status: "in_progress", updated_at: "2026-09-15T10:00:00.000Z" }),
  ]);
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("reading beads for the screen", () => {
  it("lists every bead with derived readiness and its parent", () => {
    const rows = listBeadRows(workspace);
    expect(rows.map((row) => row.id)).toEqual(["demo-c", "demo-a", "demo-epic", "demo-b"]);
    const b = rows.find((row) => row.id === "demo-b")!;
    expect(b).toMatchObject({ priority: 1, issueType: "bug", ready: false });
    expect(rows.find((row) => row.id === "demo-a")?.parentId).toBe("demo-epic");
  });

  it("returns a bead in full, with its children", () => {
    const epic = getBeadDetail(workspace, "demo-epic");
    expect(epic.children).toEqual(["demo-a"]);
    const a = getBeadDetail(workspace, "demo-a");
    expect(a).toMatchObject({ closeReason: "done with evidence", description: "## Acceptance Criteria\n- works" });
  });

  it("fails with E_BEAD_NOT_FOUND for an unknown id", () => {
    expect(() => getBeadDetail(workspace, "demo-missing")).toThrow(/E_BEAD_NOT_FOUND/);
  });
});

describe("actions go to the Manager, never to the store", () => {
  it("builds an English request that names the action, the bead and the user's confirmation", () => {
    const text = actionMessage("delete", { id: "demo-b", title: "Blocked one" });
    expect(text).toContain('[Beads screen] The user asks: delete bead demo-b ("Blocked one").');
    expect(text).toContain("assess whether this bead is still needed");
    expect(text).toContain("The user confirmed this action");
    expect(text).toContain("Do not commit or push.");
    expect(actionMessage("close", { id: "x", title: null })).toContain("check whether this bead can be closed");
  });

  it("ensures a Manager and sends it the request", async () => {
    const fake = daemonWith({ agents: [{ id: "mgr-1", workspaceId: WS, status: "idle", provider: "bm-manager", labels: { "bm.role": "manager" } }] });
    const ensure = vi.fn<(workspaceId: string) => Promise<{ agentId: string; created: boolean }>>(async () => ({
      agentId: "mgr-1",
      created: true,
    }));
    const result = await runBeadAction(
      { workspaceId: WS, action: "implement", bead: { id: "demo-b", title: "Blocked one" } },
      { paseo: fake.api, ensure },
    );
    expect(result).toEqual({ managerId: "mgr-1", created: true });
    expect(ensure).toHaveBeenCalledWith(WS);
    expect(fake.sends.map(({ id }) => id)).toEqual(["mgr-1"]);
    expect(fake.sends[0]?.text).toContain("implement bead demo-b");
  });

  it("sends nothing for an unknown bead", async () => {
    const fake = daemonWith();
    const ensure = vi.fn(async () => ({ agentId: "mgr-1", created: false }));
    await expect(
      handleBeadsAction({ workspaceId: WS, id: "demo-missing", action: "close" }, fake.paseo as never, ensure),
    ).rejects.toThrow(/E_BEAD_NOT_FOUND/);
    expect(ensure).not.toHaveBeenCalled();
    expect(fake.sends).toEqual([]);
  });

  it("leaves the bead store byte-identical", async () => {
    const { readFileSync } = await import("node:fs");
    const before = readFileSync(join(workspace, ".beads", "issues.jsonl"), "utf8");
    await handleBeadsAction({ workspaceId: WS, id: "demo-b", action: "delete" }, daemonWith().paseo as never, async () => ({
      agentId: "mgr-1",
      created: false,
    }));
    expect(readFileSync(join(workspace, ".beads", "issues.jsonl"), "utf8")).toBe(before);
  });
});

describe("list and get handlers", () => {
  it("list returns rows and stats; get returns one bead", async () => {
    const list = await handleBeadsList({ workspaceId: WS }, daemonWith().paseo, { homedir: () => join(workspace, "no-home") });
    expect(list.beads).toHaveLength(4);
    // No trace store: the list is complete, only the names are missing.
    expect(list.beads.find((row) => row.id === "demo-c")?.work).toBeNull();
    expect(list.stats.total).toBe(4);
    expect((await handleBeadsGet({ workspaceId: WS, id: "demo-c" }, daemonWith().paseo)).bead.status).toBe("in_progress");
  });

  it("list names the Worker of an in-progress bead from the trace store", async () => {
    const home = join(workspace, "bm-home");
    mkdirSync(home, { recursive: true });
    await appendRecord({ tracesDir: join(home, "traces") }, {
      v: TRACE_STORE_SCHEMA_VERSION, kind: "turn", at: "2026-09-16T10:00:00.000Z", workspaceId: WS, agentId: "w1",
      role: "worker", turnId: "t1", requestId: "req-A", parentAgentId: null, agentCreatedAt: null, startedAt: null,
      endedAt: "2026-09-16T10:00:00.000Z", outcome: "completed", sent: [], received: [], reports: [], reviews: [], usage: null,
      evidence: [{ kind: "shell", detail: "br update demo-c --status in_progress", agentId: "w1", at: "2026-09-16T09:30:00.000Z" }],
    });
    clearTraceStoreCache();
    // A daemon answers a bm.role=worker query with agents that carry that label.
    const { paseo } = daemonWith({ agents: [{ id: "w1", workspaceId: WS, status: "idle", title: "Worker for C", provider: "bm-worker", labels: { "bm.role": "worker" } }] });
    // From 0.4.0 the store is found with `resolveDataHome` (design §5.1), not
    // through the plugin path Paseo registered.
    const listWithStore = async () => {
      process.env["PASEO_BM_HOME"] = home;
      try {
        return await handleBeadsList({ workspaceId: WS }, paseo);
      } finally {
        delete process.env["PASEO_BM_HOME"];
      }
    };
    const list = await listWithStore();
    expect(list.beads.find((row) => row.id === "demo-c")?.work?.started).toEqual({
      agentId: "w1", at: "2026-09-16T09:30:00.000Z", title: "Worker for C", status: "idle",
    });
    expect(list.beads.find((row) => row.id === "demo-b")?.work).toBeNull();
  });

  it("list is empty for a workspace Paseo does not list", async () => {
    const list = await handleBeadsList({ workspaceId: "wks_gone" }, daemonWith().paseo, { homedir: () => join(workspace, "no-home") });
    expect(list).toMatchObject({ beads: [], stats: { present: false } });
  });
});

describe("workspaces.overview", () => {
  it("counts beads and running Workers per listed workspace, and skips archived ones", async () => {
    const byRole: Record<string, Array<{ id: string; workspaceId: string; status: string; labels: Record<string, string> }>> = {
      worker: [
        { id: "w1", workspaceId: WS, status: "running", labels: {} },
        { id: "w2", workspaceId: WS, status: "idle", labels: {} },
        { id: "w3", workspaceId: "wks_nobeads", status: "running", labels: {} },
      ],
      reviewer: [{ id: "r1", workspaceId: WS, status: "running", labels: {} }],
      manager: [
        { id: "m1", workspaceId: WS, status: "idle", labels: {} },
        { id: "m2", workspaceId: "wks_nobeads", status: "running", labels: {} },
      ],
    };
    // Each agent runs on its group's bm-* provider and carries its bm.role label, as the daemon's would.
    const labelled = Object.entries(byRole).flatMap(([role, agents]) =>
      agents.map((agent) => ({ ...agent, provider: `bm-${role}`, labels: { ...agent.labels, "bm.role": role } })),
    );
    const { paseo } = daemonWith({
      agents: labelled,
      workspaces: [
        { id: WS, directory: workspace },
        { id: "wks_nobeads", directory: join(workspace, "missing") },
        { id: "wks_archived", directory: workspace, archivingAt: "2026-09-16T00:00:00.000Z" },
      ],
    });
    const { workspaces } = await handleWorkspacesOverview(paseo);
    expect(workspaces).toEqual([
      {
        workspaceId: WS,
        beads: { total: 4, inProgress: 1, blocked: 2, ready: 0 },
        runningWorkers: 1,
        runningAgents: { manager: 0, worker: 1, reviewer: 1 },
      },
      {
        workspaceId: "wks_nobeads",
        beads: null,
        runningWorkers: 1,
        runningAgents: { manager: 1, worker: 1, reviewer: 0 },
      },
    ]);
  });

  /**
   * Owner decision Q25 (delta 20260917e): a Reviewer running is a project at
   * work. Counting Workers alone left the screen still exactly while a review
   * was happening — this case goes red if anyone reverts to that.
   */
  it("reports a workspace as busy when only a Reviewer is running", async () => {
    const { paseo } = daemonWith({ agents: [{ id: "r1", workspaceId: WS, status: "running", provider: "bm-reviewer", labels: { "bm.role": "reviewer" } }] });
    const { workspaces } = await handleWorkspacesOverview(paseo);
    const row = workspaces[0]!;
    expect(row.runningAgents).toEqual({ manager: 0, worker: 0, reviewer: 1 });
    const total = row.runningAgents.manager + row.runningAgents.worker + row.runningAgents.reviewer;
    expect(total).toBeGreaterThan(0);
    // `runningWorkers` keeps its old meaning, which is exactly why it cannot
    // carry the new signal on its own.
    expect(row.runningWorkers).toBe(0);
  });

  it("counts no retired Orchestrator, running or not, by its label or its provider (ADR-053 decision 1)", async () => {
    const { paseo } = daemonWith({
      agents: [
        { id: "o1", workspaceId: WS, status: "running", provider: "bm-orchestrator", labels: { "bm.role": "orchestrator" } },
        { id: "o2", workspaceId: WS, status: "running", provider: "bm-orchestrator/claude-opus-5", labels: {} },
        { id: "o3", workspaceId: WS, status: "idle", provider: "bm-orchestrator", labels: { "bm.role": "orchestrator" } },
      ],
    });
    const { workspaces } = await handleWorkspacesOverview(paseo);
    expect(workspaces[0]!.runningAgents).toEqual({ manager: 0, worker: 0, reviewer: 0 });
    expect(workspaces[0]!.runningWorkers).toBe(0);
  });
});

describe("sorting and buckets", () => {
  const rows = (): BeadRow[] => listBeadRows(workspace);

  it("sorts newest first, flips direction, and keeps missing values last", () => {
    const all = rows();
    expect(sortBeads(all, "updated").map((row) => row.id)).toEqual(["demo-c", "demo-a", "demo-b", "demo-epic"]);
    expect(sortBeads(all, "closed").map((row) => row.id)).toEqual(["demo-a", "demo-b", "demo-c", "demo-epic"]);
    expect(sortBeads(all, "closed", false)[0]?.id).toBe("demo-a");
    expect(sortBeads(all, "priority").map((row) => row.id)).toEqual(["demo-b", "demo-epic", "demo-a", "demo-c"]);
  });

  it("puts an open bead that is not ready among the blocked", () => {
    expect(statusBucket(rows().find((row) => row.id === "demo-b")!)).toBe("blocked");
  });
});

describe("action wording", () => {
  it("offers no Close on a closed bead and marks Delete as dangerous", () => {
    expect(actionsFor({ status: "closed" })).toEqual(["delete"]);
    expect(actionsFor({ status: "open" })).toEqual(["implement", "close", "delete"]);
    expect(actionSpec("delete", { id: "x", status: "open" }).danger).toBe(true);
    expect(actionSpec("implement", { id: "x", status: "open" }).body).toContain("uses model quota");
    expect(actionsFor({ status: "open" }).map((action) => actionSpec(action, { id: "x", status: "open" }).label)).toEqual(["Ask Manager to implement", "Close…", "Delete…"]);
  });
});

describe("an in-progress bead says who is on it", () => {
  const now = new Date("2026-09-16T12:00:00.000Z");
  const mark = (overrides: Record<string, unknown> = {}) => ({
    agentId: "d91ccf32-aaaa", at: "2026-09-16T09:25:40.000Z", title: "Contact dialog", status: "running", ...overrides,
  });

  it("names the Worker, the start and how long it has run", () => {
    const summary = workSummary({ status: "in_progress", work: { started: mark(), last: mark({ at: "2026-09-16T10:14:11.000Z" }) } }, now)!;
    expect(summary.headline).toBe(`Contact dialog · since ${localTimeText(new Date("2026-09-16T09:25:40.000Z"), now)} (2 h 34 min) · running`);
    expect(summary.agentId).toBe("d91ccf32-aaaa");
    expect(summary.tone).toBe("plain");
    expect(summary.lines.join("\n")).toContain("Last activity");
  });

  it("does not invent a start time", () => {
    const summary = workSummary({ status: "in_progress", work: { started: null, last: mark({ title: null, status: "idle" }) } }, now)!;
    expect(summary.headline).toBe("Worker d91ccf32 · start not recorded · idle");
    expect(summary.lines[0]).toContain("not recorded");
  });

  it("follows a different Worker that picked the bead up later", () => {
    const summary = workSummary(
      { status: "in_progress", work: { started: mark(), last: mark({ agentId: "w2", title: "Second worker", at: "2026-09-16T11:00:00.000Z", status: null }) } },
      now,
    )!;
    expect(summary.agentId).toBe("w2");
    expect(summary.headline).toBe(`Second worker · last active ${localTimeText(new Date("2026-09-16T11:00:00.000Z"), now)} · no longer in Paseo`);
    // Gone is told by the words, not by an amber line (delta 20260925 §3.2).
    expect(summary.tone).toBe("muted");
  });

  it("says when nobody was recorded, and says nothing for other statuses", () => {
    expect(workSummary({ status: "in_progress", work: null }, now)?.headline).toBe("In progress · no Worker recorded on it");
    expect(workSummary({ status: "open", work: null }, now)).toBeNull();
  });
});

describe("a bead says its status in words and contrast, never in a hue (delta 20260925 §3.2)", () => {
  // One bead per bucket, including an open bead that is not ready: it is
  // "blocked" although its status is "open".
  const samples = [
    { name: "ready", bead: { status: "open", ready: true } },
    { name: "in_progress", bead: { status: "in_progress", ready: false } },
    { name: "blocked (status)", bead: { status: "blocked", ready: false } },
    { name: "blocked (open, not ready)", bead: { status: "open", ready: false } },
    { name: "closed", bead: { status: "closed", ready: false } },
  ] as const;

  it("reads an open bead at full contrast and a closed one dim, with no hue anywhere", () => {
    const emphasis = Object.fromEntries(samples.map(({ name, bead }) => [name, beadEmphasis(bead)]));
    expect(emphasis).toEqual({
      ready: "strong",
      in_progress: "strong",
      "blocked (status)": "strong",
      "blocked (open, not ready)": "strong",
      closed: "dim",
    });
    // The only two tones a bead may use: no accent, no amber, no red, no green.
    expect(new Set(samples.map(({ bead }) => emphasisTone(beadEmphasis(bead))))).toEqual(new Set(["plain", "muted"]));
  });

  it.each(samples)("gives the chip of a $name bead the emphasis of its title, with the same words as before", ({ bead }) => {
    expect(statusBadge(bead).tone).toBe(emphasisTone(beadEmphasis(bead)));
    expect(["plain", "muted"]).toContain(statusBadge(bead).tone);
    const words = { ready: "Ready", in_progress: "In progress", blocked: "Blocked", closed: "Closed" } as const;
    expect(statusBadge(bead).text).toBe(words[statusBucket(bead)]);
  });
});

describe("what an action on a bead reported survives its row being built again (delta 20260925 §3.1, F9 of 20260918f)", () => {
  const key = (beadId: string, workspaceId = "wks_1") => beadResultKey(workspaceId, beadId);

  afterEach(() => {
    for (const workspaceId of ["wks_1", "wks_2"]) {
      for (const bead of ["p1", "p2"]) beadActionResults.clear(key(bead, workspaceId));
    }
  });

  it("keeps the result per bead, so a row built again reads the same line", () => {
    const sent = { text: "Sent to the Beads Manager.", managerId: "m1", tone: "success" as const };
    beadActionResults.set(key("p1"), sent);
    // A new reader stands for the panel React builds after the bead moved to
    // another column: same bead id, same line, and nothing for its neighbour.
    expect(beadActionResults.get(key("p1"))).toBe(sent);
    expect(beadActionResults.get(key("p2"))).toBeUndefined();
  });

  it("does not leak between two workspaces holding the same bead id", () => {
    // One client bundle serves every workspace, and two repos can share a `br`
    // prefix — so the key carries the workspace (review b2).
    beadActionResults.set(key("p1", "wks_1"), { text: "Sent in the first repo.", managerId: null, tone: "success" });
    expect(beadActionResults.get(key("p1", "wks_2"))).toBeUndefined();
    expect(key("p1", "wks_1")).not.toBe(key("p1", "wks_2"));
  });

  it("tells its readers, and forgets a bead when the user opens a new action", () => {
    const heard = vi.fn();
    const stop = beadActionResults.subscribe(heard);
    beadActionResults.set(key("p1"), { text: "Sent.", managerId: null, tone: "success" });
    expect(heard).toHaveBeenCalledTimes(1);
    beadActionResults.clear(key("p1"));
    expect(heard).toHaveBeenCalledTimes(2);
    expect(beadActionResults.get(key("p1"))).toBeUndefined();
    // Clearing what is not there says nothing.
    beadActionResults.clear(key("p1"));
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
  });
});
