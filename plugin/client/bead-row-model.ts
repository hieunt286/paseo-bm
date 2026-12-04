/**
 * What a bead's row and detail say and offer, without a renderer: its status
 * in words and contrast (delta 20260925 §3.2), the order a list of beads is
 * read in, its three hand-off actions and who works on an in-progress bead.
 *
 * Kept from the retired Beads board (ADR-053 decision 8) for what still draws
 * a bead: the bead row (`BeadRowCard`, `ui.tsx`) and the "Beads in this chat"
 * panel (`chat-beads-panel.tsx`), and the ready beads of each repository on a
 * mission's page (`missions-model.ts`).
 *
 * Pure: no React, no React Native, no `server/` import.
 */
import type { BeadAction, BeadRow, BeadWork } from "../shared/contracts";
import { formatDuration, localTimeText } from "./format";
import type { Badge, Tone } from "./tone";

export type StatusBucket = "ready" | "blocked" | "in_progress" | "closed";

/** The bucket a bead is counted under. */
export function statusBucket(bead: Pick<BeadRow, "status" | "ready">): StatusBucket {
  if (bead.status === "closed") return "closed";
  if (bead.status === "in_progress") return "in_progress";
  if (bead.status === "blocked") return "blocked";
  return bead.ready ? "ready" : "blocked";
}

/** How loudly a bead reads: full contrast while there is work in it, dim once it is closed. */
export type BeadEmphasis = "strong" | "dim";

/**
 * What tells a bead's status apart since delta 20260925 §3.2 (owner: four hues
 * on one list were tiring): the words say which status it is, and the contrast
 * says whether it is still open.
 *
 * This replaces `STATUS_TONE` of delta 20260918e (Q3, Q8) — see the errata of
 * REQ-060 (g), (h) and (n) in prd-delta-20260925-kanban-quiet-colours.
 */
export const STATUS_EMPHASIS: Readonly<Record<StatusBucket, BeadEmphasis>> = {
  ready: "strong",
  in_progress: "strong",
  blocked: "strong",
  closed: "dim",
};

export function beadEmphasis(bead: Pick<BeadRow, "status" | "ready">): BeadEmphasis {
  return STATUS_EMPHASIS[statusBucket(bead)];
}

/** The two tones a bead is allowed to use: nothing on a bead carries a hue. */
export function emphasisTone(emphasis: BeadEmphasis): Tone {
  return emphasis === "strong" ? "plain" : "muted";
}

const STATUS_TEXT: Readonly<Record<StatusBucket, string>> = {
  ready: "Ready",
  in_progress: "In progress",
  blocked: "Blocked",
  closed: "Closed",
};

/**
 * The status chip: the same words as before, and the same emphasis as the bead's
 * title, so a chip and the title it sits under can never disagree (the invariant
 * REQ-060 (h) asked for, now about contrast instead of hue).
 */
export function statusBadge(bead: Pick<BeadRow, "status" | "ready">): Badge {
  return { text: STATUS_TEXT[statusBucket(bead)], tone: emphasisTone(beadEmphasis(bead)) };
}

// ---------------------------------------------------------------------------
// Sorting.
// ---------------------------------------------------------------------------

export type SortKey = "updated" | "created" | "closed" | "priority";

/**
 * Newest first by default (`descending`). Beads without the sorted value (an
 * open bead has no close time) always go last, whichever the direction.
 */
export function sortBeads(beads: readonly BeadRow[], key: SortKey, descending = true): BeadRow[] {
  const valueOf = (bead: BeadRow): string | number | null => {
    switch (key) {
      case "updated":
        return bead.updatedAt;
      case "created":
        return bead.createdAt;
      case "closed":
        return bead.closedAt;
      case "priority":
        // P0 is the most urgent, so "descending" urgency is ascending numbers.
        return bead.priority === null ? null : -bead.priority;
    }
  };
  return [...beads].sort((a, b) => {
    const left = valueOf(a);
    const right = valueOf(b);
    if (left === null && right === null) return a.id.localeCompare(b.id);
    if (left === null) return 1;
    if (right === null) return -1;
    const order = left < right ? -1 : left > right ? 1 : 0;
    return (descending ? -order : order) || a.id.localeCompare(b.id);
  });
}

// ---------------------------------------------------------------------------
// What the last action on a bead reported, kept for the app session.
// ---------------------------------------------------------------------------

/**
 * Values that outlive a component but not the app session, keyed by bead id.
 *
 * `get` returns the stored object itself, so it is stable between renders and
 * can be read straight from `useSyncExternalStore` without a snapshot cache.
 */
export interface SessionMap<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  clear(key: string): void;
  subscribe(listener: () => void): () => void;
}

