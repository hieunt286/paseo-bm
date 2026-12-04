import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAlertStore } from "../plugin/server/alert-store";
import { currentInstructionsHash } from "../plugin/server/instructions-label";
import {
  OUTDATED_PASS_INTERVAL_MS,
  STAMP_GRACE_MS,
  createOutdatedAgentsPass,
  detectOutdatedAgents,
  outdatedAgentOf,
  registerOutdatedAgents,
  type OutdatedAgentSnapshot,
  type OutdatedPaseo,
} from "../plugin/server/outdated-agents";
import { fakePaseo } from "./helpers/fake-paseo";

/**
 * Agents on older role instructions (autonomy PRD §11 rule 3, design §A.11):
 * detected by their `bm.instructions` label, flagged as `outdated-agent` Inbox
 * alerts. A temporary data folder named by `PASEO_BM_HOME`; never the real HOME.
 */

const NOW = Date.parse("2026-09-29T12:00:00.000Z");
const OLD = "2026-09-20T08:00:00.000Z";
const WS = "wks_1";
const current = (role: "manager" | "worker" | "reviewer") => ({ "bm.role": role, "bm.instructions": currentInstructionsHash(role) });

function agent(overrides: Partial<OutdatedAgentSnapshot> & { id: string }): OutdatedAgentSnapshot {
  // A Manager by default: only a Manager is flagged (ADR-053; simplification plan §2.5 "Old agents").
  return { workspaceId: WS, provider: "bm-manager", labels: { "bm.role": "manager" }, status: "idle", createdAt: OLD, archivedAt: null, ...overrides };
}

/** The shared fake SDK holding these agents; with `listError`, every listing rejects with it. */
function daemonWith(agents: OutdatedAgentSnapshot[], listError?: Error) {
  const fake = fakePaseo<OutdatedPaseo>({ agents });
  if (listError) fake.api.agents.list.mockRejectedValue(listError);
  return fake;
}

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-outdated-"));
  home = join(root, "data");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const store = () => createAlertStore(home, { now: () => new Date(NOW) });
const homeDeps = () => ({ env: { PASEO_BM_HOME: home }, homedir: () => root });

describe("outdatedAgentOf", () => {
  it("flags a Manager without the label or with another hash; never a Worker or a Reviewer, which end with their request (ADR-053)", () => {
    expect(outdatedAgentOf(agent({ id: "m1", provider: "bm-manager", labels: { "bm.role": "manager" } }), NOW)).toEqual({
      agentId: "m1",
      workspaceId: WS,
      role: "manager",
    });
    expect(outdatedAgentOf(agent({ id: "m2", labels: { "bm.role": "manager", "bm.instructions": "0123456789ab" } }), NOW)?.role).toBe("manager");
    // Recognised by its provider alone (created from the app before this build).
    expect(outdatedAgentOf(agent({ id: "m3", provider: "bm-manager/claude-opus-5", labels: {} }), NOW)?.role).toBe("manager");
    expect(outdatedAgentOf(agent({ id: "w1", provider: "bm-worker", labels: { "bm.role": "worker", "bm.instructions": "0123456789ab" } }), NOW)).toBeNull();
    expect(outdatedAgentOf(agent({ id: "r1", provider: "bm-reviewer/gpt-5.6-sol", labels: {} }), NOW)).toBeNull();
  });

  it("leaves out current, replaced, archived, closed, Orchestrator and non-bm agents", () => {
    expect(outdatedAgentOf(agent({ id: "m0", labels: current("manager") }), NOW)).toBeNull();
    expect(outdatedAgentOf(agent({ id: "m1", labels: { "bm.role": "manager", "bm.replacedBy": "m2" } }), NOW)).toBeNull();
    expect(outdatedAgentOf(agent({ id: "w2", archivedAt: OLD }), NOW)).toBeNull();
    expect(outdatedAgentOf(agent({ id: "w3", status: "closed" }), NOW)).toBeNull();
    expect(outdatedAgentOf(agent({ id: "o1", provider: "bm-orchestrator", labels: { "bm.role": "orchestrator" } }), NOW)).toBeNull();
    expect(outdatedAgentOf(agent({ id: "c1", provider: "claude", labels: {} }), NOW)).toBeNull();
    // A bm.role label alone is no role (design §16.3).
    expect(outdatedAgentOf(agent({ id: "c2", provider: "claude", labels: { "bm.role": "worker" } }), NOW)).toBeNull();
  });

  it("gives a new agent without the label time for its stamp, but not one with another hash", () => {
    const fresh = new Date(NOW - STAMP_GRACE_MS + 1_000).toISOString();
    expect(outdatedAgentOf(agent({ id: "w1", createdAt: fresh }), NOW)).toBeNull();
    expect(outdatedAgentOf(agent({ id: "w2", createdAt: new Date(NOW - STAMP_GRACE_MS).toISOString() }), NOW)).not.toBeNull();
    expect(outdatedAgentOf(agent({ id: "w3", createdAt: fresh, labels: { "bm.role": "manager", "bm.instructions": "0123456789ab" } }), NOW)).not.toBeNull();
  });

  it("keeps the project unknown for an agent outside a workspace", () => {
    expect(outdatedAgentOf(agent({ id: "w1", workspaceId: null }), NOW)?.workspaceId).toBeNull();
  });
});

