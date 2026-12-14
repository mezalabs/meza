import { describe, expect, it } from 'vitest';
import { imageBox, imageBoxStyle } from './imageBox.ts';

describe('imageBox', () => {
  it('caps a wide image at 400 px wide', () => {
    expect(imageBox(2400, 1600)).toEqual({
      width: 400,
      aspectRatio: '2400/1600',
    });
  });

  it('narrows a tall image so its height stays at 300 px', () => {
    // 900 × 3000 → 300 px high is 90 px wide, not 400.
    expect(imageBox(900, 3000)).toEqual({
      width: 90,
      aspectRatio: '900/3000',
    });
  });

  it('caps at the height when the 400 px width would be too tall', () => {
    // 480 × 360 at 400 wide is 300 high exactly; 400 × 400 would be 400 high.
    expect(imageBox(480, 360).width).toBe(400);
    expect(imageBox(400, 400).width).toBe(300);
  });

  it('never upscales a small image', () => {
    expect(imageBox(120, 80)).toEqual({ width: 120, aspectRatio: '120/80' });
  });

  it('keeps at least 1 px for an extreme ratio', () => {
    expect(imageBox(1, 100000).width).toBe(1);
  });

  it.each([
    [0, 0],
    [0, 300],
    [300, 0],
    [-10, 20],
    [Number.NaN, 20],
    [Number.POSITIVE_INFINITY, 20],
  ])('gives a 4:3 box for unknown dimensions (%s × %s)', (w, h) => {
    expect(imageBox(w, h)).toEqual({ width: 400, aspectRatio: '4/3' });
  });
});

describe('imageBoxStyle', () => {
  it('lets the box shrink to fit a narrow column', () => {
    expect(imageBoxStyle(900, 3000)).toEqual({
      width: 90,
      maxWidth: '100%',
      aspectRatio: '900/3000',
    });
  });
});
