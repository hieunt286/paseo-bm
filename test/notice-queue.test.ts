import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contribute from "../plugin/index.server";
import {
  STEER_PROVIDERS,
  createNoticeQueue,
  enqueue,
  noticeQueue,
  registerNoticeQueue,
  steerRefusalOf,
  turnIdOf,
  type NoticeHost,
  type NoticePaseo,
  type SteerResult,
} from "../plugin/server/notice-queue";

/**
 * The shared notice queue (delta 20260921 §4.2.4, F13; bead
 * bm-phase-2a-14-any-provider-u2g9.11). A fake Paseo: scripted agent
 * snapshots for `refresh()`, and a record of every `send()`. Like the real
 * daemon, a send starts a turn, so the fake marks its target `running`. No
 * daemon, no `paseo`, no real `$HOME`.
 */

const realHome = process.env.HOME;
const isolatedHome = mkdtempSync(join(tmpdir(), "bm-notice-queue-home-"));
beforeAll(() => {
  process.env.HOME = isolatedHome;
});
afterAll(() => {
  process.env.HOME = realHome;
  rmSync(isolatedHome, { recursive: true, force: true });
});

type Agent = { status: string; archivedAt?: string | null; persistence?: { sessionId: string } };

function world(initial: Record<string, Agent>) {
  const agents = new Map(Object.entries(initial).map(([id, agent]) => [id, { ...agent }]));
  const sends: Array<{ id: string; text: string }> = [];
  const refreshes: string[] = [];
  const failing = new Set<string>();
  const paseo: NoticePaseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          refreshes.push(id);
          const agent = agents.get(id);
          return agent === undefined ? null : { agent: { ...agent } };
        },
        send: async (text: string) => {
          if (failing.has(text)) throw new Error("daemon said no");
          sends.push({ id, text });
          agents.set(id, { ...agents.get(id)!, status: "running" });
        },
      }),
    },
  };
  const set = (id: string, change: Partial<Agent>) => agents.set(id, { ...agents.get(id)!, ...change });
  const logs: string[] = [];
  const queue = createNoticeQueue({ log: (message) => logs.push(message) });
  const turnEnded = (id: string, turnId = "foreground-turn-1") =>
    queue.turnEnded(
      {
        agent: { id, workspaceId: "ws-1", parentAgentId: null, provider: "bm-manager", cwd: "/repo", title: null },
        turnId,
        outcome: { kind: "completed" },
        timeline: [],
      },
      paseo,
    );
  return { paseo, sends, refreshes, failing, set, logs, queue, turnEnded };
}

const texts = (sends: Array<{ id: string; text: string }>) => sends.map((send) => `${send.id}:${send.text}`);

