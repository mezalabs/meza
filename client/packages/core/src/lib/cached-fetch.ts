/**
 * De-duplicates concurrent reads and lets callers reuse a recent result.
 *
 * - Calls with the same key while one is in flight share its promise.
 * - A settled result is reused for `maxAgeMs` (default 0: never reused, so
 *   plain callers still get one request per call once the first settles).
 * - Failures are not cached, except those `isNegative` accepts (such as
 *   "not found"), which are replayed for `negativeMaxAgeMs`.
 *
 * Only results live here, in memory, never on disk. The stores stay the
 * source of truth; this decides whether a refetch is needed. Gateway events
 * that change the data call `invalidateCached`, and a reconnect or logout
 * calls `clearCachedFetches`.
 */

/** Key prefixes, shared by the fetchers and the gateway's invalidation. */
export const CACHE_KEY = {
  channels: 'channels:',
  permissions: 'perms:',
  members: 'members:',
  roles: 'roles:',
  friends: 'friends',
  friendRequests: 'friend-requests',
  profile: 'profile:',
} as const;

export interface CachedFetchOptions {
  /** Reuse a successful result this recent. Default 0. */
  maxAgeMs?: number;
  /** Which failures to remember. Default: none. */
  isNegative?: (err: unknown) => boolean;
  /** How long to remember a failure `isNegative` accepted. */
  negativeMaxAgeMs?: number;
}

interface Entry {
  token: number;
  inflight?: Promise<unknown>;
  settledAt?: number;
  ok?: boolean;
  value?: unknown;
  error?: unknown;
}

const entries = new Map<string, Entry>();
let nextToken = 1;

export function cachedFetch<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: CachedFetchOptions = {},
): Promise<T> {
  const existing = entries.get(key);
  if (existing?.inflight) return existing.inflight as Promise<T>;
  if (existing?.settledAt !== undefined) {
    const age = Date.now() - existing.settledAt;
    if (existing.ok && age < (opts.maxAgeMs ?? 0)) {
      return Promise.resolve(existing.value as T);
    }
    if (!existing.ok && age < (opts.negativeMaxAgeMs ?? 0)) {
      return Promise.reject(existing.error);
    }
  }

  const token = nextToken++;
  const current = () => entries.get(key)?.token === token;
  const promise = fetcher().then(
    (value) => {
      if (current()) {
        entries.set(key, { token, settledAt: Date.now(), ok: true, value });
      }
      return value;
    },
    (error: unknown) => {
      if (current()) {
        if (opts.isNegative?.(error)) {
          entries.set(key, { token, settledAt: Date.now(), ok: false, error });
        } else {
          entries.delete(key);
        }
      }
      throw error;
    },
  );
  entries.set(key, { token, inflight: promise });
  return promise;
}

/**
 * Forget every entry whose key starts with `prefix`. A request in flight
 * keeps running for whoever awaits it, but later calls start a new one and
 * its result is not stored.
 */
export function invalidateCached(prefix: string): void {
  for (const key of [...entries.keys()]) {
    if (key.startsWith(prefix)) entries.delete(key);
  }
}

/** Forget everything (logout, or a reconnect that may have missed events). */
export function clearCachedFetches(): void {
  entries.clear();
}
