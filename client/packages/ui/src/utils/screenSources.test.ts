import type { ScreenSource } from '@meza/core';
import { describe, expect, it, vi } from 'vitest';
import { listNames, loadThumbnails } from './screenSources.ts';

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
      () => true,
      list.apply,
    );
    await vi.waitFor(() => expect(list.get()[1].thumbnail).toBe('S'));
    expect(list.get()[0].thumbnail).toBe('');
    // A window that opened or closed meanwhile doesn't move the cards.
    finishWindows([source('window:1:0', 'W'), source('window:9:0', 'N')]);
    await done;
    expect(list.get()[0].thumbnail).toBe('W');
    expect(list.get().map((s) => s.id)).toEqual(['window:1:0', 'screen:0:0']);
  });

  it('asks once more when the capture lacks a listed window', async () => {
    const names = [source('window:1:0'), source('window:2:0')];
    const list = picker(names);
    const getSources = vi
      .fn()
      .mockResolvedValueOnce([source('window:1:0', 'old')])
      .mockResolvedValue([source('window:2:0', 'B')]);
    await loadThumbnails(getSources, names, () => true, list.apply);
    expect(list.get().map((s) => s.thumbnail)).toEqual(['old', 'B']);
    // Window 1 has closed since; that is no reason to keep asking.
    expect(getSources).toHaveBeenCalledTimes(2);
  });

  it('stops once the picker is closed', async () => {
    const getSources = vi.fn().mockResolvedValue([]);
    const apply = vi.fn();
    await loadThumbnails(
      getSources,
      [source('window:1:0')],
      () => false,
      apply,
    );
    expect(getSources).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
  });

  it('asks nothing more of an older app that sent thumbnails at once', async () => {
    const getSources = vi.fn();
    await loadThumbnails(
      getSources,
      [source('screen:0:0', 'S')],
      () => true,
      vi.fn(),
    );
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
      () => true,
      list.apply,
    );
    expect(list.get()).toEqual(names);
    warn.mockRestore();
  });
});

describe('listNames', () => {
  it('asks a busy older app again until it answers', async () => {
    const names = [source('screen:0:0', 'S')];
    const getSources = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(names);
    expect(await listNames(getSources, () => true)).toBe(names);
  });

  it('takes null at its word where the system may have its own picker', async () => {
    const getSources = vi.fn().mockResolvedValue(null);
    expect(await listNames(getSources, () => false)).toBeNull();
    expect(getSources).toHaveBeenCalledTimes(1);
  });
});
