/**
 * The box an image or video attachment takes up in a message, shared by the
 * skeleton shown before the message decrypts and the attachment itself, so
 * swapping one for the other never changes the layout.
 */

import { CHAT_IMAGE_MAX_HEIGHT, CHAT_IMAGE_MAX_WIDTH } from '@meza/core';

interface ImageBox {
  /** CSS pixels; the box also has max-width: 100% so it shrinks to fit. */
  width: number;
  /** CSS aspect-ratio value, which sets the height from the width */
  aspectRatio: string;
}

/**
 * Fit width × height inside the chat image box (CHAT_IMAGE_MAX_WIDTH ×
 * CHAT_IMAGE_MAX_HEIGHT) without upscaling. The width already accounts for
 * the height cap, so a tall image gets a narrow box rather than a full-width
 * one that the cap would distort. Unknown dimensions get a 4:3 box.
 */
export function imageBox(width: number, height: number): ImageBox {
  if (
    !(width > 0 && height > 0) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return { width: CHAT_IMAGE_MAX_WIDTH, aspectRatio: '4/3' };
  }
  const scale = Math.min(
    1,
    CHAT_IMAGE_MAX_WIDTH / width,
    CHAT_IMAGE_MAX_HEIGHT / height,
  );
  return {
    width: Math.max(1, Math.round(width * scale)),
    aspectRatio: `${width}/${height}`,
  };
}

/** imageBox as an inline style. */
export function imageBoxStyle(
  width: number,
  height: number,
): { width: number; maxWidth: string; aspectRatio: string } {
  const box = imageBox(width, height);
  return { width: box.width, maxWidth: '100%', aspectRatio: box.aspectRatio };
}
