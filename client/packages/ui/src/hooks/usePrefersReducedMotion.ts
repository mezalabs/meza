import { useSyncExternalStore } from 'react';
import { mediaQueryStore } from './mediaQueryStore.ts';

const reduce = mediaQueryStore('(prefers-reduced-motion: reduce)');

/** `true` when the system asks for less motion. */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    reduce.subscribe,
    reduce.getSnapshot,
    () => false,
  );
}