describe("enqueue", () => {
  it("sends at once to an idle target, after reading it", async () => {
    const { paseo, sends, refreshes, logs, queue } = world({ mgr: { status: "idle" } });
    await expect(queue.enqueue("mgr", "BM-TOOLS", "BM-TOOLS Worker wrk …", paseo)).resolves.toBe("sent");
    expect(refreshes).toEqual(["mgr"]);
    expect(texts(sends)).toEqual(["mgr:BM-TOOLS Worker wrk …"]);
    expect(queue.pending("mgr")).toEqual([]);
    expect(logs).toEqual([]);
  });

  it.each(["running", "initializing"])("holds the notice for a %s target and sends it at that target's next turn end", async (status) => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status }, wrk: { status: "idle" } });
    await expect(queue.enqueue("mgr", "BM-TOOLS", "tools", paseo)).resolves.toBe("queued");
    expect(sends).toEqual([]);
    expect(queue.pending("mgr")).toEqual([{ kind: "BM-TOOLS", text: "tools" }]);

    // Another agent's turn end is no chance for it.
    await turnEnded("wrk");
    expect(sends).toEqual([]);

    set("mgr", { status: "idle" });
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:tools"]);
    expect(queue.pending("mgr")).toEqual([]);
  });

  it("keeps the notice when the target still reads running at its turn end, and sends it at the following one", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status: "running" } });
    await queue.enqueue("mgr", "BM-SETTINGS", "settings", paseo);
    await turnEnded("mgr");
    expect(sends).toEqual([]);
    expect(queue.pending("mgr")).toHaveLength(1);

    set("mgr", { status: "idle" });
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:settings"]);
  });

  it("keys by agent id, not turn id: a reused turn id is still a new chance", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status: "running" } });
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    await turnEnded("mgr", "foreground-turn-1");
    set("mgr", { status: "idle" });
    await turnEnded("mgr", "foreground-turn-1");
    expect(texts(sends)).toEqual(["mgr:tools"]);
  });

  it("sends only the newer text when one kind is queued twice", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status: "running" } });
    const first = queue.enqueue("mgr", "BM-SETTINGS", "old settings", paseo);
    await expect(first).resolves.toBe("queued");
    await expect(queue.enqueue("mgr", "BM-SETTINGS", "new settings", paseo)).resolves.toBe("queued");
    expect(queue.pending("mgr")).toEqual([{ kind: "BM-SETTINGS", text: "new settings" }]);

    set("mgr", { status: "idle" });
    await turnEnded("mgr");
    set("mgr", { status: "idle" });
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:new settings"]);
  });

  it("reports a notice replaced while its target was being read as replaced", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status: "running" } });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: NoticePaseo = {
      agents: {
        ref: (id) => ({
          refresh: async () => {
            await gate;
            return paseo.agents.ref(id).refresh();
          },
          send: (text) => paseo.agents.ref(id).send(text),
        }),
      },
    };
    const first = queue.enqueue("mgr", "BM-SETTINGS", "old", slow);
    await expect(queue.enqueue("mgr", "BM-SETTINGS", "new", slow)).resolves.toBe("queued");
    release();
    await expect(first).resolves.toBe("replaced");
    set("mgr", { status: "idle" });
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:new"]);
  });

  it("sends two kinds in order, one per idle moment, so the second never replaces the turn the first started", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status: "running" } });
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    await queue.enqueue("mgr", "BM-FALLBACK", "fallback", paseo);

    set("mgr", { status: "idle" });
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:tools"]);
    expect(queue.pending("mgr")).toEqual([{ kind: "BM-FALLBACK", text: "fallback" }]);

    // The notice's own turn is still running: nothing more yet.
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:tools"]);

    set("mgr", { status: "idle" });
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:tools", "mgr:fallback"]);
  });

  it("moves a replacing notice behind the other kinds already queued", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status: "running" } });
    await queue.enqueue("mgr", "BM-SETTINGS", "settings 1", paseo);
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    await queue.enqueue("mgr", "BM-SETTINGS", "settings 2", paseo);
    expect(queue.pending("mgr").map((notice) => notice.text)).toEqual(["tools", "settings 2"]);
    for (let round = 0; round < 2; round += 1) {
      set("mgr", { status: "idle" });
      await turnEnded("mgr");
    }
    expect(texts(sends)).toEqual(["mgr:tools", "mgr:settings 2"]);
  });

  it("replaces only within one target", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status: "running" }, wrk: { status: "running" } });
    await queue.enqueue("mgr", "BM-SETTINGS", "for the Manager", paseo);
    await queue.enqueue("wrk", "BM-SETTINGS", "for the Worker", paseo);
    set("mgr", { status: "idle" });
    set("wrk", { status: "idle" });
    await turnEnded("wrk");
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["wrk:for the Worker", "mgr:for the Manager"]);
  });

  it("keeps order when a new notice arrives for an idle target that still has an older one queued", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status: "running" } });
    await queue.enqueue("mgr", "BM-TOOLS", "older", paseo);
    // The turn end was missed (for example: it still read running then); the target is idle now.
    set("mgr", { status: "idle" });
    await expect(queue.enqueue("mgr", "BM-FALLBACK", "newer", paseo)).resolves.toBe("queued");
    expect(texts(sends)).toEqual(["mgr:older"]);
    set("mgr", { status: "idle" });
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:older", "mgr:newer"]);
  });

  it("logs and drops a notice whose send fails, never throwing, and tries the next one at once", async () => {
    const { paseo, sends, set, failing, logs, queue, turnEnded } = world({ mgr: { status: "running" } });
    failing.add("tools");
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    await queue.enqueue("mgr", "BM-SETTINGS", "settings", paseo);
    set("mgr", { status: "idle" });
    await expect(turnEnded("mgr")).resolves.toBeUndefined();
    expect(texts(sends)).toEqual(["mgr:settings"]);
    expect(queue.pending("mgr")).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^\[paseo-bm\] could not send the BM-TOOLS notice to mgr: daemon said no; dropped it\.$/);
  });

  it("returns dropped, with one log line, when the send of an idle target fails", async () => {
    const { paseo, failing, logs, queue } = world({ mgr: { status: "idle" } });
    failing.add("tools");
    await expect(queue.enqueue("mgr", "BM-TOOLS", "tools", paseo)).resolves.toBe("dropped");
    expect(queue.pending("mgr")).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.startsWith("[paseo-bm] ")).toBe(true);
  });

  it("keeps the notice, with one log line, when the target cannot be read", async () => {
    const { paseo, sends, logs, queue, turnEnded } = world({ mgr: { status: "idle" } });
    const broken: NoticePaseo = {
      agents: {
        ref: (id) => ({
          refresh: async () => {
            throw new Error("socket closed");
          },
          send: (text) => paseo.agents.ref(id).send(text),
        }),
      },
    };
    await expect(queue.enqueue("mgr", "BM-TOOLS", "tools", broken)).resolves.toBe("queued");
    expect(sends).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^\[paseo-bm\] could not read mgr to deliver its BM-TOOLS notice: socket closed;/);

    // The next turn end brings a working handle.
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:tools"]);
  });

  it.each([
    ["archived", { status: "idle", archivedAt: "2026-09-21T10:00:00.000Z" }],
    ["closed", { status: "closed" }],
  ])("never sends to an %s target: its notices are dropped with one log line (ADR-005)", async (_name, agent) => {
    const { paseo, sends, logs, queue } = world({ mgr: agent });
    await expect(queue.enqueue("mgr", "BM-TOOLS", "tools", paseo)).resolves.toBe("dropped");
    expect(sends).toEqual([]);
    expect(queue.pending("mgr")).toEqual([]);
    expect(logs).toEqual(["[paseo-bm] mgr is archived, closed or gone; dropped its queued notices (BM-TOOLS)."]);
  });

  describe("a resting target (ADR-042)", () => {
    const RESTING: Agent = { status: "closed", persistence: { sessionId: "session-1" } };

    it("sends a wake notice: the owner's answer reaches a Worker Paseo closed after its idle hour", async () => {
      const { paseo, sends, queue } = world({ wrk: RESTING });
      await expect(queue.enqueue("wrk", "answers:req-1", "the answers", paseo, undefined, { wake: true })).resolves.toBe("sent");
      expect(sends).toEqual([{ id: "wrk", text: "the answers" }]);
    });

    it("drops a notice that does not wake it, with its reason, and sends nothing", async () => {
      const { paseo, sends, logs, queue } = world({ wrk: RESTING });
      const reasons: string[] = [];
      await expect(queue.enqueue("wrk", "BM-ROLLOVER", "rollover", paseo, { onDropped: (_id, _kind, reason) => reasons.push(reason) })).resolves.toBe("dropped");
      expect(sends).toEqual([]);
      expect(reasons).toEqual(["the target is resting and this notice does not wake it"]);
      expect(logs).toEqual(["[paseo-bm] wrk is resting; dropped the notices that do not wake it (BM-ROLLOVER)."]);
    });

    it("keeps the wake notices of a target that came to rest while they were queued, and drops the rest", async () => {
      const { paseo, sends, set, queue, turnEnded } = world({ wrk: { status: "running" } });
      await queue.enqueue("wrk", "BM-TOOLS", "tools", paseo);
      await queue.enqueue("wrk", "answers:req-1", "the answers", paseo, undefined, { wake: true });
      set("wrk", RESTING);
      await turnEnded("wrk");
      expect(sends).toEqual([{ id: "wrk", text: "the answers" }]);
      expect(queue.pending("wrk")).toEqual([]);
    });

    it("wakes it for a batch item marked wake, and not for one that is not", async () => {
      const batch = { name: "BM-UPDATES", compose: (lines: readonly string[]) => lines.join("\n") };
      const { paseo, sends, queue } = world({ wrk: RESTING, other: RESTING });
      await expect(queue.enqueueBatch("wrk", batch, [{ key: "a", line: "update", wake: true }], paseo)).resolves.toEqual(["sent"]);
      await expect(queue.enqueueBatch("other", batch, [{ key: "a", line: "update" }], paseo)).resolves.toEqual(["dropped"]);
      expect(sends).toEqual([{ id: "wrk", text: "update" }]);
    });

    it("never sends to an archived target, however the notice is marked (ADR-005 decision 5)", async () => {
      const { paseo, sends, queue } = world({ wrk: { ...RESTING, archivedAt: "2026-11-06T00:00:00.000Z" } });
      await expect(queue.enqueue("wrk", "answers:req-1", "the answers", paseo, undefined, { wake: true })).resolves.toBe("dropped");
      expect(sends).toEqual([]);
    });
  });

  it("drops the queued notices of a target that is gone by its turn end", async () => {
    const { paseo, sends, logs, queue, turnEnded } = world({ mgr: { status: "running" } });
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    await queue.enqueue("mgr", "BM-SETTINGS", "settings", paseo);
    const gone: NoticePaseo = { agents: { ref: () => ({ refresh: async () => null, send: async () => {} }) } };
    await queue.turnEnded({ agent: { id: "mgr" } }, gone);
    expect(sends).toEqual([]);
    expect(queue.pending("mgr")).toEqual([]);
    expect(logs).toEqual(["[paseo-bm] mgr is archived, closed or gone; dropped its queued notices (BM-TOOLS, BM-SETTINGS)."]);
    await turnEnded("mgr");
    expect(sends).toEqual([]);
  });

  describe("a single notice's callbacks (design §16.7, the outbox)", () => {
    const told = () => {
      const events: string[] = [];
      return {
        events,
        callbacks: {
          onSent: (target: string, kind: string) => events.push(`sent ${target} ${kind}`),
          onDropped: (target: string, kind: string, reason: string) => events.push(`dropped ${target} ${kind}: ${reason}`),
        },
      };
    };

    it("onSent fires when the notice goes out at once, and when it goes out at a later turn end", async () => {
      const { paseo, set, queue, turnEnded } = world({ mgr: { status: "idle" }, wrk: { status: "running" } });
      const now = told();
      await expect(queue.enqueue("mgr", "report:out-000000000001", "BM-DELIVERY report out-000000000001\nx", paseo, now.callbacks)).resolves.toBe("sent");
      expect(now.events).toEqual(["sent mgr report:out-000000000001"]);
      const later = told();
      await expect(queue.enqueue("wrk", "message:out-000000000002", "BM-DELIVERY message out-000000000002\ny", paseo, later.callbacks)).resolves.toBe("queued");
      expect(later.events).toEqual([]);
      set("wrk", { status: "idle" });
      await turnEnded("wrk");
      expect(later.events).toEqual(["sent wrk message:out-000000000002"]);
    });

    it("onDropped fires for a queued notice whose target is gone, or whose send failed — never for one replaced or cleared", async () => {
      const { paseo, failing, set, queue, turnEnded } = world({ mgr: { status: "running" }, wrk: { status: "running" } });
      const gone = told();
      await queue.enqueue("mgr", "report:out-000000000001", "one", paseo, gone.callbacks);
      set("mgr", { status: "idle", archivedAt: "2026-10-03T10:00:00.000Z" });
      await turnEnded("mgr");
      expect(gone.events).toEqual(["dropped mgr report:out-000000000001: the target is archived, closed or gone"]);

      const failed = told();
      failing.add("two");
      await queue.enqueue("wrk", "report:out-000000000002", "two", paseo, failed.callbacks);
      set("wrk", { status: "idle" });
      await turnEnded("wrk");
      expect(failed.events).toEqual(["dropped wrk report:out-000000000002: the send failed: daemon said no"]);

      const replaced = told();
      const cleared = told();
      set("wrk", { status: "running" });
      await queue.enqueue("wrk", "BM-TOOLS", "old", paseo, replaced.callbacks);
      await queue.enqueue("wrk", "BM-TOOLS", "new", paseo, cleared.callbacks);
      queue.clear();
      expect(replaced.events).toEqual([]);
      expect(cleared.events).toEqual([]);
    });

    it("onReplaced fires for a queued notice a newer one of its kind replaces — by enqueue, a batch item or a retarget — never for a cleared one", async () => {
      const { paseo, queue } = world({ mgr: { status: "running" }, wrk: { status: "running" } });
      const events: string[] = [];
      const onReplaced = (name: string) => (target: string, kind: string) => events.push(`${name} replaced ${target} ${kind}`);
      await queue.enqueue("wrk", "BM-TOOLS", "old", paseo, { onReplaced: onReplaced("old") });
      await queue.enqueue("wrk", "BM-TOOLS", "new", paseo, { onReplaced: onReplaced("new") });
      expect(events).toEqual(["old replaced wrk BM-TOOLS"]);
      const batch = { name: "BM-UPDATES", compose: (lines: readonly string[]) => lines.join("\n") };
      await queue.enqueueBatch("mgr", batch, [{ key: "stall", line: "first", callbacks: { onReplaced: onReplaced("item") } }], paseo);
      await queue.enqueueBatch("mgr", batch, [{ key: "stall", line: "second" }], paseo);
      expect(events.at(-1)).toBe("item replaced mgr BM-UPDATES:stall");
      // A notice moved onto a target that holds one of its kind replaces it.
      await queue.enqueue("mgr", "BM-TOOLS", "the Main's", paseo, { onReplaced: onReplaced("main") });
      await queue.retarget("wrk", "mgr", paseo);
      expect(events.at(-1)).toBe("main replaced mgr BM-TOOLS");
      await queue.enqueue("mgr", "BM-TOOLS", "newest", paseo);
      expect(events.at(-1)).toBe("new replaced mgr BM-TOOLS");
      expect(events).toHaveLength(4);
      const cleared: string[] = [];
      await queue.enqueue("mgr", "BM-SETTINGS", "settings", paseo, { onReplaced: () => cleared.push("replaced") });
      queue.clear();
      expect(cleared).toEqual([]);
    });

    it("a throwing callback costs one log line and nothing else", async () => {
      const { paseo, sends, logs, queue } = world({ mgr: { status: "idle" } });
      const outcome = await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo, {
        onSent: () => {
          throw new Error("store is gone");
        },
      });
      expect(outcome).toBe("sent");
      expect(sends).toHaveLength(1);
      expect(logs).toEqual(["[paseo-bm] after the BM-TOOLS notice to mgr was sent: store is gone"]);
    });
  });

  it.each([
    ["no target", "", "BM-TOOLS", "tools"],
    ["no kind", "mgr", " ", "tools"],
    ["no text", "mgr", "BM-TOOLS", ""],
    ["a target that is not a string", 42 as unknown as string, "BM-TOOLS", "tools"],
  ])("drops a notice with %s, with one log line and no Paseo call", async (_name, target, kind, text) => {
    const { paseo, refreshes, logs, queue } = world({ mgr: { status: "idle" } });
    await expect(queue.enqueue(target, kind, text, paseo)).resolves.toBe("dropped");
    expect(refreshes).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.startsWith("[paseo-bm] ")).toBe(true);
  });

  it("without any Paseo handle yet, holds the notice for the target's turn end, whose context brings one", async () => {
    const { sends, refreshes, queue, turnEnded } = world({ mgr: { status: "idle" } });
    await expect(queue.enqueue("mgr", "BM-TOOLS", "tools")).resolves.toBe("queued");
    expect(refreshes).toEqual([]);
    await turnEnded("mgr");
    expect(texts(sends)).toEqual(["mgr:tools"]);
  });

  it("uses the last handle a hook gave it when the caller passes none", async () => {
    const { sends, set, queue, turnEnded } = world({ mgr: { status: "running" }, wrk: { status: "idle" } });
    await turnEnded("wrk");
    set("mgr", { status: "idle" });
    await expect(queue.enqueue("mgr", "BM-TOOLS", "tools")).resolves.toBe("sent");
    expect(texts(sends)).toEqual(["mgr:tools"]);
  });

  it("does not touch Paseo at a turn end of an agent with nothing queued", async () => {
    const { refreshes, turnEnded } = world({ mgr: { status: "idle" } });
    await turnEnded("mgr");
    expect(refreshes).toEqual([]);
  });

  it.each([
    ["undefined event", undefined],
    ["empty event", {}],
    ["event without an agent id", { agent: {} }],
    ["null agent", { agent: null }],
  ])("never throws on a malformed turn end (%s)", async (_name, event) => {
    const { paseo, sends, queue } = world({ mgr: { status: "running" } });
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    await expect(queue.turnEnded(event, paseo)).resolves.toBeUndefined();
    await expect(queue.turnEnded(event, undefined)).resolves.toBeUndefined();
    expect(sends).toEqual([]);
  });

  it("sends once when two turn ends of the target are handled at once", async () => {
    const { paseo, sends, set, queue } = world({ mgr: { status: "running" } });
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    set("mgr", { status: "idle" });
    const event = { agent: { id: "mgr" } };
    await Promise.all([queue.turnEnded(event, paseo), queue.turnEnded(event, paseo)]);
    expect(texts(sends)).toEqual(["mgr:tools"]);
  });

  it("takes one more look when the target's turn ends while a read of it is still pending", async () => {
    const { paseo, sends, set, queue } = world({ mgr: { status: "running" } });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const slow: NoticePaseo = {
      agents: {
        ref: (id) => ({
          refresh: async () => {
            reads += 1;
            // The first read answers late, with the status from before the turn ended.
            if (reads === 1) {
              const stale = await paseo.agents.ref(id).refresh();
              await gate;
              return stale;
            }
            return paseo.agents.ref(id).refresh();
          },
          send: (text) => paseo.agents.ref(id).send(text),
        }),
      },
    };
    const pending = queue.enqueue("mgr", "BM-TOOLS", "tools", slow);
    await vi.waitFor(() => expect(reads).toBe(1));
    set("mgr", { status: "idle" });
    await queue.turnEnded({ agent: { id: "mgr" } }, slow);
    release();
    await expect(pending).resolves.toBe("sent");
    expect(texts(sends)).toEqual(["mgr:tools"]);
  });

  it("forgets everything on clear()", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ mgr: { status: "running" } });
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    queue.clear();
    expect(queue.pending("mgr")).toEqual([]);
    set("mgr", { status: "idle" });
    await turnEnded("mgr");
    expect(sends).toEqual([]);
  });

  it("holds at the send what its isHeld holds now: it leaves the queue unsent, onHeld is told, and the next notice goes at once (delivery line design §6.4)", async () => {
    const { paseo, sends, set, logs, queue, turnEnded } = world({ wrk: { status: "running" } });
    let waiting = false;
    const told: string[] = [];
    const callbacks = { onSent: (_id: string, kind: string) => told.push(`sent ${kind}`), onHeld: (_id: string, kind: string) => told.push(`held ${kind}`) };
    await expect(queue.enqueue("wrk", "BM-DELIVERY:review", "the review", paseo, callbacks, { isHeld: () => waiting })).resolves.toBe("queued");
    await queue.enqueue("wrk", "BM-STOP", "stop", paseo);
    // The running turn reported `blocked`: the gate holds the review at the send.
    waiting = true;
    set("wrk", { status: "idle" });
    await turnEnded("wrk");
    expect(texts(sends)).toEqual(["wrk:stop"]);
    expect(told).toEqual(["held BM-DELIVERY:review"]);
    expect(queue.pending("wrk")).toEqual([]);

    // Not held: it goes as ever; a throwing isHeld lets it go, with one log line.
    set("wrk", { status: "idle" });
    waiting = false;
    await expect(queue.enqueue("wrk", "BM-DELIVERY:message", "the tell", paseo, callbacks, { isHeld: () => waiting })).resolves.toBe("sent");
    set("wrk", { status: "idle" });
    await expect(
      queue.enqueue("wrk", "BM-DELIVERY:peer", "the reply", paseo, callbacks, {
        isHeld: () => {
          throw new Error("registry unreadable");
        },
      }),
    ).resolves.toBe("sent");
    expect(told).toEqual(["held BM-DELIVERY:review", "sent BM-DELIVERY:message", "sent BM-DELIVERY:peer"]);
    expect(logs).toEqual([expect.stringMatching(/^\[paseo-bm\] could not tell whether the BM-DELIVERY:peer notice is held: registry unreadable; it goes\./)]);
  });
});

