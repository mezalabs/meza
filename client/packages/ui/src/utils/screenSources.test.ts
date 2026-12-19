import type { ScreenSource } from '@meza/core';
import { describe, expect, it, vi } from 'vitest';
import { loadThumbnails } from './screenSources.ts';

const source = (id: string, thumbnail = ''): ScreenSource => ({
  id,
  name: id,
  thumbnail,
});

function picker(names: ScreenSource[]) {
  let sources = names;
  return {
    get: () => sources,
    apply: (update: (s: ScreenSource[]) => ScreenSource[]) => {
      sources = update(sources);
    },
  };
}

describe('loadThumbnails', () => {
  it('shows the screens without waiting for the windows', async () => {
    const names = [source('window:1:0'), source('screen:0:0')];
    const list = picker(names);
    let finishWindows: (s: ScreenSource[]) => void = () => {};
    const done = loadThumbnails(
      (options) =>
        options?.types?.[0] === 'screen'
          ? Promise.resolve([source('screen:0:0', 'S')])
          : new Promise((resolve) => {
              finishWindows = resolve;
            }),
      names,
      list.apply,
    );
    await vi.waitFor(() => expect(list.get()[1].thumbnail).toBe('S'));
    expect(list.get()[0].thumbnail).toBe('');
    // A window that opened or closed meanwhile doesn't move the cards.
    finishWindows([source('window:9:0', 'N')]);
    await done;
    expect(list.get().map((s) => s.id)).toEqual(['window:1:0', 'screen:0:0']);
  });

  it('asks nothing more of an older app that sent thumbnails at once', async () => {
    const getSources = vi.fn();
    await loadThumbnails(getSources, [source('screen:0:0', 'S')], vi.fn());
    expect(getSources).not.toHaveBeenCalled();
  });

  it('keeps the names when thumbnails fail or an older app is busy', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const names = [source('window:1:0'), source('screen:0:0')];
    const list = picker(names);
    await loadThumbnails(
      (options) =>
        options?.types?.[0] === 'screen'
          ? Promise.reject(new Error('gone'))
          : Promise.resolve(null),
      names,
      list.apply,
    );
    expect(list.get()).toEqual(names);
    warn.mockRestore();
  });
});
