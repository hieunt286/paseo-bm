/**
 * Where the stall pass keeps its three steps (ADR-053 decision 2,
 * `stall-watcher.ts`): `<data folder>/inbox/stalls.json` =
 * `{ version: 1, entries: { <workspaceId>::<requestKey>: StallRecord } }`.
 *
 * One record per request the pass found stalled. `stall` is the stall that
 * holds now — when it began, the Worker step 1 was about, and each step taken
 * (step 1, the prompt to the Worker; step 2, the notice to its Main; step 3,
 * the owner's Inbox alert) with its time — and null between stalls.
 * `lastPrompt` outlives the stall: a Worker is prompted once until it sends a
 * report that ends a turn's duty, or resumes on another input than the prompt
 * (`stall-watcher.ts` `resumedSinceOf`), so a prompt never feeds a loop. A step is
 * written **before** its notice goes, so a plugin restart, or a write that
 * fails, never sends one twice.
 *
 * The file rules are every store's (`data-files.ts` `createJsonFileStore`):
 * the folder is created `0700` only by a write, the file is `0600` and
 * replaced atomically, a symlink below the data folder is refused, a missing
 * or corrupt file reads as empty, an entry that does not validate is skipped
 * on its own, and a file a newer paseo-bm wrote reads as empty and is never
 * written. Cleanup deletes the `inbox/` folder with it.
 *
 * Records with a stall are never evicted. A closed one (no stall) is dropped
 * once `STALL_CLOSED_TTL_MS` passed since it was last written — the stall
 * pass's window, past which its `lastPrompt` guards nothing — and at most the
 * `STALL_RECORD_LIMIT` newest closed ones are kept. A closed record never keeps
 * a workspace looked at.
 *
 * **No lock, on purpose:** every operation is synchronous and the plugin
 * server is one thread.
 */
import { z } from "zod";
import { INBOX_DIR_NAME } from "./alert-store";
import { capBy, createJsonFileStore, keyedEntriesOf } from "./data-files";
import { timeOrZero } from "../shared/time";

export const STALLS_FILE = "stalls.json";
/** The file format this build reads and writes. */
export const STALLS_FILE_VERSION = 1;
/** Records without a stall kept; those with one are never evicted. */
export const STALL_RECORD_LIMIT = 500;
/** A closed record (no stall) is dropped this long after it was last written: the stall pass's 24-hour window. */
export const STALL_CLOSED_TTL_MS = 24 * 3_600_000;
/** Longest `why` a step keeps. */
const MAX_WHY_CHARS = 300;

const stepSchema = z.object({
  at: z.string(),
  /**
   * `sent`: the notice went (or waits in the queue for its target);
   * `skipped`: the step was passed over and the next is due at once;
   * `withheld`: no notice goes, but the next step waits as if it had (a Worker
   * someone stopped, a question the Main has yet to answer). `why` says why.
   */
  outcome: z.enum(["sent", "skipped", "withheld"]),
  /** The agent the notice went to. */
  to: z.string().min(1).optional(),
  why: z.string().max(MAX_WHY_CHARS).optional(),
});

const stallSchema = z.object({
  /** When the pass first found this stall. */
  since: z.string(),
  /** The request's newest Worker when the stall began; null when it had none. */
  workerId: z.string().min(1).nullable(),
  /** Step 1: the prompt to the Worker. */
  prompt: stepSchema.nullable(),
  /** Step 2: the notice to the request's Main. */
  main: stepSchema.nullable(),
  /** Step 3: when the owner's `request-stalled` alert was raised. */
  alertedAt: z.string().nullable(),
  /** A stall on questions the mission's Main decides (ADR-053 decision 2): their ids; it ends once none is open. */
  mainQuestions: z.array(z.string().min(1)).optional(),
});

const recordSchema = z.object({
  workspaceId: z.string().min(1),
  requestKey: z.string().min(1),
  stall: stallSchema.nullable(),
  /** The newest prompt to a Worker of this request, kept between stalls. */
  lastPrompt: z.object({ workerId: z.string().min(1), at: z.string() }).nullable(),
  updatedAt: z.string(),
});

export type StallStep = z.infer<typeof stepSchema>;
export type StallState = z.infer<typeof stallSchema>;
export type StallRecord = z.infer<typeof recordSchema>;