type OnHandler = (event: unknown, context: { paseo: unknown; signal: AbortSignal }) => unknown;

function fakeHost() {
  const hooks = new Map<string, OnHandler[]>();
  const on = vi.fn((name: string, handler: OnHandler) => {
    hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    return () => {
      const left = (hooks.get(name) ?? []).filter((entry) => entry !== handler);
      if (left.length === 0) hooks.delete(name);
      else hooks.set(name, left);
    };
  });
  return { host: { on } as unknown as NoticeHost, on, hooks };
}

const context = (paseo: unknown) => ({ paseo, signal: new AbortController().signal });

describe("enqueueBatch: the batch kind (autonomy design §A.8)", () => {
  const batch = { name: "BM-EVENTS", compose: (lines: readonly string[]) => ["BM-EVENTS", ...lines].join("\n") };
  const item = (key: string, isCurrent?: () => boolean) => ({ key, line: `- ${key}`, ...(isCurrent === undefined ? {} : { isCurrent }) });

  it("sends the items of one call to an idle target as ONE message", async () => {
    const { paseo, sends, queue } = world({ orc: { status: "idle" } });
    await expect(queue.enqueueBatch("orc", batch, [item("a"), item("b"), item("c")], paseo)).resolves.toEqual(["sent", "sent", "sent"]);
    expect(texts(sends)).toEqual(["orc:BM-EVENTS\n- a\n- b\n- c"]);
    expect(queue.pending("orc")).toEqual([]);
  });

  it("holds N items queued while the target runs, from several calls, and sends them as one message at its idle moment", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ orc: { status: "running" } });
    for (const key of ["a", "b", "c", "d", "e"]) await expect(queue.enqueueBatch("orc", batch, [item(key)], paseo)).resolves.toEqual(["queued"]);
    expect(sends).toEqual([]);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(texts(sends)).toEqual(["orc:BM-EVENTS\n- a\n- b\n- c\n- d\n- e"]);
    // One idle moment, one message: nothing is left for a second one.
    expect(queue.pending("orc")).toEqual([]);
  });

  it("sends one message per group, one turn apart, each composed with its group; items without a group are one group (missions design §20)", async () => {
    const grouped = { name: "BM-EVENTS", compose: (lines: readonly string[], group: string) => [`BM-EVENTS ${group || "-"}`, ...lines].join("\n") };
    const { paseo, sends, set, queue, turnEnded } = world({ orc: { status: "running" } });
    await queue.enqueueBatch("orc", grouped, [{ ...item("a1"), group: "mission:A" }, { ...item("b1"), group: "mission:B" }, item("plain")], paseo);
    await queue.enqueueBatch("orc", grouped, [{ ...item("a2"), group: "mission:A" }], paseo);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(texts(sends)).toEqual(["orc:BM-EVENTS mission:A\n- a1\n- a2"]);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(texts(sends)).toEqual(["orc:BM-EVENTS mission:A\n- a1\n- a2", "orc:BM-EVENTS mission:B\n- b1", "orc:BM-EVENTS -\n- plain"]);
    expect(queue.pending("orc")).toEqual([]);
  });

  it("a group holding a first item goes before every older notice of the target (missions design §20: a danger wake)", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ orc: { status: "running" } });
    await queue.enqueue("orc", "BM-ANSWER", "BM-ANSWER older", paseo);
    await queue.enqueueBatch("orc", batch, [{ ...item("review"), group: "mission:A" }], paseo);
    await queue.enqueueBatch("orc", batch, [{ ...item("danger"), group: "project:wks", first: true }], paseo);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(texts(sends)).toEqual(["orc:BM-EVENTS\n- danger"]);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(texts(sends)[1]).toBe("orc:BM-ANSWER older");
  });

  it("a single notice queued first goes before every older notice, the oldest first one first (delivery line design §6.6)", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ wkr: { status: "running" } });
    await queue.enqueue("wkr", "BM-DELIVERY", "BM-DELIVERY older", paseo);
    await queue.enqueue("wkr", "BM-STATE", "BM-STATE brief", paseo, undefined, { first: true });
    await queue.enqueue("wkr", "BM-ROLLOVER", "BM-ROLLOVER now", paseo, undefined, { first: true });
    expect(queue.pending("wkr").map((notice) => notice.kind)).toEqual(["BM-DELIVERY", "BM-STATE", "BM-ROLLOVER"]);
    for (let n = 0; n < 3; n += 1) {
      set("wkr", { status: "idle" });
      await turnEnded("wkr");
    }
    expect(texts(sends)).toEqual(["wkr:BM-STATE brief", "wkr:BM-ROLLOVER now", "wkr:BM-DELIVERY older"]);
    expect(queue.pending("wkr")).toEqual([]);
  });

  it("never sends into a running turn: the batch waits while the target still reads running at its turn end", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ orc: { status: "running" } });
    await queue.enqueueBatch("orc", batch, [item("a")], paseo);
    await turnEnded("orc");
    expect(sends).toEqual([]);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(texts(sends)).toEqual(["orc:BM-EVENTS\n- a"]);
  });

  it("drops an item whose subject settled before delivery, and sends nothing when every item settled", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ orc: { status: "running" } });
    let open = true;
    await queue.enqueueBatch("orc", batch, [item("settles", () => open), item("stays", () => true)], paseo);
    open = false;
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(texts(sends)).toEqual(["orc:BM-EVENTS\n- stays"]);

    set("orc", { status: "running" });
    await queue.enqueueBatch("orc", batch, [item("gone", () => false)], paseo);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(sends).toHaveLength(1);
    expect(queue.pending("orc")).toEqual([]);
  });

  it("counts a throwing isCurrent as settled, with one log line", async () => {
    const { paseo, sends, logs, queue } = world({ orc: { status: "idle" } });
    const outcomes = await queue.enqueueBatch(
      "orc",
      batch,
      [
        item("broken", () => {
          throw new Error("store unreadable");
        }),
        item("fine"),
      ],
      paseo,
    );
    expect(outcomes).toEqual(["dropped", "sent"]);
    expect(texts(sends)).toEqual(["orc:BM-EVENTS\n- fine"]);
    expect(logs).toEqual([expect.stringMatching(/^\[paseo-bm\] could not tell whether the BM-EVENTS:broken notice is still current: store unreadable/)]);
  });

  it("holds a batch item at the send on its own: the others of its message go (delivery line design §6.4)", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ wrk: { status: "running" } });
    const held: string[] = [];
    await queue.enqueueBatch(
      "wrk",
      batch,
      [
        { key: "a", line: "- a", isHeld: () => true, callbacks: { onHeld: (_id, kind) => held.push(kind) } },
        { key: "b", line: "- b", isHeld: () => false },
      ],
      paseo,
    );
    set("wrk", { status: "idle" });
    await turnEnded("wrk");
    expect(texts(sends)).toEqual(["wrk:BM-EVENTS\n- b"]);
    expect(held).toEqual(["BM-EVENTS:a"]);
    expect(queue.pending("wrk")).toEqual([]);
  });

  it("replaces a queued item of the same key, and keeps other notices one idle moment apart", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ orc: { status: "running" } });
    await queue.enqueue("orc", "ask:1", "the owner asks", paseo);
    await queue.enqueueBatch("orc", batch, [item("a"), item("b")], paseo);
    await expect(queue.enqueueBatch("orc", batch, [{ key: "a", line: "- a again" }], paseo)).resolves.toEqual(["queued"]);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    // The older notice first; the batch at its next idle moment.
    expect(texts(sends)).toEqual(["orc:the owner asks"]);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(texts(sends)).toEqual(["orc:the owner asks", "orc:BM-EVENTS\n- b\n- a again"]);
  });

  it("goes on to the next notice at once when a whole batch settled", async () => {
    const { paseo, sends, set, queue, turnEnded } = world({ orc: { status: "running" } });
    await queue.enqueueBatch("orc", batch, [item("gone", () => false)], paseo);
    await queue.enqueue("orc", "ask:1", "the owner asks", paseo);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(texts(sends)).toEqual(["orc:the owner asks"]);
  });

  it("tells the batch which items went out, and the target's next turn end once per message, oldest first (A-7)", async () => {
    const { paseo, set, queue, turnEnded, failing, logs } = world({ orc: { status: "idle" }, mgr: { status: "idle" } });
    const told: string[] = [];
    const observed = {
      ...batch,
      onSent: (targetId: string, keys: readonly string[]) => told.push(`sent ${targetId} ${keys.join(",")}`),
      onTurnEnded: (targetId: string) => told.push(`ended ${targetId}`),
    };
    await queue.enqueueBatch("orc", observed, [item("a"), item("gone", () => false), item("b")], paseo);
    expect(told).toEqual(["sent orc a,b"]);
    // Another agent's turn end is not the target's.
    await turnEnded("mgr");
    expect(told).toEqual(["sent orc a,b"]);
    // The next batch waits for the running turn; its turn end first ends the first message, then sends the second.
    await queue.enqueueBatch("orc", observed, [item("c")], paseo);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(told).toEqual(["sent orc a,b", "ended orc", "sent orc c"]);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    await turnEnded("orc");
    expect(told).toEqual(["sent orc a,b", "ended orc", "sent orc c", "ended orc"]);

    // A message that could not be sent is neither sent nor ended; a throwing observer is one log line.
    failing.add("BM-EVENTS\n- d");
    await queue.enqueueBatch("orc", observed, [item("d")], paseo);
    await turnEnded("orc");
    expect(told).toHaveLength(4);
    const throwing = { ...batch, onSent: () => { throw new Error("store unreadable"); } };
    await expect(queue.enqueueBatch("orc", throwing, [item("e")], paseo)).resolves.toEqual(["sent"]);
    expect(logs.some((line) => /after sending the BM-EVENTS \(1\) notice to orc: store unreadable/.test(line))).toBe(true);
  });

  it("hands the turn end's handle to the batch and waits for it before delivering the next message (change-007 C6)", async () => {
    const { paseo, set, queue, turnEnded, logs } = world({ orc: { status: "idle" } });
    const told: string[] = [];
    let handle: unknown = null;
    const observed = {
      ...batch,
      onSent: (_targetId: string, keys: readonly string[]) => told.push(`sent ${keys.join(",")}`),
      onTurnEnded: async (targetId: string, received?: unknown) => {
        handle = received;
        await new Promise((resolve) => setTimeout(resolve, 5));
        told.push(`ended ${targetId}`);
      },
    };
    await queue.enqueueBatch("orc", observed, [item("a")], paseo);
    await queue.enqueueBatch("orc", observed, [item("b")], paseo);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(handle).toBe(paseo);
    expect(told).toEqual(["sent a", "ended orc", "sent b"]);
    // A rejection is one log line, and the next message still goes.
    const rejecting = { ...batch, onTurnEnded: async () => Promise.reject(new Error("snapshot unreadable")) };
    await queue.enqueueBatch("orc", rejecting, [item("c")], paseo);
    set("orc", { status: "idle" });
    await turnEnded("orc");
    set("orc", { status: "idle" });
    await turnEnded("orc");
    expect(logs.some((line) => /after the turn end of orc \(BM-EVENTS\): snapshot unreadable/.test(line))).toBe(true);
  });

  it("refuses bad input without throwing", async () => {
    const { paseo, sends, logs, queue } = world({ orc: { status: "idle" } });
    await expect(queue.enqueueBatch("", batch, [item("a")], paseo)).resolves.toEqual(["dropped"]);
    await expect(queue.enqueueBatch("orc", batch, [{ key: "", line: "x" }, item("b")], paseo)).resolves.toEqual(["dropped", "sent"]);
    expect(texts(sends)).toEqual(["orc:BM-EVENTS\n- b"]);
    expect(logs).toHaveLength(2);
  });
});

