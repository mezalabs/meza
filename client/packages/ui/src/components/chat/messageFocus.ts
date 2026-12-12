/** Something focus can go back to: an element, or what stands in for one in tests. */
export interface Focusable {
  readonly isConnected: boolean;
  focus(options?: FocusOptions): void;
}

/**
 * Focus the first candidate still in the document, without scrolling the
 * message list. Returns whether one took focus. An overlay closing over a
 * trigger that has since gone (the menu item it was opened from, or the
 * message it deleted) would otherwise leave focus on <body>.
 */
export function focusFirstConnected(
  candidates: readonly (Focusable | null | undefined)[],
): boolean {
  for (const el of candidates) {
    if (el?.isConnected) {
      el.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}

/**
 * The message row after `row` in its list, or else the one before it: where
 * keyboard focus belongs once `row` is deleted.
 */
export function neighborMessageRow(
  row: HTMLElement | null,
): HTMLElement | null {
  const list = row?.parentElement?.closest('[data-testid="message-list"]');
  if (!row || !list) return null;
  const rows = Array.from(
    list.querySelectorAll<HTMLElement>('[data-message-id]'),
  );
  const i = rows.indexOf(row);
  if (i < 0) return null;
  return rows[i + 1] ?? rows[i - 1] ?? null;
}
