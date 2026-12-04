import { z } from "zod";
import type { DecisionClass } from "./decisions";

/**
 * Who answers a mission's Workers' questions (ADR-053 decision 3): the
 * mission's **switch** (`owner`, `technical`, `effects`), stored as the
 * mission's cells in `<data folder>/missions/autonomy.json`
 * (`server/mission-autonomy-store.ts`) so 0.9.0 reads it back as its mission
 * level, and read from a mission stored by 0.9.0 by the conversion
 * (`answerSwitchOf`) with no write.
 *
 * The per-project autonomy policy that came before — the class matrix, the
 * prediction (challenger) and shadow modes, the levels per project, the
 * agreement ledger and owner precedents — is retired (ADR-053 decision 3):
 * nothing writes `<data folder>/autonomy/` any more, and only its
 * `policy.json` is read, once, to settle where new missions start
 * (`mission-autonomy-store.ts` `answerSwitchOfRepoPolicy`); it stays until the
 * owner's cleanup deletes it with the rest of the data folder's items.
 *
 * This module is `shared/`, so it stays free of Node and React Native imports.
 */

// ---------------------------------------------------------------------------
// The mission level (missions design §2.4, §8; ADR-029).
// ---------------------------------------------------------------------------

/** What a mission's Main may do on its own, beside the repo level (§2.4). */
export const MISSION_CLASSES = ["proceed", "staffing", "scope-repo", "answer-technical", "answer-effects", "split"] as const;
export const missionClassSchema = z.enum(MISSION_CLASSES);
export type MissionClass = z.infer<typeof missionClassSchema>;
export const MISSION_LEVELS = [0, 1, 2, 3, 4] as const;
export type MissionLevel = (typeof MISSION_LEVELS)[number];
/** Q-200, the owner's answer of 2026-10-09: a new mission goes on to next steps and creates Workers. */
export const DEFAULT_MISSION_LEVEL: MissionLevel = 2;

/** The classes each level delegates (§2.4); every level holds the ones below it. */
export const MISSION_LEVEL_CLASSES: Readonly<Record<MissionLevel, readonly MissionClass[]>> = {
  0: [],
  1: ["proceed"],
  2: ["proceed", "staffing"],
  3: ["proceed", "staffing", "answer-technical"],
  4: ["proceed", "staffing", "answer-technical", "answer-effects", "scope-repo", "split"],
};

export const missionCellSchema = z.object({ mode: z.enum(["owner", "delegate"]), at: z.string() });
export type MissionCell = z.infer<typeof missionCellSchema>;
export const missionAutonomySchema = z.object({
  level: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  cells: z.object(Object.fromEntries(MISSION_CLASSES.map((name) => [name, missionCellSchema])) as Record<MissionClass, typeof missionCellSchema>),
});
export type MissionAutonomy = z.infer<typeof missionAutonomySchema>;

/** The classes whose questions the mission cell `answer-technical` covers (§8 rule 3); every other class is `answer-effects`'. */
export const TECHNICAL_ANSWER_CLASSES: readonly DecisionClass[] = ["scope", "preference", "reversible-technical"];

// ---------------------------------------------------------------------------
// The mission's switch (ADR-053 decision 3): who answers its Workers' questions.
// ---------------------------------------------------------------------------

/**
 * The three positions: `owner` — the owner answers all; `technical` — the
 * Main answers scope (inside the mission's goal), preference and
 * reversible-technical questions; `effects` — the Main answers those and
 * security, data, release, cost, dependency and environment questions.
 */
export const ANSWER_SWITCHES = ["owner", "technical", "effects"] as const;
export const answerSwitchSchema = z.enum(ANSWER_SWITCHES);
export type AnswerSwitch = z.infer<typeof answerSwitchSchema>;

/**
 * The switch of a mission with no stored entry, and where new missions start
 * on a fresh install (ADR-053 decision 3). After an upgrade, new missions start
 * where the owner's 0.9.0 repo policy implied (`mission-autonomy-store.ts`
 * `answerSwitchOfRepoPolicy`).
 */
export const DEFAULT_ANSWER_SWITCH: AnswerSwitch = "technical";

/** The classes the Main answers at `effects` beside the technical ones. */
export const EFFECT_ANSWER_CLASSES: readonly DecisionClass[] = ["security", "data", "release", "cost", "dependency", "environment"];

/** Whether the Main answers a Worker's question of `decisionClass` at the switch `answers`. Pure. */
export function mainAnswersClass(answers: AnswerSwitch, decisionClass: DecisionClass): boolean {
  if (answers === "owner") return false;
  if (TECHNICAL_ANSWER_CLASSES.includes(decisionClass)) return true;
  return answers === "effects" && EFFECT_ANSWER_CLASSES.includes(decisionClass);
}

/**
 * The switch a stored mission level reads as (ADR-053 decision 3; no write
 * needed): level 4 or `answer-effects` delegated → `effects`; level 2 or 3,
 * or `answer-technical` delegated → `technical`; else (0, 1) → `owner`. Pure.
 */
export function answerSwitchOf(autonomy: MissionAutonomy): AnswerSwitch {
  if (autonomy.level === 4 || autonomy.cells["answer-effects"].mode === "delegate") return "effects";
  if (autonomy.level >= 2 || autonomy.cells["answer-technical"].mode === "delegate") return "technical";
  return "owner";
}

/**
 * The mission cells that store a switch, so 0.9.0 reads it as its level
 * (`levelOfCells`): `owner` → `staffing` alone (level 0); `technical` → level
 * 3's (`proceed`, `staffing`, `answer-technical`); `effects` → level 4's, so a
 * mission moved off `effects` and back reads in 0.9.0 as the level 4 it was,
 * `scope-repo` and `split` included. This build decides nothing from
 * `staffing`, `scope-repo` or `split` (`mission-autonomy-store.ts`
 * `isDelegated`: staffing always the Main's, a repository always the owner's
 * card, no split); `staffing` is delegated at every position so 0.9.0 still
 * lets the Main create Workers. Each cell set `at`. Pure.
 */
export function cellsOfAnswerSwitch(answers: AnswerSwitch, at: string): MissionAutonomy["cells"] {
  const delegated: readonly MissionClass[] = answers === "owner" ? ["staffing"] : answers === "technical" ? MISSION_LEVEL_CLASSES[3] : MISSION_LEVEL_CLASSES[4];
  return Object.fromEntries(MISSION_CLASSES.map((name) => [name, { mode: delegated.includes(name) ? "delegate" : "owner", at }])) as MissionAutonomy["cells"];
}
