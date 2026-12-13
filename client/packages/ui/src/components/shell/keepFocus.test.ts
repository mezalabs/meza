import { describe, expect, it } from 'vitest';
import { REFOCUS_WINDOW_MS, shouldTakeFocus } from './keepFocus.ts';

const base = { requested: true, firstClaim: false, focusLost: false, ageMs: 0 };

describe('shouldTakeFocus', () => {
  it('the moved row takes focus when it first renders', () => {
    expect(shouldTakeFocus({ ...base, firstClaim: true })).toBe(true);
  });

  it('a remount soon after takes focus back from the page', () => {
    expect(shouldTakeFocus({ ...base, focusLost: true, ageMs: 50 })).toBe(true);
  });

  it('leaves focus that went somewhere else', () => {
    expect(shouldTakeFocus({ ...base, focusLost: false, ageMs: 50 })).toBe(
      false,
    );
  });

  it('stops taking it back once the move is old', () => {
    expect(
      shouldTakeFocus({ ...base, focusLost: true, ageMs: REFOCUS_WINDOW_MS }),
    ).toBe(false);
  });

  it('only for the row the move asked for', () => {
    expect(
      shouldTakeFocus({ ...base, requested: false, firstClaim: true }),
    ).toBe(false);
  });
});
