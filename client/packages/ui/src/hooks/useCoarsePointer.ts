import { useSyncExternalStore } from 'react';

const TOUCH_QUERY = '(hover: none) and (pointer: coarse)';

// One MediaQueryList for the app: every menu trigger reads this hook, so
// building a list per call (and per render) adds up in long message lists.
let mql: MediaQueryList | undefined;
function query(): MediaQueryList {
  mql ??= window.matchMedia(TOUCH_QUERY);
  return mql;
}

function subscribe(callback: () => void): () => void {
  const list = query();
  list.addEventListener('change', callback);
  return () => list.removeEventListener('change', callback);
}

function getSnapshot(): boolean {
  return query().matches;
}

/**
 * `true` when the main input is a finger: no hover, coarse pointer. Decides
 * interaction (long-press and action sheets instead of hover, drag and right
 * click), not layout; a narrow desktop window still has a mouse.
 */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
