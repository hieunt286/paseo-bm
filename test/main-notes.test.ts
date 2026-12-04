import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCompactionStore } from "../plugin/server/compaction-store";
import { clearJsonFileCache } from "../plugin/server/data-files";
import { steerNotesAtTurnStart } from "../plugin/server/main-notes";
import { enqueueNotice } from "../plugin/server/main-channel";
import { createNoticeQueue, steerRefusalOf, type NoticePaseo } from "../plugin/server/notice-queue";
import { MAX_NO_TURN_NOTES, createOutbox, noTurnLeadOf, steerNotesInto, storeAndDeliver } from "../plugin/server/outbox";
import { dataFolder, removeDataFolders } from "./helpers/data-folder";

/**
 * ADR-053 decision 7: the Main wakes only for what it acts on. A `received`
 * or `beads-done` report is a note: it starts no Main turn, and it reaches the
 * Main with its next wake, whatever wakes it, or is steered into a turn it
 * runs already. Notes are stored, so they survive a restart; a `received` is
 * always shown (ADR-045 decision 7), and a later report of the same request
 * supersedes only a `beads-done`. A temporary data folder and a fake Paseo
 * handle only: never the real HOME or a daemon.
 */

const WS = "wks_invoice";
const MANAGER = "agent-manager";
const WORKER = "agent-worker";
const REQ = "req-20261003T100000Z";
const OTHER_REQ = "req-20261003T110000Z";
const T0 = new Date("2026-10-03T10:00:00.000Z");
const BASES: Record<string, string> = { "bm-manager": "claude", "bm-worker": "claude" };

type World = { status: string; provider: string; activeTurn?: { turnId: string } | null };

/** A Manager and a Worker; a send to an idle agent starts its turn, a steer joins the running one. */
function world(initial: Record<string, World> = { [MANAGER]: { status: "idle", provider: "bm-manager/claude-opus-5" } }) {
  const agents = new Map(Object.entries(initial).map(([id, agent]) => [id, { ...agent }]));
  const sends: Array<{ id: string; text: string; steer: boolean }> = [];
  let turns = 0;
  let ids = 0;
  const paseo: NoticePaseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const agent = agents.get(id);
          return agent === undefined ? null : { agent: { id, ...agent } };
        },
        send: async (text: string, options?: unknown) => {
          const steer = (options as { activeTurnBehavior?: string } | undefined)?.activeTurnBehavior === "steer";
          sends.push({ id, text, steer });
          if (!steer) agents.set(id, { ...agents.get(id)!, status: "running", activeTurn: { turnId: `turn-${++turns}` } });
        },
      }),
    },
  };
  const queue = createNoticeQueue({
    log: () => {},
    now: () => T0,
    newMessageId: () => `msg-${++ids}`,
    baseOf: async (_paseo, provider) => (provider === null || provider === undefined ? null : (BASES[provider.split("/")[0]!] ?? null)),
  });
  const set = (id: string, change: Partial<World>) => agents.set(id, { ...agents.get(id)!, ...change });
  return { paseo, queue, sends, set };
}

const running = (provider = "bm-manager/claude-opus-5"): World => ({ status: "running", provider, activeTurn: { turnId: "turn-owner" } });

let home: string;
let n = 0;

beforeEach(() => {
  home = dataFolder("bm-notes-");
  n = 0;
  clearJsonFileCache();
});

afterEach(() => {
  clearJsonFileCache();
  removeDataFolders();
});

/** A report the Worker sent, stored as a note for the Main (what `bm_report` does for `received` and `beads-done`). */
function note(phase: "received" | "beads-done", requestId = REQ): string {
  const outbox = createOutbox(home, { newId: () => `out-${(n += 1).toString(16).padStart(12, "0")}`, now: () => T0 });
  const record = outbox.add(WS, { kind: "report", requestId, from: WORKER, to: MANAGER, text: `BM-REPORT\nrequestId: ${requestId}\nphase: ${phase}\ntier: Medium`, noTurn: true });
  return record.id;
}

