import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pluginSentBeside } from "../plugin/server/collector";
import { createCompactionStore } from "../plugin/server/compaction-store";
import { LIVE_MAX_PAGES, LIVE_PAGE_LIMIT, readTimelinePages, type LiveTimelinePaseo } from "../plugin/server/live-timeline";
import { fakePaseo } from "./helpers/fake-paseo";

/**
 * Reading an agent's own timeline back from Paseo, newest page first
 * (`readTimelinePages`), the way the server's readers of a timeline do.
 */
const typed = (text: string) => ({ type: "user_message", text, messageId: "m", clientMessageId: "c" });
const relayed = (text: string) => ({ type: "user_message", text, messageId: "m" });

/** The shared fake SDK with each agent's timeline, its pages listed newest first as Paseo 0.8 serves them back from the tail. */
const daemonWith = (pages: Record<string, Array<Array<{ item: unknown; timestamp: string }>>>) =>
  fakePaseo<LiveTimelinePaseo>({ timelines: Object.fromEntries(Object.entries(pages).map(([id, list]) => [id, { pages: [...list].reverse() }])) });

const OPTIONS = { pages: LIVE_MAX_PAGES, limit: LIVE_PAGE_LIMIT };

describe("reading an agent's timeline", () => {
  it("pages back to the start, handing each page's entries over", async () => {
    const { paseo, refetches } = daemonWith({
      w1: [
        [{ item: typed("dùng cột amount_xu"), timestamp: "2026-09-16T08:40:00.000Z" }],
        [
          { item: typed("first"), timestamp: "2026-09-16T08:20:00.000Z" },
          { item: relayed("TIẾP TỤC — req-X"), timestamp: "2026-09-16T08:30:00.000Z" },
        ],
      ],
    });
    const seen: string[] = [];
    const read = await readTimelinePages(paseo, "w1", OPTIONS, (entries) => {
      for (const entry of entries) seen.push((entry.item as { text: string }).text);
    });
    expect(read).toBe(3);
    // The newest page first; each page oldest first, as Paseo returns it.
    expect(seen).toEqual(["dùng cột amount_xu", "first", "TIẾP TỤC — req-X"]);
    expect(refetches.map((call) => call.options.direction)).toEqual(["tail", "before"]);
  });

  it("stops after a bounded number of pages", async () => {
    const endless = Array.from({ length: LIVE_MAX_PAGES + 10 }, () => [
      { item: relayed("x"), timestamp: "2026-09-16T08:00:00.000Z" },
    ]);
    const { paseo, refetches } = daemonWith({ w1: endless });
    await readTimelinePages(paseo, "w1", OPTIONS, () => undefined);
    expect(refetches).toHaveLength(LIVE_MAX_PAGES);
  });

  it("reads nothing for an agent it cannot read, or a host without timeline access", async () => {
    const fake = daemonWith({});
    fake.handle("gone").timeline.refetch.mockRejectedValue(new Error("unknown agent"));
    expect(await readTimelinePages(fake.paseo, "gone", OPTIONS, () => undefined)).toBe(0);
    expect(await readTimelinePages(fakePaseo<LiveTimelinePaseo>({ omit: ["agents.ref"] }).paseo, "w1", OPTIONS, () => undefined)).toBe(0);
  });
});

describe("the send log a timeline is read against (pluginSentBeside)", () => {
  it("knows the plugin's own /compact by agent and time; the owner's own /compact stays theirs (autonomy design §G.5)", () => {
    const home = mkdtempSync(join(tmpdir(), "bm-live-sent-"));
    try {
      // The plugin's send log, written just before it sent w1 its /compact.
      createCompactionStore(home, { now: () => new Date("2026-09-30T08:00:00.000Z") }).logSend("w1", "/compact", "cmp-1");
      const sent = pluginSentBeside({ tracesDir: join(home, "traces") });
      expect(sent("w1", "/compact", "2026-09-30T08:00:02.000Z")).toBe(true);
      // The same text typed to an agent the plugin sent nothing.
      expect(sent("w2", "/compact", "2026-09-30T08:00:02.000Z")).toBe(false);
      // The same text again, hours later: past the log entry's window, so the owner's.
      expect(sent("w1", "/compact", "2026-09-30T11:00:00.000Z")).toBe(false);
      // Without a trace store there is no send log.
      expect(pluginSentBeside(null)("w1", "/compact", "2026-09-30T08:00:02.000Z")).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
