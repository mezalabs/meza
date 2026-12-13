/** How long after a keyboard move a remounted row takes focus back. */
export const REFOCUS_WINDOW_MS = 2000;

/**
 * Whether a channel row should focus itself after a keyboard move. The
 * moved row takes focus once, as soon as it renders. Updates for the same
 * move can arrive after that (an earlier move's reply or gateway event
 * landing after a later move), remounting the row and dropping focus to the
 * page; within a short window the row takes it back, unless focus has gone
 * somewhere else.
 */
export function shouldTakeFocus({
  requested,
  firstClaim,
  focusLost,
  ageMs,
}: {
  /** A keyboard move asked for this row. */
  requested: boolean;
  /** This is the first render to answer that request. */
  firstClaim: boolean;
  /** Nothing has focus: the page body does. */
  focusLost: boolean;
  /** Time since the move. */
  ageMs: number;
}): boolean {
  if (!requested) return false;
  return firstClaim || (focusLost && ageMs < REFOCUS_WINDOW_MS);
}
