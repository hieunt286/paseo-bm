import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runLinePass, type LinePassJobs } from "../plugin/server/line-pass";
import { createMissionStore } from "../plugin/server/mission-store";
import { dataFolder, removeDataFolders } from "./helpers/data-folder";

/**
 * The minute pass over the mission lines (delivery line design §4.9, §19.2,
 * §19.3; ADR-053 decision 1): the three jobs the retired governor's pass ran —
 * waiting lane merges retried, the lines read again, lane overlaps told to the
 * Main — run from the stall watcher's `beforePass`, with the governor's
 * arguments, in its order. Temporary data folders and recording fakes only.
 */

const NOW = new Date("2026-12-03T10:00:00.000Z");

afterEach(() => removeDataFolders());

/** Recording fakes of the three jobs; `fail` names the one that throws. */
function recordingJobs(fail: keyof LinePassJobs | null = null) {
  const calls: Array<[keyof LinePassJobs, string, Record<string, unknown>]> = [];
  const job =
    (name: keyof LinePassJobs) =>
    async (home: string, deps?: object): Promise<void> => {
      calls.push([name, home, { ...(deps as Record<string, unknown>) }]);
      if (fail === name) throw new Error(`${name} broke`);
    };
  const jobs: LinePassJobs = { retryPendingMerges: job("retryPendingMerges"), refreshLines: job("refreshLines"), checkLaneOverlaps: job("checkLaneOverlaps") };
  return { jobs, calls };
}

function openMission(home: string, code = "PAY"): string {
  const made = createMissionStore(home, { now: () => NOW }).create({ code, name: code, goal: "Ship it.", repos: ["wks_shop"], createdBy: "owner", mainId: `main-${code}` });
  if (!made.ok) throw new Error(made.reasons.join("; "));
  return made.mission.missionId;
}

describe("the minute pass over the mission lines (ADR-053 decision 1: the governor's jobs kept)", () => {
  it("retries the waiting lane merges, reads the lines, then checks the lane overlaps, with the governor's arguments", async () => {
    const home = dataFolder("bm-line-pass-");
    openMission(home);
    const { jobs, calls } = recordingJobs();
    const paseo = { workspaces: { list: async () => ({ entries: [] }) } };
    const now = () => NOW;
    const log = (): void => {};

    await runLinePass(home, { paseo, now, log, jobs });

    expect(calls).toEqual([
      ["retryPendingMerges", home, { now, log }],
      ["refreshLines", home, { now, paseo, log }],
      ["checkLaneOverlaps", home, { now, log, paseo }],
    ]);
  });

  it("runs nothing while no mission is open", async () => {
    const home = dataFolder("bm-line-pass-");
    const { jobs, calls } = recordingJobs();
    await runLinePass(home, { paseo: null, log: () => {}, jobs });
    const missionId = openMission(home);
    const closed = createMissionStore(home, { now: () => NOW }).update(missionId, (mission) => ({ ...mission, state: "closed", closedAt: NOW.toISOString() }));
    expect(closed.ok).toBe(true);
    await runLinePass(home, { paseo: null, log: () => {}, jobs });
    expect(calls).toEqual([]);
  });

  it("never throws: a job that fails costs one log line", async () => {
    const home = dataFolder("bm-line-pass-");
    openMission(home);
    const { jobs, calls } = recordingJobs("retryPendingMerges");
    const logs: string[] = [];
    await expect(runLinePass(home, { paseo: null, log: (message) => logs.push(message), jobs })).resolves.toBeUndefined();
    expect(calls.map(([name]) => name)).toEqual(["retryPendingMerges"]);
    expect(logs).toEqual(["[paseo-bm] the pass over the mission lines failed: retryPendingMerges broke"]);
  });

  it("runs the real jobs by default, never throwing on an open mission with no lane", async () => {
    const home = dataFolder("bm-line-pass-");
    openMission(home);
    const logs: string[] = [];
    await expect(runLinePass(home, { paseo: null, now: () => NOW, log: (message) => logs.push(message) })).resolves.toBeUndefined();
    expect(logs).toEqual([]);
  });

  it("is what the stall watcher's beforePass runs in the server entry", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "plugin", "index.server.ts"), "utf8");
    const beforePass = source.slice(source.indexOf("beforePass: async (handle) => {"), source.indexOf("onWaitsSettled:"));
    expect(beforePass).toContain("await runLinePass(home, { paseo: handle,");
    // The governor's jobs run nowhere else in the entry.
    for (const job of ["retryPendingMerges", "refreshLines", "checkLaneOverlaps"]) expect(source).not.toContain(job);
  });
});
