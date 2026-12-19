import type { DesktopCapturerSource, SourcesOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { ScreenSources } from './screenSources.js';

const source = (id: string, jpeg = 'x') =>
  ({
    id,
    name: `name of ${id}`,
    thumbnail: { isEmpty: () => !jpeg, toJPEG: () => Buffer.from(jpeg) },
  }) as unknown as DesktopCapturerSource;

function setup(
  getSources: (o: SourcesOptions) => Promise<DesktopCapturerSource[]>,
) {
  const spy = vi.fn(getSources);
  const log = vi.fn();
  const sources = new ScreenSources({
    getSources: spy,
    ownWindowIds: () => ['window:7:1'],
    thumbnailSize: () => ({ width: 320, height: 180 }),
    log,
  });
  return { sources, getSources: spy, log };
}

describe('ScreenSources', () => {
  it('lists names without capturing anything', async () => {
    const { sources, getSources } = setup(async () => [source('screen:0:0')]);
    expect(await sources.list({ thumbnails: false })).toEqual([
      { id: 'screen:0:0', name: 'name of screen:0:0', thumbnail: '' },
    ]);
    expect(getSources).toHaveBeenCalledWith({
      types: ['screen', 'window'],
      thumbnailSize: { width: 0, height: 0 },
    });
  });

  it('returns everything with thumbnails to a page that sends no options', async () => {
    const { sources, getSources } = setup(async () => [source('window:1:0')]);
    const [listed] = await sources.list();
    expect(listed.thumbnail).toBe(Buffer.from('x').toString('base64'));
    expect(getSources.mock.calls[0][0].types).toEqual(['screen', 'window']);
  });

  it("leaves out the app's own windows, whichever process part they carry", async () => {
    const { sources } = setup(async () => [
      source('window:7:0'),
      source('window:70:0'),
    ]);
    const listed = await sources.list();
    expect(listed.map((s) => s.id)).toEqual(['window:70:0']);
    expect(sources.find('window:7:0')).toBeUndefined();
  });

  it('only finds sources from the latest full list', async () => {
    let windows = [source('window:1:0')];
    const { sources } = setup(async () => windows);
    expect(sources.find('window:1:0')).toBeUndefined();
    await sources.list({ thumbnails: false });
    expect(sources.find('window:1:0')).toEqual({
      id: 'window:1:0',
      name: 'name of window:1:0',
    });
    windows = [source('window:2:0')];
    await sources.list({ thumbnails: false });
    expect(sources.find('window:1:0')).toBeUndefined();
    expect(sources.find('window:2:0')).toBeDefined();
  });

  it("keeps a new window when a cancelled picker's capture ends late", async () => {
    const { sources } = setup(async ({ types }) =>
      types.length === 1
        ? [source('window:1:0')]
        : [source('window:1:0'), source('window:2:0')],
    );
    await sources.list({ thumbnails: false });
    await sources.list({ types: ['window'] });
    expect(sources.find('window:2:0')).toBeDefined();
  });

  it('answers a listing while another is running', async () => {
    let finish: (s: DesktopCapturerSource[]) => void = () => {};
    const { sources } = setup(({ types }) =>
      types.length === 1
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve([source('screen:0:0')]),
    );
    const slow = sources.list({ types: ['window'] });
    expect(await sources.list({ thumbnails: false })).toHaveLength(1);
    finish([]);
    await slow;
  });

  it('logs counts and times but no window titles', async () => {
    const { sources, log } = setup(async () => [
      source('window:1:0', ''),
      source('window:2:0'),
    ]);
    await sources.list({ types: ['window'] });
    expect(log.mock.calls[0][0]).toMatch(
      /^getSources window thumbnails: 2 sources, 1 without a thumbnail, capture \d+ ms/,
    );
    expect(log.mock.calls[0][0]).not.toContain('name of');
  });

  it('returns an empty list when capture is refused', async () => {
    const { sources } = setup(() => Promise.reject('Failed to get sources.'));
    expect(await sources.list()).toEqual([]);
  });
});
