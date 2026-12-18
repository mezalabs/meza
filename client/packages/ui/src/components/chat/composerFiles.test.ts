import { describe, expect, it } from 'vitest';
import { describeUploadError, eachLimit } from './composerFiles.ts';

describe('eachLimit', () => {
  it('runs every item, never more than the limit at once', async () => {
    let running = 0;
    let peak = 0;
    const done: number[] = [];
    await eachLimit([1, 2, 3, 4, 5], 2, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 1));
      done.push(n);
      running--;
    });
    expect(done.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
  });

  it('does nothing for no items', async () => {
    await expect(eachLimit([], 3, async () => {})).resolves.toBeUndefined();
  });
});

describe('describeUploadError', () => {
  it('explains a missing permission', () => {
    expect(describeUploadError({ code: 7 })).toBe(
      "You can't attach files in this channel",
    );
  });

  it('tells a rate limit from the upload quota', () => {
    expect(describeUploadError({ code: 8 })).toBe(
      'Too many unfinished uploads; try again later',
    );
    expect(
      describeUploadError({ code: 14, message: '[unavailable] HTTP 429' }),
    ).toBe('Too many requests; try again shortly');
    expect(
      describeUploadError({ code: 14, message: '[unavailable] HTTP 503' }),
    ).toBe('Upload failed');
  });

  it('falls back to a generic reason', () => {
    expect(describeUploadError(new Error('boom'))).toBe('Upload failed');
    expect(describeUploadError(null)).toBe('Upload failed');
  });
});
