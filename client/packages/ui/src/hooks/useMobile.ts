import { useSyncExternalStore } from 'react';
import { mediaQueryStore } from './mediaQueryStore.ts';

const mobile = mediaQueryStore('(max-width: 767px)');

/** Whether the viewport is mobile now; useMobile follows changes. */
export const isMobileViewport = mobile.getSnapshot;

function getServerSnapshot(): boolean {
  return false;
}

/**
 * Reactive hook that returns `true` when the viewport is <= 767px (mobile).
 * Uses `matchMedia` for efficient change detection (no resize polling).
 * Returns `false` during SSR / initial server render for hydration safety.
 */
export function useMobile(): boolean {
  return useSyncExternalStore(
    mobile.subscribe,
    mobile.getSnapshot,
    getServerSnapshot,
  );
}
