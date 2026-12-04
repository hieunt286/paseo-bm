/**
 * A Manager's notes at the start of its turn (ADR-053 decision 7): what its
 * Workers told it without a turn — a `received` or `beads-done` report, an
 * ack on a link — reaches it with its next wake, whatever wakes it. A wake the
 * plugin sends carries them at its head (`main-channel.ts` `enqueueNotice`);
 * a turn the plugin did not start — the owner's own words to the Main — gets
 * them steered into it as it begins (`steerNotesInto`), under the notice
 * queue's guards for a Manager. Notes a queued delivery carries already are
 * not steered again, and a Main whose `/compact` is running gets nothing
 * until the compaction is over (`steerNotesInto` checks it for every
 * caller): its next wake carries them.
 *
 * Never throws, never starts a turn.
 */
import { roleOfProvider } from "./agent-role";
import type { NoticeQueue } from "./notice-queue";
import { steerNotesInto } from "./outbox";

export interface TurnStartNotesDeps {
  /** The data folder; null when there is none (nothing is steered). */
  home: string | null;
  now?: () => Date;
  log?: (message: string) => void;
  /** The plugin's shared queue by default. */
  queue?: Pick<NoticeQueue, "enqueue">;
}

/**
 * One `agent.turn_started`: a Manager's notes go into the turn that began.
 * True when they went in. Never rejects.
 */
export async function steerNotesAtTurnStart(event: { agent?: { id?: unknown; provider?: unknown } } | undefined, paseo: unknown, deps: TurnStartNotesDeps): Promise<boolean> {
  const agent = event?.agent;
  const home = deps.home;
  if (home === null || paseo === undefined || paseo === null || typeof agent?.id !== "string" || roleOfProvider(agent.provider) !== "manager") return false;
  return steerNotesInto(home, agent.id, paseo, { ...(deps.now === undefined ? {} : { now: deps.now }), ...(deps.log === undefined ? {} : { log: deps.log }), ...(deps.queue === undefined ? {} : { queue: deps.queue }) });
}