const recordOf = (id: string) => createOutbox(home).list(WS).find((record) => record.id === id);
const stall = (target: ReturnType<typeof world>, text = "BM-STALL\nrequest stalled") =>
  enqueueNotice({ home, targetId: MANAGER, kind: "BM-STALL", text, paseo: target.paseo, queue: target.queue, now: () => T0 });

describe("a received or beads-done report is a note, not a Main turn (ADR-053 decision 7)", () => {
  it("is stored delivered, reason no-turn, and nothing is sent to an idle Main", async () => {
    const target = world();
    const id = note("received");
    expect(recordOf(id)).toMatchObject({ state: "delivered", reason: "no-turn" });
    expect(recordOf(id)?.shownAt).toBeUndefined();
    expect(await steerNotesInto(home, MANAGER, target.paseo, { queue: target.queue, now: () => T0 })).toBe(false);
    expect(target.sends).toEqual([]);
    expect(recordOf(id)?.shownAt).toBeUndefined();
  });

  it("arrives with the Main's next wake, whatever wakes it, and is shown once", async () => {
    const target = world();
    const id = note("beads-done");
    expect(await stall(target)).toBe("sent");
    expect(target.sends.map((send) => send.text.split("\n").slice(0, 2))).toEqual([["BM-STALL", `noted: report ${id} from ${WORKER}: requestId: ${REQ} phase: beads-done tier: Medium`]]);
    expect(recordOf(id)?.shownAt).toBe(T0.toISOString());
    // Shown: the wake after carries it no more.
    target.set(MANAGER, { status: "idle", activeTurn: null });
    expect(await stall(target, "BM-STALL\nstill stalled")).toBe("sent");
    expect(target.sends[1]!.text).toBe("BM-STALL\nstill stalled");
  });

  it("a received note is never superseded; only a beads-done note is, by a later report of its request; another request's stays", () => {
    const received = note("received");
    const firstDone = note("beads-done");
    const secondDone = note("beads-done");
    const other = note("received", OTHER_REQ);
    const idsOf = (text: string) => text.split("\n").map((line) => /^noted: report (out-[0-9a-f]+) /.exec(line)?.[1]);
    // The later beads-done stands for the earlier one; the received stays.
    expect(idsOf(noTurnLeadOf(home, MANAGER)!.text)).toEqual([received, secondDone, other]);
    // The request's own finished or blocked report supersedes its beads-done, never its received.
    const finishing = noTurnLeadOf(home, MANAGER, { supersededBy: { workspaceId: WS, requestId: REQ } })!;
    expect(idsOf(finishing.text)).toEqual([received, other]);
    expect(finishing.records.map((record) => record.id).sort()).toEqual([received, firstDone, secondDone, other].sort());
    // A report stored before the beads-done (a resend after a reload) supersedes nothing of it.
    const before = new Date(T0.getTime() - 1).toISOString();
    expect(idsOf(noTurnLeadOf(home, MANAGER, { supersededBy: { workspaceId: WS, requestId: REQ, at: before } })!.text)).toEqual([received, secondDone, other]);
  });

  it("survives a restart: the note is stored, not held in memory, and the first wake after carries it", async () => {
    const id = note("received");
    // A restart: the file caches go, the queue and the handle are new.
    clearJsonFileCache();
    const target = world();
    expect(await stall(target)).toBe("sent");
    expect(target.sends[0]!.text.split("\n")[1]).toContain(`noted: report ${id} from ${WORKER}`);
    expect(recordOf(id)?.shownAt).toBe(T0.toISOString());
  });

  it("a wake that is dropped leaves the note for the next one: never stranded", async () => {
    const target = world();
    const id = note("received");
    // A queue that drops the wake: its notes are released, not marked shown.
    const dropping = { enqueue: async () => "dropped" as const };
    expect(await enqueueNotice({ home, targetId: MANAGER, kind: "BM-STALL", text: "BM-STALL\nrequest stalled", paseo: target.paseo, queue: dropping, now: () => T0 })).toBe("dropped");
    expect(recordOf(id)?.shownAt).toBeUndefined();
    expect(await stall(target)).toBe("sent");
    expect(target.sends[0]!.text).toContain(`noted: report ${id}`);
  });
});

