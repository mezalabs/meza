import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initTestAuth } from '../auth/test-store.ts';
import { clearCachedFetches } from '../lib/cached-fetch.ts';
import { boundOwner, useAuthStore } from '../store/auth.ts';
import { useChannelStore } from '../store/channels.ts';
import { useMessageStore } from '../store/messages.ts';
import { usePresenceStore } from '../store/presence.ts';
import { useServerStore } from '../store/servers.ts';
import { useTypingStore } from '../store/typing.ts';
import { useVoiceStore } from '../store/voice.ts';
import { storedUser } from '../testing/profiles.ts';

// ---------------------------------------------------------------------------
// Mock the ConnectRPC auth client
// ---------------------------------------------------------------------------
const mockAuthClient: Record<string, ReturnType<typeof vi.fn>> = {
  register: vi.fn(),
  login: vi.fn(),
  getSalt: vi.fn(),
  updateProfile: vi.fn(),
  getProfile: vi.fn(),
};

vi.mock('@connectrpc/connect', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    createClient: vi.fn(() => mockAuthClient),
  };
});

vi.mock('./client.ts', () => ({
  transport: {},
}));

vi.mock('../gateway/gateway.ts', () => ({
  disconnect: vi.fn(),
}));

const mockStorage = new Map<string, string>();

beforeEach(async () => {
  vi.clearAllMocks();
  clearCachedFetches();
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
  useServerStore.setState({ servers: {}, isLoading: false, error: null });
  useChannelStore.setState({ byServer: {}, isLoading: false, error: null });
  useMessageStore.setState({
    byChannel: {},
    byId: {},
    hasMore: {},
    isLoading: {},
    error: {},
    viewMode: {},
    replyingTo: {},
  });
  usePresenceStore.setState({ byUser: {} });
  useTypingStore.setState({ byChannel: {} });
  useVoiceStore.setState({
    status: 'idle',
    livekitUrl: null,
    livekitToken: null,
    channelId: null,
    channelName: null,
    canScreenShare: false,
    canUseSoundboard: false,
    error: null,
  });
});

// ---------------------------------------------------------------------------
// login
// ---------------------------------------------------------------------------
describe('login', () => {
  it('sets auth on success', async () => {
    const { login } = await import('./auth.ts');
    mockAuthClient.login.mockResolvedValue({
      accessToken: 'at',
      refreshToken: 'rt',
      user: {
        id: 'u1',
        username: 'alice',
        displayName: 'Alice',
        avatarUrl: '',
        emojiScale: 1.0,
        connections: [],
      },
    });

    await login('alice@test.com', new Uint8Array([1, 2, 3]));

    const state = useAuthStore.getState();
    expect(state.accessToken).toBe('at');
    expect(state.user?.username).toBe('alice');
    expect(state.isLoading).toBe(false);
  });

  it('maps Unauthenticated to "Invalid credentials"', async () => {
    const { login } = await import('./auth.ts');
    mockAuthClient.login.mockRejectedValue(
      new ConnectError('bad creds', Code.Unauthenticated),
    );

    await expect(login('a@b.com', new Uint8Array())).rejects.toThrow();
    expect(useAuthStore.getState().error).toBe('Invalid credentials');
  });

  it('maps NotFound to "Account not found"', async () => {
    const { login } = await import('./auth.ts');
    mockAuthClient.login.mockRejectedValue(
      new ConnectError('no user', Code.NotFound),
    );

    await expect(login('a@b.com', new Uint8Array())).rejects.toThrow();
    expect(useAuthStore.getState().error).toBe('Account not found');
  });
});

