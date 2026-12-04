import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INBOX_DIR_NAME } from "../plugin/server/alert-store";
import { STALLS_FILE, STALL_CLOSED_TTL_MS, STALL_RECORD_LIMIT, capStallRecords, createStallStore, stallKeyOf, whyOf, type StallRecord } from "../plugin/server/stall-store";
import { CLEANUP_DELETES } from "../plugin/server/setup-machine";

/**
 * The stall pass's steps (ADR-053 decision 2): `<data>/inbox/stalls.json`,
 * one record per request, its stall and its last prompt; the alert store's
 * file rules. A temporary data folder only.
 */

const WS = "wks_1";
const T0 = Date.parse("2026-12-03T08:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

let root: string;
let home: string;
let clock: number;

const store = () => createStallStore(home, { now: () => new Date(clock) });
const file = () => join(home, INBOX_DIR_NAME, STALLS_FILE);
const stall = (since: number) => ({ since: iso(since), workerId: "agent-w", prompt: { at: iso(since), outcome: "sent" as const, to: "agent-w" }, main: null, alertedAt: null });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bm-stall-store-"));
  home = join(root, "data");
  clock = T0;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the stalls file", () => {
  it("creates nothing on a read, then a 0700 folder and a 0600 file beside the alerts on the first write; cleanup deletes it", () => {
    const s = store();
    expect(s.list()).toEqual([]);
    expect(s.get(WS, "req-1")).toBeNull();
    expect(existsSync(home)).toBe(false);
    s.put({ workspaceId: WS, requestKey: "req-1", stall: stall(T0), lastPrompt: { workerId: "agent-w", at: iso(T0) } });
    expect(statSync(join(home, INBOX_DIR_NAME)).mode & 0o777).toBe(0o700);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(CLEANUP_DELETES).toContain(INBOX_DIR_NAME);
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({
      version: 1,
      entries: { [stallKeyOf(WS, "req-1")]: { workspaceId: WS, requestKey: "req-1", stall: stall(T0), lastPrompt: { workerId: "agent-w", at: iso(T0) }, updatedAt: iso(T0) } },
    });
  });

  it("ends a stall but keeps the last prompt, so a Worker is not prompted twice across stalls", () => {
    const s = store();
    s.put({ workspaceId: WS, requestKey: "req-1", stall: stall(T0), lastPrompt: { workerId: "agent-w", at: iso(T0) } });
    s.put({ workspaceId: WS, requestKey: "req-2", stall: stall(T0), lastPrompt: null });
    clock = T0 + 60_000;
    expect(s.endWhere((record) => record.requestKey === "req-1")).toEqual([stallKeyOf(WS, "req-1")]);
    expect(s.get(WS, "req-1")).toEqual({ workspaceId: WS, requestKey: "req-1", stall: null, lastPrompt: { workerId: "agent-w", at: iso(T0) }, updatedAt: iso(T0 + 60_000) });
    // Nothing more to end: nothing is written.
    expect(s.endWhere((record) => record.requestKey === "req-1")).toEqual([]);
    expect(s.get(WS, "req-2")?.stall).not.toBeNull();
  });

  it("skips a record that does not validate or sits under another key, and reads a newer file as empty and never writes it", () => {
    mkdirSync(join(home, INBOX_DIR_NAME), { recursive: true });
    const good = { workspaceId: WS, requestKey: "req-1", stall: null, lastPrompt: null, updatedAt: iso(T0) };
    writeFileSync(file(), JSON.stringify({ version: 1, entries: { [stallKeyOf(WS, "req-1")]: good, "wks_1::req-x": { ...good, requestKey: "req-9" }, broken: { stall: 3 } } }));
    expect(store().list()).toEqual([good]);
    writeFileSync(file(), JSON.stringify({ version: 2, entries: {} }));
    expect(store().list()).toEqual([]);
    expect(() => store().put({ workspaceId: WS, requestKey: "req-1", stall: null, lastPrompt: null })).toThrow();
  });

  it("never evicts a record with a stall; of the others keeps the newest", () => {
    const entries: Record<string, StallRecord> = {};
    for (let i = 0; i <= STALL_RECORD_LIMIT; i += 1) {
      entries[stallKeyOf(WS, `req-${i}`)] = { workspaceId: WS, requestKey: `req-${i}`, stall: null, lastPrompt: null, updatedAt: iso(T0 + i * 1000) };
    }
    entries[stallKeyOf(WS, "req-open")] = { workspaceId: WS, requestKey: "req-open", stall: stall(T0 - 1000), lastPrompt: null, updatedAt: iso(T0 - 1000) };
    const kept = capStallRecords(entries, new Date(T0 + STALL_RECORD_LIMIT * 1000));
    expect(Object.keys(kept)).toHaveLength(STALL_RECORD_LIMIT + 1);
    expect(kept[stallKeyOf(WS, "req-0")]).toBeUndefined();
    expect(kept[stallKeyOf(WS, "req-open")]).toBeDefined();
  });

  it("drops a closed record a day after it was last written, keeps one with a stall however old, and writes only when one goes", () => {
    const s = store();
    s.put({ workspaceId: WS, requestKey: "req-closed", stall: null, lastPrompt: { workerId: "agent-w", at: iso(T0) } });
    s.put({ workspaceId: WS, requestKey: "req-open", stall: stall(T0), lastPrompt: null });
    clock = T0 + STALL_CLOSED_TTL_MS - 1000;
    expect(s.evictClosed()).toEqual([]);
    const before = statSync(file()).mtimeMs;
    clock = T0 + STALL_CLOSED_TTL_MS;
    expect(s.evictClosed()).toEqual([stallKeyOf(WS, "req-closed")]);
    expect(s.list().map((record) => record.requestKey)).toEqual(["req-open"]);
    expect(statSync(file()).mtimeMs).toBeGreaterThanOrEqual(before);
    expect(s.evictClosed()).toEqual([]);
  });

  it("keeps a step's why on one line, cut to fit", () => {
    expect(whyOf("its Worker\n  is gone")).toBe("its Worker is gone");
    expect([...whyOf("x".repeat(400))]).toHaveLength(300);
  });
});
