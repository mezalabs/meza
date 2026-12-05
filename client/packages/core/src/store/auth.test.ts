import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initTestAuth } from '../auth/test-store.ts';
import type { StoredUser } from './auth.ts';
import { boundOwner, useAuthStore } from './auth.ts';

const mockUser: StoredUser = {
  id: '1',
  username: 'alice',
  displayName: 'Alice',
  avatarUrl: 'https://example.com/alice.png',
  emojiScale: 1,
  bio: '',
  pronouns: '',
  bannerUrl: '',
  themeColorPrimary: '',
  themeColorSecondary: '',
  simpleMode: false,
  dmPrivacy: 'message_requests',
  friendRequestPrivacy: 'everyone',
  profilePrivacy: 'everyone',
  connections: [],
  createdAt: '',
};

const mockStorage = new Map<string, string>();

beforeEach(async () => {
  mockStorage.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => mockStorage.get(key) ?? null,
    setItem: (key: string, value: string) => mockStorage.set(key, value),
    removeItem: (key: string) => mockStorage.delete(key),
  });
  await initTestAuth();
  useAuthStore.setState({
    accessToken: null,
    refreshToken: null,
    user: null,
    isAuthenticated: false,
    isLoading: false,
    error: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('auth store', () => {
  it('starts unauthenticated', () => {
    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(state.accessToken).toBeNull();
    expect(state.user).toBeNull();
  });

  it('setAuth stores tokens and user', async () => {
    await useAuthStore
      .getState()
      .setAuth('access-123', 'refresh-456', mockUser, boundOwner());
    const state = useAuthStore.getState();

    expect(state.accessToken).toBe('access-123');
    expect(state.refreshToken).toBe('refresh-456');
    expect(state.user).toEqual(mockUser);
    expect(state.isAuthenticated).toBe(true);
    expect(state.error).toBeNull();
  });

  it('setAuth persists to localStorage', async () => {
    await useAuthStore
      .getState()
      .setAuth('access-123', 'refresh-456', mockUser, boundOwner());

    expect(mockStorage.get('meza:access_token')).toBe('access-123');
    expect(mockStorage.get('meza:refresh_token')).toBe('refresh-456');
    // biome-ignore lint/style/noNonNullAssertion: guarded by prior assertions
    expect(JSON.parse(mockStorage.get('meza:user')!)).toEqual(mockUser);
  });

  it('clearAuth removes everything', async () => {
    await useAuthStore
      .getState()
      .setAuth('access-123', 'refresh-456', mockUser, boundOwner());
    await useAuthStore.getState().clearAuth(boundOwner());

    const state = useAuthStore.getState();
    expect(state.accessToken).toBeNull();
    expect(state.refreshToken).toBeNull();
    expect(state.user).toBeNull();
    expect(state.isAuthenticated).toBe(false);
    expect([...mockStorage.keys()]).toEqual(['meza:origin_auth_format']);
  });

  it('setLoading updates loading state', () => {
    useAuthStore.getState().setLoading(true);
    expect(useAuthStore.getState().isLoading).toBe(true);

    useAuthStore.getState().setLoading(false);
    expect(useAuthStore.getState().isLoading).toBe(false);
  });

  it('setError sets error and clears loading', () => {
    useAuthStore.getState().setLoading(true);
    useAuthStore.getState().setError('Something failed');

    const state = useAuthStore.getState();
    expect(state.error).toBe('Something failed');
    expect(state.isLoading).toBe(false);
  });

  it('setError with null clears error', () => {
    useAuthStore.getState().setError('old error');
    useAuthStore.getState().setError(null);

    expect(useAuthStore.getState().error).toBeNull();
  });
});
