import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAlertStore } from "../plugin/server/alert-store";
import { clearDecisionStoreCache, createDecisionStore } from "../plugin/server/decision-store";
import { handleInboxAlerts, handleInboxDigest, isDecidedByMain, registerInboxRpcs, type InboxRpcDeps } from "../plugin/server/inbox-rpc";
import { ORCHESTRATOR_DIR_NAME } from "../plugin/server/data-home";
import { INBOX_ALERTS_MAX, INBOX_DIGEST_MAX, inboxAlertsRpc, inboxDigestRpc } from "../plugin/shared/contracts";
import { answerDecision, openingPrediction, type Decision, type DecisionOption } from "../plugin/shared/decisions";
import { makeDecision, storedOrchestratorAnswer } from "./helpers/decisions";

/**
 * `inbox.alerts` (autonomy design §A.8, §A.12) against a temporary data
 * folder named by `PASEO_BM_HOME`. Never the real HOME.
 */

const T0 = Date.parse("2026-09-29T08:00:00.000Z");
let root: string;
let home: string;
let clock: number;
let deps: InboxRpcDeps;

const store = () => createAlertStore(home, { now: () => new Date(clock) });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-inbox-rpc-"));
  home = join(root, "data");
  clock = T0;
  deps = { env: { PASEO_BM_HOME: home }, homedir: () => root, log: () => undefined };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("inbox.alerts", () => {
  it("reads nothing, and writes nothing, when no alert was ever raised", () => {
    expect(handleInboxAlerts({}, deps)).toEqual({ alerts: [], truncated: false });
  });

  it("returns the open alerts only, in ALERT_KINDS order and oldest first within a kind", () => {
    const s = store();
    s.raise({ workspaceId: "wks_1", kind: "fallback-failed", subject: "f:fb-000000000d01" });
    clock += 60_000;
    s.raise({ workspaceId: "wks_1", kind: "permission-waiting", subject: "wrk-2", detail: "Bash: npm test" });
    clock += 60_000;
    s.raise({ workspaceId: "wks_2", kind: "permission-waiting", subject: "wrk-1" });
    s.raise({ workspaceId: "wks_2", kind: "request-stalled", subject: "req-A" });
    const cleared = s.raise({ workspaceId: "wks_1", kind: "turn-replaced", subject: "wrk-3" });
    s.clear(cleared.alert.key);

    const out = handleInboxAlerts({}, deps);
    expect(inboxAlertsRpc.output.parse(out)).toEqual(out);
    expect(out.alerts.map((alert) => `${alert.kind}:${alert.subject}`)).toEqual([
      "request-stalled:req-A",
      "permission-waiting:wrk-2",
      "permission-waiting:wrk-1",
      "fallback-failed:f:fb-000000000d01",
    ]);
    expect(out.alerts[1]).toMatchObject({ key: "permission-waiting:wks_1:wrk-2", detail: "Bash: npm test", clearedAt: null });
    expect(handleInboxAlerts({ workspaceId: "wks_2" }, deps).alerts.map((alert) => alert.subject)).toEqual(["req-A", "wrk-1"]);
  });

  it("stops at INBOX_ALERTS_MAX and says more were open", () => {
    const s = store();
    for (let n = 0; n <= INBOX_ALERTS_MAX; n += 1) s.raise({ workspaceId: "wks_1", kind: "permission-waiting", subject: `wrk-${n}` });
    const out = handleInboxAlerts({}, deps);
    expect(out.alerts).toHaveLength(INBOX_ALERTS_MAX);
    expect(out.truncated).toBe(true);
  });

  it("reads as no alerts without a usable data folder", () => {
    expect(handleInboxAlerts({}, { env: { PASEO_BM_HOME: "relative/path" }, homedir: () => root })).toEqual({ alerts: [], truncated: false });
  });

  it("registers its RPCs: the alerts, and Decided for you's showing and digest (autonomy design §B.7)", () => {
    const handle = vi.fn();
    registerInboxRpcs({ handle } as unknown as Parameters<typeof registerInboxRpcs>[0], deps);
    expect(handle.mock.calls.map(([contract]) => (contract as { name: string }).name)).toEqual(["inbox.alerts", "inbox.seen", "inbox.digest"]);
    store().raise({ workspaceId: "wks_1", kind: "permission-waiting", subject: "wrk-1" });
    const handler = handle.mock.calls[0]![1] as (input: unknown) => { alerts: unknown[] };
    expect(handler({}).alerts).toHaveLength(1);
  });

  it("starts onRead (the outdated-agents pass) with the RPC's Paseo handle, never waiting for it or failing on it", () => {
    const handle = vi.fn();
    const onRead = vi.fn(() => new Promise<never>(() => {}));
    registerInboxRpcs({ handle } as unknown as Parameters<typeof registerInboxRpcs>[0], { ...deps, onRead });
    const handler = handle.mock.calls[0]![1] as (input: unknown, context?: unknown) => { alerts: unknown[] };
    const paseo = { agents: {} };
    expect(handler({}, { paseo })).toEqual({ alerts: [], truncated: false });
    expect(onRead).toHaveBeenCalledWith(paseo);

    const throwing = vi.fn();
    registerInboxRpcs({ handle: throwing } as unknown as Parameters<typeof registerInboxRpcs>[0], {
      ...deps,
      onRead: () => {
        throw new Error("boom");
      },
    });
    const broken = throwing.mock.calls[0]![1] as (input: unknown, context?: unknown) => { alerts: unknown[] };
    expect(broken({}, { paseo }).alerts).toEqual([]);
  });
});