// ---------------------------------------------------------------------------
// register
// ---------------------------------------------------------------------------
describe('register', () => {
  it('sets auth on success', async () => {
    const { register } = await import('./auth.ts');
    mockAuthClient.register.mockResolvedValue({
      accessToken: 'at',
      refreshToken: 'rt',
      user: {
        id: 'u1',
        username: 'bob',
        displayName: 'Bob',
        avatarUrl: '',
        emojiScale: 1.0,
        connections: [],
      },
    });

    await register({
      email: 'bob@test.com',
      username: 'bob',
      authKey: new Uint8Array(),
      salt: new Uint8Array(),
      encryptedKeyBundle: new Uint8Array(),
      keyBundleIv: new Uint8Array(),
    });

    expect(useAuthStore.getState().user?.username).toBe('bob');
  });

  it('maps AlreadyExists to friendly message', async () => {
    const { register } = await import('./auth.ts');
    mockAuthClient.register.mockRejectedValue(
      new ConnectError('dup', Code.AlreadyExists),
    );

    await expect(
      register({
        email: 'x@x.com',
        username: 'x',
        authKey: new Uint8Array(),
        salt: new Uint8Array(),
        encryptedKeyBundle: new Uint8Array(),
        keyBundleIv: new Uint8Array(),
      }),
    ).rejects.toThrow();
    expect(useAuthStore.getState().error).toBe(
      'Email or username already taken',
    );
  });
});

