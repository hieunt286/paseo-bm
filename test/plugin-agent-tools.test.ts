import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_TOOLS_SERVER,
  BUILDER_SEND_LINES,
  MAX_BODY_BYTES,
  RETIRED_TOOLS,
  answer,
  retiredToolRefusalOf,
  routeOfPath,
  savedPort,
  startAgentTools,
  statePath,
  withAgentTools,
  type AgentToolsEndpoint,
} from "../plugin/server/agent-tools";
import { createManagerTools, type ServerTools } from "../plugin/server/decision-tools";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { answerDecision } from "../plugin/shared/decisions";
import { makeDecision } from "./helpers/decisions";
import { applyAgentTools, registerRoleHook, type AgentCreateRequest } from "../plugin/server/role-hook";
import { createBindingStore, type BindingStore } from "../plugin/server/agent-bindings";
import { NOT_BOUND_MESSAGE } from "../plugin/server/create-worker";
import { toolFacesFor } from "../plugin/shared/bm-tools";
import { bindAgent } from "./helpers/bindings";

/**
 * The agent tools endpoint (design delta 20260924b-agent-tools, AT-2): a real
 * server on 127.0.0.1, spoken to the way an agent's MCP client does.
 */

const REQ = "req-20260924T065116Z";
const homes: string[] = [];
const endpoints: AgentToolsEndpoint[] = [];

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "bm-agent-tools-"));
  mkdirSync(join(dir, ".paseo-bm"));
  homes.push(dir);
  return dir;
}

/** The Manager's server-run tools on the test's own data folder. */
function managerTools(dir: string): ServerTools {
  return createManagerTools({ env: { PASEO_BM_HOME: join(dir, ".paseo-bm") }, homedir: () => dir, redactEnv: {} });
}

async function start(dir = home()) {
  const path = join(dir, ".paseo-bm", "ui", "agent-tools.json");
  const logs: string[] = [];
  const endpoint = startAgentTools({ statePath: path, log: (line) => logs.push(line), manager: managerTools(dir) });
  endpoints.push(endpoint);
  await endpoint.ready;
  return { endpoint, path, logs };
}