describe("notes steered into a running Main's turn (ADR-053 decision 7)", () => {
  it("a Main running a turn gets its notes steered in, as the plugin's words, and they are marked shown", async () => {
    const target = world({ [MANAGER]: running() });
    const id = note("received");
    expect(await steerNotesInto(home, MANAGER, target.paseo, { queue: target.queue, now: () => T0 })).toBe(true);
    expect(target.sends).toEqual([{ id: MANAGER, text: `BM-DELIVERY notes\nnoted: report ${id} from ${WORKER}: requestId: ${REQ} phase: received tier: Medium`, steer: true }]);
    expect(recordOf(id)?.shownAt).toBe(T0.toISOString());
    // Nothing is left to steer.
    expect(await steerNotesInto(home, MANAGER, target.paseo, { queue: target.queue, now: () => T0 })).toBe(false);
  });

  it("the owner's turn: notes go in as it starts; an idle Main, another role, or a Main whose /compact runs gets nothing", async () => {
    const target = world({ [MANAGER]: running(), [WORKER]: running("bm-worker/claude-opus-5") });
    const id = note("received");
    const started = (agentId: string, provider: string) => steerNotesAtTurnStart({ agent: { id: agentId, provider } }, target.paseo, { home, queue: target.queue, now: () => T0 });

    // A Worker's turn is no Main's.
    expect(await started(WORKER, "bm-worker/claude-opus-5")).toBe(false);
    // A Main whose compaction runs gets its notes with its next wake instead.
    const compactions = createCompactionStore(home, { now: () => T0 });
    const entry = compactions.add({ workspaceId: WS, requestId: null, agentId: MANAGER, role: "manager", provider: "claude", interventionId: null, reason: "context" });
    compactions.update(entry.id, (before) => ({ ...before, state: "compacting", sentAt: T0.toISOString() }));
    expect(await started(MANAGER, "bm-manager/claude-opus-5")).toBe(false);
    expect(target.sends).toEqual([]);
    compactions.update(entry.id, (before) => ({ ...before, state: "done", compactedAt: T0.toISOString(), endedAt: T0.toISOString() }));

    expect(await started(MANAGER, "bm-manager/claude-opus-5")).toBe(true);
    expect(target.sends.map((send) => [send.id, send.steer, send.text.split("\n")[1]])).toEqual([[MANAGER, true, `noted: report ${id} from ${WORKER}: requestId: ${REQ} phase: received tier: Medium`]]);
    // No data folder: nothing.
    expect(await steerNotesAtTurnStart({ agent: { id: MANAGER, provider: "bm-manager/claude-opus-5" } }, target.paseo, { home: null })).toBe(false);
  });

  it("steerOnly never queues: a notice no guard lets in is dropped and never sent at the turn's end", async () => {
    const target = world();
    expect(await target.queue.enqueue(MANAGER, "notes", "BM-DELIVERY notes\nnoted: x", target.paseo, undefined, { steerOnly: true })).toBe("dropped");
    target.set(MANAGER, running());
    target.set(MANAGER, { status: "idle", activeTurn: null });
    await target.queue.turnEnded({ agent: { id: MANAGER, workspaceId: WS, parentAgentId: null, provider: "bm-manager", cwd: "/repo", title: null }, turnId: "t", outcome: { kind: "completed" }, timeline: [] }, target.paseo);
    expect(target.sends).toEqual([]);
  });

  it("steerRefusalOf takes the roles a steer may reach: a Worker by default, a Manager for its notes", () => {
    const manager = { id: MANAGER, provider: "bm-manager/claude-opus-5", status: "running", activeTurn: { turnId: "t1" } };
    expect(steerRefusalOf(manager, "notes", "claude")).toBe("the target is not a Worker");
    expect(steerRefusalOf(manager, "notes", "claude", ["manager"])).toBeNull();
    expect(steerRefusalOf({ ...manager, provider: "bm-worker/claude-opus-5" }, "notes", "claude", ["manager"])).toBe("the target is not a Manager");
    expect(steerRefusalOf(manager, "/compact", "claude", ["manager"])).not.toBeNull();
  });
});

