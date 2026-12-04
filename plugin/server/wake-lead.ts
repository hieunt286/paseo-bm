/**
 * Where the notes for a target come from (ADR-053 decision 7): the outbox
 * registers it once it loads (`outbox.ts` `takeNoTurnLead`), and the channel
 * (`main-channel.ts` `enqueueNotice`) asks it for every notice it queues. A
 * module of its own that imports nothing, so neither side imports the other:
 * the outbox imports the channel, and the channel is loaded on paths that
 * reach the outbox only through it.
 */

/** The notes a notice carries: their lines, and what becomes of them once the notice went out or did not. */
export interface TakenNotes {
  /** The note lines; empty when every note it takes was superseded. */
  text: string;
  /** The notice went out: the notes are marked shown. */
  shown(): void;
  /** The notice did not go: the notes are free for the next one. */
  release(): void;
}

/** A report a notice delivers: its request's `beads-done` notes stored at or before `at` (any, when absent) are superseded (ADR-053 decision 7). */
export interface NoteSupersedes {
  workspaceId: string;
  requestId: string;
  at?: string;
}

/** What the outbox registers. */
export interface WakeLead {
  /** The notes for `targetId` no other queued notice carries, taken for one; null when there are none. Never throws. */
  take(home: string, targetId: string, options?: { supersedes?: NoteSupersedes; now?: () => Date }): TakenNotes | null;
}

let registered: WakeLead | null = null;

/** Registers where the notes come from (the outbox does, once, when it loads); null forgets it. */
export function useWakeLead(lead: WakeLead | null): void {
  registered = lead;
}

/** The registered source of notes; null before the outbox loaded (a test's channel alone). */
export function wakeLeadOf(): WakeLead | null {
  return registered;
}
