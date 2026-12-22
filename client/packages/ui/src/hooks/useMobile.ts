import { useSyncExternalStore } from 'react';

const MOBILE_QUERY = '(max-width: 767px)';

// One query for every caller: each name in a message list asks.
let mql: MediaQueryList | undefined;
function query(): MediaQueryList {
  mql ??= window.matchMedia(MOBILE_QUERY);
  return mql;
}

function subscribe(callback: () => void): () => void {
  const q = query();
  q.addEventListener('change', callback);
  return () => q.removeEventListener('change', callback);
}

/** Whether the viewport is mobile now; useMobile follows changes. */
export function isMobileViewport(): boolean {
  return query().matches;
}

function getServerSnapshot(): boolean {
  return false;
}

/**
 * Reactive hook that returns `true` when the viewport is <= 767px (mobile).
 * Uses `matchMedia` for efficient change detection (no resize polling).
 * Returns `false` during SSR / initial server render for hydration safety.
 */
export function useMobile(): boolean {
  return useSyncExternalStore(subscribe, isMobileViewport, getServerSnapshot);
}