/** A Medium `received` as `bm_report` writes it: a dozen fields first, the goal and its acceptance last. */
const GOAL = "The invoices page lists every invoice of the signed-in customer, newest first, with its amount and due date.";
const ACCEPTANCE = "The page lists the invoices newest first; An empty list reads as empty; Amounts show the customer's currency";
function longReceived(requestId = REQ): string {
  const files = Array.from({ length: 30 }, (_, index) => `src/invoices/part-${index}.ts`).join(", ");
  return [
    "BM-REPORT",
    `requestId: ${requestId}`,
    "phase: received",
    "tier: Medium",
    `filesChanged: ${files}`,
    "beadsCreated: none",
    "beadsUpdated: none",
    "beadsClosed: none",
    "beadsReady: none",
    "reviewFindingsOpen: none",
    "buildAndTests: not run",
    "skillsUsed: feature-workflow",
    "decided: none",
    "blockers: none",
    `goal: ${GOAL}`,
    `acceptance: ${ACCEPTANCE}`,
  ].join("\n");
}

/** A note of `text`, stored for the Main as `bm_report` stores a `received` or `beads-done`. */
function noteOf(text: string, requestId = REQ, kind: "report" | "message" = "report", at = T0): string {
  const outbox = createOutbox(home, { newId: () => `out-${(n += 1).toString(16).padStart(12, "0")}`, now: () => at });
  return outbox.add(WS, { kind, requestId, from: WORKER, to: MANAGER, text, noTurn: true }).id;
}

describe("received, beads-done, then finished or blocked with no wake between them (ADR-045 decision 7, ADR-053 decision 7)", () => {
  it.each(["finished", "blocked"])("the Main's one wake, the %s report, shows the received goal and acceptance before the report, and not the beads-done", async (phase) => {
    const target = world();
    const received = noteOf(longReceived());
    const done = noteOf(`BM-REPORT\nrequestId: ${REQ}\nphase: beads-done\ntier: Medium\nbeadsClosed: inv-1`);
    // Nothing woke the Main in between: the next report is its first wake.
    const finishing = `BM-REPORT\nrequestId: ${REQ}\nphase: ${phase}\ntier: Medium\nblockers: none`;
    const { record, outcome } = await storeAndDeliver(WS, { kind: "report", requestId: REQ, from: WORKER, to: MANAGER, text: finishing }, { home, queue: target.queue, paseo: target.paseo, now: () => T0, log: () => {} });
    expect(outcome).toBe("sent");
    expect(target.sends).toHaveLength(1);
    const lines = target.sends[0]!.text.split("\n");
    expect(lines[0]).toBe(`BM-DELIVERY report ${record.id}`);
    // The received note comes first, its goal and acceptance whole, ahead of the cut fields.
    expect(lines[1]).toMatch(new RegExp(`^noted: report ${received} from ${WORKER}: goal: `));
    expect(lines[1]).toContain(`goal: ${GOAL}`);
    expect(lines[1]).toContain(`acceptance: ${ACCEPTANCE}`);
    expect(lines[1]!.indexOf("acceptance:")).toBeLessThan(lines[1]!.indexOf("filesChanged:"));
    // The beads-done is superseded by the report itself: no line, but marked shown.
    expect(target.sends[0]!.text).not.toContain(done);
    expect(lines.indexOf("BM-REPORT")).toBeGreaterThan(1);
    expect(lines.slice(lines.indexOf("BM-REPORT"))).toEqual(finishing.split("\n"));
    for (const id of [received, done]) expect(recordOf(id)?.shownAt).toBe(T0.toISOString());
  });

  it("the note keeps the goal and acceptance even past the gist's cut, and the rest is still cut", () => {
    expect(noTurnLeadOf(home, MANAGER)).toBeNull();
    noteOf(longReceived());
    const text = noTurnLeadOf(home, MANAGER)!.text;
    expect(text).toContain(`goal: ${GOAL} acceptance: ${ACCEPTANCE} requestId: ${REQ} phase: received tier: Medium filesChanged:`);
    expect(text.endsWith("…")).toBe(true);
    expect(text).not.toContain("blockers: none");
  });
});

