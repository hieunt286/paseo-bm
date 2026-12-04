/**
 * The mission lines' minute pass (delivery line design §4.9, §19.2, §19.3):
 * the three jobs the retired governor's pass ran for the open missions
 * (ADR-053 decision 1), run from the stall watcher's `beforePass`
 * (`index.server.ts`), about once a minute, in the governor's order:
 *
 * 1. `retryPendingMerges` (`lane-merge.ts`): a lane's merge git refused
 *    (`mergePending`) is tried again, at most every `MERGE_RETRY_MS`;
 * 2. `refreshLines` (`line-watch.ts`): each placement's line is read again,
 *    at most once a minute, for the mission state;
 * 3. `checkLaneOverlaps` (`lane-overlap.ts`): two lanes of one repo changing
 *    the same files are told to the Main (`BM-SIGNAL overlap`).
 *
 * Nothing runs while no mission is open. Never throws: each job logs its own
 * failure, and anything else costs one log line.
 */
import { retryPendingMerges } from "./lane-merge";
import { checkLaneOverlaps } from "./lane-overlap";
import { refreshLines, type LinePaseo } from "./line-watch";
import { createMissionStore } from "./mission-store";
import type { NoticePaseo } from "./notice-queue";
import { errorText } from "./rpc-kit";

/** The jobs of the pass. */
export interface LinePassJobs {
  retryPendingMerges: typeof retryPendingMerges;
  refreshLines: typeof refreshLines;
  checkLaneOverlaps: typeof checkLaneOverlaps;
}

export interface LinePassDeps {
  /** The Paseo handle the stall pass brought. */
  paseo: unknown;
  now?: () => Date;
  log?: (message: string) => void;
  /** The jobs; the real ones by default (tests replace them). */
  jobs?: Partial<LinePassJobs>;
}

const JOBS: LinePassJobs = { retryPendingMerges, refreshLines, checkLaneOverlaps };

/** Runs the three jobs for the open missions of the data folder `home` (see the module comment). Never throws. */
export async function runLinePass(home: string, deps: LinePassDeps): Promise<void> {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const now = deps.now ?? (() => new Date());
  const jobs: LinePassJobs = { ...JOBS, ...deps.jobs };
  try {
    if (!createMissionStore(home).list().some((entry) => entry.state === "open")) return;
    // Delivery line design §19.2: a lane's merge git refused is tried again, at most every 10 minutes.
    await jobs.retryPendingMerges(home, { now, log });
    // Delivery line design §4.9: the lines are read here, at most once a minute each.
    await jobs.refreshLines(home, { now, paseo: deps.paseo as LinePaseo, log });
    // Delivery line design §19.3: two lanes of one repo changing the same files are told to the Main.
    await jobs.checkLaneOverlaps(home, { now, log, paseo: deps.paseo as NoticePaseo });
  } catch (error) {
    log(`[paseo-bm] the pass over the mission lines failed: ${errorText(error)}`);
  }
}