/** The key of a request's record. */
export function stallKeyOf(workspaceId: string, requestKey: string): string {
  return `${workspaceId}::${requestKey}`;
}

/** A step's `why`, on one line and cut to fit. */
export function whyOf(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const chars = [...line];
  return chars.length <= MAX_WHY_CHARS ? line : `${chars.slice(0, MAX_WHY_CHARS - 1).join("")}…`;
}

/**
 * Keeps every record with a stall; of the closed ones, those written less
 * than `STALL_CLOSED_TTL_MS` before `now`, at most the `STALL_RECORD_LIMIT` newest (by
 * `updatedAt`). Pure.
 */
export function capStallRecords(entries: Record<string, StallRecord>, now: Date = new Date()): Record<string, StallRecord> {
  const fresh = now.getTime() - STALL_CLOSED_TTL_MS;
  const idle = Object.entries(entries).filter(([, entry]) => entry.stall === null && timeOrZero(entry.updatedAt) > fresh);
  const kept = new Set(capBy(idle, STALL_RECORD_LIMIT, ([, entry]) => timeOrZero(entry.updatedAt)).map(([key]) => key));
  return Object.fromEntries(Object.entries(entries).filter(([key, entry]) => entry.stall !== null || kept.has(key)));
}

export interface StallStore {
  /** `<data folder>/inbox/stalls.json`. */
  readonly path: string;
  /** The record of a request; null when none. */
  get(workspaceId: string, requestKey: string): StallRecord | null;
  /** Writes a request's record, stamped `updatedAt` now; throws when the file cannot be written. */
  put(record: Omit<StallRecord, "updatedAt">): StallRecord;
  /** Ends the stall of every record that matches (its `lastPrompt` is kept); returns their keys. */
  endWhere(match: (record: StallRecord) => boolean): string[];
  /** Every record, in the file's order. */
  list(): StallRecord[];
  /** Drops the closed records past `STALL_CLOSED_TTL_MS`; writes only when one goes. Returns their keys. */
  evictClosed(): string[];
}

export interface StallStoreDeps {
  now?: () => Date;
}

/** The store rooted at the data folder `home`. Creating it touches nothing on disk. */
export function createStallStore(home: string, deps: StallStoreDeps = {}): StallStore {
  const now = deps.now ?? (() => new Date());
  const file = createJsonFileStore<{ entries: Record<string, StallRecord> }>({
    home,
    dir: INBOX_DIR_NAME,
    file: STALLS_FILE,
    version: STALLS_FILE_VERSION,
    // A record filed under another key is as unusable as a broken one.
    parse: (body) => ({ entries: keyedEntriesOf(recordSchema, body["entries"], (key, entry) => stallKeyOf(entry.workspaceId, entry.requestKey) === key) }),
    empty: () => ({ entries: {} }),
    cap: ({ entries }) => ({ entries: capStallRecords(entries, now()) }),
    codes: { unwritable: "E_TRACE_STORE_UNWRITABLE" },
  });

  return {
    path: file.path,

    get(workspaceId, requestKey) {
      return file.read().entries[stallKeyOf(workspaceId, requestKey)] ?? null;
    },

    put(record) {
      const entry = recordSchema.parse({ ...record, updatedAt: now().toISOString() });
      file.update(({ entries }) => ({ entries: { ...entries, [stallKeyOf(entry.workspaceId, entry.requestKey)]: entry } }));
      return entry;
    },

    endWhere(match) {
      const ended: string[] = [];
      file.update(({ entries }) => {
        const at = now().toISOString();
        const next = { ...entries };
        for (const [key, entry] of Object.entries(entries)) {
          if (entry.stall === null || !match(entry)) continue;
          next[key] = { ...entry, stall: null, updatedAt: at };
          ended.push(key);
        }
        return ended.length === 0 ? null : { entries: next };
      });
      return ended;
    },

    list() {
      return Object.values(file.read().entries);
    },

    evictClosed() {
      const { entries } = file.read();
      const kept = capStallRecords(entries, now());
      const gone = Object.keys(entries).filter((key) => !(key in kept));
      if (gone.length > 0) file.update(({ entries: current }) => ({ entries: capStallRecords(current, now()) }));
      return gone;
    },
  };
}
