/**
 * What is left of the Worker handoff (autonomy design §G.6; missions design
 * §9.5; ADR-021), which ADR-053 decision 6 removed: rollover is the one way a
 * Worker's session stays small (`rollover.ts`, steered into a running turn),
 * and a mission's Main is compacted (`compaction.ts`). Nothing starts a
 * handoff, asks a Worker for its note, sends its command or creates its
 * successor any more, a Worker's or a Main's; `handoff.enabled` stays false
 * (`shared/coordination.ts`), and an older build's handoff files are only read
 * (`handoff-store.ts`).
 *
 * Three helpers that kept modules borrow stay here until those modules take
 * them (simplification plan, P6): the brief size a continuation's brief keeps
 * (`continuation.ts`), the pattern of a document path (`deliver-tools.ts`), and
 * the line a Main's successor reads (`main-upgrade.ts`).
 */
import type { ThresholdCrossing } from "../shared/coordination";
import { HANDOFF_BRIEF_LIMIT_CHARS } from "../shared/handoff";
import { crossingWordsOf } from "./compaction";

/**
 * The most characters of a brief: what fits in a command's body beside the
 * Manager's instructions (`HANDOFF_BRIEF_LIMIT_CHARS`), so it travels in one
 * piece. A size continuation's brief keeps it (`continuation.ts`).
 */
export const HANDOFF_BRIEF_MAX_CHARS = HANDOFF_BRIEF_LIMIT_CHARS - 800;

/** A plan, a design or another document among the files changed. */
export const DOC_PATH = /(?:^|\/)(?:docs?|plans?|design|adr)\/|\.(?:md|mdx|rst|adoc)$/i;

/**
 * The line a Main's successor gets after its brief (missions design §9.5):
 * whom it takes the mission over from, and why.
 */
export function mainHandoffLineOf(oldMainId: string, crossing: ThresholdCrossing | string, how = "in a fresh context"): string {
  const why = typeof crossing === "string" ? crossing : crossingWordsOf(crossing);
  return `You take this mission over from Main ${oldMainId}: ${why}, so paseo-bm handed the mission over to you ${how}. Its chat keeps the earlier conversation; start from the mission state above. In your first reply tell the owner in one line that you took over and what is in flight, from that state.`;
}
