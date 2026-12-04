/**
 * The server gets no Paseo handle of its own; hooks and RPCs bring one. After a
 * plugin reload (2026-10-01, the owner's daemon) the agent tools refused every
 * call — "paseo-bm has no connection to Paseo yet" — because only a paseo-bm
 * creation handed the endpoint a handle. Any turn start now does. (The
 * Orchestrator's tools this was first seen on are retired, ADR-053 decision 1:
 * a bound Worker's `bm_report` shows it now.)
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../plugin/index.server";
import { createBindingStore } from "../plugin/server/agent-bindings";
import { createOutbox } from "../plugin/server/outbox";
import { createPeerLinkStore } from "../plugin/server/peer-links";
import { RETIRED_LINK_REASON } from "../plugin/server/peer-tools";
import { bindAgent } from "./helpers/bindings";

type Handler = (event: unknown, context: unknown) => unknown;

function fakeServer() {
  const hooks = new Map<string, Handler[]>();
  const server = {
    handle: vi.fn(),
    registerSettings: vi.fn(),
    before: vi.fn(() => () => {}),
    on: vi.fn((name: string, handler: Handler) => {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      return () => {};
    }),
  };
  return { server, hooks };
}

const fakePaseo = {
  agents: { list: vi.fn(async () => ({ entries: [], nextCursor: null })), ref: vi.fn() },
  workspaces: { list: vi.fn(async () => ({ entries: [], nextCursor: null })) },
};

const REQ = "req-20261003T100000Z";

/** The bound path of a Worker this test binds in the plugin's own data folder (as a creation would). */
async function endpoint(): Promise<string> {
  const home = join(homedir(), ".paseo-bm");
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const { port } = JSON.parse(readFileSync(join(home, "ui", "agent-tools.json"), "utf8")) as { port: number };
      const token = bindAgent(createBindingStore(home), "agent-w1", { role: "worker", workspaceId: "wks_1", requestId: REQ, parentId: "agent-manager" });
      return `http://127.0.0.1:${port}/mcp/worker/${token}`;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error("the endpoint never started");
}

async function callReport(url: string): Promise<string> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bm_report", arguments: { requestId: REQ, phase: "received", tier: { level: "Small" }, buildAndTests: "not run" } } }),
  });
  return JSON.stringify(await response.json());
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.restoreAllMocks();
});

describe("the Paseo handle reaches the agent tools", () => {
  it("refuses before any handle, and answers once any agent's turn has started", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { server, hooks } = fakeServer();
    cleanup = contribute(server as unknown as Parameters<typeof contribute>[0]);
    const url = await endpoint();
    expect(await callReport(url)).toContain("no connection to Paseo");

    for (const started of hooks.get("agent.turn_started") ?? []) await started({ agent: { id: "a1", provider: "claude" }, turnId: "t1" }, { paseo: fakePaseo });
    expect(await callReport(url)).not.toContain("no connection to Paseo");
    expect(fakePaseo.agents.list).toHaveBeenCalled();
  });
});

describe("the first handle of a run closes the links of retired routes (ADR-053 decision 5)", () => {
  it("closes a live project link and drops its open record before the outbox's resend reads it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const home = join(homedir(), ".paseo-bm");
    const linkId = "peer-0000000000e1";
    const created = createPeerLinkStore(home, { newId: () => linkId }).createLink({
      kind: "question",
      from: { workspaceId: "wks_front", requestId: "req-20261009T100000Z", agentId: "wrk-front", role: "worker" },
      to: { workspaceId: "wks_back", managerId: "mgr-back" },
      text: "Which port?",
    });
    expect(created.ok).toBe(true);
    const record = createOutbox(home).add("wks_front", { kind: "peer", requestId: "req-20261009T100000Z", from: "wrk-front", to: "mgr-back", text: `link: ${linkId}\n> Which port?` });
    const { server, hooks } = fakeServer();
    cleanup = contribute(server as unknown as Parameters<typeof contribute>[0]);
    for (const started of hooks.get("agent.turn_started") ?? []) await started({ agent: { id: "a1", provider: "claude" }, turnId: "t1" }, { paseo: fakePaseo });
    await vi.waitFor(() => expect(createPeerLinkStore(home).get(linkId)).toMatchObject({ state: "closed", closedBy: null }));
    // Dropped by the sweep, quietly — not by the resend as undeliverable.
    expect(createOutbox(home).list("wks_front").find((entry) => entry.id === record.id)).toMatchObject({ state: "dropped", reason: RETIRED_LINK_REASON });
  });
});
