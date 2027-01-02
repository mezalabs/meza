import { Code, ConnectError } from '@connectrpc/connect';
import type { Server } from '@meza/gen/meza/v1/models_pb.ts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from '../crypto/index.ts';
import { clearCachedFetches } from '../lib/cached-fetch.ts';
import { useAuthStore } from '../store/auth.ts';
import { useChannelStore } from '../store/channels.ts';
import { useEmojiStore } from '../store/emojis.ts';
import { useMemberStore } from '../store/members.ts';
import { useMessageStore } from '../store/messages.ts';
import { usePinStore } from '../store/pins.ts';
import { useReactionStore } from '../store/reactions.ts';
import { useRoleStore } from '../store/roles.ts';
import { useServerStore } from '../store/servers.ts';
import { useSoundStore } from '../store/sounds.ts';
import { useUsersStore } from '../store/users.ts';
import { storedUser } from '../testing/profiles.ts';
import type { UploadedFile } from './chat.ts';
import * as keys from './keys.ts';

// ---------------------------------------------------------------------------
// Mock the ConnectRPC client
// ---------------------------------------------------------------------------
const { mockClient } = vi.hoisted(() => {
  const fn = () => vi.fn();
  const mockClient: Record<string, ReturnType<typeof vi.fn>> = {
    listServers: fn(),
    createServer: fn(),
    listChannels: fn(),
    createChannel: fn(),
    getMessages: fn(),
    createInvite: fn(),
    resolveInvite: fn(),
    joinServer: fn(),
    leaveServer: fn(),
    deleteServer: fn(),
    transferServerOwnership: fn(),
    getSalt: fn(),
    listInvites: fn(),
    listMembers: fn(),
    searchMembers: fn(),
    editMessage: fn(),
    deleteMessage: fn(),
    updateChannel: fn(),
    deleteChannel: fn(),
    sendMessage: fn(),
    kickMember: fn(),
    banMember: fn(),
    unbanMember: fn(),
    listBans: fn(),
    listAuditLog: fn(),
    listRoles: fn(),
    createRole: fn(),
    updateRole: fn(),
    deleteRole: fn(),
    pinMessage: fn(),
    unpinMessage: fn(),
    getPinnedMessages: fn(),
    listEmojis: fn(),
    createEmoji: fn(),
    updateEmoji: fn(),
    deleteEmoji: fn(),
    updateMember: fn(),
    setMemberRoles: fn(),
    addChannelMember: fn(),
    removeChannelMember: fn(),
    listChannelMembers: fn(),
    listServerSounds: fn(),
    listUserSounds: fn(),
    createSound: fn(),
    updateSound: fn(),
    deleteSound: fn(),
    addReaction: fn(),
    removeReaction: fn(),
    getReactions: fn(),
    getEffectivePermissions: fn(),
    moveChannel: fn(),
    listDMChannels: fn(),
  };
  return { mockClient };
});

vi.mock('@connectrpc/connect', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    createClient: vi.fn(() => mockClient),
  };
});

vi.mock('./client.ts', () => ({
  transport: {},
}));

vi.mock('./keys.ts', () => ({
  getPublicKeys: vi.fn(async () => ({})),
  listMembersWithViewChannel: vi.fn(async () => ({
    members: [],
    nextCursor: '',
  })),
}));

const registered = vi.hoisted(() => ({
  guard: null as
    | null
    | ((channelId: string) => Promise<((userId: string) => boolean) | null>),
}));

vi.mock('../crypto/channel-keys.ts', () => ({
  forgetChannelKeys: vi.fn(),
}));

vi.mock('../crypto/index.ts', async () => ({
  deriveKeys: vi.fn(async (password: string) => ({
    authKey: new TextEncoder().encode(`auth:${password}`),
    masterKey: new Uint8Array([1, 2, 3]),
  })),
  distributeKeyToMember: vi.fn(async () => {}),
  getIdentity: vi.fn(() => null),
  hasChannelKey: vi.fn(() => false),
  isBusy: (err: unknown) =>
    err instanceof ConnectError && err.code === Code.Unavailable,
  isSessionReady: vi.fn(() => false),
  mayHoldPrivateChannelKey: (
    await vi.importActual<
      typeof import('../crypto/private-channel-recipients.ts')
    >('../crypto/private-channel-recipients.ts')
  ).mayHoldPrivateChannelKey,
  provisionChannelKey: vi.fn(),
  provisionChannelKeyBatched: vi.fn(),
  setKeyRecipientGuard: vi.fn((g) => {
    registered.guard = g;
  }),
  redistributeChannelKeys: vi.fn(async () => {}),
}));

