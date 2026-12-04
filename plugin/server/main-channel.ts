/**
 * The Main's channel (mission runtime design §6.2, ADR-033 decision 5,
 * REQ-207): every notice the plugin queues for the Main of an open mission —
 * an outbox record (`outbox.ts`), a stall notice (`stall-watcher.ts`) — goes
 * through the notice queue's batch kind
 * `BM-UPDATES`, item key = the notice's own kind, one group. So what is
 * pending at the Main's idle moment starts ONE turn, not one turn per notice
 * (`updatesNoticeOf`: one item alone goes as its block). An item marked
 * `first` goes before anything else queued for the Main; no notice is marked
 * so since ADR-053 removed the Worker watch's `danger` signal. Each
 * item keeps its own callbacks, so the outbox settles, retargets and holds
 * each record as before.
 *
 * Notices to Workers, to unbound Managers and to a Main's replaced
 * predecessor go one message each, as before — except the release of a
 * Worker waiting by structure (delivery line design §6.4, `wake-gate.ts`):
 * what was held for it goes on this same batch, in one call
 * (`enqueueUpdates`), so it is one `BM-UPDATES` message with the settling
 * item first. A queue without the batch kind (a test's) sends single notices,
 * and a release as one composed notice. Never rejects.
 *
 * **Notes ride on the next notice** (ADR-053 decision 7, delivery line design
 * §9.1): whatever a target was told without a turn — a Worker's `received`
 * or `beads-done`, an ack on a link — heads the next notice `enqueueNotice`
 * queues for it, whatever that notice is, after its first line. Notes one
 * queued notice carries go with no other;
 * they are marked shown once it is sent, and free again when it is dropped,
 * held or replaced. A notice that replaces a queued one of its kind for the
 * same target (the queue's "newest of a kind wins") carries the notes the
 * replaced one held: they are freed before it takes its own. A report's
 * notice supersedes its own request's `beads-done` notes
 * (`AgentNotice.supersedes`). The outbox registers where the notes come
 * from (`wake-lead.ts`): this module imports nothing of it.
 */
import { UPDATES_NOTICE_MARKER, updatesNoticeOf } from "../shared/notices";
import { createMissionStore } from "./mission-store";
import { noticeQueue, type BatchItem, type NoticeBatch, type NoticeCallbacks, type NoticeOutcome, type NoticePaseo, type NoticeQueue } from "./notice-queue";
import { wakeLeadOf, type NoteSupersedes, type TakenNotes } from "./wake-lead";

/** `text` with `lead` after its first line, as every delivery carries what came before it. Pure. */
export function withLead(text: string, lead: string | null | undefined): string {
  if (lead === null || lead === undefined || lead === "") return text;
  const end = text.indexOf("\n");
  return end === -1 ? `${text}\n${lead}` : `${text.slice(0, end)}\n${lead}${text.slice(end)}`;
}

/** The one batch every Main's items share (§6.2). */
export const MAIN_UPDATES: NoticeBatch = { name: UPDATES_NOTICE_MARKER, compose: (blocks) => updatesNoticeOf(blocks) };

/** A queue the channel can use: the batch kind is optional. */
export type ChannelQueue = Pick<NoticeQueue, "enqueue"> & Partial<Pick<NoticeQueue, "enqueueBatch">>;

/** Whether `agentId` is the Main of an open mission in the data folder `home`. Never throws. */
export function isMissionMain(home: string, agentId: string): boolean {
  try {
    return createMissionStore(home).openByMain(agentId) !== null;
  } catch {
    return false;
  }
}

export interface AgentNotice {
  /** The data folder, to tell whether the target is a mission's Main. */
  home: string;
  targetId: string;
  /** The notice's queue kind; the item key on the Main's channel. */
  kind: string;
  text: string;
  paseo?: NoticePaseo;
  callbacks?: NoticeCallbacks;
  /** Its message goes before anything else queued for the Main (§6.2); no caller sets it since ADR-053. Ignored off the channel. */
  first?: boolean;
  /** The wake gate at the send (delivery line design §6.4): read just before it goes; true holds it (`callbacks.onHeld`). */
  isHeld?: () => boolean;
  /** The owner's words to a Worker (delivery line design §19.5): `EnqueueOptions.steer`. Ignored on the Main's channel. */
  steer?: boolean;
  /** The plugin's shared queue by default. */
  queue?: ChannelQueue;
  /** A report of this request, stored at `at`: its `beads-done` notes stored before it are superseded, shown with none (ADR-053 decision 7). */
  supersedes?: NoteSupersedes;
  /** The clock the notes it carries are marked shown by; the real one by default. */
  now?: () => Date;
}

/** `callbacks` that also settle the notes a notice carries: shown once it went out, free again when it did not (`settled` after either). */
function withNotes(callbacks: NoticeCallbacks | undefined, notes: TakenNotes, settled: () => void): NoticeCallbacks {
  return {
    ...callbacks,
    onSent: (targetId, kind) => {
      notes.shown();
      settled();
      callbacks?.onSent?.(targetId, kind);
    },
    onDropped: (targetId, kind, reason) => {
      notes.release();
      settled();
      callbacks?.onDropped?.(targetId, kind, reason);
    },
    onHeld: (targetId, kind) => {
      notes.release();
      settled();
      callbacks?.onHeld?.(targetId, kind);
    },
    onReplaced: (targetId, kind) => {
      notes.release();
      settled();
      callbacks?.onReplaced?.(targetId, kind);
    },
  };
}

