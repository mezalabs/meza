import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BindPresses } from './bindPresses.ts';

let log: string[];
let presses: BindPresses<'mute' | 'deafen' | 'toggle'>;
beforeEach(() => {
  vi.useFakeTimers();
  log = [];
  presses = new BindPresses(
    (id) => id !== 'toggle',
    (id) => log.push(`+${id}`),
    (id) => log.push(`-${id}`),
  );
});
afterEach(() => vi.useRealTimers());

describe('a hold', () => {
  it('acts once when both the window and the global keys see it', () => {
    presses.globalPress('mute', true);
    presses.domDown('mute', 'KeyV');
    presses.domUp('KeyV');
    presses.globalRelease('mute');
    expect(log).toEqual(['+mute', '-mute']);
  });

  it('carries on across losing and getting focus', () => {
    presses.domDown('mute', 'KeyV');
    presses.globalPress('mute', true);
    presses.blur();
    expect(log).toEqual(['+mute']);
    presses.globalRelease('mute');
    expect(log).toEqual(['+mute', '-mute']);
  });

  it('ends on blur, unless its global press was only late', () => {
    presses.domDown('mute', 'KeyV');
    presses.blur();
    expect(log).toEqual(['+mute', '-mute']);
    presses.globalPress('mute', false);
    presses.globalRelease('mute');
    expect(log).toEqual(['+mute', '-mute', '+mute', '-mute']);
  });

  it('does not repeat a quick tap whose global events come after blur', () => {
    presses.domDown('mute', 'KeyV');
    presses.domUp('KeyV');
    presses.blur();
    presses.globalPress('mute', false);
    presses.globalRelease('mute');
    expect(log).toEqual(['+mute', '-mute']);
  });

  it('is kept when an earlier tap is released late', () => {
    presses.domDown('mute', 'KeyV');
    presses.domUp('KeyV');
    presses.domDown('mute', 'KeyV');
    presses.globalPress('mute', true);
    presses.globalRelease('mute');
    expect(log).toEqual(['+mute', '-mute', '+mute']);
    presses.globalPress('mute', true);
    presses.domUp('KeyV');
    expect(log).toHaveLength(4);
  });

  it('works on global keys alone, and ends on cleanup', () => {
    presses.globalPress('mute', false);
    presses.globalPress('deafen', false);
    presses.globalRelease('mute');
    presses.releaseAll();
    expect(log).toEqual(['+mute', '+deafen', '-mute', '-deafen']);
  });
});

describe('a toggle', () => {
  it('acts once when its global press comes after blur', () => {
    presses.domDown('toggle', 'KeyM');
    presses.blur();
    presses.globalPress('toggle', false);
    presses.globalRelease('toggle');
    expect(log).toEqual(['+toggle']);
    vi.advanceTimersByTime(1_000);
    presses.globalPress('toggle', false);
    expect(log).toEqual(['+toggle', '+toggle']);
  });

  it('acts on every press, in the window and outside it', () => {
    for (let i = 0; i < 2; i++) {
      presses.domDown('toggle', 'KeyM');
      presses.domUp('KeyM');
    }
    vi.advanceTimersByTime(1_000);
    presses.globalPress('toggle', true);
    for (let i = 0; i < 2; i++) presses.globalPress('toggle', false);
    expect(log).toHaveLength(4);
  });
});
