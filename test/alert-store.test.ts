import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALERTS_FILE,
  ALERT_CLEARED_LIMIT,
  INBOX_DIR_NAME,
  createAlertStore,
  raiseInboxAlert,
} from "../plugin/server/alert-store";
import { CLEANUP_DELETES } from "../plugin/server/setup-machine";
import { ALERT_KINDS, MAX_ALERT_DETAIL_CHARS, alertKeyOf } from "../plugin/shared/alerts";
import { DashboardError } from "../plugin/shared/contracts";

/**
 * The Inbox alerts store (autonomy design §A.8): `<data>/inbox/alerts.json`,
 * raised once per key, cleared when the condition ends, raised afresh after;
 * the decision store's file rules. A temporary data folder only.
 */

const WS = "wks_1";
const T0 = Date.parse("2026-09-29T08:00:00.000Z");

let root: string;
let home: string;
let clock: number;

const store = () => createAlertStore(home, { now: () => new Date(clock) });
const file = () => join(home, INBOX_DIR_NAME, ALERTS_FILE);
const modeOf = (path: string) => statSync(path).mode & 0o777;
const iso = (ms: number) => new Date(ms).toISOString();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-alert-store-"));
  home = join(root, "data");
  clock = T0;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the alerts file", () => {
  it("names the ten kinds a flow still raises (ADR-053: the removed watches' and the action boundary's are gone)", () => {
    expect(ALERT_KINDS).toEqual([
      "request-stalled",
      "peer-unanswered",
      "permission-waiting",
      "pairing-mismatch",
      "outdated-agent",
      "fallback-failed",
      "delivery-dropped",
      "off-tool-reviewer",
      "turn-replaced",
      // ADR-053 decision 6: a chain of size continuations that made no progress stopped, keyed by the request.
      "rollover-stopped",
    ]);
    // Delivery line design §19.5: Paseo replaced a Worker's running turn with the owner's words, keyed by the Worker.
    expect(alertKeyOf("turn-replaced", WS, "agent-w")).toBe(`turn-replaced:${WS}:agent-w`);
    expect(alertKeyOf("permission-waiting", WS, "agent-w")).toBe(`permission-waiting:${WS}:agent-w`);
    // Design §7.17.5: another project leaves an ask unanswered, keyed by the asking request; its links in the detail.
    expect(alertKeyOf("peer-unanswered", WS, "req-20261009T100000Z")).toBe(`peer-unanswered:${WS}:req-20261009T100000Z`);
    // Design §16.8: an off-tool Reviewer, keyed by the Reviewer; its Worker and request are in the detail.
    expect(alertKeyOf("off-tool-reviewer", WS, "agent-r")).toBe(`off-tool-reviewer:${WS}:agent-r`);
    expect(ALERT_KINDS.indexOf("off-tool-reviewer")).toBe(ALERT_KINDS.indexOf("delivery-dropped") + 1);
    expect(alertKeyOf("pairing-mismatch", null, "agent-w")).toBe("pairing-mismatch:-:agent-w");
  });

  it("keeps one alert per key (one delivery-dropped per project and subject): raised once, its detail updated while open, raised afresh once cleared (§F.1, §F.3)", () => {
    const s = store();
    const first = s.raise({ workspaceId: WS, kind: "delivery-dropped", subject: "src/math.js", detail: "src/math.js: Worker w-1 and Worker w-2 wrote it in overlapping turns." });
    expect(first).toMatchObject({ raised: true, alert: { key: `delivery-dropped:${WS}:src/math.js`, since: iso(T0), clearedAt: null } });
    clock = T0 + 60_000;
    const again = s.raise({ workspaceId: WS, kind: "delivery-dropped", subject: "src/math.js", detail: "src/math.js: Worker w-1, Worker w-2 and Reviewer r-1 wrote it in overlapping turns." });
    expect(again).toMatchObject({ raised: false, alert: { since: iso(T0), detail: "src/math.js: Worker w-1, Worker w-2 and Reviewer r-1 wrote it in overlapping turns." } });
    expect(s.raise({ workspaceId: WS, kind: "delivery-dropped", subject: "src/util.js" }).raised).toBe(true);
    expect(s.clear(`delivery-dropped:${WS}:src/math.js`)).toBe(true);
    clock = T0 + 120_000;
    expect(s.raise({ workspaceId: WS, kind: "delivery-dropped", subject: "src/math.js" })).toMatchObject({ raised: true, alert: { since: iso(T0 + 120_000) } });
  });

  it("skips an alert of a removed kind when it reads the file, and drops it at the next write: autonomy-demoted (ADR-025), and the removed watches' and the action boundary's (ADR-053)", () => {
    mkdirSync(join(home, INBOX_DIR_NAME), { recursive: true });
    const old = { workspaceId: WS, kind: "autonomy-demoted", subject: "scope", since: iso(T0), clearedAt: null, detail: "Scope decisions are back in Shadow." };
    const retired = ["stuck", "danger", "writers-observed", "coordination-off", "boundary-off"];
    const kept = { workspaceId: WS, kind: "turn-replaced", subject: "agent-w", since: iso(T0), clearedAt: null };
    const entries: Record<string, unknown> = { [`autonomy-demoted:${WS}:scope`]: old, [`turn-replaced:${WS}:agent-w`]: kept };
    for (const kind of retired) entries[`${kind}:${WS}:agent-w`] = { workspaceId: WS, kind, subject: "agent-w", since: iso(T0), clearedAt: null };
    writeFileSync(file(), JSON.stringify({ version: 1, entries }));
    const s = store();
    expect(s.list({ open: true }).map((alert) => alert.key)).toEqual([`turn-replaced:${WS}:agent-w`]);
    expect(s.raise({ workspaceId: WS, kind: "off-tool-reviewer", subject: "agent-w" }).raised).toBe(true);
    const written = readFileSync(file(), "utf8");
    for (const kind of ["autonomy-demoted", ...retired]) expect(written, kind).not.toContain(`"${kind}`);
  });

  it("creates nothing on a read, then a 0700 folder and a 0600 file on the first write, and cleanup deletes it", () => {
    const s = store();
    expect(s.list()).toEqual([]);
    expect(s.isOpen(alertKeyOf("turn-replaced", WS, "w"))).toBe(false);
    expect(s.clear(alertKeyOf("turn-replaced", WS, "w"))).toBe(false);
    expect(existsSync(home)).toBe(false);
    s.raise({ workspaceId: WS, kind: "turn-replaced", subject: "w" });
    expect(modeOf(join(home, INBOX_DIR_NAME))).toBe(0o700);
    expect(modeOf(file())).toBe(0o600);
    expect(readdirSync(join(home, INBOX_DIR_NAME))).toEqual([ALERTS_FILE]);
    expect(CLEANUP_DELETES).toContain(INBOX_DIR_NAME);
  });

  it("raises an alert once per key, clears it when the condition ends, and raises it afresh after", () => {
    const s = store();
    const key = alertKeyOf("request-stalled", WS, "req-1");
    expect(s.raise({ workspaceId: WS, kind: "request-stalled", subject: "req-1", detail: "idle-unfinished" })).toEqual({
      raised: true,
      alert: { key, workspaceId: WS, kind: "request-stalled", subject: "req-1", since: iso(T0), clearedAt: null, detail: "idle-unfinished" },
    });
    clock = T0 + 60_000;
    // Raised again while open: nothing new, only the detail may move on.
    expect(s.raise({ workspaceId: WS, kind: "request-stalled", subject: "req-1", detail: "idle-unfinished" }).raised).toBe(false);
    expect(s.raise({ workspaceId: WS, kind: "request-stalled", subject: "req-1", detail: "idle-unfinished, review-over-budget" })).toMatchObject({
      raised: false,
      alert: { since: iso(T0), detail: "idle-unfinished, review-over-budget" },
    });
    clock = T0 + 120_000;
    expect(s.clear(key)).toBe(true);
    expect(s.clear(key)).toBe(false);
    expect(s.get(key)).toMatchObject({ clearedAt: iso(T0 + 120_000) });
    clock = T0 + 180_000;
    expect(s.raise({ workspaceId: WS, kind: "request-stalled", subject: "req-1" })).toMatchObject({ raised: true, alert: { since: iso(T0 + 180_000), clearedAt: null } });
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({
      version: 1,
      entries: { [key]: { workspaceId: WS, kind: "request-stalled", subject: "req-1", since: iso(T0 + 180_000), clearedAt: null } },
    });
  });

  it("lists by state, project, kind and subject, oldest first, and clears what matches", () => {
    const s = store();
    s.raise({ workspaceId: WS, kind: "off-tool-reviewer", subject: "w1" });
    clock = T0 + 1_000;
    s.raise({ workspaceId: "wks_2", kind: "turn-replaced", subject: "w2" });
    s.raise({ workspaceId: WS, kind: "permission-waiting", subject: "w1" });
    expect(s.list({ workspaceId: WS }).map((alert) => alert.kind)).toEqual(["off-tool-reviewer", "permission-waiting"]);
    expect(s.list({ kinds: ["turn-replaced"] }).map((alert) => alert.subject)).toEqual(["w2"]);
    expect(s.clearWhere((alert) => alert.subject === "w1").sort()).toEqual([alertKeyOf("off-tool-reviewer", WS, "w1"), alertKeyOf("permission-waiting", WS, "w1")].sort());
    expect(s.list({ open: true }).map((alert) => alert.subject)).toEqual(["w2"]);
    expect(s.list({ open: false })).toHaveLength(2);
  });

  it("keeps the detail on one line, cut to its limit", () => {
    const s = store();
    const alert = s.raise({ workspaceId: WS, kind: "off-tool-reviewer", subject: "w", detail: `git push\n  origin ${"x".repeat(1_000)}` }).alert;
    expect(alert.detail!.startsWith("git push origin x")).toBe(true);
    expect([...alert.detail!]).toHaveLength(MAX_ALERT_DETAIL_CHARS);
    expect(s.raise({ workspaceId: WS, kind: "turn-replaced", subject: "w", detail: "   " }).alert).not.toHaveProperty("detail");
  });

  it("never evicts an open alert; keeps the newest cleared ones", () => {
    const entries: Record<string, unknown> = {};
    const open = alertKeyOf("turn-replaced", WS, "open");
    entries[open] = { workspaceId: WS, kind: "turn-replaced", subject: "open", since: iso(T0 - 1), clearedAt: null };
    for (let i = 0; i < ALERT_CLEARED_LIMIT; i += 1) {
      entries[alertKeyOf("turn-replaced", WS, `w${i}`)] = { workspaceId: WS, kind: "turn-replaced", subject: `w${i}`, since: iso(T0), clearedAt: iso(T0 + i) };
    }
    mkdirSync(join(home, INBOX_DIR_NAME), { recursive: true });
    writeFileSync(file(), JSON.stringify({ version: 1, entries }));
    const s = store();
    s.raise({ workspaceId: WS, kind: "off-tool-reviewer", subject: "new" });
    s.clear(alertKeyOf("off-tool-reviewer", WS, "new"));
    const kept = Object.keys((JSON.parse(readFileSync(file(), "utf8")) as { entries: Record<string, unknown> }).entries);
    expect(kept).toContain(open);
    expect(kept).not.toContain(alertKeyOf("turn-replaced", WS, "w0"));
    expect(kept.filter((key) => key !== open)).toHaveLength(ALERT_CLEARED_LIMIT);
  });

  it("skips an entry that does not validate or sits under another key, and reads a corrupt file as empty", () => {
    mkdirSync(join(home, INBOX_DIR_NAME), { recursive: true });
    const good = { workspaceId: WS, kind: "turn-replaced", subject: "w", since: iso(T0), clearedAt: null };
    writeFileSync(
      file(),
      JSON.stringify({ version: 1, entries: { [alertKeyOf("turn-replaced", WS, "w")]: good, "off-tool-reviewer:wks_1:w": good, "turn-replaced:wks_1:x": { ...good, kind: "boom" }, __proto__: good } }),
    );
    expect(store().list().map((alert) => alert.key)).toEqual([alertKeyOf("turn-replaced", WS, "w")]);
    writeFileSync(file(), "{not json");
    expect(store().list()).toEqual([]);
  });

  it("reads a file from a newer paseo-bm as empty and never writes it", () => {
    mkdirSync(join(home, INBOX_DIR_NAME), { recursive: true });
    const newer = JSON.stringify({ version: 2, entries: {} });
    writeFileSync(file(), newer);
    expect(store().list()).toEqual([]);
    expect(() => store().raise({ workspaceId: WS, kind: "turn-replaced", subject: "w" })).toThrow(/newer paseo-bm/);
    expect(readFileSync(file(), "utf8")).toBe(newer);
  });

  it("refuses a newer file with a coded error, whatever else it holds (code review 2026-09-30 §3.1)", () => {
    mkdirSync(join(home, INBOX_DIR_NAME), { recursive: true });
    // Entries this build cannot even frame: the version alone decides.
    const newer = JSON.stringify({ version: 2, entries: [{ anything: true }] });
    writeFileSync(file(), newer);
    let thrown: unknown = null;
    try {
      store().raise({ workspaceId: WS, kind: "turn-replaced", subject: "w" });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DashboardError);
    expect((thrown as DashboardError).code).toBe("E_TRACE_STORE_UNWRITABLE");
    expect(store().clear(alertKeyOf("turn-replaced", WS, "w"))).toBe(false);
    expect(readFileSync(file(), "utf8")).toBe(newer);
  });

  it("refuses a symlinked inbox folder", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(home);
    symlinkSync(elsewhere, join(home, INBOX_DIR_NAME));
    expect(() => store().list()).toThrow();
    expect(() => store().raise({ workspaceId: WS, kind: "turn-replaced", subject: "w" })).toThrow();
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("raiseInboxAlert raises in the data folder, and throws without a usable one", () => {
    const deps = { env: { PASEO_BM_HOME: home }, homedir: () => root, now: () => new Date(clock) };
    expect(raiseInboxAlert({ workspaceId: null, kind: "pairing-mismatch", subject: "agent-w" }, deps).raised).toBe(true);
    expect(store().list().map((alert) => alert.key)).toEqual(["pairing-mismatch:-:agent-w"]);
    expect(() =>
      raiseInboxAlert(
        { workspaceId: null, kind: "pairing-mismatch", subject: "agent-w" },
        {
          env: {},
          homedir: () => {
            throw new Error("no home folder");
          },
        },
      ),
    ).toThrow();
  });
});
