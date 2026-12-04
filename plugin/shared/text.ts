/**
 * How a count and a long line are written, in what the screens show and in
 * what the plugin tells an agent (code review 2026-09-30 §3.6).
 *
 * Pure and environment-neutral.
 */

/** `1 bead`, `3 beads`; `many` for a plural that is not `one` + `s` (`1 item needs`, `2 items need`). */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** `text` on one line, cut to at most `max` characters with an ellipsis. */
export function shorten(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/** What marks the place a text was cut (`cutText`; Orchestrator design §5.2, `roles/orchestrator.md`). */
export const TRUNCATED_MARKER = "...[truncated]";

/** The marker on a line of its own, between the kept start and end. */
const CUT = `\n${TRUNCATED_MARKER}\n`;

/**
 * `text` cut to at most `limit` code points (never below the marker's own
 * length): its start and its end, the marker between them. Shorter text is
 * returned as it is. Counted in code points, so a cut never splits one.
 */
export function cutText(text: string, limit: number): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const keep = Math.max(0, limit - Array.from(CUT).length);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${chars.slice(0, head).join("")}${CUT}${tail > 0 ? chars.slice(chars.length - tail).join("") : ""}`;
}