describe("registerNoticeQueue", () => {
  it("rides on the turn_ended hook registered through its host, after that hook's handler", async () => {
    const { paseo, sends, set, queue } = world({ mgr: { status: "running" } });
    const { host, on, hooks } = fakeHost();
    const registration = registerNoticeQueue(host, queue);
    const order: string[] = [];
    const remove = registration.host.on!("agent.turn_ended", async () => {
      order.push(`handler saw ${sends.length} sends`);
    });
    expect(on).toHaveBeenCalledTimes(1);
    expect(hooks.get("agent.turn_ended")).toHaveLength(1);

    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    set("mgr", { status: "idle" });
    await hooks.get("agent.turn_ended")![0]!({ agent: { id: "mgr" } }, context(paseo));
    expect(order).toEqual(["handler saw 0 sends"]);
    expect(texts(sends)).toEqual(["mgr:tools"]);

    remove();
    expect(hooks.size).toBe(0);
  });

  it("passes every other registration through untouched", () => {
    const { host, on, hooks } = fakeHost();
    const registration = registerNoticeQueue(host, createNoticeQueue());
    const handler = vi.fn();
    registration.host.on!("agent.created", handler);
    expect(on).toHaveBeenCalledWith("agent.created", handler);
    expect(hooks.get("agent.created")).toEqual([handler]);
  });

  it("still delivers when the handler it rides on fails, and lets that failure through unchanged", async () => {
    const { paseo, sends, set, queue } = world({ mgr: { status: "running" } });
    const { host, hooks } = fakeHost();
    registerNoticeQueue(host, queue).host.on!("agent.turn_ended", async () => {
      throw new Error("handler broke");
    });
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    set("mgr", { status: "idle" });
    await expect(Promise.resolve(hooks.get("agent.turn_ended")![0]!({ agent: { id: "mgr" } }, context(paseo)))).rejects.toThrow(
      "handler broke",
    );
    expect(texts(sends)).toEqual(["mgr:tools"]);
  });

  it("remove() detaches the queue and forgets what it holds", async () => {
    const { paseo, sends, set, queue } = world({ mgr: { status: "running" } });
    const { host, hooks } = fakeHost();
    const registration = registerNoticeQueue(host, queue);
    registration.host.on!("agent.turn_ended", () => {});
    await queue.enqueue("mgr", "BM-TOOLS", "tools", paseo);
    registration.remove();
    expect(queue.pending("mgr")).toEqual([]);
    await queue.enqueue("mgr", "BM-SETTINGS", "settings", paseo);
    set("mgr", { status: "idle" });
    await hooks.get("agent.turn_ended")![0]!({ agent: { id: "mgr" } }, context(paseo));
    expect(sends).toEqual([]);
  });

  it("hands back a host without on() unchanged; enqueue still reaches an idle target", async () => {
    const { paseo, sends, queue } = world({ mgr: { status: "idle" } });
    const bare: NoticeHost = {};
    const registration = registerNoticeQueue(bare, queue);
    expect(registration.host).toBe(bare);
    expect(() => registration.remove()).not.toThrow();
    await expect(queue.enqueue("mgr", "BM-TOOLS", "tools", paseo)).resolves.toBe("sent");
    expect(texts(sends)).toEqual(["mgr:tools"]);
  });
});

