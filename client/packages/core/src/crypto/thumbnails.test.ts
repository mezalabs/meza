import { describe, expect, it } from 'vitest';
import {
  CHAT_IMAGE_MAX_HEIGHT,
  CHAT_IMAGE_MAX_WIDTH,
} from '../utils/chat-image-box.ts';
import { fitDimensions, THUMB_MAX_DIM } from './thumbnails.ts';

/** The box's size for an image, as chat lays it out: fit, never upscale. */
function chatBox(w: number, h: number) {
  const scale = Math.min(
    1,
    CHAT_IMAGE_MAX_WIDTH / w,
    CHAT_IMAGE_MAX_HEIGHT / h,
  );
  return { width: w * scale, height: h * scale };
}

describe('fitDimensions', () => {
  it('keeps the aspect ratio and caps the longest side', () => {
    expect(fitDimensions(2400, 1600, 800)).toEqual({ width: 800, height: 533 });
    expect(fitDimensions(900, 3000, 800)).toEqual({ width: 240, height: 800 });
  });

  it('leaves an image that already fits alone', () => {
    expect(fitDimensions(480, 360, 800)).toEqual({ width: 480, height: 360 });
  });
});

describe('THUMB_MAX_DIM', () => {
  it.each([
    [2400, 1600],
    [4000, 3000],
    [1920, 1080],
    [3000, 900],
    [900, 3000],
    [1000, 1000],
    [6000, 1000],
  ])('covers the chat box at 2× pixel density for %s × %s', (w, h) => {
    const thumb = fitDimensions(w, h, THUMB_MAX_DIM);
    const box = chatBox(w, h);
    // The thumbnail has at least as many pixels as a 2× screen shows,
    // allowing for rounding.
    expect(thumb.width).toBeGreaterThanOrEqual(Math.floor(box.width * 2) - 1);
    expect(thumb.height).toBeGreaterThanOrEqual(Math.floor(box.height * 2) - 1);
  });
});
