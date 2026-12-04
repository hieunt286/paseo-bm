import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../plugin/index.server";
import { toChatCards } from "../plugin/client/chat-card-parse";
import { RETIRED_TOOLS, answer, retiredToolRefusalOf } from "../plugin/server/agent-tools";
import { createMissionAutonomyStore } from "../plugin/server/mission-autonomy-store";
import { isPluginNotice, noticeMarkerOf } from "../plugin/server/notices";
import * as setupRpc from "../plugin/server/setup-rpc";
import { clearTraceStoreCache } from "../plugin/server/trace-store";
import { toolFacesFor, toolNamed } from "../plugin/shared/bm-tools";
import { DASHBOARD_ERROR_CODES } from "../plugin/shared/contracts";
import { ALERT_KINDS } from "../plugin/shared/alerts";
import * as autonomy from "../plugin/shared/autonomy";
import * as decisions from "../plugin/shared/decisions";
import { fakePaseo } from "./helpers/fake-paseo";

/**
 * Retired names, proven gone — in this one file (bead 81y2.16, code review
 * 2026-09-30 §7).
 *
 * Every check that a retired RPC, tool, error code, field, store method,
 * notice, word or source identifier is absent lives here, once, instead of
 * beside the tests of what replaced it. They only guard the move away from
 * those names: DELETE THIS FILE once the release that retires them (0.5.0)
 * has shipped.
 *
 * How the plugin treats a file an earlier build left on disk (settings.json,
 * the assessments, role-extras.json, model-corrections.json) is behaviour, not
 * a name: it is tested in retired-data-files.test.ts and beside each store.
 */

// ADR-053 decision 1: the roles are three; orchestrator.md is gone (`gone` below).
const ROLE_FILES = ["manager.md", "worker.md", "reviewer.md"] as const;
const ROLES = ["manager", "worker", "reviewer"] as const;

const source = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
/** True when a file is no longer in the tree: a deleted module cannot be loaded, so its absence is the check. */
const gone = (path: string) => !existsSync(fileURLToPath(new URL(path, import.meta.url)));
const roleFile = (name: string) => source(`../plugin/roles/${name}`);
const flat = (text: string) => text.replace(/\s+/g, " ");
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** Every face any role lists, bound or not. */
function facesOf(role: (typeof ROLES)[number]) {
  return [...toolFacesFor(role), ...toolFacesFor(role, true)];
}

/**
 * What every role's path answers a call of `name` with (simplification plan
 * §4.6): the retired tool's refusal as a tool error, never a run and never the
 * JSON-RPC `Unknown tool` error.
 */
function expectRefusedAsRetired(name: string): void {
  const refusal = retiredToolRefusalOf(name);
  expect(refusal, name).toMatch(new RegExp(`^${name} is retired: .+ Nothing was done\\.$`));
  for (const role of ROLES) {
    expect(answer(role, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }), `${role}: ${name}`).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: refusal }], isError: true },
    });
  }
}

/** Every RPC the server entry registers (the list itself is pinned in rpc-list-describe.test.ts). */
function registeredRpcNames(): string[] {
  const handle = vi.fn();
  contribute({ handle, registerSettings: vi.fn() } as unknown as Parameters<typeof contribute>[0]);
  const names = handle.mock.calls.map(([contract]) => (contract as { name: string }).name);
  expect(names).toContain("roles.instructions");
  return names;
}

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-retired-names-"));
  home = join(root, ".paseo-bm");
  mkdirSync(home, { recursive: true });
  clearTraceStoreCache();
});

afterEach(() => {
  clearTraceStoreCache();
  rmSync(root, { recursive: true, force: true });
});

