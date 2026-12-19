import { describe, expect, it } from 'vitest';
import { chromeTouch, touchOnlyFocuses } from './paneChrome.ts';

describe('chromeTouch', () => {
  it('only reveals hidden chrome, wherever the tap lands', () => {
    expect(chromeTouch(false, true)).toBe('reveal');
    expect(chromeTouch(false, false)).toBe('reveal');
  });

  it('lets a tap on visible chrome act', () => {
    expect(chromeTouch(true, true)).toBe('act');
  });

  it('hides visible chrome on a tap elsewhere', () => {
    expect(chromeTouch(true, false)).toBe('hide');
  });
});

describe('touchOnlyFocuses', () => {
  const touch = { focused: false, onHeader: true, onButton: false };

  it('holds back a touch where an unfocused pane hides its toolbar', () => {
    expect(touchOnlyFocuses(touch)).toBe(true);
  });

  it('leaves visible buttons, focused panes and the content alone', () => {
    expect(touchOnlyFocuses({ ...touch, onButton: true })).toBe(false);
    expect(touchOnlyFocuses({ ...touch, focused: true })).toBe(false);
    expect(touchOnlyFocuses({ ...touch, onHeader: false })).toBe(false);
  });
});