beforeEach(() => {
  vi.clearAllMocks();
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
  useMemberStore.setState({ byServer: {}, isLoading: false, error: null });
  useRoleStore.setState({ byServer: {}, isLoading: false, error: null });
  useEmojiStore.setState({ byServer: {}, personal: null, error: null });
  usePinStore.setState({
    byChannel: {},
    hasMore: {},
    isLoading: {},
    error: {},
    pinnedIds: {},
  });
  useSoundStore.setState({
    byServer: {},
    personal: [],
    isLoading: false,
    error: null,
  });
  useReactionStore.setState({ byMessage: {} });
  useAuthStore.setState({
    accessToken: 'tok',
    refreshToken: 'ref',
    isAuthenticated: true,
    isLoading: false,
    error: null,
    user: {
      id: 'me',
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
  });
});

// ---------------------------------------------------------------------------
// listServers
// ---------------------------------------------------------------------------
describe('listServers', () => {
  it('stores servers on success', async () => {
    const { listServers } = await import('./chat.ts');
    const servers = [{ id: 's1', name: 'Test' }];
    mockClient.listServers.mockResolvedValue({ servers });

    await listServers();

    expect(useServerStore.getState().servers.s1).toBeDefined();
  });

  it('sets store error on failure', async () => {
    const { listServers } = await import('./chat.ts');
    mockClient.listServers.mockRejectedValue(
      new ConnectError('denied', Code.PermissionDenied),
    );

    await expect(listServers()).rejects.toThrow();
    expect(useServerStore.getState().error).toBe('You do not have access');
  });
});

// ---------------------------------------------------------------------------
// createServer
// ---------------------------------------------------------------------------
describe('createServer', () => {
  it('adds server to store on success', async () => {
    const { createServer } = await import('./chat.ts');
    mockClient.createServer.mockResolvedValue({
      server: { id: 's1', name: 'New' },
    });

    const result = await createServer('New');

    expect(result).toEqual({ id: 's1', name: 'New' });
    expect(useServerStore.getState().servers.s1).toBeDefined();
  });

  it('maps AlreadyExists to a taken-name message', async () => {
    const { createServer } = await import('./chat.ts');
    mockClient.createServer.mockRejectedValue(
      new ConnectError('dup', Code.AlreadyExists),
    );

    await expect(createServer('X')).rejects.toThrow();
    // Not "already a member": creating a server is not joining one.
    expect(useServerStore.getState().error).toBe(
      'That name is already taken. Try another one.',
    );
  });
});

// ---------------------------------------------------------------------------
// listChannels
// ---------------------------------------------------------------------------
describe('listChannels', () => {
  it('stores channels per server', async () => {
    const { listChannels } = await import('./chat.ts');
    const channels = [
      { id: 'ch1', serverId: 's1', name: 'general', position: 0 },
    ];
    mockClient.listChannels.mockResolvedValue({ channels });

    await listChannels('s1');

    expect(useChannelStore.getState().byServer.s1).toHaveLength(1);
  });

  it('sets channel store error on failure', async () => {
    const { listChannels } = await import('./chat.ts');
    mockClient.listChannels.mockRejectedValue(
      new ConnectError('nope', Code.NotFound),
    );

    await expect(listChannels('s1')).rejects.toThrow();
    expect(useChannelStore.getState().error).toBe('Not found');
  });
});

describe('findMissingChannel', () => {
  beforeEach(() => {
    clearCachedFetches();
    mockClient.listChannels.mockReset();
    useChannelStore.getState().reset();
    useServerStore.setState({
      servers: Object.fromEntries(
        ['s1', 's2', 's3'].map((id) => [id, { id } as Server]),
      ),
    });
  });

  it('loads servers until the channel turns up', async () => {
    const { findMissingChannel } = await import('./chat.ts');
    mockClient.listChannels.mockImplementation(async ({ serverId }) => ({
      channels: [{ id: `c-${serverId}`, serverId, name: 'x', position: 0 }],
    }));
    await findMissingChannel('c-s2');
    expect(mockClient.listChannels).toHaveBeenCalledTimes(2);
    expect(useChannelStore.getState().channelToServer['c-s2']).toBe('s2');
  });

  it('asks each server once for channels nobody has, failures included', async () => {
    const { findMissingChannel } = await import('./chat.ts');
    mockClient.listChannels.mockImplementation(async ({ serverId }) => {
      if (serverId === 's1') throw new Error('offline');
      return { channels: [] };
    });
    await Promise.all([findMissingChannel('a'), findMissingChannel('b')]);
    await findMissingChannel('c');
    expect(mockClient.listChannels).toHaveBeenCalledTimes(3);
    expect(useChannelStore.getState().error).toBeNull();
  });

  it('reuses what listChannels loaded', async () => {
    const { findMissingChannel, listChannels } = await import('./chat.ts');
    mockClient.listChannels.mockResolvedValue({ channels: [] });
    await listChannels('s1');
    await findMissingChannel('a');
    const asked = mockClient.listChannels.mock.calls.map(([r]) => r.serverId);
    expect(asked).toEqual(['s1', 's2', 's3']);
  });

  it('drops the answer for a server left meanwhile', async () => {
    const { findMissingChannel } = await import('./chat.ts');
    mockClient.listChannels.mockImplementation(async () => {
      useServerStore.setState({ servers: {} });
      return { channels: [{ id: 'c', serverId: 's1', position: 0 }] };
    });
    await findMissingChannel('zzz');
    expect(useChannelStore.getState().byServer).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// getMessages
// ---------------------------------------------------------------------------
describe('getMessages', () => {
  it('stores messages for channel', async () => {
    const { getMessages } = await import('./chat.ts');
    const messages = [{ id: 'm1', channelId: 'c1' }];
    mockClient.getMessages.mockResolvedValue({ messages, hasMore: false });

    await getMessages('c1');

    expect(useMessageStore.getState().byChannel.c1).toHaveLength(1);
  });

  it('prepends messages when "before" option is used', async () => {
    const { getMessages } = await import('./chat.ts');
    useMessageStore
      .getState()
      .setMessages('c1', [{ id: 'm2', channelId: 'c1' } as never]);
    mockClient.getMessages.mockResolvedValue({
      messages: [{ id: 'm1', channelId: 'c1' }],
      hasMore: true,
    });

    await getMessages('c1', { before: 'm2' });

    expect(useMessageStore.getState().byChannel.c1).toHaveLength(2);
    expect(useMessageStore.getState().hasMore.c1).toBe(true);
  });

  it('replaces messages when "around" option is used', async () => {
    const { getMessages } = await import('./chat.ts');
    useMessageStore
      .getState()
      .setMessages('c1', [
        { id: 'm1', channelId: 'c1' } as never,
        { id: 'm2', channelId: 'c1' } as never,
      ]);
    mockClient.getMessages.mockResolvedValue({
      messages: [{ id: 'm3', channelId: 'c1' }],
      hasMore: false,
    });

    await getMessages('c1', { around: 'm3' });

    expect(useMessageStore.getState().byChannel.c1).toHaveLength(1);
    expect(useMessageStore.getState().byChannel.c1?.[0].id).toBe('m3');
  });

  it('sets per-channel error on failure', async () => {
    const { getMessages } = await import('./chat.ts');
    mockClient.getMessages.mockRejectedValue(
      new ConnectError('denied', Code.PermissionDenied),
    );

    await expect(getMessages('c1')).rejects.toThrow();
    expect(useMessageStore.getState().error.c1).toBe('You do not have access');
  });
});

// ---------------------------------------------------------------------------
// sendMessage
// ---------------------------------------------------------------------------
describe('sendMessage', () => {
  it('adds sent message to store immediately', async () => {
    const { sendMessage } = await import('./chat.ts');
    mockClient.sendMessage.mockResolvedValue({
      messageId: 'm1',
      createdAt: {},
    });

    await sendMessage({
      channelId: 'c1',
      encryptedContent: new Uint8Array(),
    });

    expect(useMessageStore.getState().byChannel.c1).toHaveLength(1);
  });

  it('sets per-channel error on failure', async () => {
    const { sendMessage } = await import('./chat.ts');
    mockClient.sendMessage.mockRejectedValue(
      new ConnectError('too big', Code.ResourceExhausted),
    );

    await expect(
      sendMessage({
        channelId: 'c1',
        encryptedContent: new Uint8Array(),
      }),
    ).rejects.toThrow();
    expect(useMessageStore.getState().error.c1).toBe(
      'Limit reached. Please try again later.',
    );
  });

  describe('nonce', () => {
    const send = (text: string, ids = ['a1'], replyToId?: string) => ({
      channelId: 'c1',
      encryptedContent: new Uint8Array(),
      plaintext: new TextEncoder().encode(text),
      replyToId,
      uploadedFiles: ids.map(
        (attachmentId) => ({ attachmentId, sizeBytes: 1 }) as UploadedFile,
      ),
    });
    const lost = new ConnectError('network', Code.Unavailable);
    /** The nonce of each call to the server so far. */
    const nonces = (): string[] =>
      mockClient.sendMessage.mock.calls.map((c) => c[0].nonce);

    beforeEach(() => mockClient.sendMessage.mockReset());

    it('is the same when the same uploads are sent again', async () => {
      const { sendMessage } = await import('./chat.ts');
      mockClient.sendMessage.mockRejectedValueOnce(lost);
      await expect(sendMessage(send('hi'))).rejects.toThrow();
      mockClient.sendMessage.mockResolvedValueOnce({
        messageId: 'm1',
        createdAt: {},
        idempotent: true,
      });
      await sendMessage(send('hi'));

      const [first, again] = nonces();
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(again).toBe(first);
    });

    it.each([
      ['an edited caption', send('hi, edited')],
      ['an added file', send('hi', ['a1', 'a2'])],
      ['another reply', send('hi', ['a1'], 'parent')],
    ])('differs for %s', async (_, other) => {
      const { sendMessage } = await import('./chat.ts');
      mockClient.sendMessage
        .mockRejectedValueOnce(lost)
        .mockRejectedValueOnce(lost);
      await expect(sendMessage(send('hi'))).rejects.toThrow();
      await expect(sendMessage(other)).rejects.toThrow();
      const [first, second] = nonces();
      expect(second).not.toBe(first);
    });

    it('is empty for a send without uploads', async () => {
      const { sendMessage } = await import('./chat.ts');
      mockClient.sendMessage.mockResolvedValue({
        messageId: 'm',
        createdAt: {},
      });
      await sendMessage(send('shared', []));
      // Sending the same again is meant, so the server must not fold them.
      expect(nonces()).toEqual(['']);
    });

    it('says the files were already sent when the server has them', async () => {
      const { sendMessage } = await import('./chat.ts');
      // A server that ignores nonces, or a send changed since it got through.
      mockClient.sendMessage.mockRejectedValueOnce(
        new ConnectError('attachment already sent', Code.AlreadyExists),
      );
      await expect(sendMessage(send('hi'))).rejects.toThrow();
      expect(useMessageStore.getState().error.c1).toMatch(/already sent/);
    });
  });
});

// ---------------------------------------------------------------------------
// createChannel / updateChannel / deleteChannel
// ---------------------------------------------------------------------------
describe('channel CRUD', () => {
  it('createChannel adds to store', async () => {
    const { createChannel } = await import('./chat.ts');
    mockClient.createChannel.mockResolvedValue({
      channel: { id: 'ch1', serverId: 's1', name: 'new', position: 0 },
    });

    await createChannel('s1', 'new');
    expect(useChannelStore.getState().byServer.s1).toHaveLength(1);
  });

  it('updateChannel updates in store', async () => {
    const { updateChannel } = await import('./chat.ts');
    useChannelStore.getState().addChannel({
      id: 'ch1',
      serverId: 's1',
      name: 'old',
      position: 0,
    } as never);
    mockClient.updateChannel.mockResolvedValue({
      channel: { id: 'ch1', serverId: 's1', name: 'renamed', position: 0 },
    });

    await updateChannel('ch1', { name: 'renamed' });
    expect(useChannelStore.getState().byServer.s1?.[0].name).toBe('renamed');
  });

  it('deleteChannel removes from store', async () => {
    const { deleteChannel } = await import('./chat.ts');
    useChannelStore.getState().addChannel({
      id: 'ch1',
      serverId: 's1',
      name: 'gen',
      position: 0,
    } as never);
    mockClient.deleteChannel.mockResolvedValue({});

    await deleteChannel('ch1');
    expect(useChannelStore.getState().byServer.s1).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Invite / join
// ---------------------------------------------------------------------------
describe('invites', () => {
  it('createInvite returns invite', async () => {
    const { createInvite } = await import('./chat.ts');
    mockClient.createInvite.mockResolvedValue({ invite: { code: 'abc123' } });

    const invite = await createInvite('s1');
    expect(invite).toEqual({ code: 'abc123' });
  });

  it('createInvite wraps error', async () => {
    const { createInvite } = await import('./chat.ts');
    mockClient.createInvite.mockRejectedValue(
      new ConnectError('nope', Code.PermissionDenied),
    );

    await expect(createInvite('s1')).rejects.toThrow('You do not have access');
  });

  it('joinServer adds server to store', async () => {
    const { joinServer } = await import('./chat.ts');
    mockClient.joinServer.mockResolvedValue({
      server: { id: 's1', name: 'Joined' },
    });

    await joinServer('abc');
    expect(useServerStore.getState().servers.s1).toBeDefined();
  });

  it('joinServer explains AlreadyExists as an existing membership', async () => {
    const { joinServer } = await import('./chat.ts');
    mockClient.joinServer.mockRejectedValue(
      new ConnectError('dup', Code.AlreadyExists),
    );

    await expect(joinServer('abc')).rejects.toThrow(
      'You are already a member of this server',
    );
  });

  it('listInvites returns the invites', async () => {
    const { listInvites } = await import('./chat.ts');
    mockClient.listInvites.mockResolvedValue({ invites: [{ code: 'x' }] });

    await expect(listInvites('s1')).resolves.toEqual([{ code: 'x' }]);
    expect(mockClient.listInvites).toHaveBeenCalledWith({ serverId: 's1' });
  });
});

describe('leaveServer', () => {
  it('forgets the server, its channels and their keys', async () => {
    const { leaveServer } = await import('./chat.ts');
    const { forgetChannelKeys } = await import('../crypto/channel-keys.ts');
    mockClient.leaveServer.mockResolvedValue({});
    useServerStore.setState({
      servers: { s1: { id: 's1', name: 'Gone' } as never },
    });
    useChannelStore.setState({
      byServer: { s1: [{ id: 'c1', serverId: 's1' } as never] },
    });

    await leaveServer('s1');

    expect(mockClient.leaveServer).toHaveBeenCalledWith({ serverId: 's1' });
    expect(forgetChannelKeys).toHaveBeenCalledWith(['c1']);
    expect(useServerStore.getState().servers.s1).toBeUndefined();
    expect(useChannelStore.getState().byServer.s1).toBeUndefined();
  });

  it('keeps everything when the server refuses', async () => {
    const { leaveServer } = await import('./chat.ts');
    mockClient.leaveServer.mockRejectedValue(
      new ConnectError('owner', Code.PermissionDenied),
    );
    useServerStore.setState({
      servers: { s1: { id: 's1', name: 'Mine' } as never },
    });

    await expect(leaveServer('s1')).rejects.toThrow('You do not have access');
    expect(useServerStore.getState().servers.s1).toBeDefined();
  });
});

describe('owner actions', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: storedUser({ id: 'me', username: 'me' }) });
    mockClient.getSalt.mockResolvedValue({ salt: new Uint8Array([9]) });
  });

  it('deleteServer sends the password as its auth key, and forgets the server', async () => {
    const { deleteServer } = await import('./chat.ts');
    let sent: Uint8Array | undefined;
    mockClient.deleteServer.mockImplementation(async (req) => {
      sent = new Uint8Array(req.authKey); // it is zeroed after the call
      return {};
    });
    useServerStore.setState({
      servers: { s1: { id: 's1', name: 'Club' } as never },
    });

    await deleteServer('s1', { confirmName: 'Club', password: 'pw' });

    expect(mockClient.getSalt).toHaveBeenCalledWith({ identifier: 'me' });
    expect(new TextDecoder().decode(sent)).toBe('auth:pw');
    expect(mockClient.deleteServer).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: 's1', confirmName: 'Club' }),
    );
    expect(useServerStore.getState().servers.s1).toBeUndefined();
  });

  it('deleteServer says when the password is wrong, and keeps the server', async () => {
    const { deleteServer } = await import('./chat.ts');
    mockClient.deleteServer.mockRejectedValue(
      new ConnectError('incorrect password', Code.PermissionDenied),
    );
    useServerStore.setState({
      servers: { s1: { id: 's1', name: 'Club' } as never },
    });

    await expect(
      deleteServer('s1', { confirmName: 'Club', password: 'nope' }),
    ).rejects.toThrow('Incorrect password.');
    expect(useServerStore.getState().servers.s1).toBeDefined();
  });

  it('transferServerOwnership takes the new owner from the reply', async () => {
    const { transferServerOwnership } = await import('./chat.ts');
    mockClient.transferServerOwnership.mockResolvedValue({
      server: { id: 's1', name: 'Club', ownerId: 'u2' },
    });
    useServerStore.setState({
      servers: { s1: { id: 's1', name: 'Club', ownerId: 'me' } as never },
    });

    await transferServerOwnership('s1', 'u2', 'pw');

    expect(mockClient.transferServerOwnership).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: 's1', newOwnerId: 'u2' }),
    );
    expect(useServerStore.getState().servers.s1?.ownerId).toBe('u2');
  });

  it('transferServerOwnership passes on why the server refused', async () => {
    const { transferServerOwnership } = await import('./chat.ts');
    mockClient.transferServerOwnership.mockRejectedValue(
      new ConnectError(
        'the new owner must be a member of the server',
        Code.FailedPrecondition,
      ),
    );

    await expect(transferServerOwnership('s1', 'u2', 'pw')).rejects.toThrow(
      'The new owner must be a member of the server.',
    );
  });
});

