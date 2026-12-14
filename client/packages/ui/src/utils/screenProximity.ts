/** How close an element is to what the user can see. */
export type ScreenProximity = 'visible' | 'near' | 'far';

interface VerticalSpan {
  top: number;
  bottom: number;
}

/**
 * Classify a target against the visible part of its scroll container:
 * visible if any of it is on screen, near if it is within `margin` pixels
 * above or below, far otherwise. Pure, so it can be tested without a DOM.
 */
export function screenProximity(
  target: VerticalSpan,
  viewport: VerticalSpan,
  margin: number,
): ScreenProximity {
  if (target.bottom > viewport.top && target.top < viewport.bottom)
    return 'visible';
  if (
    target.bottom > viewport.top - margin &&
    target.top < viewport.bottom + margin
  )
    return 'near';
  return 'far';
}
