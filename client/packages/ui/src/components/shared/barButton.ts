/**
 * Icon button in the sidebar footer and the message composer: a 32px hit
 * target, 44px below the md breakpoint (touch).
 */
export const BAR_BUTTON =
  'flex flex-shrink-0 items-center justify-center rounded-md size-hit max-md:size-hit-touch transition-colors';

/** Icon size for a BAR_BUTTON. */
export const BAR_ICON_SIZE = 20;

/**
 * Composer text padding, shared by the editor and its loading placeholder.
 * Vertical: centres a 22px line in a bar (44px, 52px below md) inside the
 * 1px border. Left: keeps the text 54px inside the bar's border, where it
 * sat before the bar buttons (px-1.5 + 32px, 44px below md) were sized.
 */
export const COMPOSER_TEXT_PAD = 'pl-4 max-md:pl-1 pr-3 py-2.5 max-md:py-3.5';
