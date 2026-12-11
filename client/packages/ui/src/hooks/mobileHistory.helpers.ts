/**
 * Keeps the browser history stack in step with the mobile navigation layers
 * (channel slide-over, voice fullscreen, overlay, image viewer). Split out of
 * useMobileHistory so the bookkeeping is unit-testable against a fake history.
 *
 * Each open layer owns one synthetic history entry above the app's base entry,
 * so Android's back button and browser back pop one layer at a time. Layers can
 * close two ways:
 *  - from history (back button, back gesture): the popstate dismisses the top
 *    layer, and the entry is already gone;
 *  - from the UI (swipe-back, a back arrow, disconnecting voice, "Show in
 *    chat"): the store closes the layer directly, and its entry is now surplus.
 *    `sync` pops surplus entries with one `history.go(-n)` and ignores the
 *    popstate that traversal fires, so a later back press isn't swallowed by a
 *    stale entry.
 */

export interface HistoryLike {
  pushState(data: unknown, unused: string): void;
  go(delta: number): void;
}

export interface MobileHistorySync {
  /** Push or pop synthetic entries until they match `targetDepth` open layers. */
  sync(targetDepth: number): void;
  /**
   * Handle a popstate. Returns true when it came from the user going back, so
   * the caller should dismiss the top layer; false when it was our own
   * traversal (or there was nothing of ours to pop).
   */
  onPopState(targetDepth: number): boolean;
}

export function createMobileHistorySync(
  history: HistoryLike,
): MobileHistorySync {
  // Synthetic entries we own above the base entry.
  let depth = 0;
  // A history.go() we issued whose popstate hasn't arrived yet. While it is in
  // flight, pushing would land on the entry about to be traversed away from,
  // so reconciliation waits for it.
  let popping = false;

  function sync(targetDepth: number): void {
    if (popping) return;
    while (depth < targetDepth) {
      depth++;
      history.pushState({ mobileNav: depth }, '');
    }
    if (depth > targetDepth) {
      const surplus = depth - targetDepth;
      depth = targetDepth;
      popping = true;
      history.go(-surplus);
    }
  }

  function onPopState(targetDepth: number): boolean {
    if (popping) {
      popping = false;
      // Layers may have opened or closed while the traversal was in flight.
      sync(targetDepth);
      return false;
    }
    if (depth <= 0) return false;
    depth--;
    return true;
  }

  return { sync, onPopState };
}
