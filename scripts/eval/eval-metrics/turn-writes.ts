import type { TraceRecord } from "../../../plugin/shared/contracts";
import { normalisedPath } from "../../../plugin/shared/evidence";
import { parseShellLine } from "../../../plugin/shared/shell";
import { timeOrNull } from "../../../plugin/shared/time";

/**
 * `writers-observed` (autonomy design §F.1, REQ-161) as the evaluation counts
 * it: two agents of one workspace with edit or write evidence on the same file
 * in overlapping turns. Owned by the metric engine since the live watch was
 * removed; copied verbatim from `shared/writers-observed.ts`, trimmed to the
 * detection the replay (`writers.ts`, `admission.ts`, `delivery-line.ts`) and
 * the suite's S6 check (`scripts/eval/score.ts`) read.
 *
 * - **A turn** is one trace record: its agent and its span
 *   `[startedAt, endedAt)`. Turns are paired by agent and time, never by
 *   `(agentId, turnId)` — Paseo reuses turn ids inside one agent (AGENTS.md).
 * - **Overlapping** is half-open (`spansOverlap`): a turn that starts the very
 *   millisecond another ends does not overlap it.
 * - **One agent twice** never collides with itself; any two agents do (Workers
 *   mostly; a Manager or a Reviewer writing is itself notable).
 * - **Unknown**: a pair whose turn has no start (or no readable end) cannot be
 *   judged. It is counted apart, never as a collision nor as none.
 * - **One file** is the `file` evidence path relative to the workspace folder
 *   (`workspaceFileOf`), or the target of a shell command's output redirection
 *   or `tee` (`shellWrittenPathsOf`; a `cat > f <<EOF` writes a file as an
 *   edit does), resolved against the command's folder: Claude records absolute
 *   paths, Codex relative ones, so both forms of one file match. A write
 *   outside the workspace folder — an absolute path not below it, a relative
 *   one that climbs above it — is ignored. Without the folder, paths are
 *   compared as written.
 *
 * Pure: no Node and no React Native imports.
 */

/** A span in epoch milliseconds, half-open: `[start, end)`. */
export interface Span {
  start: number;
  end: number;
}

/** Two half-open spans overlap. */
export const spansOverlap = (a: Span, b: Span): boolean => a.start < b.end && b.start < a.end;

/** A turn as the pairing reads it: its agent, and its span with null where a time is unknown. */
export interface TimedTurn {
  agentId: string;
  start: number | null;
  end: number | null;
}

/** The pairs of turns of two different agents: overlapping, and not judged for a missing time. */
export interface TurnPairs<T> {
  overlapping: Array<[T, T]>;
  unknown: Array<[T, T]>;
}

/**
 * Every pair of `turns` by two different agents, in input order: overlapping
 * when both spans are known and intersect, unknown when either misses a time.
 * A pair of one agent's turns is never counted. Pure.
 */
export function turnPairsOf<T extends TimedTurn>(turns: readonly T[]): TurnPairs<T> {
  const overlapping: Array<[T, T]> = [];
  const unknown: Array<[T, T]> = [];
  for (let i = 0; i < turns.length; i += 1) {
    for (let j = i + 1; j < turns.length; j += 1) {
      const a = turns[i]!;
      const b = turns[j]!;
      if (a.agentId === b.agentId) continue;
      if (a.start === null || a.end === null || b.start === null || b.end === null) unknown.push([a, b]);
      else if (spansOverlap({ start: a.start, end: a.end }, { start: b.start, end: b.end })) overlapping.push([a, b]);
    }
  }
  return { overlapping, unknown };
}

/** What a turn record needs for the detection. */
export type WriterRecord = Pick<TraceRecord, "workspaceId" | "agentId" | "role" | "turnId" | "requestId" | "startedAt" | "endedAt" | "evidence">;

/** A turn's span: its recorded start (never a guess from its messages) and its end. */
export function turnSpanOf(record: Pick<TraceRecord, "startedAt" | "endedAt">): { start: number | null; end: number | null } {
  return { start: timeOrNull(record.startedAt), end: timeOrNull(record.endedAt) };
}

/**
 * A written path relative to the workspace folder; null when it lies outside
 * it (an absolute path not below the folder, or a relative one climbing above
 * it) or is empty. Without the folder, the normalised path as written. Pure.
 */
export function workspaceFileOf(path: string, workspaceDirectory: string | null): string | null {
  const key = normalisedPath(path);
  if (key === "" || key === "/" || key === ".." || key.startsWith("../")) return null;
  if (!key.startsWith("/")) return key;
  const folder = workspaceDirectory === null || workspaceDirectory.trim() === "" ? null : normalisedPath(workspaceDirectory);
  if (folder === null) return key;
  if (folder === "/") return key.slice(1);
  return key.startsWith(`${folder}/`) ? key.slice(folder.length + 1) : null;
}

