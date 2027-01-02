// Animated images (GIF, APNG, WebP) in the message list: which ones play
// inline, and how many may play at once. Kept free of React and the DOM so
// it can be unit-tested in node.

import { imageDimensions, isMemoryConstrained } from '@meza/core';

/** Phones, tablets and the mobile apps, where memory is tightest. */
const MOBILE = isMemoryConstrained();

/**
 * Largest file played inline. Bigger ones show their still thumbnail and
 * play in the viewer, so a channel of huge GIFs can't download them all.
 */
export const MAX_INLINE_ANIMATED_BYTES = (MOBILE ? 8 : 20) * 1024 * 1024;

/**
 * Largest canvas played inline, in pixels: 2048 × 2048, above 1440p. A
 * small file can claim a huge canvas, and decoding each frame of one takes
 * 4 bytes a pixel; bigger ones stay still and play in the viewer.
 */
export const MAX_INLINE_ANIMATED_PIXELS = 2048 * 2048;

/**
 * Whether a decrypted animated image is small enough to play inline, by the
 * canvas its header claims. One whose size can't be read stays still.
 */
export function fitsInlinePlayback(bytes: Uint8Array): boolean {
  const size = imageDimensions(bytes);
  return (
    size !== null && size.width * size.height <= MAX_INLINE_ANIMATED_PIXELS
  );
}

/**
 * Most images playing at once. Each holds its whole decrypted file in
 * memory while it plays; past this many, the rest wait as still images
 * until one scrolls away. With the size limit, this bounds what playback
 * holds: 32 MB on a phone, 160 MB elsewhere.
 */
export const MAX_PLAYING = MOBILE ? 4 : 8;

/**
 * How long an image that left the screen keeps playing, so one at the edge
 * of a scroll doesn't drop and fetch its file again on every nudge.
 */
export const LEAVE_GRACE_MS = 750;

/**
 * Whether an image attachment plays inline. `animated` is what the sender's
 * client recorded (`an` in the message). Images sent before clients
 * recorded it have none: a GIF almost always animates, so those play; a
 * PNG or WebP rarely does and finding out means decrypting all of it, so
 * those stay still (they still play in the viewer).
 */
export function playsInline(
  attachment: { contentType: string; sizeBytes: bigint | number },
  animated: boolean | undefined,
): boolean {
  if (Number(attachment.sizeBytes) > MAX_INLINE_ANIMATED_BYTES) return false;
  return animated ?? attachment.contentType === 'image/gif';
}

/**
 * Who may play: the first `max` images that asked, in the order they asked.
 * One that stops (scrolled away, unmounted) hands its turn to the next
 * waiting. Listeners hear every change (useSyncExternalStore, with
 * `playing(id)` as the snapshot).
 */
export class PlaySlots {
  private readonly waiting = new Set<string>();
  private granted = new Set<string>();
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly max: number) {}

  /** Ask to play `id`; see `playing` for whether it may. */
  want(id: string): void {
    this.cancelLeave(id);
    if (this.waiting.has(id)) return;
    this.waiting.add(id);
    this.changed();
  }

  /** `id` no longer wants to play. */
  drop(id: string): void {
    this.cancelLeave(id);
    if (this.waiting.delete(id)) this.changed();
  }

  /** Drop `id` after `ms`, unless it wants to play again before then. */
  dropLater(id: string, ms: number): void {
    if (!this.waiting.has(id) || this.leaving.has(id)) return;
    this.leaving.set(
      id,
      setTimeout(() => this.drop(id), ms),
    );
  }

  playing(id: string): boolean {
    return this.granted.has(id);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private cancelLeave(id: string): void {
    const timer = this.leaving.get(id);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.leaving.delete(id);
  }

  private changed(): void {
    this.granted = new Set([...this.waiting].slice(0, this.max));
    for (const l of this.listeners) l();
  }
}
