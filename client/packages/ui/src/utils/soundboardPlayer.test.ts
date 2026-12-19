import { useAudioSettingsStore } from '@meza/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hearLocally } from './soundboardPlayer.ts';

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