describe('listServers after being away', () => {
  it('forgets a server it no longer lists, but not a federated one', async () => {
    const { listServers } = await import('./chat.ts');
    const { useFederationStore } = await import('../store/federation.ts');
    useFederationStore.setState({ serverIndex: { remote: 'https://x' } });
    useServerStore.setState({
      servers: {
        kept: { id: 'kept' } as never,
        gone: { id: 'gone' } as never,
        remote: { id: 'remote' } as never,
      },
    });
    useChannelStore.setState({
      byServer: { gone: [{ id: 'c1', serverId: 'gone' } as never] },
    });
    mockClient.listServers.mockResolvedValue({ servers: [{ id: 'kept' }] });

    await listServers();

    expect(Object.keys(useServerStore.getState().servers).sort()).toEqual([
      'kept',
      'remote',
    ]);
    expect(useChannelStore.getState().byServer.gone).toBeUndefined();
    useFederationStore.setState({ serverIndex: {} });
  });
});

// ---------------------------------------------------------------------------
// listMembers
// ---------------------------------------------------------------------------
describe('listMembers', () => {
  it('stores members for server', async () => {
    const { listMembers } = await import('./chat.ts');
    mockClient.listMembers.mockResolvedValue({
      members: [{ userId: 'u1', serverId: 's1' }],
      users: [],
    });

    await listMembers('s1');
    expect(useMemberStore.getState().byServer.s1).toHaveLength(1);
  });

  it('forgets a profile the list now hides from this viewer', async () => {
    const { listMembers } = await import('./chat.ts');
    useUsersStore
      .getState()
      .setProfile('u1', storedUser({ id: 'u1', bio: 'before the block' }));
    mockClient.listMembers.mockResolvedValue({
      members: [{ userId: 'u1', serverId: 's1' }],
      users: [
        {
          id: 'u1',
          username: 'crobhu',
          displayName: 'Crob',
          avatarUrl: '',
          bio: '',
          pronouns: '',
          bannerUrl: '',
          themeColorPrimary: '',
          themeColorSecondary: '',
          profileLimited: true,
        },
      ],
    });

    await listMembers('s1');

    const held = useUsersStore.getState().profiles.u1;
    expect(held?.bio).toBe('');
    expect(held?.profileLimited).toBe(true);
  });
});