async function rpc(url: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

afterEach(async () => {
  await Promise.all(endpoints.splice(0).map((endpoint) => endpoint.close()));
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the MCP conversation", () => {
  it("initializes, lists only the role's own tool, and builds a block", async () => {
    const { endpoint } = await start();
    const url = endpoint.urlFor("worker")!;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/worker$/);
    const init = await rpc(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(init.body.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: AGENT_TOOLS_SERVER } });
    expect((await rpc(url, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const listed = await rpc(url, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    // Change-014 outcome 3: the Worker's server-run bm_reply follows its block tool.
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["bm_report", "bm_reply"]);
    expect(listed.body.result.tools[0].inputSchema.type).toBe("object");
    const called = await rpc(url, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "bm_report", arguments: { requestId: REQ, phase: "received", tier: { level: "Small" }, buildAndTests: "not run" } },
    });
    expect(called.body.result.isError).toBeUndefined();
    expect(called.body.result.content[0].text).toMatch(/^BM-REPORT\nrequestId: req-20260924T065116Z\nphase: received/);
    // Design §16.5: a builder-only answer ends with its send step.
    expect(called.body.result.content.at(-1).text).toBe(BUILDER_SEND_LINES["bm_report"]);
  });

  it("returns the input's problems as a tool error the agent can act on", async () => {
    const { endpoint } = await start();
    const called = await rpc(endpoint.urlFor("reviewer")!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bm_review", arguments: { requestId: REQ, batchId: "one" } } });
    expect(called.body.result.isError).toBe(true);
    expect(called.body.result.content[0].text).toMatch(/^The block was not built\. Fix these and call bm_review again:\n- /);
    expect(called.body.result.content[0].text).toContain("- input.batchId: must match");
    expect(called.body.result.content[0].text).toContain("- input.checked: is required");
  });

  it("answers a batch, and refuses another role's tool, an unknown method, bad JSON", async () => {
    const { endpoint } = await start();
    const url = endpoint.urlFor("manager")!;
    const batch = await rpc(url, [
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bm_report", arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: "resources/list" },
    ]);
    expect(batch.body).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, error: { code: -32602, message: "Unknown tool: bm_report" } },
      { jsonrpc: "2.0", id: 3, error: { code: -32601, message: "Method not found: resources/list" } },
    ]);
    const response = await fetch(url, { method: "POST", body: "{nope" });
    expect(response.status).toBe(400);
  });

  it("refuses what no agent sends: a browser Origin, a GET, an unknown path", async () => {
    const { endpoint } = await start();
    const url = endpoint.urlFor("worker")!;
    expect((await rpc(url, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await fetch(url)).status).toBe(405);
    expect((await fetch(url.replace("/mcp/worker", "/mcp/admin"), { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("checks the Host case-blind, refuses a foreign one, and answers an empty batch and an oversized body", async () => {
    const { endpoint } = await start();
    const url = endpoint.urlFor("worker")!;
    const port = new URL(url).port;
    const raw = (host: string, body: string) =>
      new Promise<number>((resolve, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port: Number(port) }, () => {
          socket.write(`POST /mcp/worker HTTP/1.1\r\nHost: ${host}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        });
        let data = "";
        socket.on("data", (chunk) => (data += chunk));
        socket.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0)));
        socket.on("error", reject);
      });
    const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(await raw(`LOCALHOST:${port}`, ping)).toBe(200);
    expect(await raw(`evil.example:${port}`, ping)).toBe(403);
    expect((await rpc(url, [])).status).toBe(400);
    expect((await rpc(url, [{ jsonrpc: "2.0", method: "notifications/initialized" }])).status).toBe(202);
    const big = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: `"${"x".repeat(MAX_BODY_BYTES + 10)}"` });
    expect(big.status).toBe(413);
  });

  it("logs one line per block built, and nothing for an unknown tool", async () => {
    const { endpoint, logs } = await start();
    const url = endpoint.urlFor("worker")!;
    await rpc(url, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope", arguments: {} } });
    await rpc(url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bm_report", arguments: {} } });
    expect(logs).toEqual(["[paseo-bm] bm_report refused its input for a worker"]);
  });

  it("the pure answer: no reply to a notification, an invalid request is refused", () => {
    expect(answer("worker", { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(answer("worker", 42)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    expect(answer("worker", { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "1999-01-01" } })).toMatchObject({ result: { protocolVersion: "2025-06-18" } });
  });
});

/** A path under the retired Orchestrator's `/mcp/orchestrator…` on the endpoint's own port. */
function orchestratorUrlOf(endpoint: AgentToolsEndpoint, rest: string): string {
  return endpoint.urlFor("worker")!.replace(/\/mcp\/worker$/, `/mcp/orchestrator${rest}`);
}

describe("the retired Orchestrator's endpoint (ADR-053 decision 1)", () => {
  const SECRET = "ab".repeat(32);

  it("answers 404 on any /mcp/orchestrator… path, whatever is sent, and touches nothing", async () => {
    const dir = home();
    const { endpoint, logs } = await start(dir);
    const before = snapshot(dir);
    const bodies = [
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bm_note", arguments: { workspaceId: "wks_a", text: "A note." } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bm_projects", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "ping" },
    ];
    for (const rest of ["", "/", `/${SECRET}`, `/${SECRET}/`, `/${SECRET.toUpperCase()}`, `/${SECRET}/x`, "/ab", "-x"]) {
      const url = orchestratorUrlOf(endpoint, rest);
      for (const body of bodies) expect(await rpc(url, body), `${rest}: ${body.method}`).toEqual({ status: 404, body: null });
      expect((await fetch(url)).status, rest).toBe(404);
    }
    expect(snapshot(dir)).toEqual(before);
    expect(logs).toEqual([]);
  });

  it("neither reads nor writes an older build's secret file: its URL is a 404 and the file stays as it was; a new data folder never gets one", async () => {
    const dir = home();
    const ui = join(dir, ".paseo-bm", "ui");
    mkdirSync(ui);
    const secretFile = join(ui, "orchestrator-endpoint.json");
    const kept = JSON.stringify({ schemaVersion: 1, secret: SECRET, createdAt: "2026-09-28T09:00:00.000Z" });
    writeFileSync(secretFile, kept, { mode: 0o600 });
    const { endpoint } = await start(dir);
    expect((await rpc(orchestratorUrlOf(endpoint, `/${SECRET}`), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(404);
    expect(readFileSync(secretFile, "utf8")).toBe(kept);
    expect(statSync(secretFile).mode & 0o777).toBe(0o600);
    // No role path carries a secret.
    for (const role of ["worker", "reviewer", "manager"] as const) expect(endpoint.urlFor(role)).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/mcp/${role}$`));
    const fresh = home();
    await start(fresh);
    expect(existsSync(join(fresh, ".paseo-bm", "ui", "agent-tools.json"))).toBe(true);
    expect(existsSync(join(fresh, ".paseo-bm", "ui", "orchestrator-endpoint.json"))).toBe(false);
  });

  it("routes no /mcp/orchestrator… path, while every role path and a bound agent's own path still route", () => {
    const roleAt = (path: string) => routeOfPath(path)?.role ?? null;
    for (const path of ["/mcp/orchestrator", "/mcp/orchestrator/", "/mcp/orchestrator/ab", `/mcp/orchestrator/${SECRET}`, `/mcp/orchestrator/${SECRET}/`]) expect(roleAt(path), path).toBeNull();
    expect(routeOfPath("/mcp/manager")).toEqual({ role: "manager", token: null });
    expect(roleAt("/mcp/worker")).toBe("worker");
    expect(roleAt("/mcp/worker/ab")).toBeNull();
    // Design §16.5: a bound agent's own path, `/mcp/<role>/<64 hex>`.
    expect(routeOfPath(`/mcp/worker/${SECRET}`)).toEqual({ role: "worker", token: SECRET });
    expect(roleAt(`/mcp/reviewer/${SECRET}/`)).toBe("reviewer");
  });
});

describe("a retired tool (simplification plan §4.6)", () => {
  const RETIRED = Object.keys(RETIRED_TOOLS);
  /** What P5 retired (ADR-053 decision 1): the Orchestrator's own tools, its commands and assessments, and the Manager's mission split. */
  const P5_RETIRED = [
    "bm_projects",
    "bm_missions",
    "bm_request",
    "bm_agent_messages",
    "bm_govern",
    "bm_arbitrate",
    "bm_create_main",
    "bm_ask_owner",
    "bm_decide",
    "bm_direct_worker",
    "bm_note",
    "bm_findings",
    "bm_why",
    "bm_send_command",
    "bm_propose_command",
    "bm_predict",
    "bm_set_autopilot",
    "bm_assessment",
    "bm_split_mission",
  ];
  const callOf = (name: string, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });

  it("lists the tools retired, each served by no role and offered by no face", () => {
    expect([...RETIRED].sort()).toEqual([
      "bm_agent_messages",
      "bm_arbitrate",
      "bm_ask_mission",
      "bm_ask_owner",
      "bm_assessment",
      "bm_compact",
      "bm_create_main",
      "bm_decide",
      "bm_direct_worker",
      "bm_findings",
      "bm_govern",
      "bm_handoff",
      "bm_missions",
      "bm_note",
      "bm_predict",
      "bm_projects",
      "bm_propose_command",
      "bm_request",
      "bm_send_command",
      "bm_set_autopilot",
      "bm_split_mission",
      "bm_why",
    ]);
    for (const name of P5_RETIRED) expect(RETIRED, name).toContain(name);
    for (const role of ["manager", "worker", "reviewer"] as const) {
      const offered = [...toolFacesFor(role, true), ...toolFacesFor(role)].map((face) => face.name);
      for (const name of RETIRED) expect(offered, `${role}: ${name}`).not.toContain(name);
    }
    for (const name of RETIRED) expect(RETIRED_TOOLS[name], name).toMatch(/^[^\n]+\.$/);
  });

  it("answers a call to one with a tool error that names what to do instead, on every role's path", () => {
    for (const role of ["manager", "worker", "reviewer"] as const) {
      for (const name of RETIRED) {
        const replied = answer(role, callOf(name)) as { result?: { isError?: boolean; content: Array<{ text: string }> }; error?: unknown };
        expect(replied.error, `${role}: ${name}`).toBeUndefined();
        expect(replied.result?.isError, `${role}: ${name}`).toBe(true);
        expect(replied.result?.content).toEqual([{ type: "text", text: `${name} is retired: ${RETIRED_TOOLS[name]} Nothing was done.` }]);
      }
    }
    expect(retiredToolRefusalOf("bm_compact")).toBe("bm_compact is retired: paseo-bm compacts sessions itself; carry on with your work. Nothing was done.");
  });

  it("keeps the JSON-RPC Unknown tool error for a name no role ever served, and for what is not a name", () => {
    expect(answer("worker", callOf("bm_nothing"))).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool: bm_nothing" } });
    expect(retiredToolRefusalOf("toString")).toBeNull();
    expect(retiredToolRefusalOf(undefined)).toBeNull();
  });

  it("says what to do instead of each tool P5 retired: the mission's Main coordinates, the owner decides; a split goes through the owner", () => {
    for (const name of P5_RETIRED.filter((name) => name !== "bm_split_mission")) {
      const refusal = retiredToolRefusalOf(name)!;
      for (const part of [`${name} is retired: `, "the Orchestrator is retired and the mission's Main coordinates", "the owner decides in the Inbox"]) expect(refusal, `${name}: ${part}`).toContain(part);
      expect(refusal, name).toMatch(/ Nothing was done\.$/);
    }
    const split = retiredToolRefusalOf("bm_split_mission")!;
    for (const part of ["bm_split_mission is retired: mission splits are retired", "the mission's Main coordinates its own requests", "bm_mission_update and transfer", "bm_owner_question and otherMission"]) {
      expect(split, part).toContain(part);
    }
    expect(split).toMatch(/ Nothing was done\.$/);
  });

  it("refuses each tool P5 retired over the Manager's and the Worker's endpoint, bound or not, as a tool error (never Unknown tool), and does nothing", async () => {
    const dir = home();
    const { endpoint, logs } = await start(dir);
    // A Paseo handle as a hook brings one: a refusal never reaches for it.
    const touched: string[] = [];
    endpoint.usePaseo(new Proxy({}, { get: (_target, key) => (touched.push(String(key)), undefined) }));
    const store = endpoint.bindings!;
    const manager = bindAgent(store, "agent-m1", { role: "manager", workspaceId: "wks_1" });
    const worker = bindAgent(store, "agent-w1", { role: "worker", workspaceId: "wks_1", requestId: "req-20261003T100000Z", parentId: "agent-m1", batchId: null });
    const paths: Array<[string, string]> = [
      ["the Manager's role path", endpoint.urlFor("manager")!],
      ["a bound Manager's path", `${endpoint.urlFor("manager")!}/${manager}`],
      ["the Worker's role path", endpoint.urlFor("worker")!],
      ["a bound Worker's path", `${endpoint.urlFor("worker")!}/${worker}`],
    ];
    const before = snapshot(dir);
    let id = 0;
    for (const [where, url] of paths) {
      const listed = (await rpc(url, { jsonrpc: "2.0", id: ++id, method: "tools/list" })).body.result.tools.map((tool: { name: string }) => tool.name);
      for (const name of P5_RETIRED) {
        expect(listed, `${where}: ${name}`).not.toContain(name);
        const replied = await rpc(url, callOf(name, ++id));
        expect(replied.status, `${where}: ${name}`).toBe(200);
        expect(replied.body.error, `${where}: ${name}`).toBeUndefined();
        expect(replied.body.result, `${where}: ${name}`).toEqual({ content: [{ type: "text", text: `${name} is retired: ${RETIRED_TOOLS[name]} Nothing was done.` }], isError: true });
      }
      // A name no role ever served is still the JSON-RPC error.
      expect((await rpc(url, callOf("bm_nothing", ++id))).body.error, where).toEqual({ code: -32602, message: "Unknown tool: bm_nothing" });
    }
    expect(snapshot(dir)).toEqual(before);
    expect(touched).toEqual([]);
    // Logged as a refusal, never as an answer.
    expect(logs).toHaveLength(paths.length * P5_RETIRED.length);
    for (const line of logs) expect(line).toMatch(/^\[paseo-bm\] bm_\w+ refused its input for a (manager|worker)( \(agent agent-[mw]1\))?$/);
    // The Reviewer's path refuses them alike.
    const reviewer = await rpc(endpoint.urlFor("reviewer")!, callOf("bm_handoff", ++id));
    expect(reviewer.body.result).toEqual({ content: [{ type: "text", text: `bm_handoff is retired: ${RETIRED_TOOLS["bm_handoff"]} Nothing was done.` }], isError: true });
  });
});

describe("the Manager's bm_decisions (autonomy design §A.9)", () => {
  const REQUEST = "req-20260929T073348Z";
  const OTHER = "req-20260929T090000Z";
  const call = (url: string, args: unknown, id = 1) => rpc(url, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "bm_decisions", arguments: args } });
  afterEach(() => clearDecisionStoreCache());

  /** Three decisions: two of REQUEST (a Worker's, answered with a grant, and one an older build's Orchestrator stored), one of OTHER in another project. */
  function seed(dir: string): void {
    const store = createDecisionStore(join(dir, ".paseo-bm"));
    store.open(makeDecision({ requestId: REQUEST, id: `q:${REQUEST}:Q1`, }));
    store.transition(`q:${REQUEST}:Q1`, (decision) => answerDecision(decision, { via: "inbox", optionKey: "a", at: "2026-09-29T07:50:00.000Z" }));
    store.open(
      makeDecision({
        requestId: REQUEST,
        id: "o:push-contract",
        askedBy: { role: "orchestrator", agentId: "agent-orchestrator" },
        askedAt: "2026-09-29T08:00:00.000Z",
        round: null,
        options: [{ key: "a", label: "Push", recommended: true, effects: ["push"], action: { kind: "command", to: "manager", agentId: "agent-manager", intent: "release", body: "Push now.", effects: ["push"] } }],
      }),
    );
    store.open(makeDecision({ requestId: OTHER, id: `q:${OTHER}:Q1`, workspaceId: "wks_2" }));
  }

  it("lists only the named request's decisions, newest asked first, without grants, and writes nothing", async () => {
    const dir = home();
    seed(dir);
    const { endpoint, logs } = await start(dir);
    const url = endpoint.urlFor("manager")!;
    const listed = await rpc(url, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["bm_answers", "bm_decisions"]);
    const before = snapshot(dir);

    const called = await call(url, { requestId: REQUEST });
    expect(called.body.result.isError).toBeUndefined();
    const answer = JSON.parse(called.body.result.content[0].text) as { decisions: Array<Record<string, unknown>>; total: number; truncated: boolean };
    expect(answer.decisions.map((decision) => decision.id)).toEqual(["o:push-contract", `q:${REQUEST}:Q1`]);
    expect(answer).toMatchObject({ total: 2, truncated: false });
    expect(answer.decisions[1]).toMatchObject({ status: "answered", answer: { via: "inbox", optionKey: "a", words: null } });
    // Each with its class; one stored without it reads by its effects (autonomy design §B.1, §B.9).
    expect(answer.decisions.map((decision) => decision["class"])).toEqual(["release", "release"]);
    expect(answer.decisions[0]!["options"]).toEqual([
      // ADR-053 decision 1: an older build's Orchestrator command stays readable and is never delivered.
      { key: "a", label: "Push", recommended: true, effects: ["push"], action: "command to the manager agent-manager (release) the retired Beads Orchestrator prepared; never delivered" },
    ]);
    for (const decision of answer.decisions) expect(decision).not.toHaveProperty("grant");
    // Filtered by status; an unknown request is none.
    expect(JSON.parse((await call(url, { requestId: REQUEST, status: "unsettled" })).body.result.content[0].text).decisions.map((d: { id: string }) => d.id)).toEqual(["o:push-contract"]);
    expect(JSON.parse((await call(url, { requestId: "req-20200101T000000Z" })).body.result.content[0].text)).toEqual({ decisions: [], total: 0, truncated: false });
    // Read-only: every file is byte for byte as it was.
    expect(snapshot(dir)).toEqual(before);
    expect(logs).toContain("[paseo-bm] bm_decisions answered for a manager");
  });

  it("refuses a call without its request, creates no data folder when there is none, and never runs on the pure path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bm-agent-tools-"));
    homes.push(dir);
    const tools = createManagerTools({ env: { PASEO_BM_HOME: join(dir, "data") }, homedir: () => dir });
    const refused = await tools.call("bm_decisions", { status: "open" });
    expect(refused).toEqual({ ok: false, text: "The call was refused. Fix these and call bm_decisions again:\n- input.requestId: is required" });
    expect(await tools.call("bm_decisions", { requestId: REQUEST })).toEqual({ ok: true, text: JSON.stringify({ decisions: [], total: 0, truncated: false }, null, 2) });
    expect(readdirSync(dir)).toEqual([]);
    expect(answer("manager", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "bm_decisions", arguments: { requestId: REQUEST } } })).toMatchObject({ error: { code: -32603 } });
    // A Worker or a Reviewer has no bm_decisions.
    const { endpoint } = await start();
    for (const role of ["worker", "reviewer"] as const) {
      expect((await call(endpoint.urlFor(role)!, { requestId: REQUEST })).body.error).toEqual({ code: -32602, message: "Unknown tool: bm_decisions" });
    }
  });
});

