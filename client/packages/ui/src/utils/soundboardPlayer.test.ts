import { fetchEncryptedMedia, useAudioSettingsStore } from '@meza/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hearLocally, loadSound, preloadSounds } from './soundboardPlayer.ts';

vi.mock('@meza/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@meza/core')>()),
  fetchEncryptedMedia: vi.fn(),
}));

// The media API, whose download URLs are the attachment ids.
vi.mock('../../../core/src/api/client.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  transport: {
    unary: async (...args: unknown[]) => ({
      message: { url: (args[4] as { attachmentId: string }).attachmentId },
    }),
  },
}));

function fakeAudio() {
  const gain = { gain: { value: 1 }, connect: vi.fn() };
  const setSinkId = vi.fn(async (_id: string) => {});
  const audio = { setSinkId, createGain: () => gain, destination: {} };
  const source = { connect: vi.fn(() => gain) };
  return {
    setSinkId,
    play: () =>
      hearLocally(
        audio as unknown as AudioContext,
        source as unknown as AudioNode,
      ),
  };
}

describe('hearLocally', () => {
  beforeEach(() => {
    useAudioSettingsStore.setState({
      hearOwnSoundboard: true,
      outputDeviceId: null,
    });
  });

  it('follows the output back to the default after another device', () => {
    const { play, setSinkId } = fakeAudio();
    useAudioSettingsStore.setState({ outputDeviceId: 'headset' });
    play();
    useAudioSettingsStore.setState({ outputDeviceId: null });
    play();
    expect(setSinkId.mock.calls).toEqual([['headset'], ['']]);
  });
});

describe('loadSound', () => {
  const decodeAudioData = vi.fn(async (_data: ArrayBuffer) => ({
    duration: 1,
  }));

  beforeEach(() => {
    vi.stubGlobal(
      'AudioContext',
      class {
        decodeAudioData = decodeAudioData;
      },
    );
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(fetchEncryptedMedia).mockReset();
    decodeAudioData.mockClear();
  });

  // Fetching /media/{id} redirects to the bucket, which the desktop app's
  // origin can't follow (the redirected request's Origin is null).
  it('downloads through a presigned URL, never the /media redirect', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    vi.mocked(fetchEncryptedMedia).mockResolvedValue(bytes);
    await loadSound('/media/sound1');
    expect(fetchEncryptedMedia).toHaveBeenCalledWith('sound1', false, {
      priority: 0,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(decodeAudioData).toHaveBeenCalledWith(bytes.buffer);
  });

  it('downloads a sound once, and again after a failure', async () => {
    vi.mocked(fetchEncryptedMedia)
      .mockRejectedValueOnce(new Error('429'))
      .mockResolvedValue(new Uint8Array([1]));
    await expect(loadSound('/media/sound2')).rejects.toThrow('429');
    await loadSound('/media/sound2');
    await loadSound('/media/sound2');
    expect(fetchEncryptedMedia).toHaveBeenCalledTimes(2);
  });

  it('downloads a clicked sound ahead of the rest of the preload', async () => {
    const core =
      await vi.importActual<typeof import('@meza/core')>('@meza/core');
    vi.mocked(fetchEncryptedMedia).mockImplementation(core.fetchEncryptedMedia);
    const requests: { url: string; respond: (r: Response) => void }[] = [];
    vi.mocked(fetch).mockImplementation(
      (url) =>
        new Promise((respond) => {
          requests.push({ url: String(url), respond });
        }),
    );
    const requested = () => requests.map((r) => r.url);
    const ok = () => new Response(new Uint8Array([1]));

    // Six downloads fill the queue; p6 to p8 wait.
    const ids = Array.from({ length: 9 }, (_, i) => `p${i}`);
    preloadSounds(ids.map((id) => ({ id, audioUrl: `/media/${id}` })));
    await vi.waitFor(() => expect(requests).toHaveLength(6));

    const clicked = loadSound('/media/p8');
    requests[0].respond(ok());
    await vi.waitFor(() => expect(requests).toHaveLength(7));
    expect(requested()[6]).toBe('p8');

    // A failed download is dropped, so the next click tries again.
    requests[6].respond(new Response(null, { status: 500 }));
    await expect(clicked).rejects.toThrow('500');
    const retried = loadSound('/media/p8');
    await vi.waitFor(() => expect(requests).toHaveLength(8));
    for (let i = 1; i < 10; i++) {
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(i));
      requests[i].respond(ok());
    }
    await retried;

    // Each sound downloaded once, and the failed one once more.
    expect(requested().sort()).toEqual([...ids, 'p8'].sort());
  });
});
