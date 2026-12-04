/**
 * The facts the authority resolver reads (ADR-053 decision 3,
 * `shared/authority.ts`), from the data folder: the rosters' request index
 * and each mission's switch (`mission-autonomy-store.ts`). The repo policy is
 * not read. A mission's switch is read once per call to `authorityFactsOf`.
 * Never throws: a store that cannot be read is the safe side (no mission, the
 * owner answers all).
 */
import type { AnswerSwitch } from "../shared/autonomy";
import type { AuthorityFacts } from "../shared/authority";
import { createMissionAutonomyStore } from "./mission-autonomy-store";
import { requestIndexOf } from "./mission-roster";

/** The resolver's facts for the data folder `home`. Never throws. */
export function authorityFactsOf(home: string, log: (message: string) => void = () => {}): AuthorityFacts {
  const switches = createMissionAutonomyStore(home);
  const read = new Map<string, AnswerSwitch>();
  return {
    missionOf: (requestId) => {
      if (requestId === null) return null;
      try {
        return requestIndexOf(home, requestId)?.missionId ?? null;
      } catch (error) {
        log(`[paseo-bm] the authority resolver could not read the mission of ${requestId}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    },
    answersOf: (missionId) => {
      const known = read.get(missionId);
      if (known !== undefined) return known;
      const answers = switches.switchOf(missionId);
      read.set(missionId, answers);
      return answers;
    },
  };
}
