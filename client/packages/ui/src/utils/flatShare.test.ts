import { describe, expect, it } from 'vitest';
import { createFlatShareSampler, flatShareOf } from './flatShare.ts';

const pixels = (...colours: [number, number, number][]) =>
  new Uint8ClampedArray(colours.flatMap((c) => [...c, 255]));

describe('flatShareOf', () => {
  it('is the share of the most common colour', () => {
    const bg: [number, number, number] = [30, 30, 46];
    expect(flatShareOf(pixels(bg, bg, bg, [205, 214, 244]))).toBe(0.75);
  });

  it('is low when hardly any colour repeats', () => {
    const scene = Array.from(
      { length: 200 },
      (_, i): [number, number, number] => [i, 200 - i, 90],
    );
    expect(flatShareOf(pixels(...scene))).toBe(1 / 200);
  });

  it('handles an empty picture', () => {
    expect(flatShareOf(new Uint8ClampedArray())).toBe(0);
  });
});

describe('createFlatShareSampler', () => {
  it('gives undefined where the browser has no ImageCapture', async () => {
    const sample = createFlatShareSampler({} as MediaStreamTrack);
    expect(await sample()).toBeUndefined();
  });
});