export function createSessionMap<T>(): SessionMap<T> {
  const values = new Map<string, T>();
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    get: (key) => values.get(key),
    set(key, value) {
      values.set(key, value);
      emit();
    },
    clear(key) {
      if (values.delete(key)) emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The key of a bead in `beadActionResults`: two workspaces may hold the same bead id. */
export function beadResultKey(workspaceId: string, beadId: string): string {
  return `${workspaceId}:${beadId}`;
}

/**
 * What the last action on a bead reported, kept for the app session
 * (delta 20260925 §3.1). Keyed per workspace and bead, because one client
 * bundle serves every workspace and two repos can use the same `br` prefix.
 *
 * A bead's detail can be built again while the owner reads it (the chat's
 * panel re-reads its beads, and a bead that changes status is drawn anew) —
 * which would drop the "Sent to the Beads Manager" line the owner is reading
 * right after pressing Assign, Close or Delete. That line is the evidence of
 * an action, so it lives here instead of inside the detail (fix F9 of delta
 * 20260918f).
 */
export const beadActionResults: SessionMap<{ text: string; managerId: string | null; tone: Tone }> =
  createSessionMap();

// ---------------------------------------------------------------------------
// Actions.
// ---------------------------------------------------------------------------

export interface ActionSpec {
  label: string;
  title: string;
  body: string;
  confirmLabel: string;
  danger: boolean;
}

export function actionSpec(action: BeadAction, bead: Pick<BeadRow, "id" | "status">): ActionSpec {
  switch (action) {
    case "implement":
      return {
        label: "Ask Manager to implement",
        title: `Assign ${bead.id} to a Worker?`,
        body: "The Beads Manager creates a Worker that implements this bead until it is closed with evidence. This uses model quota.",
        confirmLabel: "Yes, assign a Worker",
        danger: false,
      };
    case "delete":
      return {
        label: "Delete…",
        title: `Ask a Worker to delete ${bead.id}?`,
        body: "A Worker first checks whether this bead is still needed. It deletes the bead only if it is not, and tells you why either way.",
        confirmLabel: "Yes, assess and delete",
        danger: true,
      };
    case "close":
      return {
        label: "Close…",
        title: `Ask a Worker to close ${bead.id}?`,
        body: "A Worker checks whether the acceptance criteria are met. It closes the bead with evidence only if they are, otherwise it reports what is missing.",
        confirmLabel: "Yes, check and close",
        danger: false,
      };
  }
}

/** Which actions make sense for a bead. A closed bead cannot be closed again. */
export function actionsFor(bead: Pick<BeadRow, "status">): BeadAction[] {
  return bead.status === "closed" ? ["delete"] : ["implement", "close", "delete"];
}

// ---------------------------------------------------------------------------
// Who is working on an in-progress bead.
// ---------------------------------------------------------------------------

type WorkMark = NonNullable<BeadWork["started"]>;

function workerName(mark: WorkMark): string {
  return mark.title ?? `Worker ${mark.agentId.slice(0, 8)}`;
}

function agentState(mark: WorkMark): string {
  return mark.status === null ? "no longer in Paseo" : mark.status;
}

export interface WorkSummary {
  /** One line for the list row. */
  headline: string;
  /** Lines for the open bead. */
  lines: string[];
  /** The Worker to open: the one that started it, else the last one seen. */
  agentId: string | null;
  /** Tone of the headline: running work reads differently from a stalled bead. */
  tone: Badge["tone"];
}

/**
 * What a bead's detail says about an in-progress bead. Never guesses: a start
 * time is shown only when a Worker's command set the status.
 */
export function workSummary(bead: Pick<BeadRow, "status" | "work">, now: Date): WorkSummary | null {
  if (bead.status !== "in_progress") return null;
  const { started = null, last = null } = bead.work ?? {};
  const current = started !== null && (last === null || last.agentId === started.agentId || last.at <= started.at) ? started : last;
  if (current === null) {
    return {
      headline: "In progress · no Worker recorded on it",
      lines: ["No Worker command or report named this bead since paseo-bm started recording."],
      agentId: null,
      tone: "muted",
    };
  }
  // The start belongs to whoever started it; a Worker that picked the bead up
  // later is shown with its own last activity instead.
  const since =
    current === started
      ? `since ${localTimeText(new Date(started.at), now)} (${formatDuration(Math.max(0, now.getTime() - Date.parse(started.at)))})`
      : started === null
        ? "start not recorded"
        : `last active ${localTimeText(new Date(current.at), now)}`;
  const lines: string[] = [];
  lines.push(
    started === null
      ? "Started: not recorded (the status was set before recording, or not with a br command)."
      : `Started ${localTimeText(new Date(started.at), now)} by ${workerName(started)}.`,
  );
  if (last !== null) lines.push(`Last activity ${localTimeText(new Date(last.at), now)} by ${workerName(last)}.`);
  lines.push(`${workerName(current)} is ${agentState(current)} now.`);
  return {
    headline: `${workerName(current)} · ${since} · ${agentState(current)}`,
    lines,
    agentId: current.agentId,
    // A Worker that is running reads at full contrast; anything else is quiet.
    // The words already say idle, gone, or not recorded (delta 20260925 §3.2).
    tone: current.status === "running" ? "plain" : "muted",
  };
}