describe("inbox.digest: the decisions the mission's Main answered for the owner (autonomy design §B.7; ADR-053 decision 3)", () => {
  const minutesBefore = (minutes: number) => new Date(T0 - minutes * 60_000).toISOString();
  let logs: string[];
  const quietDeps = (): InboxRpcDeps => ({ ...deps, log: (message) => void logs.push(message) });

  const SCOPE: DecisionOption[] = [
    { key: "a", label: "dd/mm/yyyy", recommended: true, effects: ["none"] },
    { key: "b", label: "yyyy-mm-dd", recommended: false, effects: ["commit"] },
  ];

  /** Question `id` answered `minutes` before T0 by `by`, through the path that answerer takes. */
  function answered(id: string, minutes: number, by: "main" | "owner" | "policy" | "precedent" | "orchestrator", overrides: Partial<Decision> = {}): Decision {
    const asked = makeDecision({ id, requestId: "req-A", class: "scope", options: SCOPE, prediction: openingPrediction(SCOPE), ...overrides });
    const at = minutesBefore(minutes);
    const result =
      by === "orchestrator"
        ? storedOrchestratorAnswer(asked, { optionKey: "a", reason: "As the policy says.", at })
        : by === "main"
          ? answerDecision(asked, { by: "main", via: "main", optionKey: "a", class: "scope", reason: "Day first, as the owner writes.", at })
          : by === "precedent"
            ? answerDecision(asked, { by: "precedent", via: "inbox", optionKey: "a", class: "scope", precedentId: "p-1", at })
            : answerDecision(asked, { by, via: "inbox", optionKey: "a", class: "scope", at });
    if (!result.ok) throw new Error(result.message);
    createDecisionStore(home).open(result.decision);
    return result.decision;
  }

  /** An earlier build's Orchestrator interventions log, which the digest must never read. */
  function oldInterventionsLog(count: number): void {
    const entries = Array.from({ length: count }, (_, index) => ({
      id: `iv-${index}`,
      kind: "stop",
      workspaceId: "wks_1",
      requestId: null,
      targetAgentId: "wrk-1",
      trigger: "orchestrator",
      expected: "turn-ends",
      windowMs: 120_000,
      at: minutesBefore(index),
      outcome: "pending",
      checkedAt: null,
    }));
    mkdirSync(join(home, ORCHESTRATOR_DIR_NAME), { recursive: true });
    writeFileSync(join(home, ORCHESTRATOR_DIR_NAME, "interventions.json"), JSON.stringify({ version: 1, entries }));
  }

  beforeEach(() => {
    logs = [];
    clearDecisionStoreCache();
  });

  afterEach(() => {
    clearDecisionStoreCache();
  });

  it("lists only the Main's answers, and no interventions at all, beside an old interventions log and answers by the owner, the policy, a precedent or the Orchestrator", () => {
    oldInterventionsLog(3);
    answered("q:req-A:Q1", 9, "main");
    answered("q:req-A:Q2", 8, "owner");
    answered("q:req-A:Q3", 7, "policy");
    answered("q:req-A:Q4", 6, "precedent");
    answered("q:req-A:Q5", 5, "orchestrator");
    answered("q:req-A:Q6", 4, "main");
    // Still open: never in the digest.
    createDecisionStore(home).open(makeDecision({ id: "q:req-A:Q7", requestId: "req-A", class: "scope", options: SCOPE }));

    const out = handleInboxDigest({}, quietDeps());
    expect(inboxDigestRpc.output.parse(out)).toEqual(out);
    expect(Object.keys(out).sort()).toEqual(["decisions", "truncated"]);
    expect(out).not.toHaveProperty("interventions");
    expect(out).not.toHaveProperty("interventionsTruncated");
    expect(out.truncated).toBe(false);
    expect(out.decisions.map((decision) => decision.id)).toEqual(["q:req-A:Q6", "q:req-A:Q1"]);
    expect(out.decisions.every((decision) => decision.answer?.by === "main")).toBe(true);
    // Each comes back as stored: its answer, reason and class.
    expect(out.decisions[1]!.answer).toMatchObject({ by: "main", via: "main", optionKey: "a", class: "scope", reason: "Day first, as the owner writes.", at: minutesBefore(9) });
    expect(logs).toEqual([]);
  });

  it("lists them after `since`, the latest first, of the workspace asked", () => {
    answered("q:req-A:Q1", 40, "main");
    answered("q:req-A:Q2", 10, "main");
    answered("q:req-A:Q3", 3, "main", { workspaceId: "wks_2" });
    answered("q:req-A:Q4", 2, "main");

    expect(handleInboxDigest({ since: minutesBefore(30) }, quietDeps()).decisions.map((decision) => decision.id)).toEqual(["q:req-A:Q4", "q:req-A:Q3", "q:req-A:Q2"]);
    expect(handleInboxDigest({ since: minutesBefore(30), workspaceId: "wks_1" }, quietDeps()).decisions.map((decision) => decision.id)).toEqual(["q:req-A:Q4", "q:req-A:Q2"]);
    expect(handleInboxDigest({ workspaceId: "wks_1" }, quietDeps()).decisions.map((decision) => decision.id)).toEqual(["q:req-A:Q4", "q:req-A:Q2", "q:req-A:Q1"]);
    expect(handleInboxDigest({ since: minutesBefore(1) }, quietDeps()).decisions).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("stops at INBOX_DIGEST_MAX, reads only, and never reads the retired Orchestrator's folder", () => {
    expect(handleInboxDigest({}, quietDeps())).toEqual({ decisions: [], truncated: false });
    expect(existsSync(join(home, ORCHESTRATOR_DIR_NAME))).toBe(false);

    for (let n = 0; n <= INBOX_DIGEST_MAX; n += 1) answered(`q:req-A:Q${n + 1}`, n + 1, "main");
    const full = handleInboxDigest({}, quietDeps());
    expect(full.decisions).toHaveLength(INBOX_DIGEST_MAX);
    expect(full.decisions[0]!.id).toBe("q:req-A:Q1");
    expect(full.truncated).toBe(true);
    expect(existsSync(join(home, ORCHESTRATOR_DIR_NAME))).toBe(false);

    // An old folder that cannot be read safely (a symlink) costs nothing: it is never read.
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(home, ORCHESTRATOR_DIR_NAME));
    expect(handleInboxDigest({}, quietDeps())).toMatchObject({ truncated: true });
    expect(logs).toEqual([]);

    expect(handleInboxDigest({}, { env: { PASEO_BM_HOME: "relative/path" }, homedir: () => root })).toEqual({ decisions: [], truncated: false });
  });

  it("isDecidedByMain: an answered decision the Main answered, and nothing else", () => {
    expect(isDecidedByMain({ status: "answered", answer: answered("q:req-A:Q1", 1, "main").answer })).toBe(true);
    for (const [n, by] of (["owner", "policy", "precedent", "orchestrator"] as const).entries()) {
      expect(isDecidedByMain(answered(`q:req-A:Q${n + 2}`, 1, by))).toBe(false);
    }
    expect(isDecidedByMain({ status: "open", answer: null })).toBe(false);
    expect(isDecidedByMain({ status: "superseded", answer: answered("q:req-A:Q9", 1, "main").answer })).toBe(false);
  });
});