describe("detectOutdatedAgents", () => {
  it("an agent with an older hash raises one alert, however many passes see it", async () => {
    const { paseo } = daemonWith([
      agent({ id: "w-old", labels: { "bm.role": "manager", "bm.instructions": "0123456789ab" } }),
      agent({ id: "w-new", labels: current("manager") }),
    ]);
    const first = await detectOutdatedAgents(paseo, store(), NOW);
    const second = await detectOutdatedAgents(paseo, store(), NOW);

    expect(first.raised).toEqual([`outdated-agent:${WS}:w-old`]);
    expect(second.raised).toEqual([]);
    const open = store().list({ open: true });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: "outdated-agent", workspaceId: WS, subject: "w-old", clearedAt: null, role: "manager" });
    expect(open[0]!.detail).toMatch(/older paseo-bm/);
  });

  it("offers a Manager's replacement and flags no Worker or Reviewer (ADR-053)", async () => {
    const { paseo } = daemonWith([
      agent({ id: "m-old", provider: "bm-manager", labels: { "bm.role": "manager" } }),
      agent({ id: "w-old", provider: "bm-worker", labels: { "bm.role": "worker" } }),
      agent({ id: "r-old", provider: "bm-reviewer", labels: { "bm.role": "reviewer" } }),
    ]);
    await detectOutdatedAgents(paseo, store(), NOW);
    const detail = Object.fromEntries(store().list().map((alert) => [alert.subject, alert.detail]));
    expect(detail).toEqual({ "m-old": expect.stringMatching(/^This Beads Manager .* Replace it .* the old one stays until you archive it\.$/) });
  });

  it("clears the alert once the agent is replaced, archived or gone, and never touches the others", async () => {
    const fake = daemonWith([
      agent({ id: "m-old", provider: "bm-manager", labels: { "bm.role": "manager" } }),
      agent({ id: "w-old" }),
      agent({ id: "r-old", provider: "bm-reviewer", labels: { "bm.role": "reviewer" } }),
    ]);
    const { paseo } = fake;
    const s = store();
    s.raise({ workspaceId: WS, kind: "permission-waiting", subject: "w-old" });
    // An older build flagged its Reviewers too: the pass clears that alert.
    s.raise({ workspaceId: WS, kind: "outdated-agent", subject: "r-old", role: "reviewer" });
    const first = await detectOutdatedAgents(paseo, s, NOW);
    expect(first.cleared).toEqual([`outdated-agent:${WS}:r-old`]);
    s.raise({ workspaceId: WS, kind: "outdated-agent", subject: "r-old", role: "reviewer" });
    expect(s.list({ open: true, kinds: ["outdated-agent"] })).toHaveLength(3);

    fake.setAgents([agent({ id: "m-old", provider: "bm-manager", labels: { "bm.role": "manager", "bm.replacedBy": "m-new" } }), agent({ id: "w-old", archivedAt: OLD })]);
    const pass = await detectOutdatedAgents(paseo, s, NOW);
    expect(pass.cleared.sort()).toEqual([`outdated-agent:${WS}:m-old`, `outdated-agent:${WS}:r-old`, `outdated-agent:${WS}:w-old`]);
    expect(s.list({ open: true }).map((alert) => alert.kind)).toEqual(["permission-waiting"]);
  });

  it("a listing that fails rejects before touching the store", async () => {
    const { paseo } = daemonWith([], new Error("directory unavailable"));
    const s = store();
    s.raise({ workspaceId: WS, kind: "outdated-agent", subject: "w-old" });
    await expect(detectOutdatedAgents(paseo, s, NOW)).rejects.toThrow("directory unavailable");
    expect(s.isOpen(`outdated-agent:${WS}:w-old`)).toBe(true);
  });
});

