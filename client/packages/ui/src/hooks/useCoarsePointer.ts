import { useSyncExternalStore } from 'react';
import { mediaQueryStore } from './mediaQueryStore.ts';

const touch = mediaQueryStore('(hover: none) and (pointer: coarse)');

/**
 * `true` when the main input is a finger: no hover, coarse pointer. Decides
 * interaction (long-press and action sheets instead of hover, drag and right
 * click), not layout; a narrow desktop window still has a mouse.
 */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(touch.subscribe, touch.getSnapshot, () => false);
}
