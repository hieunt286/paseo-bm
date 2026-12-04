import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAIN_UPDATES, enqueueNotice, isMissionMain } from "../plugin/server/main-channel";
import { createMissionRoster, clearRequestIndexCache } from "../plugin/server/mission-roster";
import { createMissionStore } from "../plugin/server/mission-store";
import { createNoticeQueue, type NoticePaseo } from "../plugin/server/notice-queue";
import { createOutbox, storeAndDeliver } from "../plugin/server/outbox";
import { clearRequestRegistryCache } from "../plugin/server/request-registry";
import { isPluginNotice, updatesItemsOf, updatesNoticeOf } from "../plugin/shared/notices";
import { dataFolder, removeDataFolders } from "./helpers/data-folder";

/**
 * The Main's channel (mission runtime design §6.2, ADR-033 decision 5,
 * REQ-207): what is pending for a mission's Main at its idle moment goes as
 * one `BM-UPDATES` message; each item keeps its own outcome; a `danger` item
 * goes first. A fake Paseo (scripted snapshots, a log of sends; a send starts
 * a turn) and temporary data folders only.
 */

const MISSION = "mis-0123456789";
const MAIN = "main-1";
const NEXT = "main-2";
const REPO = "wks_repo";
const REQ = "req-20261010T080000Z";
const NOW = new Date("2026-10-10T08:00:00.000Z");
let home: string;

type Agent = { status: string; archivedAt?: string | null };

function world(initial: Record<string, Agent>, failSend = false) {
  const agents = new Map(Object.entries(initial).map(([id, agent]) => [id, { ...agent }]));
  const sends: Array<{ id: string; text: string }> = [];
  const paseo: NoticePaseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const agent = agents.get(id);
          return agent === undefined ? null : { agent: { ...agent } };
        },
        send: async (text: string) => {
          if (failSend) throw new Error("no route");
          sends.push({ id, text });
          agents.set(id, { ...agents.get(id)!, status: "running" });
        },
      }),
    },
  };
  const set = (id: string, change: Partial<Agent>) => agents.set(id, { ...agents.get(id)!, ...change });
  const queue = createNoticeQueue({ log: () => {} });
  const turnEnded = async (id: string) => {
    set(id, { status: "idle" });
    await queue.turnEnded({ agent: { id } }, paseo);
  };
  return { paseo, sends, set, queue, turnEnded };
}

beforeEach(() => {
  home = dataFolder("bm-main-channel-");
  clearRequestIndexCache();
  clearRequestRegistryCache();
  const made = createMissionStore(home, { newId: () => MISSION, env: {}, now: () => NOW }).create({ code: "XAI", name: "XAI", goal: "g", repos: [REPO], createdBy: "owner", mainId: MAIN });
  if (!made.ok) throw new Error(made.reasons.join("; "));
  createMissionRoster(home).add(MISSION, { requestId: REQ, workspaceId: REPO, topic: "G14", workerId: "w-1" });
});

afterEach(() => {
  clearRequestIndexCache();
  clearRequestRegistryCache();
  removeDataFolders();
});

const report = (n: number) => `BM-REPORT\nrequestId: ${REQ}\nphase: implementing\nnote: ${n}`;
const deliver = (w: ReturnType<typeof world>, n: number, to = MAIN) =>
  storeAndDeliver(REPO, { kind: "report", requestId: REQ, from: "w-1", to, text: report(n) }, { home, queue: w.queue, paseo: w.paseo, log: () => {} });

