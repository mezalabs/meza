/**
 * Paging through a channel's history: the pure parts.
 *
 * The store holds one contiguous window of a channel's messages, oldest
 * first. Scrolling up joins older pages onto its front (`before` the oldest
 * loaded id) and, after a jump into history, scrolling down joins newer pages
 * onto its back (`after` the newest) until the live end. The window never
 * grows past MESSAGE_WINDOW_MAX: a page pushes the far end out instead.
 *
 * Message ids are ULIDs, so comparing them as strings orders them in time.
 */

/** Messages asked for per page. The server caps a page at 100. */
export const MESSAGE_PAGE_SIZE = 50;

/** Most messages the store keeps loaded for one channel. */
export const MESSAGE_WINDOW_MAX = 500;

interface HasId {
  id: string;
}

function compareIds(a: HasId, b: HasId): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Oldest first, each id once (the first copy wins). */
export function sortUnique<T extends HasId>(messages: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const m of messages) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out.sort(compareIds);
}

/**
 * Join a page fetched with `before: cursor` onto the front of the window.
 *
 * `cursor` is the window's oldest id when the request went out. If that is
 * no longer the oldest message (a jump replaced the window, or a message was
 * trimmed or deleted meanwhile), there may be a gap between the page and the
 * window, so this returns null and the page is dropped. The next request
 * starts from the new oldest message.
 */
export function joinOlder<T extends HasId>(
  window: readonly T[],
  page: readonly T[],
  cursor: string,
): T[] | null {
  if (window[0]?.id !== cursor) return null;
  const older = sortUnique(page).filter((m) => m.id < cursor);
  return older.length > 0 ? [...older, ...window] : [...window];
}

/** The mirror of joinOlder: a page fetched with `after: cursor`. */
export function joinNewer<T extends HasId>(
  window: readonly T[],
  page: readonly T[],
  cursor: string,
): T[] | null {
  if (window.length === 0 || window[window.length - 1].id !== cursor) {
    return null;
  }
  const newer = sortUnique(page).filter((m) => m.id > cursor);
  return newer.length > 0 ? [...window, ...newer] : [...window];
}

/**
 * Append messages that arrived live (over the gateway) to the window's back,
 * skipping any it already has or that are not newer than its last message.
 */
export function appendLive<T extends HasId>(
  window: readonly T[],
  live: readonly T[],
): T[] {
  const last = window[window.length - 1]?.id ?? '';
  const have = new Set(window.map((m) => m.id));
  const extra = sortUnique(live).filter((m) => m.id > last && !have.has(m.id));
  return extra.length > 0 ? [...window, ...extra] : [...window];
}

/**
 * Bound the window to `max` messages. `keep: 'start'` keeps the oldest (the
 * reader is paging up, so the newest go), `keep: 'end'` the newest.
 */
export function trimWindow<T>(
  messages: readonly T[],
  max: number,
  keep: 'start' | 'end',
): { kept: T[]; dropped: T[] } {
  const excess = messages.length - max;
  if (excess <= 0) return { kept: [...messages], dropped: [] };
  return keep === 'start'
    ? { kept: messages.slice(0, max), dropped: messages.slice(max) }
    : { kept: messages.slice(excess), dropped: messages.slice(0, excess) };
}

/**
 * Where a window may be missing messages: live ones sent while the gateway
 * was disconnected never arrived. Holds the newest message loaded at the
 * first and the last disconnect since the window was last fetched.
 */
export interface WindowGap {
  first: string;
  last: string;
}

/**
 * Merge a freshly fetched latest page (entering a channel, a reconnect) into
 * the window the store already holds.
 *
 * - Messages in the window newer than the page arrived live while the request
 *   was in flight, and `pending` were buffered while viewing history; both
 *   are kept after the page.
 * - Messages in the window older than the page are kept only if the window
 *   reaches into the page (it holds the page's oldest message), so there is
 *   no gap. That keeps the history the reader already scrolled back through.
 *   Otherwise the page replaces them.
 * - A window with a `gap` the page doesn't cover has a hole paging would
 *   never fill, as it only asks for what comes before the oldest message. So
 *   of its older messages only those after the gap are kept (`cut`).
 * - Window messages inside the page's range that the page lacks were deleted
 *   meanwhile and go.
 */
