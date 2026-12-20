import { fetchEncryptedMedia, useAudioSettingsStore } from '@meza/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hearLocally, loadSound } from './soundboardPlayer.ts';

vi.mock('@meza/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@meza/core')>()),
  fetchEncryptedMedia: vi.fn(),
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
});
