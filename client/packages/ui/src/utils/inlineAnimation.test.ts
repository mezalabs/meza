import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_INLINE_ANIMATED_BYTES,
  PlaySlots,
  playsInline,
} from './inlineAnimation.ts';

describe('playsInline', () => {
  const gif = { contentType: 'image/gif', sizeBytes: 1000n };
  const webp = { contentType: 'image/webp', sizeBytes: 1000n };

  it('follows what the sender recorded', () => {
    expect(playsInline(webp, true)).toBe(true);
    expect(playsInline(gif, false)).toBe(false);
  });

  it('plays GIFs sent before it was recorded, and nothing else', () => {
    expect(playsInline(gif, undefined)).toBe(true);
    expect(playsInline(webp, undefined)).toBe(false);
    expect(
      playsInline({ contentType: 'image/png', sizeBytes: 1 }, undefined),
    ).toBe(false);
  });

  it('leaves huge files still', () => {
    const big = BigInt(MAX_INLINE_ANIMATED_BYTES + 1);
    expect(playsInline({ ...webp, sizeBytes: big }, true)).toBe(false);
    expect(playsInline({ ...gif, sizeBytes: big }, undefined)).toBe(false);
    expect(
      playsInline({ ...gif, sizeBytes: MAX_INLINE_ANIMATED_BYTES }, true),
    ).toBe(true);
  });
});

describe('PlaySlots', () => {
  it('lets the first `max` play, in the order they asked', () => {
    const slots = new PlaySlots(2);
    slots.want('a');
    slots.want('b');
    slots.want('c');
    expect(['a', 'b', 'c'].map((id) => slots.playing(id))).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('hands a turn to the next waiting when one stops', () => {
    const slots = new PlaySlots(2);
    for (const id of ['a', 'b', 'c']) slots.want(id);
    slots.drop('a');
    expect(slots.playing('c')).toBe(true);
    expect(slots.playing('a')).toBe(false);
  });

  it('keeps its place when asked twice, and ignores strangers', () => {
    const slots = new PlaySlots(1);
    slots.want('a');
    slots.want('b');
    slots.want('a');
    expect(slots.playing('a')).toBe(true);
    expect(slots.playing('b')).toBe(false);
    expect(slots.playing('nobody')).toBe(false);
  });

  describe('dropLater', () => {
    afterEach(() => vi.useRealTimers());

    it('keeps the turn for a moment, then hands it on', () => {
      vi.useFakeTimers();
      const slots = new PlaySlots(1);
      slots.want('a');
      slots.want('b');
      slots.dropLater('a', 500);
      vi.advanceTimersByTime(499);
      expect(slots.playing('a')).toBe(true);
      vi.advanceTimersByTime(1);
      expect(slots.playing('a')).toBe(false);
      expect(slots.playing('b')).toBe(true);
    });

    it('is called off by wanting again', () => {
      vi.useFakeTimers();
      const slots = new PlaySlots(1);
      slots.want('a');
      slots.dropLater('a', 500);
      vi.advanceTimersByTime(300);
      slots.want('a');
      vi.advanceTimersByTime(1000);
      expect(slots.playing('a')).toBe(true);
    });

    it('is overtaken by an immediate drop', () => {
      vi.useFakeTimers();
      const slots = new PlaySlots(1);
      slots.want('a');
      slots.dropLater('a', 500);
      slots.drop('a');
      expect(slots.playing('a')).toBe(false);
      slots.want('a');
      vi.advanceTimersByTime(1000);
      expect(slots.playing('a')).toBe(true);
    });
  });

  it('tells listeners of changes only', () => {
    const slots = new PlaySlots(1);
    const listener = vi.fn();
    const stop = slots.subscribe(listener);
    slots.want('a');
    slots.want('a');
    slots.drop('b');
    expect(listener).toHaveBeenCalledTimes(1);
    slots.drop('a');
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    slots.want('c');
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