/**
 * The notes each queued notice carries, by queue, then target and kind: a
 * notice of the same kind for the same target replaces it in the queue, so
 * it frees them first and carries them itself. In memory, as the queue is.
 */
const queuedNotes = new WeakMap<object, Map<string, TakenNotes>>();

/** The notes queued on `queue`, by `[targetId, kind]`. */
function queuedNotesOf(queue: object): Map<string, TakenNotes> {
  let held = queuedNotes.get(queue);
  if (held === undefined) {
    held = new Map();
    queuedNotes.set(queue, held);
  }
  return held;
}

/**
 * Queues one notice: on the Main's channel when the target is an open
 * mission's Main, else as a single notice; either way the target's notes head
 * it (ADR-053 decision 7), with those of the queued notice of its kind it
 * replaces. Never rejects.
 */
export async function enqueueNotice(notice: AgentNotice): Promise<NoticeOutcome> {
  const queue = notice.queue ?? noticeQueue;
  const held = queuedNotesOf(queue);
  const key = JSON.stringify([notice.targetId, notice.kind]);
  // The queue's newest of a kind wins: the notice this one replaces frees its notes, and this one carries them.
  held.get(key)?.release();
  held.delete(key);
  let notes: TakenNotes | null = null;
  try {
    notes = wakeLeadOf()?.take(notice.home, notice.targetId, { ...(notice.supersedes === undefined ? {} : { supersedes: notice.supersedes }), ...(notice.now === undefined ? {} : { now: notice.now }) }) ?? null;
  } catch {
    notes = null;
  }
  const taken = notes;
  const settled = (): void => {
    if (taken !== null && held.get(key) === taken) held.delete(key);
  };
  if (taken !== null) held.set(key, taken);
  const text = withLead(notice.text, notes?.text);
  const callbacks = taken === null ? notice.callbacks : withNotes(notice.callbacks, taken, settled);
  let outcome: NoticeOutcome;
  if (queue.enqueueBatch === undefined || !isMissionMain(notice.home, notice.targetId)) {
    const args = [notice.targetId, notice.kind, text, notice.paseo] as const;
    outcome = await queue.enqueue(...args, callbacks, { wake: true, ...(notice.isHeld === undefined ? {} : { isHeld: notice.isHeld }), ...(notice.steer === true ? { steer: true } : {}) });
  } else {
    const item = {
      key: notice.kind,
      line: text,
      wake: true,
      ...(callbacks === undefined ? {} : { callbacks }),
      ...(notice.first === true ? { first: true } : {}),
      ...(notice.isHeld === undefined ? {} : { isHeld: notice.isHeld }),
    };
    const [first] = await queue.enqueueBatch(notice.targetId, MAIN_UPDATES, [item], notice.paseo);
    outcome = first ?? "dropped";
  }
  // A notice the queue refused outright calls no callback: its notes are free again (a replaced one's `onReplaced` freed them).
  if (outcome === "dropped" || outcome === "replaced") {
    notes?.release();
    settled();
  }
  return outcome;
}

/** What `enqueueUpdates` queues for one agent. */
export interface UpdatesNotice {
  targetId: string;
  /** In the order the message lists them; each keeps its own callbacks, and is gated again at the send by its `isHeld`. */
  items: ReadonlyArray<Pick<BatchItem, "key" | "line" | "callbacks" | "isHeld">>;
  paseo?: NoticePaseo;
  /** The plugin's shared queue by default. */
  queue?: ChannelQueue;
}

/**
 * Queues `items` for any agent on the updates batch in ONE call (delivery line
 * design §6.4, the release of a waiting Worker): at its idle moment they go as
 * one `BM-UPDATES <n>` message in this order, one item alone as its block. A
 * queue without the batch kind gets one composed notice, whose outcome every
 * item is told. One outcome per item. Never rejects.
 */
export async function enqueueUpdates(notice: UpdatesNotice): Promise<NoticeOutcome[]> {
  const queue = notice.queue ?? noticeQueue;
  const { items } = notice;
  if (items.length === 0) return [];
  if (queue.enqueueBatch !== undefined) return queue.enqueueBatch(notice.targetId, MAIN_UPDATES, items.map((item) => ({ ...item, wake: true })), notice.paseo);
  const callbacks: NoticeCallbacks = {
    onSent: (targetId, kind) => items.forEach((item) => item.callbacks?.onSent?.(targetId, kind)),
    onDropped: (targetId, kind, reason) => items.forEach((item) => item.callbacks?.onDropped?.(targetId, kind, reason)),
    onReplaced: (targetId, kind) => items.forEach((item) => item.callbacks?.onReplaced?.(targetId, kind)),
  };
  const outcome = await queue.enqueue(notice.targetId, `${UPDATES_NOTICE_MARKER}:${items[0]!.key}`, updatesNoticeOf(items.map((item) => item.line)), notice.paseo, callbacks, { wake: true });
  return items.map(() => outcome);
}
