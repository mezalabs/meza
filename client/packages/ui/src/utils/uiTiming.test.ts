import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openFileDialog } from './uiTiming.ts';

function fakeInput() {
  return Object.assign(new EventTarget(), {
    accept: 'image/png',
    click: vi.fn(),
  }) as unknown as HTMLInputElement;
}

describe('openFileDialog', () => {
  const log = vi.fn();
  let win: EventTarget;

  beforeEach(() => {
    log.mockClear();
    win = Object.assign(new EventTarget(), {
      electronAPI: { uiTiming: { ping: () => Promise.resolve(), log } },
    });
    vi.stubGlobal('window', win);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('logs once when the window loses focus to the dialog', () => {
    const input = fakeInput();
    openFileDialog(input);
    openFileDialog(input); // an impatient second click
    expect(input.click).toHaveBeenCalledTimes(2);
    win.dispatchEvent(new Event('blur'));
    win.dispatchEvent(new Event('blur'));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(
      /^file dialog \(accept "image\/png"\): window lost focus \d+ ms after the click/,
    );
  });

  it('stops waiting when the dialog closes', () => {
    const input = fakeInput();
    openFileDialog(input);
    input.dispatchEvent(new Event('cancel'));
    win.dispatchEvent(new Event('blur'));
    expect(log).not.toHaveBeenCalled();
  });

  it('just opens the dialog on the web', () => {
    vi.stubGlobal('window', new EventTarget());
    const input = fakeInput();
    openFileDialog(input);
    expect(input.click).toHaveBeenCalledTimes(1);
  });
});