// ---------------------------------------------------------------------------
// getSalt
// ---------------------------------------------------------------------------
describe('getSalt', () => {
  it('returns salt on success', async () => {
    const { getSalt } = await import('./auth.ts');
    mockAuthClient.getSalt.mockResolvedValue({
      salt: new Uint8Array([1, 2, 3]),
    });

    const salt = await getSalt('a@b.com');
    expect(salt).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('throws for NotFound', async () => {
    const { getSalt } = await import('./auth.ts');
    mockAuthClient.getSalt.mockRejectedValue(
      new ConnectError('no user', Code.NotFound),
    );

    await expect(getSalt('missing@b.com')).rejects.toThrow();
  });

  it('throws for other errors', async () => {
    const { getSalt } = await import('./auth.ts');
    mockAuthClient.getSalt.mockRejectedValue(
      new ConnectError('fail', Code.Internal),
    );

    await expect(getSalt('a@b.com')).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// updateProfile
// ---------------------------------------------------------------------------
describe('updateProfile', () => {
  it('updates user in store', async () => {
    const { updateProfile } = await import('./auth.ts');
    await useAuthStore.getState().setAuth(
      'a',
      'r',
      {
        id: 'u1',
        username: 'me',
        displayName: 'Old',
        avatarUrl: '',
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
      },
      boundOwner(),
    );
    mockAuthClient.updateProfile.mockResolvedValue({
      user: {
        id: 'u1',
        displayName: 'New Name',
        avatarUrl: '/new',
        emojiScale: 1.5,
        connections: [],
      },
    });

    await updateProfile({
      displayName: 'New Name',
      avatarUrl: '/new',
      emojiScale: 1.5,
    });
    const user = useAuthStore.getState().user;
    expect(user?.displayName).toBe('New Name');
    expect(user?.emojiScale).toBe(1.5);
  });

  it('wraps error with fixed user-facing message', async () => {
    const { updateProfile } = await import('./auth.ts');
    mockAuthClient.updateProfile.mockRejectedValue(
      new ConnectError('bad arg', Code.InvalidArgument),
    );

    await expect(updateProfile({ displayName: 'X' })).rejects.toThrow(
      'Invalid input. Please check your request.',
    );
  });
});

// ---------------------------------------------------------------------------
// logout
// ---------------------------------------------------------------------------
describe('logout', () => {
  it('resets all stores', async () => {
    const { logout } = await import('./auth.ts');
    // Seed some state
    useServerStore.getState().addServer({ id: 's1', name: 'Test' } as never);
    useChannelStore.getState().addChannel({
      id: 'ch1',
      serverId: 's1',
      name: 'gen',
      position: 0,
    } as never);
    await useAuthStore.getState().setAuth(
      'tok',
      'r',
      {
        id: 'u1',
        username: 'me',
        displayName: 'Me',
        avatarUrl: '',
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
      },
      boundOwner(),
    );

    await logout();

    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(useServerStore.getState().servers).toEqual({});
    expect(useChannelStore.getState().byServer).toEqual({});
  });
});

describe('logout when the server does not answer', () => {
  it('finishes after the timeout and still clears local state', async () => {
    const { logout, LOGOUT_NOTIFY_TIMEOUT_MS } = await import('./auth.ts');
    let aborted = false;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    await useAuthStore.getState().setAuth(
      'tok',
      'r',
      {
        id: 'u1',
        username: 'me',
        displayName: 'Me',
        avatarUrl: '',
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
      },
      boundOwner(),
    );
    vi.useFakeTimers();
    try {
      let done = false;
      const p = logout().then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(LOGOUT_NOTIFY_TIMEOUT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(aborted).toBe(true);
      expect(useAuthStore.getState().accessToken).toBeNull();
    } finally {
      vi.useRealTimers();
      fetchSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Non-ConnectError maps to network error
// ---------------------------------------------------------------------------
describe('getProfile', () => {
  it('remembers that a user does not exist', async () => {
    const { getProfile, ProfileNotFoundError } = await import('./auth.ts');
    mockAuthClient.getProfile.mockRejectedValue(
      new ConnectError('no such user', Code.NotFound),
    );
    await expect(getProfile('webhook-1')).rejects.toBeInstanceOf(
      ProfileNotFoundError,
    );
    await expect(getProfile('webhook-1')).rejects.toThrow('User not found');
    expect(mockAuthClient.getProfile).toHaveBeenCalledTimes(1);
  });

  it('does not remember other failures', async () => {
    const { getProfile } = await import('./auth.ts');
    mockAuthClient.getProfile.mockRejectedValue(
      new ConnectError('down', Code.Unavailable),
    );
    await expect(getProfile('u1')).rejects.toThrow();
    await expect(getProfile('u1')).rejects.toThrow();
    expect(mockAuthClient.getProfile).toHaveBeenCalledTimes(2);
  });
});

describe('getFreshProfile', () => {
  const held = storedUser({ id: 'u2', bio: 'old bio' });

  it('reuses a profile GetProfile fetched recently', async () => {
    const { getFreshProfile } = await import('./auth.ts');
    const { useUsersStore } = await import('../store/users.ts');
    useUsersStore.setState({ profiles: {}, profileFetchedAt: {} });
    useUsersStore.getState().setProfile('u2', held);

    expect((await getFreshProfile('u2')).bio).toBe('old bio');
    expect(mockAuthClient.getProfile).not.toHaveBeenCalled();
  });

  it('asks GetProfile after a broadcast made the profile stale', async () => {
    const { getFreshProfile } = await import('./auth.ts');
    const { useUsersStore } = await import('../store/users.ts');
    await useAuthStore
      .getState()
      .setAuth('a', 'r', { ...held, id: 'me', username: 'me' }, boundOwner());
    useUsersStore.setState({ profiles: {}, profileFetchedAt: {} });
    useUsersStore.getState().setProfile('u2', held);
    useUsersStore
      .getState()
      .mergeIdentities([
        { id: 'u2', username: 'them', displayName: 'Them', avatarUrl: '' },
      ]);
    // What GetProfile answers: here, limited across a block.
    mockAuthClient.getProfile.mockResolvedValue({
      user: {
        ...held,
        bio: '',
        profileLimited: true,
        connections: [],
        createdAt: undefined,
      },
    });

    const p = await getFreshProfile('u2');

    expect(mockAuthClient.getProfile).toHaveBeenCalledWith({ userId: 'u2' });
    expect(p.profileLimited).toBe(true);
    expect(p.bio).toBe('');
    expect(useUsersStore.getState().profiles.u2?.bio).toBe('');
  });
});

describe('own profile sync', () => {
  const me = {
    id: 'u1',
    username: 'me',
    displayName: 'Me',
    avatarUrl: '',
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

  it('updateProfile shows the new profile in the users store at once', async () => {
    const { updateProfile } = await import('./auth.ts');
    const { useUsersStore } = await import('../store/users.ts');
    await useAuthStore.getState().setAuth('a', 'r', me, boundOwner());
    mockAuthClient.updateProfile.mockResolvedValue({
      user: { ...me, bio: 'hello', connections: [] },
    });

    await updateProfile({ bio: 'hello' });

    expect(useUsersStore.getState().profiles.u1?.bio).toBe('hello');
  });

  it('refreshOwnProfile brings an edit from another device into the session', async () => {
    const { refreshOwnProfile } = await import('./auth.ts');
    await useAuthStore.getState().setAuth('a', 'r', me, boundOwner());
    mockAuthClient.getProfile.mockResolvedValue({
      user: {
        ...me,
        displayName: 'Renamed',
        bio: 'from my phone',
        connections: [
          { platform: 'github', url: 'https://github.com/me', label: '' },
        ],
      },
    });

    await refreshOwnProfile();

    const user = useAuthStore.getState().user;
    expect(user?.displayName).toBe('Renamed');
    expect(user?.bio).toBe('from my phone');
    expect(user?.connections).toHaveLength(1);
    // Settings that only this device sets are left alone.
    expect(user?.dmPrivacy).toBe('message_requests');
  });

  // The clock moves between calls, as it does between real requests.
  let clock: { mockRestore(): void };
  beforeEach(() => {
    let now = 1_000_000;
    clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 10));
  });
  afterEach(() => clock.mockRestore());

  /** A getProfile answer that lands only when `answer` is called. */
  function heldRead(bio: string) {
    let answer = () => {};
    mockAuthClient.getProfile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ user: { ...me, bio, connections: [] } });
        }),
    );
    return () => answer();
  }

  it('two overlapping reads answered in order keep the second', async () => {
    const { refreshOwnProfile } = await import('./auth.ts');
    const { useUsersStore } = await import('../store/users.ts');
    await useAuthStore.getState().setAuth('a', 'r', me, boundOwner());
    const answerFirst = heldRead('first');
    const answerSecond = heldRead('second');

    const first = refreshOwnProfile();
    const second = refreshOwnProfile();
    answerFirst();
    await first;
    answerSecond();
    await second;

    expect(useUsersStore.getState().profiles.u1?.bio).toBe('second');
    expect(useAuthStore.getState().user?.bio).toBe('second');
  });

  it('an older read landing after a newer one is dropped', async () => {
    const { refreshOwnProfile } = await import('./auth.ts');
    const { useUsersStore } = await import('../store/users.ts');
    await useAuthStore.getState().setAuth('a', 'r', me, boundOwner());
    const answerFirst = heldRead('first');
    const answerSecond = heldRead('second');

    const first = refreshOwnProfile();
    const second = refreshOwnProfile();
    answerSecond();
    await second;
    answerFirst();
    await first;

    expect(useUsersStore.getState().profiles.u1?.bio).toBe('second');
    expect(useAuthStore.getState().user?.bio).toBe('second');
  });

  it('a read started before a save does not undo it', async () => {
    const { refreshOwnProfile, updateProfile } = await import('./auth.ts');
    const { useUsersStore } = await import('../store/users.ts');
    await useAuthStore.getState().setAuth('a', 'r', me, boundOwner());
    const answerRead = heldRead('before the save');
    mockAuthClient.updateProfile.mockResolvedValue({
      user: { ...me, bio: 'saved', connections: [] },
    });

    const read = refreshOwnProfile();
    await updateProfile({ bio: 'saved' });
    answerRead();
    await read;

    expect(useUsersStore.getState().profiles.u1?.bio).toBe('saved');
    expect(useAuthStore.getState().user?.bio).toBe('saved');
  });

  it("another user's profile never touches the session", async () => {
    const { getProfile } = await import('./auth.ts');
    await useAuthStore.getState().setAuth('a', 'r', me, boundOwner());
    mockAuthClient.getProfile.mockResolvedValue({
      user: { ...me, id: 'u2', displayName: 'Someone else', connections: [] },
    });

    await getProfile('u2');

    expect(useAuthStore.getState().user?.displayName).toBe('Me');
  });
});

describe('error mapping', () => {
  it('maps non-ConnectError to network error message', async () => {
    const { login } = await import('./auth.ts');
    mockAuthClient.login.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(login('a@b.com', new Uint8Array())).rejects.toThrow();
    expect(useAuthStore.getState().error).toBe(
      'Network error. Please check your connection.',
    );
  });
});
