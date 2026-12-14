import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cachedFetch,
  clearCachedFetches,
  invalidateCached,
} from './cached-fetch.ts';

afterEach(() => {
  clearCachedFetches();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('cachedFetch', () => {
  it('shares one request between concurrent callers', async () => {
    const d = deferred<number>();
    const fetcher = vi.fn(() => d.promise);
    const a = cachedFetch('k', fetcher);
    const b = cachedFetch('k', fetcher);
    d.resolve(1);
    expect(await a).toBe(1);
    expect(await b).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refetches once settled unless the result is within maxAgeMs', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => 'v');
    await cachedFetch('k', fetcher);
    await cachedFetch('k', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);

    await cachedFetch('k', fetcher, { maxAgeMs: 1000 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1001);
    await cachedFetch('k', fetcher, { maxAgeMs: 1000 });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('does not remember ordinary failures', async () => {
    const fetcher = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('ok');
    await expect(
      cachedFetch('k', fetcher, { negativeMaxAgeMs: 60_000 }),
    ).rejects.toThrow('offline');
    expect(await cachedFetch('k', fetcher, { negativeMaxAgeMs: 60_000 })).toBe(
      'ok',
    );
  });

  it('replays failures isNegative accepts, for negativeMaxAgeMs', async () => {
    vi.useFakeTimers();
    const notFound = new Error('not found');
    const fetcher = vi.fn(async () => {
      throw notFound;
    });
    const opts = {
      isNegative: (e: unknown) => e === notFound,
      negativeMaxAgeMs: 1000,
    };
    await expect(cachedFetch('k', fetcher, opts)).rejects.toBe(notFound);
    await expect(cachedFetch('k', fetcher, opts)).rejects.toBe(notFound);
    expect(fetcher).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1001);
    await expect(cachedFetch('k', fetcher, opts)).rejects.toBe(notFound);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('invalidation by prefix drops results and detaches requests in flight', async () => {
    const d = deferred<string>();
    const first = vi.fn(() => d.promise);
    const pending = cachedFetch('perms:s1:c1', first, { maxAgeMs: 60_000 });
    invalidateCached('perms:s1');

    const second = vi.fn(async () => 'new');
    expect(await cachedFetch('perms:s1:c1', second, { maxAgeMs: 60_000 })).toBe(
      'new',
    );
    d.resolve('old');
    expect(await pending).toBe('old');
    // The detached result did not overwrite the newer one.
    const third = vi.fn(async () => 'third');
    expect(await cachedFetch('perms:s1:c1', third, { maxAgeMs: 60_000 })).toBe(
      'new',
    );
    expect(third).not.toHaveBeenCalled();
  });

  it('keeps keys outside the prefix', async () => {
    const fetcher = vi.fn(async () => 1);
    await cachedFetch('roles:s1', fetcher, { maxAgeMs: 60_000 });
    invalidateCached('perms:');
    await cachedFetch('roles:s1', fetcher, { maxAgeMs: 60_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