/**
 * The paths a shell line writes, as written: each output redirection's target
 * and each `tee` argument, a target the shell fills in (`$f`, `$(…)`) and the
 * `/dev/` devices left out. None for a line that cannot be read as the shell
 * would. Pure.
 */
export function shellWrittenPathsOf(line: string): string[] {
  const parsed = parseShellLine(line);
  if (parsed.unbalanced) return [];
  const paths: string[] = [];
  for (const command of parsed.commands) {
    const tee = command.words[0]?.value === "tee" ? command.words.slice(1).filter((word) => !word.value.startsWith("-")) : [];
    for (const word of [...command.writes, ...tee]) {
      if (!word.dynamic && word.value !== "" && !word.value.startsWith("/dev/")) paths.push(word.value);
    }
  }
  return paths;
}

/** A path a shell command wrote, against the folder it ran in when it is relative and the folder is known. */
const shellPathOf = (path: string, cwd: string | null | undefined): string =>
  path.startsWith("/") || cwd === null || cwd === undefined || !cwd.startsWith("/") ? path : `${cwd}/${path}`;

/** The files a turn edited or wrote — `file` evidence and shell writes — relative to the workspace folder, once each, in their order; writes outside it left out. Pure. */
export function writtenFilesOf(record: Pick<TraceRecord, "evidence">, workspaceDirectory: string | null): string[] {
  const files = new Set<string>();
  for (const evidence of record.evidence) {
    const paths = evidence.kind === "file" ? [evidence.detail] : evidence.kind === "shell" ? shellWrittenPathsOf(evidence.detail).map((path) => shellPathOf(path, evidence.cwd)) : [];
    for (const path of paths) {
      const file = workspaceFileOf(path, workspaceDirectory);
      if (file !== null) files.add(file);
    }
  }
  return [...files];
}

/** Two turns of two agents on one file: overlapping (a collision), or not judged (unknown). */
export interface Collision<T extends WriterRecord = WriterRecord> {
  workspaceId: string;
  /** Relative to the workspace folder. */
  file: string;
  /** The two turns, the earlier start first (a turn without one last). */
  turns: [T, T];
}

export interface WritersObserved<T extends WriterRecord = WriterRecord> {
  collisions: Array<Collision<T>>;
  /** Pairs of two agents on one file with a turn missing its start or end: neither a collision nor none. */
  unknown: Array<Collision<T>>;
}

function ordered<T extends WriterRecord>(a: T, b: T): [T, T] {
  const start = (record: T) => turnSpanOf(record).start ?? Number.POSITIVE_INFINITY;
  return start(a) < start(b) || (start(a) === start(b) && a.agentId <= b.agentId) ? [a, b] : [b, a];
}

/**
 * The collisions and the unknown pairs of `records` (any workspaces), per
 * workspace and file, in the records' order. `directoryOf` gives a
 * workspace's folder, null when unknown. Pure.
 */
export function writersObservedOf<T extends WriterRecord>(records: readonly T[], directoryOf: (workspaceId: string) => string | null): WritersObserved<T> {
  // workspace → file → the turns that wrote it, in the records' order.
  const byFile = new Map<string, Map<string, Array<{ agentId: string; start: number | null; end: number | null; record: T }>>>();
  const directories = new Map<string, string | null>();
  for (const record of records) {
    if (!directories.has(record.workspaceId)) directories.set(record.workspaceId, directoryOf(record.workspaceId));
    const files = writtenFilesOf(record, directories.get(record.workspaceId) ?? null);
    if (files.length === 0) continue;
    const perFile = byFile.get(record.workspaceId) ?? new Map<string, Array<{ agentId: string; start: number | null; end: number | null; record: T }>>();
    byFile.set(record.workspaceId, perFile);
    const turn = { agentId: record.agentId, ...turnSpanOf(record), record };
    for (const file of files) perFile.set(file, [...(perFile.get(file) ?? []), turn]);
  }
  const collisions: Array<Collision<T>> = [];
  const unknown: Array<Collision<T>> = [];
  for (const [workspaceId, perFile] of byFile) {
    for (const [file, turns] of perFile) {
      const pairs = turnPairsOf(turns);
      for (const [a, b] of pairs.overlapping) collisions.push({ workspaceId, file, turns: ordered(a.record, b.record) });
      for (const [a, b] of pairs.unknown) unknown.push({ workspaceId, file, turns: ordered(a.record, b.record) });
    }
  }
  return { collisions, unknown };
}
