import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as compaction from "../plugin/server/compaction";
import * as handoff from "../plugin/server/handoff";
import { HANDOFFS_DIR_NAME, handoffEntrySchema, type HandoffEntry } from "../plugin/server/handoff-store";
import { CLEANUP_DELETES } from "../plugin/server/setup-machine";
import type { Evidence, TraceRecord, Usage } from "../plugin/shared/contracts";
import { requestFinishOf } from "../plugin/shared/evidence";
import { HANDOFF_BRIEF_MARKER, requestTokensReadOf } from "../plugin/shared/handoff";
import { MANAGER, WORKER, WORKSPACE_ID, msg, report, turn } from "./fixtures/orchestrator-traces";

/**
 * What is left of the Worker handoff (ADR-053 decision 6 removed it): the
 * format of the handoff files an older build wrote — the evaluation export
 * reads them and the cleanup deletes them — and the history they left, which
 * detected evidence still reads (a successor proves its checks again).
 * Nothing in the plugin starts a handoff, asks a Worker for its note, creates
 * its successor or compacts a Worker any more.
 */

const REQUEST = "req-20260930T100000Z";
const T0 = Date.parse("2026-09-30T11:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** An entry as an older build wrote it. */
function entryOf(over: Partial<HandoffEntry> = {}): HandoffEntry {
  return {
    id: "h1",
    workspaceId: WORKSPACE_ID,
    requestId: REQUEST,
    workerId: WORKER,
    managerId: MANAGER,
    missionId: null,
    interventionId: "i1",
    reason: "Heavy.",
    state: "waiting",
    requestedAt: iso(T0),
    noteAskedAt: null,
    note: null,
    briefAt: null,
    brief: null,
    commandId: null,
    commandSentAt: null,
    creatingAt: null,
    successorId: null,
    successorAt: null,
    endedAt: null,
    ending: null,
    ...over,
  };
}

describe("an older build's handoff files", () => {
  it("keep their entry format, an older file without missionId or creatingAt reading them as null; cleanup deletes the folder", () => {
    expect(handoffEntrySchema.parse(entryOf())).toEqual(entryOf());
    const older: Partial<HandoffEntry> = { ...entryOf({ id: "h2", state: "briefed" }) };
    delete older.missionId;
    delete older.creatingAt;
    expect(handoffEntrySchema.parse(older)).toMatchObject({ state: "briefed", missionId: null, creatingAt: null });
    expect(handoffEntrySchema.safeParse({ ...entryOf(), state: "sideways" }).success).toBe(false);
    expect(handoffEntrySchema.safeParse({ ...entryOf(), id: "../evil" }).success).toBe(false);
    expect(CLEANUP_DELETES).toContain(HANDOFFS_DIR_NAME);
  });
});

describe("nothing starts a handoff or compacts a Worker any more (ADR-053 decision 6)", () => {
  it("the handoff module keeps only the three helpers kept modules borrow: no runner, note request, command or successor", () => {
    expect(Object.keys(handoff).sort()).toEqual(["DOC_PATH", "HANDOFF_BRIEF_MAX_CHARS", "mainHandoffLineOf"]);
  });

  it("the compaction module has no Worker brief, safe point or crossing of its own", () => {
    for (const name of ["contextCrossingOf", "reportedIn", "workerLinkLines", "WORKER_LINKS_BLOCK_MAX_CHARS"]) expect(Object.keys(compaction), name).not.toContain(name);
  });

  it("no plugin module starts a handoff, asks for its note, labels a successor, or reads Worker compaction's settings", () => {
    const sources: string[] = [];
    const walk = (folder: string): void => {
      for (const name of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, name.name);
        if (name.isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name.name)) sources.push(path);
      }
    };
    walk(join(import.meta.dirname, "..", "plugin"));
    expect(sources.length).toBeGreaterThan(100);
    // The names of the removed runner, its notices and successor creation, and Worker compaction's settings readers.
    const forbidden = /\b(createHandoffRunner|noteRequestOf|replacedNoticeOf|handoffCommandOf|handoffInfoCommandOf|handoffBriefOf|claimCreation|HANDOFF_FROM_LABEL|compactionOnFor|compactCrossingOf|handoffCrossingOf|contextCrossingOf)\b|\.compact\.(workerTokensPerTurn|managerTokensPerTurn|contextShare|maxPerAgent)|\.handoff\.(requestTokens|maxPerRequest)/;
    const offenders = sources.filter((path) => forbidden.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("the request's readings (design §G.7, change-008 C2)", () => {
  const usage = (read: number, model = "claude-opus-5"): Usage => ({ inputTokens: 1_000, cachedInputTokens: read - 1_000, outputTokens: 10, costUsd: null, costBasis: "unavailable", model, pricesUpdatedAt: null });
  const at = (minute: number) => iso(T0 + minute * MIN);
  const record = (agentId: string, minute: number, read: number | null, requestId: string | null = REQUEST): TraceRecord =>
    turn({ agentId, role: agentId.startsWith("m") ? "manager" : "worker", requestId, at: at(minute), endedAt: at(minute), usage: read === null ? null : usage(read) });

  it("tokens read: every turn of the request, whatever the role, since it started or since a given time", () => {
    const records = [record("w1", 5, 2_000_000), record("m1", 6, 500_000), record("w1", 8, 3_000_000), record("w2", 12, 1_000_000), record("w1", 9, 9_000_000, "req-other"), record("w1", 10, null)];
    expect(requestTokensReadOf(records, REQUEST, null)).toBe(6_500_000);
    expect(requestTokensReadOf(records, REQUEST, T0 + 7 * MIN)).toBe(4_000_000);
    expect(requestTokensReadOf(records, REQUEST, T0 + 60 * MIN)).toBeNull();
    expect(requestTokensReadOf([record("w1", 10, null)], REQUEST, null)).toBeNull();
  });
});

// Moved from the removed handoff runner's tests: the history an older build's handoff left is still read.
describe("a successor in the history proves its checks again (design §G.6 step 5, detected evidence §C.2)", () => {
  const usageOf = (read: number): Usage => ({ inputTokens: 1_000, cachedInputTokens: read - 1_000, outputTokens: 2_000, costUsd: null, costBasis: "unavailable", model: "claude-opus-5", pricesUpdatedAt: null });
  const ran = (command: string, when: string, agentId = WORKER): Evidence => ({ kind: "shell", detail: command, agentId, at: when, status: "completed", exitCode: 0 });
  const workerTurn = (minute: number, over: Partial<TraceRecord> = {}, agentId = WORKER): TraceRecord =>
    turn({
      workspaceId: WORKSPACE_ID,
      agentId,
      role: "worker",
      requestId: REQUEST,
      parentAgentId: MANAGER,
      turnId: `${agentId}-${minute}`,
      at: iso(T0 + minute * MIN),
      startedAt: iso(T0 + (minute - 1) * MIN),
      endedAt: iso(T0 + minute * MIN),
      usage: usageOf(1_000_000),
      runtime: { model: "claude-opus-5", thinkingOptionId: null, modeId: null, provider: "bm-worker" },
      ...over,
    });
  const edit = (path: string, when: string, agentId: string): Evidence => ({ kind: "file", detail: path, agentId, at: when });
  const finished = (buildAndTests: string) => report({ agentId: MANAGER, at: iso(T0 + 50 * MIN), requestId: REQUEST, phase: "finished", filesChanged: ["src/invoice/date.ts"], buildAndTests });
  const predecessor = workerTurn(10, { evidence: [edit("src/invoice/date.ts", iso(T0 + 8 * MIN), WORKER), ran("npm test", iso(T0 + 9 * MIN))] });
  const successorFirst = (evidence: Evidence[]) =>
    workerTurn(40, { startedAt: iso(T0 + 30 * MIN), sent: [msg("agent-successor", iso(T0 + 30 * MIN), `${HANDOFF_BRIEF_MARKER} h1\nrequestId: ${REQUEST}\nreplaces: ${WORKER}`, "agent")], evidence }, "agent-successor");

  it("a successor's finished report without a check it ran itself is finished-unverified, even when the Worker it replaced ran it after the last edit", () => {
    const finish = requestFinishOf({ reports: [finished("`npm test` pass")], records: [predecessor, successorFirst([])], workspaceDirectory: null });
    expect(finish).toMatchObject({ checks: "self-reported", unverified: true });
    expect(finish!.named).toEqual([{ check: "npm test", label: "self-reported" }]);
  });

  it("its own run after the handoff is detected; the same records without the handoff read the predecessor's run", () => {
    const own = requestFinishOf({ reports: [finished("`npm test` pass")], records: [predecessor, successorFirst([ran("npm test", iso(T0 + 35 * MIN), "agent-successor")])], workspaceDirectory: null });
    expect(own).toMatchObject({ checks: "detected", unverified: false });
    expect(requestFinishOf({ reports: [finished("`npm test` pass")], records: [predecessor], workspaceDirectory: null })).toMatchObject({ checks: "detected", unverified: false });
  });

  it("a successor known by its label is held to its own checks even when its first message lacks the brief's marker (Phase 3 live check F2)", () => {
    const unmarked = (evidence: Evidence[], minute = 40) =>
      workerTurn(minute, { startedAt: iso(T0 + (minute - 10) * MIN), sent: [msg("agent-successor", iso(T0 + (minute - 10) * MIN), `requestId: ${REQUEST}\nrequest: fix the date`, "agent")], evidence }, "agent-successor");
    const successors = new Set(["agent-successor"]);
    // Without the label the marker-less first turn is not a handoff: the predecessor's run counts.
    expect(requestFinishOf({ reports: [finished("`npm test` pass")], records: [predecessor, unmarked([])], workspaceDirectory: null })).toMatchObject({ checks: "detected" });
    const known = requestFinishOf({ reports: [finished("`npm test` pass")], records: [predecessor, unmarked([])], workspaceDirectory: null, handoffSuccessors: successors });
    expect(known).toMatchObject({ checks: "self-reported", unverified: true });
    // Its own run counts, in its first turn or a later one; only its first turn is the handoff.
    const own = requestFinishOf({ reports: [finished("`npm test` pass")], records: [predecessor, unmarked([]), unmarked([ran("npm test", iso(T0 + 44 * MIN), "agent-successor")], 45)], workspaceDirectory: null, handoffSuccessors: successors });
    expect(own).toMatchObject({ checks: "detected", unverified: false });
  });
});
