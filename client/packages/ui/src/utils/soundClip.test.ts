import { describe, expect, it } from 'vitest';
import {
  encodeClipWav,
  initialClip,
  MAX_SOUND_SECONDS,
  moveClipEdge,
  waveformPeaks,
} from './soundClip.ts';

function fakeBuffer(channels: Float32Array[], sampleRate = 1000): AudioBuffer {
  return {
    sampleRate,
    numberOfChannels: channels.length,
    length: channels[0]?.length ?? 0,
    duration: (channels[0]?.length ?? 0) / sampleRate,
    getChannelData: (c: number) => channels[c] as Float32Array,
  } as unknown as AudioBuffer;
}

describe('moveClipEdge', () => {
  const duration = 20;

  it('keeps the clip at most MAX_SOUND_SECONDS, pulling the other edge', () => {
    expect(moveClipEdge({ start: 0, end: 5 }, 'end', 9, duration)).toEqual({
      start: 4,
      end: 9,
    });
    expect(moveClipEdge({ start: 10, end: 15 }, 'start', 2, duration)).toEqual({
      start: 2,
      end: 7,
    });
  });

  it('keeps the clip inside the sound and at least 0.1 s long', () => {
    expect(moveClipEdge({ start: 1, end: 3 }, 'end', 50, duration)).toEqual({
      start: 15,
      end: 20,
    });
    expect(moveClipEdge({ start: 1, end: 3 }, 'start', -4, duration)).toEqual({
      start: 0,
      end: 3,
    });
    const r = moveClipEdge({ start: 1, end: 3 }, 'start', 3, duration);
    expect(r.end - r.start).toBeCloseTo(0.1);
  });

  it('starts on the first five seconds', () => {
    expect(initialClip(2)).toEqual({ start: 0, end: 2 });
    expect(initialClip(60)).toEqual({ start: 0, end: MAX_SOUND_SECONDS });
  });
});

describe('waveformPeaks', () => {
  it('takes the loudest sample per bin across channels', () => {
    const left = new Float32Array([0.1, -0.5, 0, 0.2]);
    const right = new Float32Array([0, 0, -0.9, 0]);
    expect(waveformPeaks(fakeBuffer([left, right]), 2)).toEqual([
      0.5,
      expect.closeTo(0.9),
    ]);
  });
});

describe('encodeClipWav', () => {
  it('never encodes more than MAX_SOUND_SECONDS, wherever the clip sits', async () => {
    const rate = 48_000;
    const samples = new Float32Array(12 * rate);
    const audio = fakeBuffer([samples], rate);
    for (const start of [0, 0.1, 4.3, 4.30001, 6.999999]) {
      const clip = moveClipEdge(
        { start: 0, end: MAX_SOUND_SECONDS },
        'end',
        start + MAX_SOUND_SECONDS,
        audio.duration,
      );
      const view = new DataView(await encodeClipWav(audio, clip).arrayBuffer());
      expect(view.getUint32(40, true) / 2).toBe(MAX_SOUND_SECONDS * rate);
    }
  });

  it('writes the selected range as 16-bit PCM', async () => {
    const samples = new Float32Array(1000).fill(0.5);
    const blob = encodeClipWav(fakeBuffer([samples, samples, samples]), {
      start: 0.25,
      end: 0.75,
    });
    const view = new DataView(await blob.arrayBuffer());
    const ascii = (at: number) =>
      String.fromCharCode(...new Uint8Array(view.buffer, at, 4));
    expect(blob.type).toBe('audio/wav');
    expect(ascii(0)).toBe('RIFF');
    expect(ascii(8)).toBe('WAVE');
    expect(view.getUint16(22, true)).toBe(2); // capped at stereo
    expect(view.getUint32(24, true)).toBe(1000);
    expect(view.getUint32(40, true)).toBe(500 * 2 * 2); // 0.5 s, 2 ch, 16 bit
    // Faded in at the cut, full level in the middle.
    expect(Math.abs(view.getInt16(44, true))).toBeLessThan(0x7fff * 0.5);
    expect(view.getInt16(44 + 250 * 4, true)).toBe(Math.floor(0.5 * 0x7fff));
  });
});