describe("an unbound Manager's bm_answers checked against the decision stores (design §7.17.8 c)", () => {
  const REQUEST = "req-20260929T073348Z";
  const message = (answers: unknown[], id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "bm_answers", arguments: { requestId: REQUEST, answers } } });
  afterEach(() => clearDecisionStoreCache());

  it("refuses an answer to a question settled on its card, naming the standing answer; open, unknown and ambiguous ones get the builder unchanged", async () => {
    const dir = home();
    const store = createDecisionStore(join(dir, ".paseo-bm"));
    // Q1 answered on its card; Q2 open; Q3 stored in two projects (no unique match); Q4 expired.
    store.open(makeDecision({ id: `q:${REQUEST}:Q1` }));
    store.transition(`q:${REQUEST}:Q1`, (decision) => answerDecision(decision, { via: "chat-card", optionKey: "c", at: "2026-09-29T07:50:00.000Z" }));
    store.open(makeDecision({ id: `q:${REQUEST}:Q2` }));
    for (const workspaceId of ["wks_1", "wks_2"]) {
      store.open(makeDecision({ id: `q:${REQUEST}:Q3`, workspaceId }));
      store.transition(`q:${REQUEST}:Q3`, (decision) => answerDecision(decision, { via: "inbox", optionKey: "a", at: "2026-09-29T07:51:00.000Z" }), workspaceId);
    }
    store.open(makeDecision({ id: `q:${REQUEST}:Q4`, status: "expired", settledAt: "2026-09-29T08:00:00.000Z" }));
    // Q5 answered by the owner's policy as it opened (stored via inbox): the refusal names the policy, not the card.
    store.open(makeDecision({ id: `q:${REQUEST}:Q5` }));
    store.transition(`q:${REQUEST}:Q5`, (decision) => answerDecision(decision, { by: "policy", via: "inbox", optionKey: "a", reason: "Delegated", at: "2026-09-29T07:52:00.000Z" }));
    const { endpoint, logs } = await start(dir);
    const url = endpoint.urlFor("manager")!;
    const before = snapshot(dir);

    const refused = await rpc(url, message([{ id: "Q1", option: "b", optionText: "Push both and publish" }, { id: "Q2", option: "a", optionText: "Push contract only" }, { id: "Q4", other: "yes" }, { id: "Q5", option: "b", optionText: "Push both and publish" }]));
    expect(refused.body.result).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: [
            "The block was not built:",
            "- Q1 was answered on its card at 2026-09-29T07:50:00.000Z (option c); that answer stands — tell the owner, and a change needs the Worker to ask again",
            "- Q4 is expired since 2026-09-29T08:00:00.000Z; it can no longer be answered — tell the owner, and a change needs the Worker to ask again",
            "- Q5 was answered by your policy at 2026-09-29T07:52:00.000Z (option a); that answer stands — tell the owner, and a change needs the Worker to ask again",
          ].join("\n"),
        },
      ],
    });
    expect(logs).toContain("[paseo-bm] bm_answers refused its input for a manager");
    for (const answers of [[{ id: "Q2", option: "a", optionText: "Push contract only" }], [{ id: "Q3", option: "a", optionText: "Push" }, { id: "Q9", other: "no" }]]) {
      const built = await rpc(url, message(answers, 2));
      expect(built.body).toEqual(answer("manager", message(answers, 2)));
      expect(built.body.result.content[0].text).toMatch(/^BM-ANSWERS\n/);
    }
    // Read only.
    expect(snapshot(dir)).toEqual(before);
  });
});

