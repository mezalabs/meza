import { describe, expect, it } from 'vitest';
import { STREAM_SILENT_GAIN, screenShareGain } from './streamAudio.ts';

describe('screenShareGain', () => {
  it('is silent until the viewer unmutes the stream', () => {
    expect(
      screenShareGain({ listening: false, deafened: false, outputVolume: 1 }),
    ).toBe(STREAM_SILENT_GAIN);
  });

  it('plays at the output volume once unmuted', () => {
    expect(
      screenShareGain({ listening: true, deafened: false, outputVolume: 0.6 }),
    ).toBe(0.6);
  });

  it('is silent while deafened', () => {
    expect(
      screenShareGain({ listening: true, deafened: true, outputVolume: 1 }),
    ).toBe(STREAM_SILENT_GAIN);
  });

  it('never returns 0, which LiveKit would drop before the track attaches', () => {
    expect(
      screenShareGain({ listening: true, deafened: false, outputVolume: 0 }),
    ).toBe(STREAM_SILENT_GAIN);
  });
});