describe("more notes than one head holds (ADR-053 decision 7)", () => {
  it("shows every received and the newest others, with one line naming the older ones and where to read them; all are marked shown once sent", async () => {
    const target = world();
    const requests = Array.from({ length: MAX_NO_TURN_NOTES + 2 }, (_, index) => `req-20261003T1${String(index).padStart(5, "0")}Z`);
    const at = (minute: number) => new Date(T0.getTime() + minute * 60_000);
    const early = noteOf(`BM-REPORT\nrequestId: ${REQ}\nphase: received\ntier: Medium\ngoal: ${GOAL}`, REQ, "report", at(0));
    const done = requests.map((requestId, index) => noteOf(`BM-REPORT\nrequestId: ${requestId}\nphase: beads-done\ntier: Medium`, requestId, "report", at(index + 1)));
    const late = noteOf(`BM-REPORT\nrequestId: ${OTHER_REQ}\nphase: received\ntier: Medium`, OTHER_REQ, "report", at(30));
    const lead = noTurnLeadOf(home, MANAGER)!;
    const lines = lead.text.split("\n");
    expect(lines[0]).toBe(`noted: 2 older notes not shown here; read each request in full with bm_mission requestId (${requests[0]}, ${requests[1]}).`);
    const ids = lines.slice(1).map((line) => /^noted: report (out-[0-9a-f]+) /.exec(line)?.[1]);
    expect(ids).toEqual([early, ...done.slice(2), late]);
    expect(lead.records).toHaveLength(MAX_NO_TURN_NOTES + 4);

    expect(await stall(target)).toBe("sent");
    expect(target.sends[0]!.text).toContain(lines[0]);
    for (const id of [early, ...done, late]) expect(recordOf(id)?.shownAt).toBe(T0.toISOString());
  });

  it("names a link's notes for bm_peers, and never leaves a received out however many there are", () => {
    const links = Array.from({ length: MAX_NO_TURN_NOTES + 1 }, (_, index) => noteOf(`link: peer-00000000000${index}\nact: ack\n> Seen.`, OTHER_REQ, "message", new Date(T0.getTime() + index)));
    const received = Array.from({ length: MAX_NO_TURN_NOTES + 1 }, (_, index) => noteOf(`BM-REPORT\nrequestId: ${REQ}\nphase: received`, REQ, "report", new Date(T0.getTime() + 100 + index)));
    const lines = noTurnLeadOf(home, MANAGER)!.text.split("\n");
    expect(lines[0]).toBe("noted: 1 older note not shown here; each link with bm_peers (peer-000000000000).");
    expect(lines.filter((line) => line.startsWith("noted: peer-"))).toHaveLength(MAX_NO_TURN_NOTES);
    expect(received.every((id) => lines.some((line) => line.startsWith(`noted: report ${id} `)))).toBe(true);
    expect(links).toHaveLength(MAX_NO_TURN_NOTES + 1);
  });
});

