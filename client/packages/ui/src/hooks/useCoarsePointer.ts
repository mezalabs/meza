import { useSyncExternalStore } from 'react';

const TOUCH_QUERY = '(hover: none) and (pointer: coarse)';

function subscribe(callback: () => void): () => void {
  const mql = window.matchMedia(TOUCH_QUERY);
  mql.addEventListener('change', callback);
  return () => mql.removeEventListener('change', callback);
}

function getSnapshot(): boolean {
  return window.matchMedia(TOUCH_QUERY).matches;
}

/**
 * `true` when the main input is a finger: no hover, coarse pointer. Decides
 * interaction (long-press and action sheets instead of hover, drag and right
 * click), not layout; a narrow desktop window still has a mouse.
 */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