/** Every file under `dir`, with its content: what a refused call must leave as it was. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) out[join(entry.parentPath, entry.name)] = readFileSync(join(entry.parentPath, entry.name), "utf8");
  }
  return out;
}

describe("the port kept across restarts", () => {
  it("saves the port, takes it again after a restart, and moves on when it is taken", async () => {
    const dir = home();
    const first = await start(dir);
    const port = Number(new URL(first.endpoint.urlFor("worker")!).port);
    expect(savedPort(first.path)).toBe(port);
    await first.endpoint.close();
    const second = await start(dir);
    expect(second.endpoint.urlFor("worker")).toBe(`http://127.0.0.1:${port}/mcp/worker`);
    await second.endpoint.close();

    // Someone else holds the port now.
    const squatter = createServer();
    await new Promise<void>((resolve) => squatter.listen(port, "127.0.0.1", resolve));
    try {
      const third = await start(dir);
      const moved = Number(new URL(third.endpoint.urlFor("worker")!).port);
      expect(moved).not.toBe(port);
      expect(savedPort(third.path)).toBe(moved);
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
    }
  });

  it("creates the data folder 0700 and the file 0600 on a machine that has neither", async () => {
    const bare = mkdtempSync(join(tmpdir(), "bm-agent-tools-bare-"));
    homes.push(bare);
    const dataHome = join(bare, ".paseo-bm");
    const path = join(dataHome, "ui", "agent-tools.json");
    const endpoint = startAgentTools({ statePath: path, log: () => {} });
    endpoints.push(endpoint);
    await endpoint.ready;

    expect(endpoint.urlFor("worker")).not.toBeNull();
    // Before 0.4.0 nothing here was allowed to create the install home, so the
    // port was simply lost. The plugin owns the folder now (ADR-012 decision 3).
    expect(savedPort(path)).toBe(Number(new URL(endpoint.urlFor("worker")!).port));
    expect(statSync(dataHome).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataHome, "ui")).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("ignores a state file it does not understand", () => {
    const dir = home();
    const statePath = join(dir, ".paseo-bm", "ui", "agent-tools.json");
    mkdirSync(join(dir, ".paseo-bm", "ui"));
    writeFileSync(statePath, JSON.stringify({ schemaVersion: 99, port: 1234 }));
    expect(savedPort(statePath)).toBeNull();
  });

  it("writes through no symlink, and keeps serving when it cannot save", async () => {
    const dir = home();
    const outside = join(dir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(dir, ".paseo-bm", "ui"));
    const logs: string[] = [];
    const endpoint = startAgentTools({ statePath: join(dir, ".paseo-bm", "ui", "agent-tools.json"), log: (line) => logs.push(line) });
    endpoints.push(endpoint);
    await endpoint.ready;

    expect(endpoint.urlFor("worker")).not.toBeNull();
    expect(() => readFileSync(join(outside, "agent-tools.json"))).toThrow();
    expect(logs.join("\n")).toContain("could not save the agent tools port");
  });
});

describe("where the port file goes", () => {
  it("follows PASEO_BM_HOME rather than ~/.paseo-bm", () => {
    const dir = home();
    const custom = join(dir, "custom-bm");
    process.env["PASEO_BM_HOME"] = custom;
    try {
      expect(statePath()).toEqual({ path: join(custom, "ui", "agent-tools.json"), home: custom });
    } finally {
      delete process.env["PASEO_BM_HOME"];
    }
  });

  it("follows the home.json pointer", () => {
    const dir = home();
    const custom = join(dir, "pointed-bm");
    writeFileSync(
      join(dir, ".paseo-bm", "home.json"),
      JSON.stringify({ schemaVersion: 1, home: custom, writtenBy: "paseo-bm@0.4.0", at: "2026-09-25T00:00:00.000Z" }),
    );
    const previous = process.env["HOME"];
    process.env["HOME"] = dir;
    try {
      expect(statePath()).toEqual({ path: join(custom, "ui", "agent-tools.json"), home: custom });
    } finally {
      if (previous === undefined) delete process.env["HOME"];
      else process.env["HOME"] = previous;
    }
  });

  it("reports an unusable data folder and starts no endpoint", async () => {
    process.env["PASEO_BM_HOME"] = "relative/bm";
    const logs: string[] = [];
    try {
      const endpoint = startAgentTools({ log: (line) => logs.push(line) });
      await endpoint.ready;
      expect(endpoint.urlFor("worker")).toBeNull();
    } finally {
      delete process.env["PASEO_BM_HOME"];
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("cannot use the paseo-bm data folder");
    expect(logs[0]).toContain("agents write their BM-* blocks by hand.");
  });

  it("closes: no URL after close, also when closed before it listened", async () => {
    const { endpoint } = await start();
    await endpoint.close();
    expect(endpoint.urlFor("worker")).toBeNull();
    const early = startAgentTools({ statePath: join(home(), ".paseo-bm", "ui", "agent-tools.json"), log: () => {} });
    await early.close();
    expect(early.urlFor("worker")).toBeNull();
  });
});

describe("the creation hook's part", () => {
  const url = "http://127.0.0.1:4567/mcp/worker";

  it("adds the server and pre-approves the role's tools, keeping what is there", () => {
    const config = {
      provider: "bm-worker/claude-opus-5",
      mcpServers: { paseo: { type: "http", url: "http://x/mcp" } },
      toolPolicy: { preapproved: [{ kind: "mcp" as const, server: "paseo", tool: "create_agent" }] },
    };
    expect(withAgentTools(config, "worker", url)).toEqual({
      provider: "bm-worker/claude-opus-5",
      mcpServers: { paseo: { type: "http", url: "http://x/mcp" }, [AGENT_TOOLS_SERVER]: { type: "http", url, alwaysLoad: true } },
      toolPolicy: {
        preapproved: [
          { kind: "mcp", server: "paseo", tool: "create_agent" },
          { kind: "mcp", server: AGENT_TOOLS_SERVER, tool: "bm_report" },
          { kind: "mcp", server: AGENT_TOOLS_SERVER, tool: "bm_reply" },
        ],
      },
    });
    expect(withAgentTools({}, "worker", null)).toBeUndefined();
  });

  it("applies to bm-* agents on a provider that can take the tools only, and never throws", () => {
    const tools = { urlFor: (role: string) => `http://127.0.0.1:4567/mcp/${role}` };
    const request = (provider: string) => ({ config: { provider, cwd: "/repo" } }) as unknown as AgentCreateRequest;
    const reviewer = applyAgentTools(request("bm-reviewer/gpt-5.6-sol"), tools, "codex");
    expect(reviewer?.config.mcpServers?.[AGENT_TOOLS_SERVER]).toEqual({ type: "http", url: "http://127.0.0.1:4567/mcp/reviewer", alwaysLoad: true });
    expect(reviewer?.config.toolPolicy?.preapproved).toEqual([{ kind: "mcp", server: AGENT_TOOLS_SERVER, tool: "bm_review" }]);
    expect(applyAgentTools(request("bm-worker-fallback-1/x"), tools, "opencode")?.config.toolPolicy?.preapproved).toEqual(
      ["bm_report", "bm_reply"].map((tool) => ({ kind: "mcp", server: AGENT_TOOLS_SERVER, tool })),
    );
    // ADR-053 decision 1: bm-orchestrator runs no role, so a creation on it gets no tools, on any base provider.
    for (const base of ["claude", "copilot"]) expect(applyAgentTools(request("bm-orchestrator/claude-opus-5"), tools, base)).toBeUndefined();
    expect(applyAgentTools(request("bm-orchestrator"), tools, "copilot")).toBeUndefined();
    // Paseo refuses a toolPolicy on Pi, Oh My Pi or Copilot: the agent must still be created.
    for (const base of ["pi", "omp", "copilot", null]) expect(applyAgentTools(request("bm-worker"), tools, base)).toBeUndefined();
    expect(applyAgentTools(request("claude/opus"), tools, "claude")).toBeUndefined();
    expect(applyAgentTools(request("bm-worker"), null, "claude")).toBeUndefined();
    expect(applyAgentTools(request("bm-worker"), { urlFor: () => null }, "claude")).toBeUndefined();
    expect(applyAgentTools(null as unknown as AgentCreateRequest, tools, "claude")).toBeUndefined();
  });

  it("many creations at once each get their own role's tools, and none on a provider that cannot take them", async () => {
    let hook: ((input: { request: AgentCreateRequest }, context: unknown) => unknown) | undefined;
    registerRoleHook({ before: ((_name: string, handler: typeof hook) => ((hook = handler), () => {})) as never }, { urlFor: (role) => `http://127.0.0.1:4567/mcp/${role}` });
    const bases: Record<string, string> = { "bm-manager": "claude", "bm-worker": "codex", "bm-reviewer": "opencode", "bm-worker-fallback-1": "pi", "bm-orchestrator": "codex" };
    // A config read that answers late and out of order, as a busy daemon does.
    const paseo = { config: { get: () => new Promise((resolve) => setTimeout(() => resolve({ config: { providers: Object.fromEntries(Object.entries(bases).map(([id, base]) => [id, { extends: base }])) } }), Math.random() * 20)) } };
    const providers = Object.keys(bases);
    // ADR-053 decision 1: a bm-orchestrator creation runs no role, so the hook leaves it alone.
    const expected: Record<string, string | undefined> = { "bm-manager": "bm_answers", "bm-worker": "bm_report", "bm-reviewer": "bm_review", "bm-worker-fallback-1": undefined, "bm-orchestrator": undefined };
    const results = await Promise.all(
      Array.from({ length: 60 }, async (_, index) => {
        const provider = providers[index % providers.length]!;
        const out = (await hook!({ request: { config: { provider: `${provider}/m`, cwd: `/repo/${index}` } } as unknown as AgentCreateRequest }, { paseo })) as AgentCreateRequest | undefined;
        return { provider, out, tool: out?.config.toolPolicy?.preapproved?.[0]?.tool, cwd: out?.config.cwd };
      }),
    );
    for (const [index, result] of results.entries()) {
      expect(result.tool).toBe(expected[result.provider]);
      if (result.provider === "bm-orchestrator") expect(result.out).toBeUndefined();
      else expect(result.cwd).toBe(`/repo/${index}`);
    }
  });

  it("the registered hook adds the tools on top of the role config, by the alias's base provider", async () => {
    let hook: ((input: { request: AgentCreateRequest }, context: unknown) => unknown) | undefined;
    registerRoleHook({ before: ((_name: string, handler: typeof hook) => ((hook = handler), () => {})) as never }, { urlFor: (role) => `http://127.0.0.1:4567/mcp/${role}` });
    const paseo = { config: { get: async () => ({ config: { providers: { "bm-manager": { extends: "claude" }, "bm-worker": { extends: "pi" } } } }) } };
    const create = async (provider: string, context: unknown) => (await hook!({ request: { config: { provider, cwd: "/repo" } } as unknown as AgentCreateRequest }, context)) as AgentCreateRequest | undefined;
    const manager = await create("bm-manager/claude-opus-5", { paseo });
    expect(manager?.config.systemPrompt).toMatch(/Beads Manager/);
    expect(manager?.config.toolPolicy?.preapproved).toEqual(["bm_answers", "bm_decisions"].map((tool) => ({ kind: "mcp", server: AGENT_TOOLS_SERVER, tool })));
    // On Pi: the role config, no tools.
    const worker = await create("bm-worker/some-model", { paseo });
    expect(worker?.config.systemPrompt).toMatch(/Beads Worker/);
    expect(worker?.config.toolPolicy).toBeUndefined();
    expect(worker?.config.mcpServers).toBeUndefined();
    // No readable config: no tools either.
    expect((await create("bm-manager", {}))?.config.toolPolicy).toBeUndefined();
    expect(await create("claude", { paseo })).toBeUndefined();
  });
});

describe("bm_create_worker on the bound Manager's list only (design §16.6)", () => {
  /** A Manager binding as a plugin creation leaves it: issued, attached, settled. */
  function bindManager(store: BindingStore, agentId: string): string {
    return bindAgent(store, agentId, { role: "manager", workspaceId: "wks_1" });
  }

  it("lists it for a bound Manager, and never on the role path", async () => {
    const { endpoint } = await start();
    const store = endpoint.bindings!;
    const list = async (url: string) => (await rpc(url, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result.tools.map((tool: { name: string }) => tool.name);
    expect(await list(`${endpoint.urlFor("manager")!}/${bindManager(store, "agent-m1")}`)).toEqual(["bm_create_worker", "bm_tell_worker", "bm_answers", "bm_peers", "bm_peer_reply", "bm_mission", "bm_mission_start", "bm_mission_update", "bm_answer_worker", "bm_answer_fallback", "bm_hold_cancel", "bm_hold_release", "bm_owner_question", "bm_memory", "bm_repo", "bm_link_workers", "bm_decisions"]);
    expect(await list(endpoint.urlFor("manager")!)).toEqual(["bm_answers", "bm_decisions"]);
    // A pending binding lists them; calling waits for the binding (the shared guard).
    const pending = store.issue({ role: "manager", workspaceId: "wks_1" }).token;
    expect(await list(`${endpoint.urlFor("manager")!}/${pending}`)).toContain("bm_create_worker");
    // On the role path the Worker's and Reviewer's lists do not change; bound, they deliver (design §16.6).
    expect(await list(endpoint.urlFor("worker")!)).toEqual(["bm_report", "bm_reply"]);
    expect(await list(endpoint.urlFor("reviewer")!)).toEqual(["bm_review"]);
    const bindAs = (role: "worker" | "reviewer", agentId: string) =>
      bindAgent(store, agentId, { role, workspaceId: "wks_1", requestId: "req-20261003T100000Z", parentId: "agent-m1", batchId: role === "reviewer" ? "b1" : null });
    expect(await list(`${endpoint.urlFor("worker")!}/${bindAs("worker", "agent-w1")}`)).toEqual(["bm_report", "bm_questions", "bm_create_reviewer", "bm_rereview", "bm_peers", "bm_ask_project", "bm_peer_reply", "bm_memory", "bm_reply"]);
    expect(await list(`${endpoint.urlFor("reviewer")!}/${bindAs("reviewer", "agent-r1")}`)).toEqual(["bm_review"]);
    expect(toolFacesFor("manager").map((face) => face.name)).not.toContain("bm_create_worker");
    expect(toolFacesFor("manager", true).map((face) => face.name)).toEqual(["bm_create_worker", "bm_tell_worker", "bm_answers", "bm_peers", "bm_peer_reply", "bm_mission", "bm_mission_start", "bm_mission_update", "bm_answer_worker", "bm_answer_fallback", "bm_hold_cancel", "bm_hold_release", "bm_owner_question", "bm_memory", "bm_repo", "bm_link_workers", "bm_decisions"]);
    expect(toolFacesFor("worker", true).map((face) => face.name)).toEqual(["bm_report", "bm_questions", "bm_create_reviewer", "bm_rereview", "bm_peers", "bm_ask_project", "bm_peer_reply", "bm_memory", "bm_reply"]);
  });

  it("refuses an unbound caller with one line, creating nothing, and logs it as a served tool", async () => {
    const { endpoint, logs } = await start();
    const args = { request: "Fix the date format.", context: [] };
    const refused = await rpc(endpoint.urlFor("manager")!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bm_create_worker", arguments: args } });
    expect(refused.body.result).toEqual({ content: [{ type: "text", text: NOT_BOUND_MESSAGE }], isError: true });
    expect(logs).toEqual(["[paseo-bm] bm_create_worker refused a call for a manager"]);
    // Another role's path does not have it at all.
    expect((await rpc(endpoint.urlFor("worker")!, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bm_create_worker", arguments: args } })).body.error.code).toBe(-32602);
  });

  it("the hook pre-approves it for a bound Manager creation only", () => {
    const dir = home();
    const store = createBindingStore(join(dir, ".paseo-bm"));
    const urlFor = (role: string) => `http://127.0.0.1:4567/mcp/${role}`;
    const created = () => {
      const { token } = store.issue({ role: "manager", workspaceId: "wks_1" });
      const request = { config: { provider: "bm-manager/claude-opus-5", cwd: "/repo", mcpServers: { [AGENT_TOOLS_SERVER]: { type: "http", url: `${urlFor("manager")}/${token}` } } } } as unknown as AgentCreateRequest;
      return applyAgentTools(request, { urlFor, bindings: store }, "claude")?.config.toolPolicy?.preapproved?.map((grant) => grant.tool);
    };
    expect(created()).toEqual(["bm_create_worker", "bm_tell_worker", "bm_answers", "bm_peers", "bm_peer_reply", "bm_mission", "bm_mission_start", "bm_mission_update", "bm_answer_worker", "bm_answer_fallback", "bm_hold_cancel", "bm_hold_release", "bm_owner_question", "bm_memory", "bm_repo", "bm_link_workers", "bm_decisions"]);
    // A creation without a token: the role path and today's list.
    expect(applyAgentTools({ config: { provider: "bm-manager", cwd: "/repo" } } as unknown as AgentCreateRequest, { urlFor, bindings: store }, "claude")?.config.toolPolicy?.preapproved?.map((grant) => grant.tool)).toEqual([
      "bm_answers",
      "bm_decisions",
    ]);
  });
});