describe("the Main's channel (design §6.2)", () => {
  it("three records pending for a busy Main go as one BM-UPDATES message, oldest first; each record is delivered", async () => {
    const w = world({ [MAIN]: { status: "running" } });
    const stored = [await deliver(w, 1), await deliver(w, 2), await deliver(w, 3)];
    expect(stored.map((entry) => entry.outcome)).toEqual(["queued", "queued", "queued"]);
    expect(w.queue.pending(MAIN).map((entry) => entry.kind)).toEqual(stored.map((entry) => `BM-UPDATES:report:${entry.record.id}`));
    await w.turnEnded(MAIN);
    expect(w.sends).toHaveLength(1);
    const text = w.sends[0]!.text;
    expect(text.split("\n").slice(0, 3)).toEqual(["BM-UPDATES 3", "From the paseo-bm plugin, not the owner: 3 items, oldest first. Act on each as its block says.", "BM-ITEM 1"]);
    expect(isPluginNotice(text)).toBe(true);
    expect(updatesItemsOf(text)).toEqual(stored.map((entry) => `BM-DELIVERY report ${entry.record.id}\n${report(stored.indexOf(entry) + 1)}`));
    expect(createOutbox(home).list(REPO).map((record) => record.state)).toEqual(["delivered", "delivered", "delivered"]);
  });

  it("one item alone goes as its block; a Worker's notice never rides the channel", async () => {
    const w = world({ [MAIN]: { status: "idle" }, "w-1": { status: "idle" } });
    const one = await deliver(w, 1);
    expect(w.sends.map((send) => send.text)).toEqual([`BM-DELIVERY report ${one.record.id}\n${report(1)}`]);
    await storeAndDeliver(REPO, { kind: "message", requestId: REQ, from: MAIN, to: "w-1", text: "Continue." }, { home, queue: w.queue, paseo: w.paseo, log: () => {} });
    w.set("w-1", { status: "running" });
    await storeAndDeliver(REPO, { kind: "message", requestId: REQ, from: MAIN, to: "w-1", text: "And this." }, { home, queue: w.queue, paseo: w.paseo, log: () => {} });
    expect(w.queue.pending("w-1").map((entry) => entry.kind)).toEqual([expect.stringMatching(/^message:out-/)]);
    expect(isMissionMain(home, MAIN)).toBe(true);
    expect(isMissionMain(home, "w-1")).toBe(false);
  });

  it("per item: a failed send drops each item; a gone target drops each; a queue retarget carries each to the next Main", async () => {
    const queue = createNoticeQueue({ log: () => {} });
    const told: string[] = [];
    const callbacks = (key: string) => ({ onSent: () => told.push(`sent ${key}`), onDropped: (_t: string, _k: string, reason: string) => told.push(`dropped ${key}: ${reason}`) });
    const items = ["a", "b"].map((key) => ({ key, line: `BM-DELIVERY message ${key}`, callbacks: callbacks(key) }));

    const failing = world({ [MAIN]: { status: "idle" } }, true);
    await queue.enqueueBatch(MAIN, MAIN_UPDATES, items, failing.paseo);
    expect(told).toEqual(["dropped a: the send failed: no route", "dropped b: the send failed: no route"]);

    told.length = 0;
    const gone = world({ [MAIN]: { status: "running" } });
    await queue.enqueueBatch(MAIN, MAIN_UPDATES, items, gone.paseo);
    gone.set(MAIN, { status: "idle", archivedAt: NOW.toISOString() });
    await queue.turnEnded({ agent: { id: MAIN } }, gone.paseo);
    expect(told).toEqual(["dropped a: the target is archived, closed or gone", "dropped b: the target is archived, closed or gone"]);

    told.length = 0;
    const moved = world({ [MAIN]: { status: "running" }, [NEXT]: { status: "idle" } });
    await queue.enqueueBatch(MAIN, MAIN_UPDATES, items, moved.paseo);
    expect(await queue.retarget(MAIN, NEXT, moved.paseo)).toBe(2);
    expect(moved.sends.map((send) => [send.id, send.text.split("\n")[0]])).toEqual([[NEXT, "BM-UPDATES 2"]]);
    expect(told).toEqual(["sent a", "sent b"]);
  });

  it("records waiting for a Main that is archived go to the mission's next Main, each settled delivered", async () => {
    const w = world({ [MAIN]: { status: "running" }, [NEXT]: { status: "running" } });
    const stored = [await deliver(w, 1), await deliver(w, 2)];
    createMissionStore(home).setMain(MISSION, NEXT, "replaced");
    w.set(MAIN, { archivedAt: NOW.toISOString() });
    await w.turnEnded(MAIN);
    expect(createOutbox(home).list(REPO).map((record) => [record.to, record.state])).toEqual([
      [NEXT, "pending"],
      [NEXT, "pending"],
    ]);
    await w.turnEnded(NEXT);
    expect(w.sends.map((send) => [send.id, send.text.split("\n")[0]])).toEqual([[NEXT, "BM-UPDATES 2"]]);
    expect(updatesItemsOf(w.sends[0]!.text)?.map((item) => item.split("\n")[0])).toEqual(stored.map((entry) => `BM-DELIVERY report ${entry.record.id}`));
    expect(createOutbox(home).list(REPO).map((record) => record.state)).toEqual(["delivered", "delivered"]);
  });

  it("a danger item goes before every other notice queued for the Main", async () => {
    const w = world({ [MAIN]: { status: "running" } });
    await w.queue.enqueue(MAIN, "BM-SETTINGS", "BM-SETTINGS the start settings changed", w.paseo);
    await deliver(w, 1);
    const outcome = await enqueueNotice({ home, queue: w.queue, targetId: MAIN, kind: "BM-SIGNAL:w-1", text: "BM-SIGNAL danger\nYour Worker w-1 ran a command.", paseo: w.paseo, first: true });
    expect(outcome).toBe("queued");
    await w.turnEnded(MAIN);
    expect(w.sends.map((send) => send.text.split("\n")[0])).toEqual(["BM-UPDATES 2"]);
    expect(updatesItemsOf(w.sends[0]!.text)?.map((item) => item.split("\n")[0])).toEqual([expect.stringMatching(/^BM-DELIVERY report /), "BM-SIGNAL danger"]);
    await w.turnEnded(MAIN);
    expect(w.sends.at(-1)?.text).toBe("BM-SETTINGS the start settings changed");
  });

  it("updatesNoticeOf and updatesItemsOf read each other back", () => {
    const blocks = ["BM-DELIVERY message out-0123456789ab\nline one\n\nline three", "BM-COMMAND\nto: manager"];
    expect(updatesItemsOf(updatesNoticeOf(blocks))).toEqual(blocks);
    expect(updatesItemsOf("BM-UPDATESX 2")).toBeNull();
    expect(updatesItemsOf("hello")).toBeNull();
  });

  it("says each thing once: a repeat over another link is dropped, a request's status replies keep only the newest (delivery line design §18.5)", () => {
    const reply = (record: string, link: string, quote: string) =>
      `BM-DELIVERY peer-reply ${record}\nlink: ${link}\nfrom: project "ai-assistant" (wks_95db2f82e1df8534), request req-20261024T050600Z, phase: blocked\n> ${quote}`;
    const first = reply("out-8167f70e1e3a", "peer-d2f041c5bc37", "blockers: waiting on review: b1.");
    const repeat = reply("out-ae0cb9f01c26", "peer-fa3a41067fba", "blockers: waiting on review: b1.");
    const unrelated = "BM-DELIVERY message out-0123456789ab\nContinue req-20261024T060000Z.";
    const newer = reply("out-1b2c3d4e5f60", "peer-d2f041c5bc37", "blockers: waiting on review: b2.");
    const other = reply("out-2b2c3d4e5f60", "peer-d2f041c5bc37", "blockers: none.").replace("req-20261024T050600Z", "req-20261024T070000Z");

    // A request's status reply over two links: one is kept (the newest), and one block left goes alone.
    expect(updatesNoticeOf([first, repeat])).toBe(repeat);
    expect(updatesItemsOf(updatesNoticeOf([first, unrelated, repeat]))).toEqual([unrelated, repeat]);
    // Of one request's status replies only the newest is kept, in the given order; another request's reply stays.
    const text = updatesNoticeOf([first, unrelated, repeat, other, newer]);
    expect(text.split("\n").slice(0, 2)).toEqual(["BM-UPDATES 3", "From the paseo-bm plugin, not the owner: 3 items, oldest first. Act on each as its block says."]);
    expect(updatesItemsOf(text)).toEqual([unrelated, other, newer]);
    // Any other block whose content repeats an earlier one's, apart from its record and link ids and link line, is dropped — the later copy —
    // and the kept one names the other link, so an answer owed on each link is not lost (review of ADR-037).
    const message = (record: string, link: string) =>
      `BM-DELIVERY peer-message ${record}\nlink: ${link}\nfrom: project "ai-assistant" (wks_95db2f82e1df8534), worker w2\n> The API is live.\nReply with bm_peer_reply on ${link}.`;
    const once = message("out-8167f70e1e3a", "peer-d2f041c5bc37");
    const twice = message("out-ae0cb9f01c26", "peer-fa3a41067fba");
    const onceAlso = `${once}\nalso on link: peer-fa3a41067fba (the same message; one bm_peer_reply on each link that asks)`;
    expect(updatesItemsOf(updatesNoticeOf([once, unrelated, twice, newer]))).toEqual([onceAlso, unrelated, newer]);
    expect(updatesNoticeOf([once, twice])).toBe(onceAlso);
    // The same link twice adds nothing.
    expect(updatesNoticeOf([once, message("out-0123456789ab", "peer-d2f041c5bc37")])).toBe(once);
    // Different content is never dropped.
    expect(updatesItemsOf(updatesNoticeOf([unrelated, "BM-SIGNAL danger\nw1 ran a command."]))).toHaveLength(2);
  });
});

