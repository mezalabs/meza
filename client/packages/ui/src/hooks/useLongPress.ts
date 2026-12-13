import { useCallback, useRef } from 'react';
import { isEditableTarget } from '../menus/nativeMenu.ts';

const DEFAULT_DELAY = 400;
const DEFAULT_MOVE_THRESHOLD = 10;

interface UseLongPressOptions {
  delay?: number;
  moveThreshold?: number;
  /** Neither starts a press nor claims the touch, so an outer one gets it. */
  disabled?: boolean;
}

// Touches already taken by a long-press handler. React touch events bubble,
// through portals too, so one inside another (a role inside a profile popover
// inside a member row) would otherwise open both. The innermost claims it.
const claimed = new WeakSet<object>();

/**
 * Claims `event` for the first long-press handler it reaches. `false` when an
 * inner handler already did.
 */
export function claimTouch(event: object): boolean {
  if (claimed.has(event)) return false;
  claimed.add(event);
  return true;
}

/**
 * Custom long-press detection for touch devices.
 * Fires after `delay` ms (default 400) if the user doesn't move beyond `moveThreshold`.
 * Cancels on movement (allows scrolling and text selection).
 * Triggers haptic feedback via navigator.vibrate on activation.
 *
 * Returns React touch event handlers to spread onto the target element.
 * Nested handlers don't both fire: the innermost enabled one takes the touch.
 */
export function useLongPress(
  onLongPress: (rect: DOMRect) => void,
  options?: UseLongPressOptions,
) {
  const delay = options?.delay ?? DEFAULT_DELAY;
  const moveThreshold = options?.moveThreshold ?? DEFAULT_MOVE_THRESHOLD;
  const disabled = options?.disabled ?? false;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startRef = useRef({ x: 0, y: 0 });
  const firedRef = useRef(false);

  const clear = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const onTouchStart = useCallback(
    (e: React.TouchEvent) => {
      // Reset first: a touch we skip mustn't inherit the last press's state,
      // or its touchend would swallow the tap.
      clear();
      firedRef.current = false;
      if (disabled) return;
      const touch = e.touches[0];
      if (!touch) return;
      // Holding a text field selects and pastes; it doesn't open a menu.
      if (isEditableTarget(e.target)) return;
      if (!claimTouch(e.nativeEvent)) return;
      startRef.current = { x: touch.clientX, y: touch.clientY };

      const target = e.currentTarget;
      timerRef.current = setTimeout(() => {
        firedRef.current = true;
        // Haptic feedback
        if (navigator.vibrate) navigator.vibrate(10);
        onLongPress(target.getBoundingClientRect());
      }, delay);
    },
    [onLongPress, delay, disabled, clear],
  );

  const onTouchMove = useCallback(
    (e: React.TouchEvent) => {
      if (!timerRef.current) return;
      const touch = e.touches[0];
      if (!touch) return;
      const dx = touch.clientX - startRef.current.x;
      const dy = touch.clientY - startRef.current.y;
      if (Math.abs(dx) > moveThreshold || Math.abs(dy) > moveThreshold) {
        clear();
      }
    },
    [clear, moveThreshold],
  );

  const onTouchEnd = useCallback(
    (e: React.TouchEvent) => {
      clear();
      // If long-press fired, prevent the subsequent click/context menu
      if (firedRef.current) {
        e.preventDefault();
      }
    },
    [clear],
  );

  return { onTouchStart, onTouchMove, onTouchEnd };
}
