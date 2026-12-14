import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getMediaTokenRpc = vi.fn();
vi.mock('@connectrpc/connect', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  createClient: vi.fn(() => ({ getMediaToken: getMediaTokenRpc })),
}));
vi.mock('./client.ts', () => ({ transport: {} }));

const storage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, v),
  removeItem: (k: string) => void storage.delete(k),
});

const { useAuthStore } = await import('../store/auth.ts');
const { clearMediaToken, getMediaToken, prefetchMediaToken } = await import(
  './media-token.ts'
);
const { originMediaQuery } = await import('../utils/media-url.ts');

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 13, 7, 0, 0);

function issue(token: string, expiresAt: number) {
  getMediaTokenRpc.mockResolvedValueOnce({
    token,
    expiresAt: { seconds: BigInt(Math.floor(expiresAt / 1000)), nanos: 0 },
  });
}

function signIn(id = 'u1') {
  useAuthStore.setState({
    isAuthenticated: true,
    accessToken: 'access-1',
    user: { id } as never,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  getMediaTokenRpc.mockReset();
  clearMediaToken();
  signIn();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('media token', () => {
  it('uses the access token until the media token arrives, then the media token', async () => {
    issue('media-1', NOW + 11 * HOUR);
    expect(originMediaQuery()).toBe('?token=access-1');
    await prefetchMediaToken();
    expect(originMediaQuery()).toBe('?token=media-1');
    expect(getMediaTokenRpc).toHaveBeenCalledTimes(1);
  });

  it('keeps the same token across access-token refreshes', async () => {
    issue('media-1', NOW + 11 * HOUR);
    await prefetchMediaToken();
    useAuthStore.setState({ accessToken: 'access-2' });
    vi.setSystemTime(NOW + 4 * HOUR);
    expect(getMediaToken()).toBe('media-1');
    expect(getMediaTokenRpc).toHaveBeenCalledTimes(1);
  });

  it('renews once less than a window is left, using the old token meanwhile', async () => {
    issue('media-1', NOW + 11 * HOUR);
    await prefetchMediaToken();
    vi.setSystemTime(NOW + 6 * HOUR);
    issue('media-2', NOW + 17 * HOUR);
    expect(getMediaToken()).toBe('media-1');
    await prefetchMediaToken();
    expect(getMediaToken()).toBe('media-2');
  });

  it('survives a reload through storage', async () => {
    issue('media-1', NOW + 11 * HOUR);
    await prefetchMediaToken();
    vi.resetModules();
    const freshAuth = await import('../store/auth.ts');
    freshAuth.useAuthStore.setState({
      isAuthenticated: true,
      user: { id: 'u1' } as never,
    });
    const fresh = await import('./media-token.ts');
    expect(fresh.getMediaToken()).toBe('media-1');
    expect(getMediaTokenRpc).toHaveBeenCalledTimes(1);
  });

  it('ignores a stored token of another user', async () => {
    issue('media-1', NOW + 11 * HOUR);
    await prefetchMediaToken();
    signIn('u2');
    issue('media-u2', NOW + 11 * HOUR);
    expect(getMediaToken()).toBeNull();
    await prefetchMediaToken();
    expect(getMediaToken()).toBe('media-u2');
  });

  it('is removed on logout, and a fetch from before it is dropped', async () => {
    issue('media-1', NOW + 11 * HOUR);
    await prefetchMediaToken();
    expect(storage.size).toBe(1);
    clearMediaToken();
    expect(storage.size).toBe(0);

    let resolve!: (v: unknown) => void;
    getMediaTokenRpc.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const pending = prefetchMediaToken();
    clearMediaToken();
    resolve({
      token: 'stale',
      expiresAt: { seconds: BigInt(NOW / 1000 + 39600) },
    });
    await pending;
    expect(storage.size).toBe(0);
  });

  it('falls back to the access token, and retries later, when the server refuses', async () => {
    getMediaTokenRpc.mockRejectedValueOnce(new Error('unimplemented'));
    await prefetchMediaToken();
    expect(originMediaQuery()).toBe('?token=access-1');
    expect(getMediaTokenRpc).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + 10 * 60 * 1000);
    issue('media-1', NOW + 11 * HOUR);
    await prefetchMediaToken();
    expect(getMediaToken()).toBe('media-1');
  });

  it('is not used signed out', () => {
    useAuthStore.setState({ isAuthenticated: false, user: null });
    expect(getMediaToken()).toBeNull();
    expect(getMediaTokenRpc).not.toHaveBeenCalled();
  });
});