describe("notes on the Main's channel (ADR-053 decision 7)", () => {
  it("an item that replaces a queued one of its kind carries the notes the replaced item held; both are shown once it goes", async () => {
    const w = world({ [MAIN]: { status: "running" } });
    const outbox = createOutbox(home);
    const note = (phase: string) => outbox.add(REPO, { kind: "report", requestId: REQ, from: "w-1", to: MAIN, text: `BM-REPORT\nrequestId: ${REQ}\nphase: ${phase}`, noTurn: true }).id;
    const kind = `BM-SIGNAL:stalled:${REQ}`;
    const stall = (text: string) => enqueueNotice({ home, targetId: MAIN, kind, text, paseo: w.paseo, queue: w.queue });
    const received = note("received");
    expect(await stall("BM-SIGNAL stalled\nonce")).toBe("queued");
    const done = note("beads-done");
    expect(await stall("BM-SIGNAL stalled\nagain")).toBe("queued");
    // One item of the kind is left, and it carries both notes.
    expect(w.queue.pending(MAIN).map((entry) => entry.kind)).toEqual([`BM-UPDATES:${kind}`]);
    await w.turnEnded(MAIN);
    expect(w.sends).toHaveLength(1);
    expect(w.sends[0]!.text.split("\n")[0]).toBe("BM-SIGNAL stalled");
    expect(w.sends[0]!.text).toContain(`noted: report ${received} `);
    expect(w.sends[0]!.text).toContain(`noted: report ${done} `);
    expect(w.sends[0]!.text).toContain("again");
    expect(w.sends[0]!.text).not.toContain("once");
    for (const id of [received, done]) expect(createOutbox(home).list(REPO).find((record) => record.id === id)?.shownAt).toBeDefined();
  });
});