describe("createOutdatedAgentsPass", () => {
  it("runs at most once per interval, and one run at a time", async () => {
    let clock = NOW;
    const { paseo, lists } = daemonWith([agent({ id: "w-old" })]);
    const pass = createOutdatedAgentsPass({ ...homeDeps(), now: () => clock, log: () => {} });

    const a = pass.run(paseo);
    const b = pass.run(paseo);
    expect(b).toBe(a);
    await a;
    await pass.run(paseo);
    expect(lists).toHaveLength(1);

    clock += OUTDATED_PASS_INTERVAL_MS;
    await pass.run(paseo);
    expect(lists).toHaveLength(2);
    expect(store().list({ open: true }).map((alert) => alert.subject)).toEqual(["w-old"]);
  });

  it("ignores a missing Paseo handle, and logs a failed listing without throwing", async () => {
    const log = vi.fn();
    const pass = createOutdatedAgentsPass({ ...homeDeps(), now: () => NOW, log });
    await expect(pass.run(undefined)).resolves.toBeUndefined();
    await expect(pass.run(daemonWith([], new Error("busy")).paseo)).resolves.toBeUndefined();
    expect(log.mock.calls.map((call) => call[0])).toEqual(["[paseo-bm] could not check the agents for older instructions: busy"]);
  });

  it("writes nothing without a usable data folder", async () => {
    const pass = createOutdatedAgentsPass({ env: { PASEO_BM_HOME: "relative/path" }, homedir: () => root, now: () => NOW, log: () => {} });
    await pass.run(daemonWith([agent({ id: "w-old" })]).paseo);
    expect(store().list()).toEqual([]);
  });
});

describe("registerOutdatedAgents", () => {
  it("a turn start starts a pass, not waited for; an archived agent's alert clears at once", async () => {
    const handlers: Record<string, (event: unknown, context: unknown) => unknown> = {};
    const remove = vi.fn();
    const host = {
      on: vi.fn((name: string, handler: (event: unknown, context: unknown) => unknown) => {
        handlers[name] = handler;
        return remove;
      }),
    };
    const pass = createOutdatedAgentsPass({ ...homeDeps(), now: () => NOW, log: () => {} });
    const run = vi.spyOn(pass, "run");
    const cleanup = registerOutdatedAgents(host as never, pass);
    const { paseo } = daemonWith([agent({ id: "w-old" })]);

    expect(handlers["agent.turn_started"]!({ agent: { id: "w-old" }, turnId: null }, { paseo })).toBeUndefined();
    expect(run).toHaveBeenCalledWith(paseo);
    await run.mock.results[0]!.value;
    expect(store().isOpen(`outdated-agent:${WS}:w-old`)).toBe(true);

    handlers["agent.archived"]!({ agent: { id: "w-old" }, archivedAt: OLD }, { paseo });
    expect(store().isOpen(`outdated-agent:${WS}:w-old`)).toBe(false);

    cleanup();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(() => registerOutdatedAgents({}, pass)()).not.toThrow();
  });
});

/**
 * ADR-053 decision 4: there is no action boundary, so the outdated pass raises
 * no `boundary-off` alert, even for an agent an older build labelled
 * `bm.boundary=off` in a project whose stored policy still has it on.
 */
describe("no boundary-off alert (ADR-053 decision 4)", () => {
  it("the outdated pass raises none for an agent labelled off in a project whose stored switch is on", async () => {
    // The retired autonomy policy an older build wrote, with this project's boundary on.
    mkdirSync(join(home, "autonomy"), { recursive: true });
    const policy = { version: 1, projects: {}, challenger: {}, boundary: { [WS]: { enabled: true, at: "2026-09-29T10:00:00.000Z" } } };
    writeFileSync(join(home, "autonomy", "policy.json"), JSON.stringify(policy));
    const agents = [agent({ id: "w1", provider: "bm-worker", createdAt: "2026-09-29T11:00:00.000Z", labels: { ...current("worker"), "bm.boundary": "off" } })];
    const fake = fakePaseo<OutdatedPaseo>({ agents, config: { providers: { "bm-worker": { extends: "claude" } }, agentProfiles: [] } });
    await createOutdatedAgentsPass({ ...homeDeps(), now: () => NOW, log: () => {} }).run(fake.paseo);
    expect(fake.lists).toHaveLength(1);
    expect(store().list()).toEqual([]);
  });
});