describe("a replaced notice hands its notes on (ADR-053 decision 7)", () => {
  it("a notice that replaces a queued one of its kind carries the notes the replaced one held, and they are shown once", async () => {
    const target = world({ [MANAGER]: running() });
    const first = note("received");
    const kind = `BM-SIGNAL:stalled:${REQ}`;
    const notice = (text: string) => enqueueNotice({ home, targetId: MANAGER, kind, text, paseo: target.paseo, queue: target.queue, now: () => T0 });
    expect(await notice("BM-SIGNAL stalled\nfirst")).toBe("queued");
    const second = note("beads-done", OTHER_REQ);
    // The second stall notice replaces the first in the queue: it carries the first's note as well as the new one.
    expect(await notice("BM-SIGNAL stalled\nsecond")).toBe("queued");
    expect(target.queue.pending(MANAGER)).toHaveLength(1);
    const queued = target.queue.pending(MANAGER)[0]!.text;
    expect(queued).toContain(`noted: report ${first} `);
    expect(queued).toContain(`noted: report ${second} `);
    target.set(MANAGER, { status: "idle", activeTurn: null });
    await target.queue.turnEnded({ agent: { id: MANAGER } }, target.paseo);
    expect(target.sends.map((send) => send.text.split("\n")[0])).toEqual(["BM-SIGNAL stalled"]);
    expect(target.sends[0]!.text).toContain("second");
    for (const id of [first, second]) expect(recordOf(id)?.shownAt).toBe(T0.toISOString());
  });

  it("a notice the queue replaces outside the channel frees its notes at once: the next wake carries them", async () => {
    const target = world({ [MANAGER]: running() });
    const id = note("received");
    const kind = `BM-SIGNAL:stalled:${REQ}`;
    expect(await enqueueNotice({ home, targetId: MANAGER, kind, text: "BM-SIGNAL stalled\nfirst", paseo: target.paseo, queue: target.queue, now: () => T0 })).toBe("queued");
    // Replaced by a notice queued straight on the queue (as a retarget onto the same kind does): no note goes with it.
    expect(await target.queue.enqueue(MANAGER, kind, "BM-SIGNAL stalled\nplain", target.paseo)).toBe("queued");
    // The note is free again at once, not held for NOTE_CARRY_MS: the next notice of another kind carries it.
    expect(await enqueueNotice({ home, targetId: MANAGER, kind: "BM-STALL", text: "BM-STALL\nother", paseo: target.paseo, queue: target.queue, now: () => T0 })).toBe("queued");
    expect(target.queue.pending(MANAGER).find((queued) => queued.kind === "BM-STALL")!.text).toContain(`noted: report ${id} `);
  });
});

describe("no note is steered into a running /compact, whoever stores it (ADR-053 decision 7)", () => {
  it("steerNotesInto itself refuses while the Main's /compact runs, and steers once it is over", async () => {
    const target = world({ [MANAGER]: running() });
    const id = note("received");
    const compactions = createCompactionStore(home, { now: () => T0 });
    const entry = compactions.add({ workspaceId: WS, requestId: null, agentId: MANAGER, role: "manager", provider: "claude", interventionId: null, reason: "context" });
    compactions.update(entry.id, (before) => ({ ...before, state: "compacting", sentAt: T0.toISOString() }));
    // What `bm_report` and the unbound relay call when they store a note.
    expect(await steerNotesInto(home, MANAGER, target.paseo, { queue: target.queue, now: () => T0 })).toBe(false);
    expect(target.sends).toEqual([]);
    expect(recordOf(id)?.shownAt).toBeUndefined();
    compactions.update(entry.id, (before) => ({ ...before, state: "done", compactedAt: T0.toISOString(), endedAt: T0.toISOString() }));
    expect(await steerNotesInto(home, MANAGER, target.paseo, { queue: target.queue, now: () => T0 })).toBe(true);
    expect(target.sends.map((send) => [send.steer, send.text.split("\n")[1]?.startsWith(`noted: report ${id} `)])).toEqual([[true, true]]);
  });
});
