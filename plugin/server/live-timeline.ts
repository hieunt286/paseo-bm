/**
 * Reading an agent's own timeline back from Paseo, newest page first, for the
 * server code that needs more than the turn it was given (`readTimelinePages`).
 *
 * Verified on Paseo 0.8: `timeline.refetch({ direction: "tail" })` returns the
 * newest page and `startCursor`; `direction: "before"` with that cursor pages
 * back. Real agents needed 2–5 pages of 200 and under 200 ms.
 */

/** A long-lived agent is read at most this far back. */
export const LIVE_PAGE_LIMIT = 200;
export const LIVE_MAX_PAGES = 25;

export interface LiveTimelinePaseo {
  agents: {
    ref?(agentId: string): {
      timeline: { refetch(options: Record<string, unknown>): Promise<unknown> };
    };
  };
}

interface Page {
  entries?: Array<{ item?: unknown; timestamp?: unknown }>;
  hasOlder?: unknown;
  startCursor?: unknown;
}

/**
 * Reads an agent's timeline newest page first, back at most `pages` pages,
 * handing each page's entries (oldest first, as Paseo returns them) to
 * `visit`. Returns how many entries were read. Never throws: an agent that
 * cannot be read simply yields nothing.
 */
export async function readTimelinePages(
  paseo: LiveTimelinePaseo,
  agentId: string,
  options: { pages: number; limit: number },
  visit: (entries: NonNullable<Page["entries"]>) => void,
): Promise<number> {
  const ref = paseo.agents.ref?.(agentId);
  if (ref === undefined) return 0;
  let cursor: unknown;
  let read = 0;
  for (let page = 0; page < options.pages; page += 1) {
    let payload: Page;
    try {
      payload = (await ref.timeline.refetch(
        cursor === undefined
          ? { direction: "tail", limit: options.limit }
          : { direction: "before", cursor, limit: options.limit },
      )) as Page;
    } catch {
      return read;
    }
    const entries = payload.entries ?? [];
    read += entries.length;
    visit(entries);
    if (payload.hasOlder !== true || payload.startCursor === undefined || payload.startCursor === null) return read;
    cursor = payload.startCursor;
  }
  return read;
}