describe("Autopilot, its Allow… and its stop exemption (autonomy design §B.8)", () => {
  it("is no tool: no face offers or names it, no bm_decide is left to carry an authority, and the server refuses it as retired", () => {
    for (const role of ROLES) {
      const faces = facesOf(role);
      for (const retired of ["bm_set_autopilot", "bm_decide"]) expect(faces.map((tool) => tool.name), `${role}: ${retired}`).not.toContain(retired);
      for (const tool of faces) expect(JSON.stringify(tool), `${role}: ${tool.name}`).not.toMatch(/autopilot|allowed dependency|This build delegates no question/i);
    }
    expectRefusedAsRetired("bm_set_autopilot");
    // Nothing was recorded.
    expect(readdirSync(home, { recursive: true })).toEqual([]);
  });

  it("is no RPC and no error code", () => {
    expect(registeredRpcNames()).not.toContain("orchestrator.set-autopilot");
    expect(DASHBOARD_ERROR_CODES).not.toContain("E_AUTOPILOT_NOT_CONFIRMED");
  });

  it("is no method of any store: the Orchestrator's store is gone (ADR-053 decision 1)", () => {
    expect(gone("../plugin/server/orchestrator-store.ts")).toBe(true);
  });

  it("is named by no role file or watcher source; the event bus, the Worker watch and the Orchestrator's prompt and instructions are gone", () => {
    for (const name of ROLE_FILES) {
      expect(roleFile(name), name).not.toMatch(/autopilot/i);
      expect(roleFile(name), name).not.toMatch(/bm_set_autopilot/);
    }
    expect(source("../plugin/server/stall-watcher.ts")).not.toMatch(/autopilot/i);
    for (const file of ["../plugin/server/event-bus.ts", "../plugin/server/worker-watch.ts", "../plugin/server/orchestrator-agent.ts", "../plugin/server/orchestrator-instructions.ts", "../plugin/roles/orchestrator.md"]) {
      expect(gone(file), file).toBe(true);
    }
  });

  it("leaves no decision gate, so no stop exemption to export", () => {
    expect(gone("../plugin/shared/decision-gate.ts")).toBe(true);
  });

  it("is no field of any row: orchestrator.state is no RPC any more, nor any other orchestrator.* RPC", () => {
    expect(registeredRpcNames().filter((name) => name.startsWith("orchestrator."))).toEqual([]);
    expect(gone("../plugin/server/orchestrator-state.ts")).toBe(true);
  });
});

describe("the workflow assessment, its suggestions and its rule flags (autonomy design §B.9)", () => {
  it("is no tool: none is named bm_assessment, no face mentions it or the plugin's signals, and the server refuses it as retired", () => {
    expect(toolNamed("bm_assessment")).toBeUndefined();
    for (const role of ROLES) {
      for (const tool of facesOf(role)) expect(JSON.stringify(tool), `${role}: ${tool.name}`).not.toMatch(/signal of the plugin|plugin's signals|with signals|bm_assessment/i);
    }
    expectRefusedAsRetired("bm_assessment");
    // Nothing was recorded.
    expect(readdirSync(home, { recursive: true })).toEqual([]);
  });

  it("is no RPC and no error code: apply-suggestion is gone", () => {
    expect(registeredRpcNames()).not.toContain("orchestrator.apply-suggestion");
    expect(DASHBOARD_ERROR_CODES).not.toContain("E_SUGGESTION_TOO_LONG");
  });

  it("leaves no store for assessments or model corrections: the Orchestrator's store is gone", () => {
    expect(gone("../plugin/server/orchestrator-store.ts")).toBe(true);
  });

  it("leaves no rule catalogue: the Orchestrator's rules module is gone", () => {
    expect(gone("../plugin/shared/orchestrator.ts")).toBe(true);
  });

  it("is named by no role text or served tool", () => {
    for (const role of ROLES) expect(facesOf(role).map((face) => face.name), role).not.toContain("bm_assessment");
    for (const name of ROLE_FILES) expect(roleFile(name), name).not.toMatch(/bm_assessment|Assessing a workflow|assess the workflow/);
  });
});

describe("bm_predict and the Main's bm_ask_project (owner, 2026-10-10)", () => {
  it("bm_predict is no tool: no role lists it, the server refuses it as retired, and its rule is gone", () => {
    for (const role of ROLES) expect(facesOf(role).map((face) => face.name), role).not.toContain("bm_predict");
    expect(toolNamed("bm_predict")).toBeUndefined();
    expectRefusedAsRetired("bm_predict");
    expect(readdirSync(home, { recursive: true })).toEqual([]);
    expect(autonomy).not.toHaveProperty("predictionRefusalOf");
  });

  it("bm_predict is named by no role text", () => {
    for (const name of ROLE_FILES) expect(roleFile(name), name).not.toContain("bm_predict");
  });

  it("a Main lists no bm_ask_project; a Worker still does", () => {
    expect(toolFacesFor("manager", true).map((face) => face.name)).not.toContain("bm_ask_project");
    expect(toolFacesFor("worker", true).map((face) => face.name)).toContain("bm_ask_project");
  });
});

describe("the Orchestrator and mission splits (ADR-053 decision 1)", () => {
  /** Every tool P5 retired: the Orchestrator's own, its commands and assessments, and the Manager's mission split. */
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

  it("leave every tool they served in RETIRED_TOOLS, refused on every role's path, and listed by no role", () => {
    for (const name of P5_RETIRED) {
      expect(Object.keys(RETIRED_TOOLS), name).toContain(name);
      expect(toolNamed(name), name).toBeUndefined();
      for (const role of ROLES) expect(facesOf(role).map((face) => face.name), `${role}: ${name}`).not.toContain(name);
      expectRefusedAsRetired(name);
    }
  });

  it("leave no RPC of the Orchestrator, the autonomy policy, the precedents or the links, and none of their modules", () => {
    const names = registeredRpcNames();
    for (const prefix of ["orchestrator.", "autonomy.", "precedents.", "links."]) expect(names.filter((name) => name.startsWith(prefix)), prefix).toEqual([]);
    for (const file of [
      "../plugin/server/orchestrator-tools.ts",
      "../plugin/server/orchestrator-rpc.ts",
      "../plugin/server/command-send.ts",
      "../plugin/server/governor-tools.ts",
      "../plugin/server/mission-split.ts",
      "../plugin/server/links-rpc.ts",
      "../plugin/server/precedent-store.ts",
      "../plugin/shared/precedents.ts",
      "../plugin/shared/orchestrator-command.ts",
    ]) {
      expect(gone(file), file).toBe(true);
    }
  });
});

describe("the additional instructions and role-extras.json (autonomy design §B.8)", () => {
  it("are no RPC and no error code; the read-only roles.instructions is back (base PRD REQ-032 d)", () => {
    const names = registeredRpcNames();
    expect(names).not.toContain("roles.save-extra");
    expect(names).toContain("roles.instructions");
    for (const code of ["E_ROLE_EXTRA_CHANGED", "E_ROLE_EXTRA_INVALID"]) expect(DASHBOARD_ERROR_CODES).not.toContain(code);
  });

  it("have no RPC left in the setup module, and setup.status carries no extras (nor the 0.3.x install kind, ADR-022 decision 2); an old file stays as it was", async () => {
    expect(Object.keys(setupRpc).sort()).toEqual(["handleSetupStatus", "registerSetupRpcs"]);
    const old = JSON.stringify({ version: 1, roles: { manager: "", worker: "Use pnpm.", reviewer: "" } });
    writeFileSync(join(home, "role-extras.json"), old);
    const status = await setupRpc.handleSetupStatus(fakePaseo().paseo, {
      homedir: () => root,
      env: { PATH: "" },
      isExecutable: () => false,
      run: async () => ({ code: 0, output: "" }),
    });
    expect(status).not.toHaveProperty("extras");
    expect(status.setup).not.toHaveProperty("install");
    expect(readFileSync(join(home, "role-extras.json"), "utf8")).toBe(old);
  });

  it("have no editor or Orchestrator tab left in Settings", () => {
    const code = source("../plugin/client/settings-section.tsx").replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/OrchestratorTab|orchestrator-tab|RoleCard|rolesSaveExtra|rolesInstructions|Additional instructions|SETUP_TABS|StatusTabs/);
  });
});