describe("the server entry", () => {
  it("delivers the shared queue at a turn end without adding a lifecycle hook, and clears it on cleanup", async () => {
    noticeQueue.clear();
    const hooks = new Map<string, OnHandler[]>();
    const on = vi.fn((name: string, handler: OnHandler) => {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
      return () => {
        const left = (hooks.get(name) ?? []).filter((entry) => entry !== handler);
        if (left.length === 0) hooks.delete(name);
        else hooks.set(name, left);
      };
    });
    const server = { handle: vi.fn(), registerSettings: vi.fn(), before: vi.fn(() => () => {}), on };
    const cleanup = contribute(server as unknown as Parameters<typeof contribute>[0]);
    // Unchanged by the queue: stop propagation, BM-FORMAT, the collector and
    // (delta 20260921 §4.4.4) the fallback detection.
    expect(hooks.get("agent.turn_ended")).toHaveLength(4);

    // A non-bm agent, so every other hook ignores the turn end without touching Paseo.
    const { paseo, sends, set } = world({ "agent-1": { status: "running" } });
    await expect(enqueue("agent-1", "BM-TOOLS", "tools", paseo)).resolves.toBe("queued");
    set("agent-1", { status: "idle" });
    const event = {
      agent: { id: "agent-1", provider: "claude", workspaceId: "ws-1", parentAgentId: null, cwd: "/repo", title: null },
      turnId: "t-1",
      outcome: { kind: "completed" },
      timeline: [],
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const handler of hooks.get("agent.turn_ended")!) {
        await expect(Promise.resolve(handler(event, context(paseo)))).resolves.toBeUndefined();
      }
    } finally {
      warn.mockRestore();
    }
    expect(texts(sends)).toEqual(["agent-1:tools"]);

    set("agent-1", { status: "running" });
    await enqueue("agent-1", "BM-SETTINGS", "settings", paseo);
    cleanup();
    expect(hooks.size).toBe(0);
    expect(noticeQueue.pending("agent-1")).toEqual([]);
  });
});