export function mergeLatest<T extends HasId>(
  window: readonly T[],
  page: readonly T[],
  pending: readonly T[] = [],
  gap?: WindowGap,
): { messages: T[]; keptOlder: boolean; cut: boolean } {
  const fetched = sortUnique(page);
  if (fetched.length === 0) {
    // Nothing to anchor on: keep what we have, plus anything buffered.
    return {
      messages: appendLive(window, pending),
      keptOlder: true,
      cut: false,
    };
  }
  const first = fetched[0].id;
  const last = fetched[fetched.length - 1].id;
  const cut = !!gap && first > gap.first;
  const keptOlder = window.some((m) => m.id === first);
  const older = keptOlder
    ? window.filter((m) => m.id < first && !(cut && m.id <= gap.last))
    : [];
  const newer = window.filter((m) => m.id > last);
  return {
    messages: appendLive([...older, ...fetched], [...newer, ...pending]),
    keptOlder: keptOlder && older.length > 0,
    cut,
  };
}

/** What a scroll position calls for. */
export interface PagingNeed {
  older: boolean;
  newer: boolean;
}

/** How close (px) to an end of the list a page starts loading. */
export function pagingMargin(clientHeight: number): number {
  return Math.max(600, clientHeight);
}

/**
 * Which pages to load for this scroll position: older when within a screen
 * of the top and more exist, newer when within a screen of the bottom and
 * the window stops short of the live end. A direction already loading, or
 * that failed (it waits for a retry), is left alone.
 */
export function pagingNeed(args: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  hasOlder: boolean;
  hasNewer: boolean;
  olderBusy: boolean;
  newerBusy: boolean;
}): PagingNeed {
  const margin = pagingMargin(args.clientHeight);
  const fromBottom = args.scrollHeight - args.scrollTop - args.clientHeight;
  return {
    older: args.hasOlder && !args.olderBusy && args.scrollTop < margin,
    newer: args.hasNewer && !args.newerBusy && fromBottom < margin,
  };
}

/**
 * Index of the row to anchor the view on: the first row whose top is on
 * screen (at or below `viewportTop`, above `viewportBottom`). A row only
 * peeking in from above is passed over, because it can still change height
 * (a page just loaded and not yet decrypted), and anchoring on its top
 * would let that change move everything the reader is looking at.
 *
 * When no row starts on screen (one row taller than the viewport fills
 * it), the row covering the viewport's top is used. Returns -1 for no rows.
 * Rows are in document order, so their tops ascend; binary search, since
 * `topOf` is a layout read and a window can hold hundreds of rows.
 */
export function anchorRowIndex(
  count: number,
  topOf: (index: number) => number,
  viewportTop: number,
  viewportBottom: number,
): number {
  if (count === 0) return -1;
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (topOf(mid) >= viewportTop) hi = mid;
    else lo = mid + 1;
  }
  if (lo === count) return count - 1;
  if (lo > 0 && topOf(lo) >= viewportBottom) return lo - 1;
  return lo;
}

/** A row's distance from the top of the scroll viewport, saved by id. */
export interface ScrollAnchor {
  id: string;
  offset: number;
}

/**
 * How far to move scrollTop so the anchor row sits where it was: content
 * added or grown above it pushed it down by exactly this much.
 */
export function anchorCorrection(
  saved: ScrollAnchor,
  currentOffset: number,
): number {
  return currentOffset - saved.offset;
}

/**
 * The newest message's ID, '' for none. Live messages are kept in arrival
 * order, so it isn't always the last one's.
 */
export function newestMessageId(messages: readonly { id: string }[]): string {
  let newest = '';
  for (const { id } of messages) if (id > newest) newest = id;
  return newest;
}