describe('listDMChannels', () => {
  it('keeps a fetched profile and marks it stale, not fresh', async () => {
    const { listDMChannels } = await import('./chat.ts');
    useUsersStore.getState().setProfile(
      'u2',
      storedUser({
        id: 'u2',
        username: 'bob',
        displayName: 'Bob',
        bio: 'hello',
        createdAt: '2026-01-01T00:00:00Z',
      }),
    );
    mockClient.listDMChannels.mockResolvedValue({
      dmChannels: [
        {
          channel: { id: 'dm1' },
          participants: [
            {
              id: 'u2',
              username: 'bob',
              displayName: 'Bobby',
              avatarUrl: '',
              connections: [],
            },
          ],
        },
      ],
    });

    await listDMChannels();

    const bob = useUsersStore.getState().profiles.u2;
    expect(bob?.displayName).toBe('Bobby');
    expect(bob?.bio).toBe('hello');
    expect(bob?.createdAt).toBe('2026-01-01T00:00:00Z');
    expect(useUsersStore.getState().isProfileFresh('u2')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Moderation: kick / ban / unban / listBans
// ---------------------------------------------------------------------------
describe('moderation', () => {
  it('kickMember calls client', async () => {
    const { kickMember } = await import('./chat.ts');
    mockClient.kickMember.mockResolvedValue({});

    await kickMember('s1', 'u1');
    expect(mockClient.kickMember).toHaveBeenCalledWith({
      serverId: 's1',
      userId: 'u1',
    });
  });

  it('kickMember wraps error', async () => {
    const { kickMember } = await import('./chat.ts');
    mockClient.kickMember.mockRejectedValue(
      new ConnectError('denied', Code.PermissionDenied),
    );

    await expect(kickMember('s1', 'u1')).rejects.toThrow(
      'You do not have access',
    );
  });

  it('banMember calls client with reason', async () => {
    const { banMember } = await import('./chat.ts');
    mockClient.banMember.mockResolvedValue({});

    await banMember('s1', 'u1', 'spamming');
    expect(mockClient.banMember).toHaveBeenCalledWith({
      serverId: 's1',
      userId: 'u1',
      reason: 'spamming',
    });
  });

  it('unbanMember calls client', async () => {
    const { unbanMember } = await import('./chat.ts');
    mockClient.unbanMember.mockResolvedValue({});

    await unbanMember('s1', 'u1');
    expect(mockClient.unbanMember).toHaveBeenCalledWith({
      serverId: 's1',
      userId: 'u1',
    });
  });

  it('listBans returns bans', async () => {
    const { listBans } = await import('./chat.ts');
    mockClient.listBans.mockResolvedValue({ bans: [{ userId: 'u1' }] });

    const bans = await listBans('s1');
    expect(bans).toHaveLength(1);
  });

  it('listAuditLog sends the cursor and filters', async () => {
    const { listAuditLog } = await import('./chat.ts');
    mockClient.listAuditLog.mockResolvedValue({
      entries: [{ id: 'e1' }],
      hasMore: true,
    });

    const page = await listAuditLog({
      serverId: 's1',
      cursor: 'e9',
      action: 'member.ban',
    });
    expect(mockClient.listAuditLog).toHaveBeenCalledWith({
      serverId: 's1',
      cursor: 'e9',
      limit: 50,
      action: 'member.ban',
      actorId: '',
    });
    expect(page).toEqual({ entries: [{ id: 'e1' }], hasMore: true });
  });

  it('listAuditLog wraps a permission error', async () => {
    const { listAuditLog } = await import('./chat.ts');
    mockClient.listAuditLog.mockRejectedValue(
      new ConnectError('missing permission', Code.PermissionDenied),
    );
    await expect(listAuditLog({ serverId: 's1' })).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Role API
// ---------------------------------------------------------------------------
describe('role API', () => {
  it('listRoles stores roles', async () => {
    const { listRoles } = await import('./chat.ts');
    mockClient.listRoles.mockResolvedValue({
      roles: [
        {
          id: 'r1',
          serverId: 's1',
          name: 'Admin',
          position: 10,
          permissions: 0n,
          color: 0,
        },
      ],
    });

    await listRoles('s1');
    expect(useRoleStore.getState().byServer.s1).toHaveLength(1);
  });

  it('createRole adds to store', async () => {
    const { createRole } = await import('./chat.ts');
    mockClient.createRole.mockResolvedValue({
      role: {
        id: 'r1',
        serverId: 's1',
        name: 'Mod',
        position: 5,
        permissions: 0n,
        color: 0,
      },
    });

    await createRole('s1', 'Mod');
    expect(useRoleStore.getState().byServer.s1).toHaveLength(1);
  });

  it('createRole sends isSelfAssignable', async () => {
    const { createRole } = await import('./chat.ts');
    mockClient.createRole.mockResolvedValue({ role: undefined });

    await createRole('s1', 'Pingable', 0n, 0, true);
    expect(mockClient.createRole).toHaveBeenCalledWith(
      expect.objectContaining({ isSelfAssignable: true }),
    );
  });

  it('updateRole updates in store', async () => {
    const { updateRole } = await import('./chat.ts');
    useRoleStore.getState().setRoles('s1', [
      {
        id: 'r1',
        serverId: 's1',
        name: 'Mod',
        position: 5,
        permissions: 0n,
        color: 0,
      } as never,
    ]);
    mockClient.updateRole.mockResolvedValue({
      role: {
        id: 'r1',
        serverId: 's1',
        name: 'Super Mod',
        position: 10,
        permissions: 0n,
        color: 0,
      },
    });

    await updateRole('r1', { name: 'Super Mod' });
    expect(useRoleStore.getState().byServer.s1?.[0].name).toBe('Super Mod');
  });

  it('deleteRole calls client', async () => {
    const { deleteRole } = await import('./chat.ts');
    mockClient.deleteRole.mockResolvedValue({});

    await deleteRole('r1');
    expect(mockClient.deleteRole).toHaveBeenCalledWith({ roleId: 'r1' });
  });

  it('deleteRole wraps error', async () => {
    const { deleteRole } = await import('./chat.ts');
    mockClient.deleteRole.mockRejectedValue(
      new ConnectError('denied', Code.PermissionDenied),
    );

    await expect(deleteRole('r1')).rejects.toThrow('You do not have access');
  });
});

// ---------------------------------------------------------------------------
// Pin API
// ---------------------------------------------------------------------------
describe('pin API', () => {
  it('pinMessage adds to store', async () => {
    const { pinMessage } = await import('./chat.ts');
    mockClient.pinMessage.mockResolvedValue({
      pinnedMessage: { message: { id: 'm1', channelId: 'c1' }, pinnedAt: {} },
    });

    await pinMessage('c1', 'm1');
    expect(usePinStore.getState().byChannel.c1).toHaveLength(1);
  });

  it('unpinMessage removes from store', async () => {
    const { unpinMessage } = await import('./chat.ts');
    usePinStore
      .getState()
      .setPinnedMessages(
        'c1',
        [{ message: { id: 'm1', channelId: 'c1' }, pinnedAt: {} } as never],
        false,
      );
    mockClient.unpinMessage.mockResolvedValue({});

    await unpinMessage('c1', 'm1');
    expect(usePinStore.getState().byChannel.c1).toHaveLength(0);
  });

  it('getPinnedMessages stores pins', async () => {
    const { getPinnedMessages } = await import('./chat.ts');
    mockClient.getPinnedMessages.mockResolvedValue({
      pinnedMessages: [
        { message: { id: 'm1', channelId: 'c1' }, pinnedAt: {} },
      ],
      hasMore: true,
    });

    await getPinnedMessages('c1');
    expect(usePinStore.getState().byChannel.c1).toHaveLength(1);
    expect(usePinStore.getState().hasMore.c1).toBe(true);
  });

  it('pinCursor keeps the time to the nanosecond', async () => {
    const { pinCursor } = await import('./chat.ts');
    expect(pinCursor({ seconds: 1798860618n, nanos: 856024000 } as never)).toBe(
      '2027-01-02T03:30:18.856024000Z',
    );
    expect(pinCursor({ seconds: 1798860618n, nanos: 7 } as never)).toBe(
      '2027-01-02T03:30:18.000000007Z',
    );
  });

  it('getPinnedMessages appends when "before" is provided', async () => {
    const { getPinnedMessages } = await import('./chat.ts');
    usePinStore
      .getState()
      .setPinnedMessages(
        'c1',
        [{ message: { id: 'm1', channelId: 'c1' }, pinnedAt: {} } as never],
        true,
      );
    mockClient.getPinnedMessages.mockResolvedValue({
      pinnedMessages: [
        { message: { id: 'm2', channelId: 'c1' }, pinnedAt: {} },
      ],
      hasMore: false,
    });

    await getPinnedMessages('c1', 'cursor');
    expect(usePinStore.getState().byChannel.c1).toHaveLength(2);
    expect(usePinStore.getState().hasMore.c1).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Emoji API
// ---------------------------------------------------------------------------
describe('emoji API', () => {
  it('listEmojis stores emojis', async () => {
    const { listEmojis } = await import('./chat.ts');
    mockClient.listEmojis.mockResolvedValue({
      emojis: [
        { id: 'e1', serverId: 's1', name: 'fire', imageUrl: '/media/1' },
      ],
    });

    await listEmojis('s1');
    expect(useEmojiStore.getState().byServer.s1).toHaveLength(1);
  });

  it('createEmoji adds to store', async () => {
    const { createEmoji } = await import('./chat.ts');
    mockClient.createEmoji.mockResolvedValue({
      emoji: { id: 'e1', serverId: 's1', name: 'fire', imageUrl: '/media/1' },
    });

    await createEmoji('s1', 'fire', 'att1');
    expect(useEmojiStore.getState().byServer.s1).toHaveLength(1);
  });

  it('updateEmoji updates in store', async () => {
    const { updateEmoji } = await import('./chat.ts');
    useEmojiStore.getState().setEmojis('s1', [
      {
        id: 'e1',
        serverId: 's1',
        name: 'fire',
        imageUrl: '/media/1',
      } as never,
    ]);
    mockClient.updateEmoji.mockResolvedValue({
      emoji: { id: 'e1', serverId: 's1', name: 'blaze', imageUrl: '/media/1' },
    });

    await updateEmoji('e1', 'blaze');
    expect(useEmojiStore.getState().byServer.s1?.[0].name).toBe('blaze');
  });

  it('deleteEmoji wraps error', async () => {
    const { deleteEmoji } = await import('./chat.ts');
    mockClient.deleteEmoji.mockRejectedValue(
      new ConnectError('denied', Code.PermissionDenied),
    );

    await expect(deleteEmoji('e1')).rejects.toThrow('You do not have access');
  });
});

// ---------------------------------------------------------------------------
// Sound API
// ---------------------------------------------------------------------------
describe('sound API', () => {
  it('listServerSounds stores sounds', async () => {
    const { listServerSounds } = await import('./chat.ts');
    mockClient.listServerSounds.mockResolvedValue({
      sounds: [{ id: 'snd1', serverId: 's1', name: 'airhorn' }],
    });

    await listServerSounds('s1');
    expect(useSoundStore.getState().byServer.s1).toHaveLength(1);
  });

  it('listUserSounds stores personal sounds', async () => {
    const { listUserSounds } = await import('./chat.ts');
    mockClient.listUserSounds.mockResolvedValue({
      sounds: [{ id: 'snd1', serverId: '', name: 'beep' }],
    });

    await listUserSounds();
    expect(useSoundStore.getState().personal).toHaveLength(1);
  });

  it('createSound adds to store', async () => {
    const { createSound } = await import('./chat.ts');
    mockClient.createSound.mockResolvedValue({
      sound: { id: 'snd1', serverId: 's1', name: 'horn' },
    });

    await createSound('horn', 'att1', 's1');
    expect(useSoundStore.getState().byServer.s1).toHaveLength(1);
  });

  it('updateSound updates in store', async () => {
    const { updateSound } = await import('./chat.ts');
    useSoundStore.getState().setServerSounds('s1', [
      {
        id: 'snd1',
        serverId: 's1',
        name: 'airhorn',
        audioUrl: '/m/1',
      } as never,
    ]);
    mockClient.updateSound.mockResolvedValue({
      sound: { id: 'snd1', serverId: 's1', name: 'horn' },
    });

    await updateSound('snd1', { name: 'horn' });
    expect(useSoundStore.getState().byServer.s1?.[0].name).toBe('horn');
  });

  it('deleteSound removes a personal sound from the store', async () => {
    const { deleteSound } = await import('./chat.ts');
    useSoundStore
      .getState()
      .setPersonalSounds([
        { id: 'snd1', serverId: '', name: 'beep' } as never,
        { id: 'snd2', serverId: '', name: 'boop' } as never,
      ]);
    mockClient.deleteSound.mockResolvedValue({});

    await deleteSound('snd1', '');
    expect(useSoundStore.getState().personal.map((s) => s.id)).toEqual([
      'snd2',
    ]);
  });

  it('deleteSound removes a server sound from the store', async () => {
    const { deleteSound } = await import('./chat.ts');
    useSoundStore
      .getState()
      .setServerSounds('s1', [
        { id: 'snd1', serverId: 's1', name: 'airhorn' } as never,
      ]);
    mockClient.deleteSound.mockResolvedValue({});

    await deleteSound('snd1', 's1');
    expect(useSoundStore.getState().byServer.s1).toEqual([]);
  });

  it('deleteSound keeps the sound when the server refuses', async () => {
    const { deleteSound } = await import('./chat.ts');
    useSoundStore
      .getState()
      .setPersonalSounds([{ id: 'snd1', serverId: '', name: 'beep' } as never]);
    mockClient.deleteSound.mockRejectedValue(
      new ConnectError('denied', Code.PermissionDenied),
    );

    await expect(deleteSound('snd1', '')).rejects.toThrow();
    expect(useSoundStore.getState().personal).toHaveLength(1);
  });

  it('deleteSound wraps error', async () => {
    const { deleteSound } = await import('./chat.ts');
    mockClient.deleteSound.mockRejectedValue(
      new ConnectError('not found', Code.NotFound),
    );

    await expect(deleteSound('snd1')).rejects.toThrow('Not found');
  });
});

// ---------------------------------------------------------------------------
// Channel member API
// ---------------------------------------------------------------------------
describe('channel member API', () => {
  it('addChannelMember calls client', async () => {
    const { addChannelMember } = await import('./chat.ts');
    mockClient.addChannelMember.mockResolvedValue({});

    await addChannelMember('ch1', 'u1');
    expect(mockClient.addChannelMember).toHaveBeenCalledWith({
      channelId: 'ch1',
      userId: 'u1',
    });
  });

  it('removeChannelMember calls client', async () => {
    const { removeChannelMember } = await import('./chat.ts');
    mockClient.removeChannelMember.mockResolvedValue({});

    await removeChannelMember('ch1', 'u1');
    expect(mockClient.removeChannelMember).toHaveBeenCalledWith({
      channelId: 'ch1',
      userId: 'u1',
    });
  });

  it('listChannelMembers returns members', async () => {
    const { listChannelMembers } = await import('./chat.ts');
    mockClient.listChannelMembers.mockResolvedValue({
      members: [{ userId: 'u1' }, { userId: 'u2' }],
    });

    const members = await listChannelMembers('ch1');
    expect(members).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// editMessage
// ---------------------------------------------------------------------------
describe('editMessage', () => {
  it('calls client with correct args and returns editedAt', async () => {
    const { editMessage } = await import('./chat.ts');
    const editedAt = { seconds: BigInt(1700000000), nanos: 0 };
    mockClient.editMessage.mockResolvedValue({ editedAt });

    const params = {
      channelId: 'c1',
      messageId: 'm1',
      encryptedContent: new Uint8Array([1, 2, 3]),
      mentionedUserIds: ['u1'],
      mentionedRoleIds: ['r1'],
      mentionEveryone: true,
    };
    const result = await editMessage(params);

    expect(mockClient.editMessage).toHaveBeenCalledWith({
      ...params,
      keyVersion: 0,
    });
    expect(result).toEqual({ editedAt });
  });

  it('wraps error on failure', async () => {
    const { editMessage } = await import('./chat.ts');
    mockClient.editMessage.mockRejectedValue(
      new ConnectError('denied', Code.PermissionDenied),
    );

    await expect(
      editMessage({
        channelId: 'c1',
        messageId: 'm1',
        encryptedContent: new Uint8Array(),
        mentionedUserIds: [],
        mentionedRoleIds: [],
        mentionEveryone: false,
      }),
    ).rejects.toThrow('You do not have access');
  });
});

// ---------------------------------------------------------------------------
// deleteMessage
// ---------------------------------------------------------------------------
describe('deleteMessage', () => {
  it('calls client with correct args', async () => {
    const { deleteMessage } = await import('./chat.ts');
    mockClient.deleteMessage.mockResolvedValue({});

    await deleteMessage('c1', 'm1');

    expect(mockClient.deleteMessage).toHaveBeenCalledWith({
      channelId: 'c1',
      messageId: 'm1',
    });
  });

  it('wraps error on failure', async () => {
    const { deleteMessage } = await import('./chat.ts');
    mockClient.deleteMessage.mockRejectedValue(
      new ConnectError('not found', Code.NotFound),
    );

    await expect(deleteMessage('c1', 'm1')).rejects.toThrow('Not found');
  });
});

// ---------------------------------------------------------------------------
// addReaction
// ---------------------------------------------------------------------------
describe('addReaction', () => {
  it('calls client with correct args', async () => {
    const { addReaction } = await import('./chat.ts');
    mockClient.addReaction.mockResolvedValue({});

    await addReaction('c1', 'm1', '👍');

    expect(mockClient.addReaction).toHaveBeenCalledWith({
      channelId: 'c1',
      messageId: 'm1',
      emoji: '👍',
    });
  });

  it('wraps error on failure', async () => {
    const { addReaction } = await import('./chat.ts');
    mockClient.addReaction.mockRejectedValue(
      new ConnectError('denied', Code.PermissionDenied),
    );

    await expect(addReaction('c1', 'm1', '👍')).rejects.toThrow(
      'You do not have access',
    );
  });
});

// ---------------------------------------------------------------------------
// removeReaction
// ---------------------------------------------------------------------------
describe('removeReaction', () => {
  it('calls client with correct args', async () => {
    const { removeReaction } = await import('./chat.ts');
    mockClient.removeReaction.mockResolvedValue({});

    await removeReaction('c1', 'm1', '👍');

    expect(mockClient.removeReaction).toHaveBeenCalledWith({
      channelId: 'c1',
      messageId: 'm1',
      emoji: '👍',
    });
  });

  it('wraps error on failure', async () => {
    const { removeReaction } = await import('./chat.ts');
    mockClient.removeReaction.mockRejectedValue(
      new ConnectError('not found', Code.NotFound),
    );

    await expect(removeReaction('c1', 'm1', '👍')).rejects.toThrow('Not found');
  });
});

// ---------------------------------------------------------------------------
// getReactions
// ---------------------------------------------------------------------------
describe('getReactions', () => {
  it('returns reactions and updates the reaction store', async () => {
    const { getReactions } = await import('./chat.ts');
    const reactions = {
      m1: { groups: [{ emoji: '👍', me: true, userIds: ['u1'] }] },
      m2: { groups: [{ emoji: '🔥', me: false, userIds: ['u2'] }] },
    };
    mockClient.getReactions.mockResolvedValue({ reactions });

    const result = await getReactions('c1', ['m1', 'm2']);

    expect(mockClient.getReactions).toHaveBeenCalledWith({
      channelId: 'c1',
      messageIds: ['m1', 'm2'],
    });
    expect(result).toEqual(reactions);
    expect(useReactionStore.getState().byMessage.m1).toEqual(
      reactions.m1.groups,
    );
    expect(useReactionStore.getState().byMessage.m2).toEqual(
      reactions.m2.groups,
    );
  });

  it('wraps error on failure', async () => {
    const { getReactions } = await import('./chat.ts');
    mockClient.getReactions.mockRejectedValue(
      new ConnectError('denied', Code.PermissionDenied),
    );

    await expect(getReactions('c1', ['m1'])).rejects.toThrow(
      'You do not have access',
    );
  });
});

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------
describe('error mapping', () => {
  it('maps Unauthenticated to session expired', async () => {
    const { listServers } = await import('./chat.ts');
    mockClient.listServers.mockRejectedValue(
      new ConnectError('expired', Code.Unauthenticated),
    );

    await expect(listServers()).rejects.toThrow();
    expect(useServerStore.getState().error).toBe(
      'Your session has expired. Please log in again.',
    );
  });

  it('maps InvalidArgument to fixed user-facing message', async () => {
    const { listServers } = await import('./chat.ts');
    mockClient.listServers.mockRejectedValue(
      new ConnectError('Name too long', Code.InvalidArgument),
    );

    await expect(listServers()).rejects.toThrow();
    expect(useServerStore.getState().error).toBe(
      'Invalid input. Please check your request.',
    );
  });

  it('maps unknown ConnectError to generic message', async () => {
    const { listServers } = await import('./chat.ts');
    mockClient.listServers.mockRejectedValue(
      new ConnectError('weird', Code.Internal),
    );

    await expect(listServers()).rejects.toThrow();
    expect(useServerStore.getState().error).toBe(
      'Something went wrong. Please try again.',
    );
  });

  it('maps non-ConnectError to network error', async () => {
    const { listServers } = await import('./chat.ts');
    mockClient.listServers.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(listServers()).rejects.toThrow();
    expect(useServerStore.getState().error).toBe(
      'Network error. Please check your connection.',
    );
  });
});

// ---------------------------------------------------------------------------
// Private channel key recipients
// ---------------------------------------------------------------------------

describe('key recipient guard', () => {
  const SRV = 'srv-1';
  const PRIV = 'ch-private';
  const PUB = 'ch-public';

  async function guard() {
    await import('./chat.ts'); // registers the guard on first import
    if (!registered.guard) throw new Error('chat.ts registered no guard');
    return registered.guard;
  }

  beforeEach(() => {
    useChannelStore.setState({
      byServer: {
        [SRV]: [
          { id: PRIV, serverId: SRV, isPrivate: true },
          { id: PUB, serverId: SRV, isPrivate: false },
        ] as never,
      },
      channelToServer: { [PRIV]: SRV, [PUB]: SRV },
    });
    useServerStore.setState({
      servers: { [SRV]: { id: SRV, ownerId: 'owner' } as never },
    });
    useRoleStore.setState({
      byServer: {
        [SRV]: [
          { id: SRV, serverId: SRV, permissions: 1n << 13n },
          { id: 'admins', serverId: SRV, permissions: 1n << 3n },
        ] as never,
      },
    });
    useMemberStore.setState({
      byServer: {
        [SRV]: [
          { userId: 'frank', serverId: SRV, roleIds: ['admins'] },
          { userId: 'charlie', serverId: SRV, roleIds: [] },
        ] as never,
      },
    });
  });

  it('limits a private channel to its members, the owner and administrators', async () => {
    mockClient.listChannelMembers.mockResolvedValue({
      members: [{ userId: 'bob' }],
    });
    const allow = await (await guard())(PRIV);
    expect(mockClient.listChannelMembers).toHaveBeenCalledWith({
      channelId: PRIV,
    });
    expect(
      ['bob', 'owner', 'frank', 'charlie'].filter((u) => allow?.(u)),
    ).toEqual(['bob', 'owner', 'frank']);
  });

  it('allows only the owner and administrators when it cannot list members', async () => {
    mockClient.listChannelMembers.mockRejectedValue(new Error('denied'));
    const allow = await (await guard())(PRIV);
    expect(
      ['bob', 'owner', 'frank', 'charlie'].filter((u) => allow?.(u)),
    ).toEqual(['owner', 'frank']);
  });

  it('adds no limit for public channels, DMs and channels it has not loaded', async () => {
    const g = await guard();
    expect(await g(PUB)).toBeNull();
    expect(await g('dm-or-unknown')).toBeNull();
    expect(mockClient.listChannelMembers).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// E2EE key distribution after role and category changes
// ---------------------------------------------------------------------------
describe('key distribution', () => {
  const VIEW = 1n << 13n;

  function member(roleIds: string[]) {
    useMemberStore.setState({
      byServer: { s1: [{ userId: 'u1', serverId: 's1', roleIds }] },
    } as never);
  }

  function channels(...specs: [id: string, group: string][]) {
    return specs.map(([id, channelGroupId], position) => ({
      id,
      serverId: 's1',
      type: 1,
      position,
      channelGroupId,
      permissionsSynced: true,
    }));
  }

  beforeEach(() => {
    vi.mocked(crypto.isSessionReady).mockReturnValue(true);
    vi.mocked(keys.getPublicKeys).mockResolvedValue({
      u1: new Uint8Array([1]),
    });
  });

  it('hands an added member the keys to channels they can now view', async () => {
    const { setMemberRoles } = await import('./chat.ts');
    member(['s1']);
    useChannelStore.setState({
      byServer: { s1: channels(['seen', ''], ['hidden', ''], ['nokey', '']) },
    } as never);
    vi.mocked(crypto.hasChannelKey).mockImplementation((id) => id !== 'nokey');
    mockClient.setMemberRoles.mockResolvedValue({});
    mockClient.getEffectivePermissions.mockImplementation(
      async ({ channelId }: { channelId: string }) => ({
        permissions: channelId === 'seen' ? VIEW : 0n,
      }),
    );

    await setMemberRoles('s1', 'u1', ['mods']);

    await vi.waitFor(() =>
      expect(crypto.distributeKeyToMember).toHaveBeenCalledWith(
        'seen',
        'u1',
        new Uint8Array([1]),
      ),
    );
    expect(crypto.distributeKeyToMember).toHaveBeenCalledTimes(1);
    // Asks only about channels whose key this client holds.
    expect(mockClient.getEffectivePermissions).not.toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'nokey' }),
    );
  });

  it.each([
    ['stops at a channel still busy after its retries', Code.Unavailable, 1],
    ['goes on past a refused channel', Code.PermissionDenied, 2],
  ])('handing over keys %s', async (_name, code, calls) => {
    const { setMemberRoles } = await import('./chat.ts');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    member(['s1']);
    useChannelStore.setState({
      byServer: { s1: channels(['first', ''], ['second', '']) },
    } as never);
    vi.mocked(crypto.hasChannelKey).mockReturnValue(true);
    mockClient.setMemberRoles.mockResolvedValue({});
    mockClient.getEffectivePermissions.mockResolvedValue({ permissions: VIEW });
    vi.mocked(crypto.distributeKeyToMember).mockRejectedValueOnce(
      new ConnectError('no', code),
    );

    await setMemberRoles('s1', 'u1', ['mods']);
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));

    expect(crypto.distributeKeyToMember).toHaveBeenCalledTimes(calls);
    error.mockRestore();
  });

  it('skips private channels unless an added role grants Administrator', async () => {
    const { setMemberRoles } = await import('./chat.ts');
    member(['s1']);
    useChannelStore.setState({
      byServer: {
        s1: [
          ...channels(['open', '']),
          { ...channels(['secret', ''])[0], isPrivate: true },
        ],
      },
    } as never);
    useRoleStore.setState({
      byServer: {
        s1: [
          { id: 'mods', serverId: 's1', permissions: VIEW },
          { id: 'admins', serverId: 's1', permissions: 1n << 3n },
        ],
      },
    } as never);
    vi.mocked(crypto.hasChannelKey).mockReturnValue(true);
    // ViewChannel says yes everywhere, as it does through an override.
    mockClient.getEffectivePermissions.mockResolvedValue({
      permissions: VIEW,
    });
    mockClient.setMemberRoles.mockResolvedValue({});

    await setMemberRoles('s1', 'u1', ['s1', 'mods']);

    await vi.waitFor(() =>
      expect(crypto.distributeKeyToMember).toHaveBeenCalledWith(
        'open',
        'u1',
        new Uint8Array([1]),
      ),
    );
    expect(crypto.distributeKeyToMember).toHaveBeenCalledTimes(1);
    expect(mockClient.getEffectivePermissions).not.toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'secret' }),
    );

    vi.mocked(crypto.distributeKeyToMember).mockClear();
    member(['s1', 'mods']);
    const updated = {
      userId: 'u1',
      serverId: 's1',
      roleIds: ['mods', 'admins'],
    };
    mockClient.setMemberRoles.mockResolvedValue({ member: updated });

    await setMemberRoles('s1', 'u1', ['mods', 'admins']);

    // The store has the new roles before any key is handed out, for the
    // recipient guard.
    expect(useMemberStore.getState().byServer.s1?.[0]?.roleIds).toEqual([
      'mods',
      'admins',
    ]);
    await vi.waitFor(() =>
      expect(crypto.distributeKeyToMember).toHaveBeenCalledWith(
        'secret',
        'u1',
        new Uint8Array([1]),
      ),
    );
    expect(crypto.distributeKeyToMember).toHaveBeenCalledWith(
      'open',
      'u1',
      new Uint8Array([1]),
    );
  });

  it('hands out nothing when roles are only removed', async () => {
    const { setMemberRoles } = await import('./chat.ts');
    member(['mods', 'helpers']);
    useChannelStore.setState({
      byServer: { s1: channels(['seen', '']) },
    } as never);
    vi.mocked(crypto.hasChannelKey).mockReturnValue(true);
    mockClient.setMemberRoles.mockResolvedValue({});

    await setMemberRoles('s1', 'u1', ['mods']);

    expect(keys.getPublicKeys).not.toHaveBeenCalled();
    expect(mockClient.getEffectivePermissions).not.toHaveBeenCalled();
  });

  it('redistributes the key of a channel moved to another category', async () => {
    const { moveChannel } = await import('./chat.ts');
    useChannelStore.setState({
      byServer: { s1: channels(['a', 'g1'], ['b', 'g2']) },
      channelToServer: { a: 's1', b: 's1' },
    } as never);
    mockClient.moveChannel.mockResolvedValue({
      channels: channels(['b', 'g2'], ['a', 'g2']),
    });

    await moveChannel('s1', 'a', { groupId: 'g2', beforeChannelId: 'b' });

    expect(crypto.redistributeChannelKeys).toHaveBeenCalledWith(['a']);
  });

  it('redistributes nothing for a reorder within a category', async () => {
    const { moveChannel } = await import('./chat.ts');
    useChannelStore.setState({
      byServer: { s1: channels(['a', 'g1'], ['b', 'g1']) },
      channelToServer: { a: 's1', b: 's1' },
    } as never);
    mockClient.moveChannel.mockResolvedValue({
      channels: channels(['b', 'g1'], ['a', 'g1']),
    });

    await moveChannel('s1', 'b', { groupId: 'g1', beforeChannelId: 'a' });

    expect(crypto.redistributeChannelKeys).not.toHaveBeenCalled();
  });
});

describe('searchMembers', () => {
  it('asks the server, keeps the profiles and leaves the member store', async () => {
    const { searchMembers } = await import('./chat.ts');
    mockClient.searchMembers.mockResolvedValue({
      members: [{ userId: 'u1', serverId: 's1' }],
      users: [{ id: 'u1', username: 'ann', displayName: 'Ann' }],
    });
    useMemberStore.setState({ byServer: { s1: [] } });

    const found = await searchMembers('s1', 'an', { localOnly: true });

    expect(found.map((m) => m.userId)).toEqual(['u1']);
    expect(mockClient.searchMembers).toHaveBeenCalledWith(
      { serverId: 's1', query: 'an', localOnly: true },
      { signal: undefined },
    );
    expect(useUsersStore.getState().profiles.u1?.username).toBe('ann');
    expect(useMemberStore.getState().byServer.s1).toEqual([]);
  });

  it('maps errors', async () => {
    const { searchMembers } = await import('./chat.ts');
    mockClient.searchMembers.mockRejectedValue(new Error('boom'));
    await expect(searchMembers('s1', 'x')).rejects.toThrow();
  });
});