describe("proposals, relays, answer marks and the old notices (ADR-017, design §A.14)", () => {
  it.each(ROLE_FILES)("%s names no retired notice, proposal, relay or gate", (name) => {
    const text = flat(roleFile(name));
    const retired: Array<[string, RegExp]> = [
      ["BM-ANSWERED", /BM-ANSWERED/],
      ["BM-STALL", /BM-STALL/],
      ["BM-EVENT (singular)", /BM-EVENT(?!S)/],
      ["proposals", /propos(e|al)|bm_propose_command|dismiss/i],
      ["waiting pills and answer marks", /waiting pill|mark(ed)? as answered|answer mark/i],
      ["the Manager's answer letters", /`A6 a|A · <name>|under a letter/],
      ["relays", /\brelay/i],
      // The plan-ready-for-beads gate is a skill's; the Orchestrator's regex gate is folklore.
      ["gate folklore", /the gate\b|decision gate|Allow…|big decision/i],
      ["retired Autopilot wake-ups", /autopilot-on|manager-turn|waiting-user/],
    ];
    const found = retired.filter(([, pattern]) => pattern.test(text)).map(([label, pattern]) => `${label}: ${text.match(pattern)?.[0]}`);
    expect(found, name).toEqual([]);
  });

  it("offers no proposal: bm_propose_command is listed by no role and refused as retired, and the Orchestrator's first prompt is gone", () => {
    for (const role of ROLES) expect(facesOf(role).map((face) => face.name), role).not.toContain("bm_propose_command");
    expectRefusedAsRetired("bm_propose_command");
    expect(gone("../plugin/server/orchestrator-agent.ts")).toBe(true);
  });

  it("makes BM-STALL and BM-EVENT no plugin notices, and no card: they are left to Paseo", () => {
    expect(isPluginNotice("BM-STALL idle-unfinished")).toBe(false);
    expect(isPluginNotice("BM-EVENT question")).toBe(false);
    expect(noticeMarkerOf("BM-EVENT worker-signal stuck")).toBeNull();
    const received = (text: string) => toChatCards({ type: "user_message", text, clientMessageId: "sdk-message-id" }, "complete");
    expect(received("BM-EVENT finished\nProject: Checkout (ws-a)")).toBeUndefined();
    expect(received("BM-STALL idle-unfinished\nProject: Checkout (ws-a)")).toBeUndefined();
  });

  it("leaves the chat code none of the retired question UI: answer marks, chat.waiting, the session answer state, fallback.act", () => {
    const modules = ["parse", "parties", "frame", "decision", "markdown"].map((part) => `chat-card-${part}.ts`);
    // ADR-053 decisions 1 and 3: the event and precedent cards are gone with what sent them.
    for (const file of ["chat-card-events.ts", "chat-card-precedent.ts"]) expect(gone(`../plugin/client/${file}`), file).toBe(true);
    for (const file of ["chat-card.tsx", ...modules]) {
      const text = source(`../plugin/client/${file}`);
      for (const retired of ["answersMark", "chatWaiting", "answer-state", "fallbackAct", "fallbackIncidents", "sendReply", "QuestionForm", "replyText"]) {
        expect(text, `${file}: ${retired}`).not.toContain(retired);
      }
    }
  });
});

describe("retired pieces of the screens", () => {
  it("has no pinning left on the workspace list (delta 20260918f §4.5)", () => {
    expect(source("../plugin/client/launcher.tsx")).not.toMatch(/orderRows|pinnedOrder|savePinned|PinControls|DragHandle|PanResponder/);
  });

  it("has no hand-made confirmation left beside the grant blocks", () => {
    expect(source("../plugin/client/settings-blocks.tsx")).not.toMatch(/Cancel: do not install|Cancel: keep paseo-bm's settings/);
  });

  it("has no Beads board, no Projects model and no Tools & skills screen left (ADR-053 decision 8)", () => {
    // The board with its old flat bead list and overview went whole; a mission's page shows each repository's beads.
    for (const file of ["beads-screen.tsx", "beads-model.ts", "work-model.ts"]) expect(gone(`../plugin/client/${file}`), file).toBe(true);
    expect(source("../plugin/client/tools-screen.tsx")).not.toMatch(/export function ToolsScreen\b/);
  });
});

describe("the owner-only classes, the recommended predictor and demotion (ADR-025, change-014)", () => {
  it("are gone: their error code, alert kind, exports and store method", () => {
    expect(DASHBOARD_ERROR_CODES).not.toContain("E_AUTONOMY_OWNER_ONLY");
    expect(ALERT_KINDS).not.toContain("autonomy-demoted");
    for (const name of ["HARD_OWNER_CLASSES", "isHardOwnerClass"]) expect(decisions, name).not.toHaveProperty(name);
    for (const name of ["recommendedDelegationOf", "policyReasonOf", "predictorOf", "DEFAULT_AUTONOMY_PREDICTOR", "withDemotion", "demotedAtOf", "autonomyDemotionsSchema"]) {
      expect(autonomy, name).not.toHaveProperty(name);
    }
    // ADR-053 decision 3: the policy's store, RPCs and resolver are gone with them; the mission switch's store has no demotion.
    for (const file of ["../plugin/server/autonomy-store.ts", "../plugin/server/autonomy-rpc.ts", "../plugin/server/policy-resolve.ts"]) expect(gone(file), file).toBe(true);
    expect(createMissionAutonomyStore(home)).not.toHaveProperty("demote");
  });

  it("leave Settings no matrix, predictor choice, challenger switch or Return all to owner (change-014 outcome 5)", () => {
    // ADR-053 decision 3: the autonomy settings screen and its model are gone; no client file names what they showed.
    for (const file of ["settings-autonomy-model.ts", "settings-autonomy.tsx"]) expect(gone(`../plugin/client/${file}`), file).toBe(true);
    const clientDir = fileURLToPath(new URL("../plugin/client/", import.meta.url));
    const files = readdirSync(clientDir, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
    expect(files).toContain("settings-section.tsx");
    const names = ["autonomyMatrixView", "autonomyGroupState", "AUTONOMY_ROW_ORDER", "OWNER_ONLY_REASONS", "RETURN_ALL_LABEL", "CHALLENGER_LABEL", "CHALLENGER_MEANING", "PREDICTOR_LABELS", "DECIDED_BY_LABEL"];
    for (const file of files) {
      const code = withoutComments(readFileSync(join(clientDir, file), "utf8"));
      expect(code, file).not.toMatch(/autonomySetRpc|autonomyResetRpc|autonomySetChallengerRpc|Return all to owner|Orchestrator predictions/);
      for (const name of names) expect(code, `${file}: ${name}`).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
  });
});

