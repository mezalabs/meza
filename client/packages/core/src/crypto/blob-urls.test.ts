import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireBlobURL,
  acquireCachedBlobURL,
  MAX_RETAINED_BLOB_BYTES,
  peekBlobURL,
  releaseAllBlobURLs,
  releaseBlobURL,
  setBlobRetainLimit,
} from './blob-urls.ts';

/** A blob one byte past what is kept unheld (its size, not its bytes). */
const tooLarge = () =>
  Object.defineProperty(new Blob(['x']), 'size', {
    value: MAX_RETAINED_BLOB_BYTES + 1,
  });

// Spy on URL.createObjectURL and URL.revokeObjectURL
const createSpy = vi.spyOn(URL, 'createObjectURL');
const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');

afterEach(() => {
  releaseAllBlobURLs();
  setBlobRetainLimit(64 * 1024 * 1024);
  vi.clearAllMocks();
});

describe('acquireBlobURL', () => {
  it('creates a blob URL on first acquire', () => {
    const blob = new Blob(['test']);
    createSpy.mockReturnValue('blob:test-url');

    const url = acquireBlobURL('key-1', blob);
    expect(url).toBe('blob:test-url');
    expect(createSpy).toHaveBeenCalledOnce();
  });

  it('reuses existing URL on subsequent acquires', () => {
    const blob = new Blob(['test']);
    createSpy.mockReturnValue('blob:test-url');

    const url1 = acquireBlobURL('key-1', blob);
    const url2 = acquireBlobURL('key-1', blob);
    expect(url1).toBe(url2);
    expect(createSpy).toHaveBeenCalledOnce();
  });
});

describe('releaseBlobURL', () => {
  // Nothing unheld is retained (as on mobile): the last release revokes.
  beforeEach(() => setBlobRetainLimit(0));

  it('revokes when refcount reaches zero', () => {
    const blob = new Blob(['test']);
    createSpy.mockReturnValue('blob:test-url');

    acquireBlobURL('key-1', blob);
    releaseBlobURL('key-1');

    expect(revokeSpy).toHaveBeenCalledWith('blob:test-url');
  });

  it('does not revoke when refs remain', () => {
    const blob = new Blob(['test']);
    createSpy.mockReturnValue('blob:test-url');

    acquireBlobURL('key-1', blob);
    acquireBlobURL('key-1', blob); // refCount = 2
    releaseBlobURL('key-1'); // refCount = 1

    expect(revokeSpy).not.toHaveBeenCalled();
  });

  it('revokes after all refs released', () => {
    const blob = new Blob(['test']);
    createSpy.mockReturnValue('blob:test-url');

    acquireBlobURL('key-1', blob);
    acquireBlobURL('key-1', blob);
    releaseBlobURL('key-1');
    releaseBlobURL('key-1');

    expect(revokeSpy).toHaveBeenCalledWith('blob:test-url');
  });

  it('is a no-op for unknown keys', () => {
    releaseBlobURL('nonexistent');
    expect(revokeSpy).not.toHaveBeenCalled();
  });
});

describe('releaseAllBlobURLs', () => {
  it('revokes all managed URLs', () => {
    const blob = new Blob(['test']);
    createSpy
      .mockReturnValueOnce('blob:url-1')
      .mockReturnValueOnce('blob:url-2');

    acquireBlobURL('key-1', blob);
    acquireBlobURL('key-2', blob);

    releaseAllBlobURLs();

    expect(revokeSpy).toHaveBeenCalledWith('blob:url-1');
    expect(revokeSpy).toHaveBeenCalledWith('blob:url-2');
  });

  it('clears the map so subsequent acquires create fresh URLs', () => {
    const blob = new Blob(['test']);
    createSpy.mockReturnValueOnce('blob:old').mockReturnValueOnce('blob:new');

    acquireBlobURL('key-1', blob);
    releaseAllBlobURLs();

    const url = acquireBlobURL('key-1', blob);
    expect(url).toBe('blob:new');
    expect(createSpy).toHaveBeenCalledTimes(2);
  });
});

describe('retaining released blobs', () => {
  beforeEach(() => {
    let n = 0;
    createSpy.mockImplementation(() => `blob:url-${++n}`);
    setBlobRetainLimit(10);
  });

  it('keeps a released blob for the next acquire, without a new URL', () => {
    const url = acquireBlobURL('k', new Blob(['12345']));
    releaseBlobURL('k');
    expect(revokeSpy).not.toHaveBeenCalled();
    expect(peekBlobURL('k')).toBe(url);
    expect(acquireCachedBlobURL('k')).toBe(url);
    expect(createSpy).toHaveBeenCalledOnce();
  });

  it('drops a released blob too large to keep, sparing the others', () => {
    setBlobRetainLimit(64 * 1024 * 1024);
    const kept = acquireBlobURL('small', new Blob(['12']));
    releaseBlobURL('small');
    const big = acquireBlobURL('big', tooLarge());
    releaseBlobURL('big');
    expect(revokeSpy).toHaveBeenCalledExactlyOnceWith(big);
    expect(peekBlobURL('big')).toBeNull();
    expect(peekBlobURL('small')).toBe(kept);
  });

  it('keeps a large blob while anyone holds it', () => {
    setBlobRetainLimit(64 * 1024 * 1024);
    const url = acquireBlobURL('k', tooLarge());
    acquireBlobURL('k', tooLarge());
    releaseBlobURL('k');
    expect(revokeSpy).not.toHaveBeenCalled();
    expect(peekBlobURL('k')).toBe(url);
  });

  it('returns null for keys it does not have', () => {
    expect(acquireCachedBlobURL('missing')).toBeNull();
    expect(peekBlobURL('missing')).toBeNull();
  });

  it('evicts the least recently used unheld blobs past the limit', () => {
    const a = acquireBlobURL('a', new Blob(['12345'])); // 5 bytes
    const b = acquireBlobURL('b', new Blob(['12345']));
    const c = acquireBlobURL('c', new Blob(['12345']));
    releaseBlobURL('a');
    releaseBlobURL('b');
    expect(revokeSpy).not.toHaveBeenCalled(); // 10 bytes unheld: at the limit
    acquireCachedBlobURL('a'); // touch a, then let it go again
    releaseBlobURL('a');
    releaseBlobURL('c'); // 15 bytes: the oldest unheld (b) goes
    expect(revokeSpy).toHaveBeenCalledWith(b);
    expect(revokeSpy).not.toHaveBeenCalledWith(a);
    expect(revokeSpy).not.toHaveBeenCalledWith(c);
  });

  it('never evicts a blob someone holds', () => {
    const held = acquireBlobURL('held', new Blob(['123456789012']));
    acquireBlobURL('x', new Blob(['12345']));
    releaseBlobURL('x');
    setBlobRetainLimit(0);
    expect(revokeSpy).not.toHaveBeenCalledWith(held);
    expect(peekBlobURL('held')).toBe(held);
  });

  it('ignores a release with no reference left', () => {
    const url = acquireBlobURL('k', new Blob(['1']));
    releaseBlobURL('k');
    releaseBlobURL('k'); // an extra release from a component that never held it
    const again = acquireCachedBlobURL('k');
    expect(again).toBe(url);
    expect(revokeSpy).not.toHaveBeenCalled();
  });
});