/**
 * The owner's words steered into a running Worker's turn (delivery line
 * design §19.5, §19.9; WP-11.6). A fake handle: scripted snapshots with a
 * provider and Paseo's `activeTurn`, a record of every send and its options.
 * A steer keeps the turn id unless the fake is told Paseo replaces the turn.
 */
describe("steer (delivery line design §19.5)", () => {
  type SteerAgent = { status: string; provider: string; activeTurn?: { turnId: string } | null; archivedAt?: string | null };
  const BASES: Record<string, string> = { "bm-worker": "claude", "bm-worker-fallback-1": "codex", "bm-worker-fallback-2": "opencode", "bm-reviewer": "claude" };

  function steerWorld(initial: Record<string, SteerAgent>, options: { replaces?: boolean; failSend?: boolean } = {}) {
    const agents = new Map(Object.entries(initial).map(([id, agent]) => [id, { ...agent }]));
    const sends: Array<{ id: string; text: string; options: unknown }> = [];
    let turns = 0;
    const paseo: NoticePaseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => {
            const agent = agents.get(id);
            return agent === undefined ? null : { agent: { ...agent } };
          },
          send: async (text: string, sendOptions?: unknown) => {
            if (options.failSend === true) throw new Error("daemon said no");
            sends.push({ id, text, options: sendOptions });
            const agent = agents.get(id)!;
            const steer = (sendOptions as { activeTurnBehavior?: string } | undefined)?.activeTurnBehavior === "steer";
            // Paseo: a steer the provider takes joins the turn; anything else starts a new turn.
            if (!steer || options.replaces === true) agents.set(id, { ...agent, status: "running", activeTurn: { turnId: `turn-new-${++turns}` } });
          },
        }),
      },
    };
    const logs: string[] = [];
    let ids = 0;
    const queue = createNoticeQueue({
      log: (message) => logs.push(message),
      now: () => new Date("2026-10-25T10:00:00.000Z"),
      newMessageId: () => `msg-${++ids}`,
      baseOf: async (_paseo, provider) => (provider === null || provider === undefined ? null : (BASES[provider.split("/")[0]!] ?? null)),
    });
    const set = (id: string, change: Partial<SteerAgent>) => agents.set(id, { ...agents.get(id)!, ...change });
    const turnEnded = (id: string) =>
      queue.turnEnded({ agent: { id, workspaceId: "ws-1", parentAgentId: null, provider: "bm-worker", cwd: "/repo", title: null }, turnId: "t", outcome: { kind: "completed" }, timeline: [] }, paseo);
    return { paseo, sends, logs, queue, set, turnEnded };
  }

  const running = (provider = "bm-worker", turnId = "turn-1"): SteerAgent => ({ status: "running", provider, activeTurn: { turnId } });

  it("steers the owner's words into a running Claude Worker's turn when every guard holds", async () => {
    const { paseo, sends, logs, queue } = steerWorld({ wrk: running() });
    const told: Array<[string, unknown]> = [];
    const outcome = await queue.enqueue(
      "wrk",
      "message:out-1",
      "Continue req-1.\nUse the blue button.",
      paseo,
      { onSteered: (_id, _kind, result) => told.push(["steered", result]), onSent: () => told.push(["sent", null]) },
      { steer: true },
    );
    expect(outcome).toBe("steered");
    expect(sends).toEqual([{ id: "wrk", text: "Continue req-1.\nUse the blue button.", options: { messageId: "msg-1", activeTurnBehavior: "steer" } }]);
    const result: SteerResult = { at: "2026-10-25T10:00:00.000Z", messageId: "msg-1", replaced: false, turnBefore: "turn-1", turnAfter: "turn-1" };
    expect(told).toEqual([["steered", result], ["sent", null]]);
    expect(queue.pending("wrk")).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("steers into a Codex Worker (a fallback alias) as well", async () => {
    const { paseo, sends, queue } = steerWorld({ wrk: running("bm-worker-fallback-1/gpt-5") });
    await expect(queue.enqueue("wrk", "message:out-1", "Stop after the tests.", paseo, undefined, { steer: true })).resolves.toBe("steered");
    expect(sends.map((send) => send.options)).toEqual([{ messageId: "msg-1", activeTurnBehavior: "steer" }]);
  });

  it.each<[string, SteerAgent, string]>([
    ["a Reviewer", running("bm-reviewer"), "words"],
    ["a Worker whose base is not Claude or Codex", running("bm-worker-fallback-2"), "words"],
    ["a provider whose base is not known", running("bm-worker-fallback-3"), "words"],
    ["a turn with no id", { status: "running", provider: "bm-worker", activeTurn: null }, "words"],
    ["an older daemon that shows no activeTurn", { status: "running", provider: "bm-worker" }, "words"],
    ["an initializing Worker", { status: "initializing", provider: "bm-worker", activeTurn: { turnId: "turn-1" } }, "words"],
    ["a text that starts with /", running(), "  /compact now"],
  ])("queues for the turn end, never steering, to %s", async (_name, agent, text) => {
    const { paseo, sends, queue, set, turnEnded } = steerWorld({ wrk: agent });
    await expect(queue.enqueue("wrk", "message:out-1", text, paseo, undefined, { steer: true })).resolves.toBe("queued");
    expect(sends).toEqual([]);
    expect(queue.pending("wrk")).toEqual([{ kind: "message:out-1", text }]);
    // At the turn end it goes as every other notice: a plain send, no steer.
    set("wrk", { status: "idle", activeTurn: null });
    await turnEnded("wrk");
    expect(sends).toEqual([{ id: "wrk", text, options: undefined }]);
  });

  it("never steers without the steer option", async () => {
    const { paseo, sends, queue } = steerWorld({ wrk: running() });
    await expect(queue.enqueue("wrk", "message:out-1", "words", paseo)).resolves.toBe("queued");
    expect(sends).toEqual([]);
  });

  it("sends to an idle Worker as today: a plain send, no steer", async () => {
    const { paseo, sends, queue } = steerWorld({ wrk: { status: "idle", provider: "bm-worker", activeTurn: null } });
    const told: string[] = [];
    await expect(queue.enqueue("wrk", "message:out-1", "words", paseo, { onSteered: () => told.push("steered"), onSent: () => told.push("sent") }, { steer: true })).resolves.toBe("sent");
    expect(sends).toEqual([{ id: "wrk", text: "words", options: undefined }]);
    expect(told).toEqual(["sent"]);
  });

  it("answers turn-replaced, tells the sender and logs one line when the turn id changed across the send", async () => {
    const { paseo, sends, logs, queue } = steerWorld({ wrk: running() }, { replaces: true });
    const results: SteerResult[] = [];
    const sent: string[] = [];
    const outcome = await queue.enqueue("wrk", "message:out-1", "words", paseo, { onSteered: (_id, _kind, result) => results.push(result), onSent: (id) => sent.push(id) }, { steer: true });
    expect(outcome).toBe("turn-replaced");
    expect(sends).toHaveLength(1);
    expect(results).toEqual([{ at: "2026-10-25T10:00:00.000Z", messageId: "msg-1", replaced: true, turnBefore: "turn-1", turnAfter: "turn-new-1" }]);
    expect(sent).toEqual(["wrk"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^\[paseo-bm\] Paseo replaced wrk's running turn \(turn-1 → turn-new-1\)/);
  });

  it("goes ahead of what is queued for the Worker, which still waits for the turn end", async () => {
    const { paseo, sends, queue } = steerWorld({ wrk: running() });
    await expect(queue.enqueue("wrk", "report:out-0", "a report", paseo)).resolves.toBe("queued");
    await expect(queue.enqueue("wrk", "message:out-1", "words", paseo, undefined, { steer: true })).resolves.toBe("steered");
    expect(sends.map((send) => send.text)).toEqual(["words"]);
    expect(queue.pending("wrk")).toEqual([{ kind: "report:out-0", text: "a report" }]);
  });

  it("drops the notice and tells the sender when the steer's send fails", async () => {
    const { paseo, logs, queue } = steerWorld({ wrk: running() }, { failSend: true });
    const dropped: string[] = [];
    await expect(queue.enqueue("wrk", "message:out-1", "words", paseo, { onDropped: (_id, _kind, reason) => dropped.push(reason) }, { steer: true })).resolves.toBe("dropped");
    expect(dropped).toEqual(["the send failed: daemon said no"]);
    expect(logs).toHaveLength(1);
    expect(queue.pending("wrk")).toEqual([]);
  });

  it("steerRefusalOf names the first guard that fails; turnIdOf reads Paseo's activeTurn", () => {
    expect(STEER_PROVIDERS).toEqual(["claude", "codex"]);
    expect(steerRefusalOf(running(), "words", "claude")).toBeNull();
    expect(steerRefusalOf(running("bm-manager"), "words", "claude")).toBe("the target is not a Worker");
    expect(steerRefusalOf(running(), "words", "opencode")).toMatch(/is not Claude or Codex/);
    expect(steerRefusalOf({ ...running(), status: "idle" }, "words", "codex")).toBe("it is not in a running turn");
    expect(steerRefusalOf({ ...running(), activeTurn: { turnId: " " } }, "words", "codex")).toMatch(/no foreground turn id/);
    expect(steerRefusalOf(running(), "/review", "codex")).toBe("the text starts with /");
    expect(turnIdOf({ activeTurn: { turnId: "t-9" } })).toBe("t-9");
    expect(turnIdOf({})).toBeNull();
    expect(turnIdOf(null)).toBeNull();
  });
});
