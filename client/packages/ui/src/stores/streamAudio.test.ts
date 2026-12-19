import { describe, expect, it } from 'vitest';
import { STREAM_SILENT_GAIN, screenShareGain } from './streamAudio.ts';

const gain = (o: Partial<Parameters<typeof screenShareGain>[0]>) =>
  screenShareGain({
    listening: true,
    deafened: false,
    outputVolume: 1,
    streamVolume: 1,
    ...o,
  });

describe('screenShareGain', () => {
  it('is silent until the viewer unmutes the stream', () => {
    expect(gain({ listening: false })).toBe(STREAM_SILENT_GAIN);
  });

  it('plays at the output volume times the stream volume', () => {
    expect(gain({ outputVolume: 0.6 })).toBe(0.6);
    expect(gain({ outputVolume: 0.5, streamVolume: 0.5 })).toBe(0.25);
  });

  it('is silent while deafened', () => {
    expect(gain({ deafened: true })).toBe(STREAM_SILENT_GAIN);
  });

  it('never returns 0, which LiveKit would drop before the track attaches', () => {
    expect(gain({ outputVolume: 0 })).toBe(STREAM_SILENT_GAIN);
    expect(gain({ streamVolume: 0 })).toBe(STREAM_SILENT_GAIN);
  });
});
