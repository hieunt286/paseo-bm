/**
 * The handoffs an older build started (autonomy design §G.6, §G.7; missions
 * design §9.5; PRD REQ-135; bead `7gxw.11`): the Worker handoff is removed
 * (ADR-053 decision 6) and nothing writes or reads these files in the plugin
 * any more. What stays is their folder, file version and entry format: the
 * evaluation export (`scripts/eval/eval-store.ts`) reads them, and the
 * cleanup deletes the folder (`setup-machine.ts` `CLEANUP_DELETES`).
 *
 * `<data folder>/handoffs/<id>.json` = `{ version: 1, handoff: <HandoffEntry> }`.
 *
 * - **An entry** is one handoff: the request, the outgoing Worker and its
 *   Manager, the intervention it was logged as, its reason, the outgoing
 *   Worker's note and the brief (both masked), and where its sequence stood:
 *   `waiting`, `noting`, `briefed`, `creating`, `commanded`, then `done` once
 *   the successor appeared, or ended without one as `dropped` or `failed`.
 */
import { z } from "zod";
import { HANDOFF_BRIEF_LIMIT_CHARS, MAX_HANDOFF_NOTE_CHARS } from "../shared/handoff";

/** The folder under the data folder (design §G.6 step 2). */
export const HANDOFFS_DIR_NAME = "handoffs";
/** The file format an older build wrote. */
export const HANDOFF_FILE_VERSION = 1;

/** The longest reason kept: 300 characters, what a retired command's `why` held. */
export const MAX_HANDOFF_REASON_CHARS = 300;

export const HANDOFF_STATES = ["waiting", "noting", "briefed", "creating", "commanded", "done", "dropped", "failed"] as const;
export type HandoffState = (typeof HANDOFF_STATES)[number];
/** Why an entry ended without a successor. */
export const HANDOFF_ENDINGS = ["no-safe-point", "off", "finished", "no-manager", "loop-guard", "refused", "manager-busy", "unreachable", "no-successor"] as const;
export type HandoffEnding = (typeof HANDOFF_ENDINGS)[number];

/** A handoff id: one plain file name. */
const HANDOFF_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const time = z.string().min(1);

export const handoffEntrySchema = z.object({
  id: z.string().regex(HANDOFF_ID),
  workspaceId: z.string().min(1),
  requestId: z.string().min(1),
  /** The outgoing Worker. */
  workerId: z.string().min(1),
  /** Its Manager, who gets the command and creates the successor. */
  managerId: z.string().min(1),
  /** The request's mission (missions design §3.4); null for a request of none. Absent in older files. */
  missionId: z.string().min(1).nullable().default(null),
  /** The `handoff` intervention it is logged as; null when that record failed. */
  interventionId: z.string().min(1).nullable(),
  /** The Orchestrator's reason, masked, on one line. */
  reason: z.string().max(MAX_HANDOFF_REASON_CHARS),
  state: z.enum(HANDOFF_STATES),
  requestedAt: time,
  /** When the note request went out; null before. */
  noteAskedAt: time.nullable(),
  /** The outgoing Worker's note, masked; null when it wrote none (yet). */
  note: z.string().max(MAX_HANDOFF_NOTE_CHARS).nullable(),
  /** When the brief was built. */
  briefAt: time.nullable(),
  /** The brief as the successor gets it, masked, at most `HANDOFF_BRIEF_MAX_CHARS` (`handoff.ts`). */
  brief: z.string().max(HANDOFF_BRIEF_LIMIT_CHARS).nullable(),
  /** The command to the Manager, as the commands store records it. */
  commandId: z.string().min(1).nullable(),
  commandSentAt: time.nullable(),
  /** When the plugin began creating the successor for a bound Manager (`creating`); null otherwise. Absent in older files. */
  creatingAt: time.nullable().default(null),
  /** The successor Worker, once `agent.created` showed it. */
  successorId: z.string().min(1).nullable(),
  successorAt: time.nullable(),
  endedAt: time.nullable(),
  ending: z.enum(HANDOFF_ENDINGS).nullable(),
});
export type HandoffEntry = z.infer<typeof handoffEntrySchema>;
