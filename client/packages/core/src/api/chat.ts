import { create } from '@bufbuild/protobuf';
import type { Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import {
  ChatService,
  type Report,
  ReportCategory,
  ReportStatus,
  type ResolveAction,
} from '@meza/gen/meza/v1/chat_pb.ts';
import {
  AttachmentSchema,
  ChannelType,
  type CustomEmoji,
  type DMChannel,
  type Member,
  MessageSchema,
  type PublicUser,
} from '@meza/gen/meza/v1/models_pb.ts';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  bytesToHex,
  concatBytes,
  randomBytes,
  utf8ToBytes,
} from '@noble/hashes/utils.js';
import {
  createInviteKeyBundle,
  deriveKeys,
  distributeKeyToMember,
  getIdentity,
  hasChannelKey,
  importInviteKeyBundle,
  isBusy,
  isSessionReady,
  mayHoldPrivateChannelKey,
  provisionChannelKey,
  provisionChannelKeyBatched,
  redistributeChannelKeys,
  setKeyRecipientGuard,
} from '../crypto/index.ts';
import {
  CACHE_KEY,
  cachedFetch,
  invalidateCached,
} from '../lib/cached-fetch.ts';
import { useAuthStore } from '../store/auth.ts';
import { useBlockStore } from '../store/blocks.ts';
import { useChannelGroupStore } from '../store/channel-groups.ts';
import { useChannelStore } from '../store/channels.ts';
import { useDMStore } from '../store/dms.ts';
import { useEmojiStore } from '../store/emojis.ts';
import { useFederationStore } from '../store/federation.ts';
import { forgetServer } from '../store/forget-server.ts';
import { useFriendStore } from '../store/friends.ts';
import { useInviteStore } from '../store/invite.ts';
import { useMemberStore } from '../store/members.ts';
import { useMessageStore } from '../store/messages.ts';
import { usePermissionOverrideStore } from '../store/permission-overrides.ts';
import { hasPermission, Permissions } from '../store/permissions.ts';
import { usePinStore } from '../store/pins.ts';
import { useReactionStore } from '../store/reactions.ts';
import { useRoleStore } from '../store/roles.ts';
import { useServerStore } from '../store/servers.ts';
import { useSoundStore } from '../store/sounds.ts';
import { useUsersStore } from '../store/users.ts';
import { base64UrlToBytes, bytesToBase64Url } from '../utils/base64url.ts';
import { type MoveTarget, planChannelMove } from '../utils/channel-move.ts';
import type { MessageMentions } from '../utils/mentions.ts';
import { getAppOrigin } from '../utils/platform.ts';
import { getSalt, publicUserToStored } from './auth.ts';
import { transport } from './client.ts';
import { getPublicKeys } from './keys.ts';

const chatClient = createClient(ChatService, transport);

/**
 * Provision the initial encryption key for a newly created encrypted channel.
 * Looks up the specified members' public keys and creates the key for them.
 */
async function provisionKeyForUsers(
  channelId: string,
  memberUserIds: string[],
): Promise<void> {
  if (!isSessionReady()) return;
  const identity = getIdentity();
  if (!identity) return;

  const pubKeys = await getPublicKeys(memberUserIds);
  const memberPubKeys = new Map<string, Uint8Array>();
  for (const userId of memberUserIds) {
    const pk = pubKeys[userId];
    if (pk) memberPubKeys.set(userId, pk);
  }
  // Not a silent return: an invite's key bundle must not count this channel.
  if (memberPubKeys.size === 0)
    throw new Error(`No public keys to wrap a key for: ${channelId}`);

  await provisionChannelKey(channelId, memberPubKeys);
}

/**
 * Readable text for a failed chat call. AlreadyExists means different things
 * per call (a taken name, an existing membership, an existing ban), so
 * callers whose conflict isn't a name pass their own text.
 */
function mapChatError(
  err: unknown,
  alreadyExists = 'That name is already taken. Try another one.',
): string {
  if (err instanceof ConnectError) {
    switch (err.code) {
      case Code.PermissionDenied:
        return 'You do not have access';
      case Code.NotFound:
        return 'Not found';
      case Code.InvalidArgument:
        return 'Invalid input. Please check your request.';
      case Code.AlreadyExists:
        return alreadyExists;
      case Code.ResourceExhausted:
        return 'Limit reached. Please try again later.';
      case Code.Unauthenticated:
        return 'Your session has expired. Please log in again.';
      case Code.Internal:
        return 'Something went wrong. Please try again.';
      default:
        console.error('Unmapped ConnectError:', err.code, err.message);
        return 'Something went wrong. Please try again.';
    }
  }
  return 'Network error. Please check your connection.';
}

export async function listServers() {
  const store = useServerStore.getState();
  store.setLoading(true);
  store.setError(null);
  // Servers known before asking, whose absence from the answer means the user
  // left them, or they were deleted, while this client wasn't listening.
  const known = Object.keys(store.servers);
  try {
    const res = await chatClient.listServers({});
    store.setServers(res.servers);
    // setServers keeps federated servers, and drops the rest it wasn't given.
    const kept = useServerStore.getState().servers;
    for (const id of known) {
      if (!(id in kept)) forgetServer(id);
    }
    return res.servers;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function createServer(name: string, iconUrl?: string) {
  const store = useServerStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const res = await chatClient.createServer({ name, iconUrl });
    if (res.server) {
      store.addServer(res.server);
    }
    store.setLoading(false);
    return res.server;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function listChannels(serverId: string) {
  const store = useChannelStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    return await cachedFetch(`${CACHE_KEY.channels}${serverId}`, () =>
      fetchChannels(serverId),
    );
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

async function fetchChannels(serverId: string) {
  const isMember = () => !!useServerStore.getState().servers[serverId];
  const wasMember = isMember();
  const res = await chatClient.listChannels({ serverId });
  // Not if the user left the server, or signed out, in the meantime.
  if (!wasMember || isMember())
    useChannelStore.getState().setChannels(serverId, res.channels);
  return res.channels;
}

/** How long a server whose channels failed to load isn't retried. */
const CHANNELS_RETRY_MS = 60_000;

/**
 * Looks for a channel no store has on the user's other servers: the sidebar
 * loads only the selected server's channels. One server at a time, and none
 * already fetched, however many unknown channels a message names.
 */
export async function findMissingChannel(channelId: string): Promise<void> {
  const { serverIndex } = useFederationStore.getState();
  for (const serverId of Object.keys(useServerStore.getState().servers)) {
    if (useChannelStore.getState().channelToServer[channelId]) return;
    // Left since, or federated: those channels come from its own connection.
    if (!useServerStore.getState().servers[serverId] || serverIndex[serverId])
      continue;
    await cachedFetch(
      `${CACHE_KEY.channels}${serverId}`,
      () => fetchChannels(serverId),
      {
        maxAgeMs: Number.POSITIVE_INFINITY,
        isNegative: () => true,
        negativeMaxAgeMs: CHANNELS_RETRY_MS,
      },
    ).catch(() => {});
  }
}

export async function createChannel(
  serverId: string,
  name: string,
  type: ChannelType = ChannelType.TEXT,
  isPrivate = false,
  channelGroupId?: string,
) {
  const store = useChannelStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const res = await chatClient.createChannel({
      serverId,
      name,
      type,
      isPrivate,
      channelGroupId,
    });
    if (res.channel) {
      store.addChannel(res.channel);
      // Provision encryption key for all new channels (universal E2EE)
      try {
        const userId = useAuthStore.getState().user?.id;
        if (userId) {
          if (isPrivate) {
            // Private channels: only the creator initially has access
            await provisionKeyForUsers(res.channel.id, [userId]);
          } else {
            // Public channels: distribute to all members with ViewChannel
            await provisionChannelKeyBatched(res.channel.id, userId);
          }
        }
      } catch (err) {
        console.error('[E2EE] Failed to provision key for new channel:', err);
      }
    }
    store.setLoading(false);
    return res.channel;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function getMessages(
  channelId: string,
  opts?: { before?: string; after?: string; around?: string; limit?: number },
) {
  const store = useMessageStore.getState();
  store.setLoading(channelId, true);
  store.setError(channelId, null);
  try {
    const limit = opts?.limit ?? 50;
    const res = await chatClient.getMessages({
      channelId,
      before: opts?.before ?? '',
      after: opts?.after ?? '',
      around: opts?.around ?? '',
      limit,
    });
    if (opts?.around) {
      // Around replaces the entire message window, open at both ends.
      store.setAroundWindow(channelId, res.messages);
    } else if (opts?.before) {
      store.prependMessages(channelId, res.messages);
      store.setHasMore(channelId, res.hasMore);
    } else {
      // Hydrate: merge with any real-time messages that arrived during
      // fetch, and the older history already loaded; sets hasMore.
      store.hydrateMessages(channelId, res.messages, res.hasMore);
    }
    store.setLoading(channelId, false);
    return res;
  } catch (err) {
    store.setError(channelId, mapChatError(err));
    throw err;
  }
}

export async function createInvite(
  serverId: string,
  keyBundle?: { encryptedChannelKeys: Uint8Array; channelKeysIv: Uint8Array },
) {
  try {
    const res = await chatClient.createInvite({
      serverId,
      maxUses: 0,
      maxAgeSeconds: 86400 * 7,
      encryptedChannelKeys: keyBundle?.encryptedChannelKeys ?? new Uint8Array(),
      channelKeysIv: keyBundle?.channelKeysIv ?? new Uint8Array(),
    });
    return res.invite;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function resolveInvite(code: string) {
  try {
    return await chatClient.resolveInvite({ code });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function revokeInvite(code: string) {
  try {
    await chatClient.revokeInvite({ code });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function listInvites(serverId: string) {
  try {
    const res = await chatClient.listInvites({ serverId });
    return res.invites;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function joinServer(inviteCode: string) {
  try {
    const res = await chatClient.joinServer({ inviteCode });
    if (res.server) {
      useServerStore.getState().addServer(res.server);
    }

    // Import E2EE key bundle if the invite included one and we have the secret
    const { inviteSecret, setInviteSecret } = useInviteStore.getState();
    if (
      inviteSecret &&
      res.encryptedChannelKeys.length > 0 &&
      res.channelKeysIv.length > 0
    ) {
      const secretBytes = base64UrlToBytes(inviteSecret);
      try {
        await importInviteKeyBundle(
          secretBytes,
          res.encryptedChannelKeys,
          res.channelKeysIv,
        );
      } catch (err) {
        // Non-fatal: keys will be distributed by online members as fallback
        console.warn('[E2EE] Failed to import invite key bundle:', err);
      } finally {
        secretBytes.fill(0);
      }
      setInviteSecret(null);
    }

    return res.server;
  } catch (err) {
    throw new Error(
      mapChatError(err, 'You are already a member of this server'),
      { cause: err },
    );
  }
}

/** The most members the server returns at once. */
export const MEMBER_PAGE_SIZE = 200;

export async function listMembers(
  serverId: string,
  opts?: { after?: string; limit?: number; maxAgeMs?: number },
) {
  // Only the first page is shared and reused; later pages always fetch.
  if (opts?.after) return fetchMembers(serverId, opts);
  const limit = opts?.limit ?? MEMBER_PAGE_SIZE;
  return cachedFetch(
    `${CACHE_KEY.members}${serverId}:${limit}`,
    () => fetchMembers(serverId, { limit }),
    { maxAgeMs: opts?.maxAgeMs },
  );
}

/** Put a member list's profile sidecar in the users store (no N+1 getProfile). */
function mergeMemberUsers(users: PublicUser[] | undefined) {
  if (users?.length) {
    useUsersStore.getState().mergeMemberProfiles(users.map(publicUserToStored));
  }
}

/** One page of members, their profiles put in the users store. */
async function fetchMemberPage(
  serverId: string,
  opts?: { after?: string; limit?: number },
) {
  const res = await chatClient.listMembers({
    serverId,
    after: opts?.after ?? '',
    limit: opts?.limit ?? MEMBER_PAGE_SIZE,
  });
  mergeMemberUsers(res.users);
  return res.members;
}

/**
 * Members whose nickname, display name or username contains the query, best
 * matches first, found by the server; an empty query lists them by name. At
 * most `limit` (the server's default is 25, its cap 50). `localOnly` leaves
 * out members from other instances. `signal` cancels the request. The member
 * store is left as it is.
 */
export async function searchMembers(
  serverId: string,
  query: string,
  opts?: { limit?: number; localOnly?: boolean; signal?: AbortSignal },
): Promise<Member[]> {
  const { signal, ...rest } = opts ?? {};
  try {
    const res = await chatClient.searchMembers(
      { serverId, query, ...rest },
      { signal },
    );
    mergeMemberUsers(res.users);
    return res.members;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

async function fetchMembers(
  serverId: string,
  opts?: { after?: string; limit?: number },
) {
  const store = useMemberStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const members = await fetchMemberPage(serverId, opts);
    store.setMembers(serverId, members);
    return members;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

/**
 * Save an edit. The server replaces the message's stored mentions with the
 * ones given here, so they are required: pass `extractMentions` of the new text.
 */
export async function editMessage(
  params: {
    channelId: string;
    messageId: string;
    encryptedContent: Uint8Array;
    keyVersion?: number;
  } & MessageMentions,
) {
  try {
    const res = await chatClient.editMessage({
      channelId: params.channelId,
      messageId: params.messageId,
      encryptedContent: params.encryptedContent,
      keyVersion: params.keyVersion ?? 0,
      mentionedUserIds: params.mentionedUserIds,
      mentionedRoleIds: params.mentionedRoleIds,
      mentionEveryone: params.mentionEveryone,
    });
    // Store update handled by gateway messageUpdate event to avoid double-apply race.
    return { editedAt: res.editedAt };
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function deleteMessage(channelId: string, messageId: string) {
  try {
    await chatClient.deleteMessage({ channelId, messageId });
    // Store update handled by gateway messageDelete event to avoid double-remove race.
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

/**
 * Move a channel into a category ('' for none), before another channel in it
 * or last. The sidebar shows the new order at once; if the server refuses,
 * the old order comes back and the error is thrown. Needs ManageChannels, and
 * ManageRoles to take a channel synced to its category out to no category.
 */
let channelMoveSeq = 0;

export async function moveChannel(
  serverId: string,
  channelId: string,
  target: MoveTarget,
): Promise<void> {
  const store = useChannelStore.getState();
  const before = store.byServer[serverId];
  if (!before) return;
  const planned = planChannelMove(before, channelId, target);
  if (!planned) throw new Error('That channel cannot go there.');
  store.setChannels(serverId, planned);
  const seq = ++channelMoveSeq;
  try {
    const res = await chatClient.moveChannel({
      channelId,
      channelGroupId: target.groupId,
      beforeChannelId: target.beforeChannelId,
    });
    for (const ch of res.channels) {
      useChannelStore.getState().updateChannel(ch);
    }
    // A channel that changed category takes on that category's overrides,
    // which can let new members see it; hand them its key.
    const regrouped = res.channels
      .filter(
        (ch) =>
          (before.find((b) => b.id === ch.id)?.channelGroupId ?? '') !==
          (ch.channelGroupId ?? ''),
      )
      .map((ch) => ch.id);
    if (regrouped.length > 0 && isSessionReady()) {
      redistributeChannelKeys(regrouped).catch((err: unknown) =>
        console.error('[E2EE] key distribution after move failed:', err),
      );
    }
  } catch (err) {
    if (seq === channelMoveSeq) {
      useChannelStore.getState().setChannels(serverId, before);
    } else {
      // A later move went out on top of this one; the snapshot would undo
      // it too, so ask the server for the order instead.
      // Not a request already under way, which may predate this.
      invalidateCached(`${CACHE_KEY.channels}${serverId}`);
      listChannels(serverId).catch(() => {});
    }
    if (err instanceof ConnectError && err.code === Code.PermissionDenied) {
      throw new Error(
        target.groupId === ''
          ? 'Moving this channel out of its category needs Manage Roles, since it keeps the category’s permissions.'
          : 'You need Manage Channels to move channels.',
        { cause: err },
      );
    }
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function updateChannel(
  channelId: string,
  updates: {
    name?: string;
    topic?: string;
    position?: number;
    isPrivate?: boolean;
    slowModeSeconds?: number;
    isDefault?: boolean;
    channelGroupId?: string;
    contentWarning?: string;
  },
) {
  const store = useChannelStore.getState();
  store.setError(null);
  try {
    const res = await chatClient.updateChannel({ channelId, ...updates });
    if (res.channel) {
      store.updateChannel(res.channel);
    }
    return res.channel;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function deleteChannel(channelId: string) {
  const store = useChannelStore.getState();
  store.setError(null);
  try {
    await chatClient.deleteChannel({ channelId });
    store.removeChannel(channelId);
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export interface UploadedFile {
  attachmentId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  url: string;
  hasThumbnail: boolean;
  width: number;
  height: number;
  microThumbnail: Uint8Array;
}

type OutgoingContent = {
  channelId: string;
  encryptedContent: Uint8Array;
  keyVersion?: number;
  nonce: string;
  plaintext?: Uint8Array;
  uploadedFiles?: UploadedFile[];
  replyToId?: string;
} & Partial<MessageMentions>;

/** Shown when the server says these uploads are in a message already. */
const ALREADY_SENT =
  'These files were already sent. Check the channel before sending them again.';

/** Keys this session's upload nonces. It never leaves this device. */
const nonceKey = randomBytes(32);

/**
 * The nonce of a send. One with uploads is sent again by sending the same
 * uploads, caption and reply once more, so its nonce comes from those, and
 * the server answers the repeat with the message it already has. Keyed, so it
 * says nothing about the caption. Changing any of them makes another send,
 * which the server refuses as ALREADY_SENT if the first got through. Without
 * uploads, sending the same again is meant, so there is no nonce.
 */
function nonceFor(p: Omit<OutgoingContent, 'nonce'>): string {
  if (!p.uploadedFiles?.length) return '';
  const ids = p.uploadedFiles.map((f) => f.attachmentId).join(',');
  const data = concatBytes(
    utf8ToBytes(`${p.channelId}|${ids}|${p.replyToId ?? ''}|`),
    p.plaintext ?? new Uint8Array(),
  );
  return bytesToHex(hmac(sha256, nonceKey, data));
}

/**
 * Send a message, showing a failure on the channel. Text goes through the
 * outbox instead (queueText), which keeps what failed.
 */
export async function sendMessage(params: Omit<OutgoingContent, 'nonce'>) {
  try {
    return await postMessage({ ...params, nonce: nonceFor(params) });
  } catch (err) {
    useMessageStore
      .getState()
      .setError(params.channelId, mapChatError(err, ALREADY_SENT));
    throw err;
  }
}

/** Send a message and add it to the store. Failures are the caller's. */
export async function postMessage(
  params: OutgoingContent,
  signal?: AbortSignal,
) {
  const attachmentIds = params.uploadedFiles?.map((f) => f.attachmentId) ?? [];
  const res = await chatClient.sendMessage(
    {
      channelId: params.channelId,
      encryptedContent: params.encryptedContent,
      keyVersion: params.keyVersion ?? 0,
      nonce: params.nonce,
      attachmentIds,
      replyToId: params.replyToId,
      mentionedUserIds: params.mentionedUserIds ?? [],
      mentionedRoleIds: params.mentionedRoleIds ?? [],
      mentionEveryone: params.mentionEveryone ?? false,
    },
    { signal },
  );

  // Build attachment protos for optimistic rendering
  const attachments = (params.uploadedFiles ?? []).map((f) =>
    create(AttachmentSchema, {
      id: f.attachmentId,
      filename: f.filename,
      contentType: f.contentType,
      sizeBytes: BigInt(f.sizeBytes),
      url: f.url,
      hasThumbnail: f.hasThumbnail,
      width: f.width,
      height: f.height,
      microThumbnail: f.microThumbnail,
    }),
  );

  // Add the sent message to the store so it appears immediately.
  // Use plaintext for the optimistic message so the sender sees their own
  // content without waiting for the gateway echo + decrypt round-trip.
  const authorId = useAuthStore.getState().user?.id ?? '';
  const optimisticMsg = create(MessageSchema, {
    id: res.messageId,
    channelId: params.channelId,
    authorId,
    encryptedContent: params.plaintext ?? params.encryptedContent,
    keyVersion: 0,
    attachments,
    createdAt: res.createdAt,
    replyToId: params.replyToId,
    mentionedUserIds: params.mentionedUserIds ?? [],
    mentionedRoleIds: params.mentionedRoleIds ?? [],
    mentionEveryone: params.mentionEveryone ?? false,
  });
  const store = useMessageStore.getState();
  store.addMessage(params.channelId, optimisticMsg);

  return res;
}

export async function getReplies(params: {
  channelId: string;
  messageId: string;
  limit?: number;
}) {
  try {
    const res = await chatClient.getReplies({
      channelId: params.channelId,
      messageId: params.messageId,
      limit: params.limit,
    });
    return { replies: res.replies, totalCount: res.totalCount };
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function getMessagesByIDs(params: {
  channelId: string;
  messageIds: string[];
}) {
  try {
    const res = await chatClient.getMessagesByIDs({
      channelId: params.channelId,
      messageIds: params.messageIds,
    });
    return res.messages;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Moderation API ---

/**
 * Leaves a server. The owner can't: they transfer ownership or delete it
 * first. The gateway's member-remove event does the same cleanup, but it may
 * not arrive once the subscription is dropped.
 */
export async function leaveServer(serverId: string) {
  try {
    await chatClient.leaveServer({ serverId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
  forgetServer(serverId);
}

/**
 * Calls an RPC that needs the user's password (owner-only server actions,
 * account deletion) with the key the server checks the signed-in user's
 * password against, derived as for signing in and zeroed once sent. A refusal
 * is thrown as a message to show.
 */
export async function withPasswordKey<T>(
  password: string,
  call: (authKey: Uint8Array) => Promise<T>,
): Promise<T> {
  const user = useAuthStore.getState().user;
  if (!user) throw new Error('Your session has expired. Please log in again.');
  const { authKey, masterKey } = await deriveKeys(
    password,
    await getSalt(user.username),
  );
  masterKey.fill(0);
  try {
    return await call(authKey);
  } catch (err) {
    throw new Error(mapOwnerError(err), { cause: err });
  } finally {
    authKey.fill(0);
  }
}

/** mapChatError, but saying what an owner-only action was refused for. */
function mapOwnerError(err: unknown): string {
  if (err instanceof ConnectError) {
    if (
      err.code === Code.PermissionDenied &&
      err.rawMessage === 'incorrect password'
    )
      return 'Incorrect password.';
    if (err.code === Code.FailedPrecondition && err.rawMessage)
      return `${err.rawMessage[0].toUpperCase()}${err.rawMessage.slice(1)}.`;
  }
  return mapChatError(err);
}

/**
 * Deletes a server for good. Owner only, with their password and the
 * server's name, as typed to confirm. Every member's client drops it on the
 * gateway's server-delete event; this one drops it at once.
 */
export async function deleteServer(
  serverId: string,
  params: { confirmName: string; password: string },
) {
  await withPasswordKey(params.password, (authKey) =>
    chatClient.deleteServer({
      serverId,
      authKey,
      confirmName: params.confirmName,
    }),
  );
  forgetServer(serverId);
}

/**
 * Makes another member the server's owner. Owner only, with their password.
 * Once it is done, the old owner may leave.
 */
export async function transferServerOwnership(
  serverId: string,
  newOwnerId: string,
  password: string,
) {
  const res = await withPasswordKey(password, (authKey) =>
    chatClient.transferServerOwnership({ serverId, newOwnerId, authKey }),
  );
  // Both owners' permissions changed: fetch them again, not from the cache.
  invalidateCached(CACHE_KEY.permissions);
  if (res.server) useServerStore.getState().addServer(res.server);
}

export async function kickMember(serverId: string, userId: string) {
  try {
    await chatClient.kickMember({ serverId, userId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function banMember(
  serverId: string,
  userId: string,
  reason?: string,
) {
  try {
    await chatClient.banMember({ serverId, userId, reason });
  } catch (err) {
    throw new Error(mapChatError(err, 'This person is already banned.'), {
      cause: err,
    });
  }
}

export async function unbanMember(serverId: string, userId: string) {
  try {
    await chatClient.unbanMember({ serverId, userId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function listBans(serverId: string) {
  try {
    const res = await chatClient.listBans({ serverId });
    return res.bans;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

/**
 * A page of a server's audit log, newest first. Pass the last entry's ID as
 * `cursor` for the next page; `action` and `actorId` filter it.
 */
export async function listAuditLog(args: {
  serverId: string;
  cursor?: string;
  limit?: number;
  action?: string;
  actorId?: string;
}) {
  try {
    const res = await chatClient.listAuditLog({
      serverId: args.serverId,
      cursor: args.cursor ?? '',
      limit: args.limit ?? 50,
      action: args.action ?? '',
      actorId: args.actorId ?? '',
    });
    return { entries: res.entries, hasMore: res.hasMore };
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Role API ---

export async function listRoles(
  serverId: string,
  opts?: { maxAgeMs?: number },
) {
  return cachedFetch(
    `${CACHE_KEY.roles}${serverId}`,
    () => fetchRoles(serverId),
    {
      maxAgeMs: opts?.maxAgeMs,
    },
  );
}

async function fetchRoles(serverId: string) {
  const store = useRoleStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const res = await chatClient.listRoles({ serverId });
    store.setRoles(serverId, res.roles);
    return res.roles;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function createRole(
  serverId: string,
  name: string,
  permissions: bigint = 0n,
  color: number = 0,
  isSelfAssignable = false,
) {
  const store = useRoleStore.getState();
  store.setError(null);
  try {
    const res = await chatClient.createRole({
      serverId,
      name,
      permissions,
      color,
      isSelfAssignable,
    });
    if (res.role) {
      store.addRole(res.role);
    }
    return res.role;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function updateRole(
  roleId: string,
  updates: {
    name?: string;
    permissions?: bigint;
    color?: number;
    isSelfAssignable?: boolean;
  },
) {
  const store = useRoleStore.getState();
  store.setError(null);

  // Snapshot old permissions before updating to detect ViewChannel changes.
  const oldRole = Object.values(store.byServer)
    .flat()
    .find((r) => r.id === roleId);
  const oldPerms = oldRole?.permissions ?? 0n;

  try {
    const res = await chatClient.updateRole({ roleId, ...updates });
    if (res.role) {
      store.updateRole(res.role);

      // If ViewChannel was added, distribute keys to newly-visible channels.
      if (
        updates.permissions !== undefined &&
        isSessionReady() &&
        res.role.serverId
      ) {
        const hadView = (oldPerms & Permissions.VIEW_CHANNEL) !== 0n;
        const hasView =
          (res.role.permissions & Permissions.VIEW_CHANNEL) !== 0n;
        if (!hadView && hasView) {
          distributeKeysForServer(res.role.serverId);
        }
      }
    }
    return res.role;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function deleteRole(roleId: string) {
  try {
    await chatClient.deleteRole({ roleId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function reorderRoles(serverId: string, roleIds: string[]) {
  try {
    await chatClient.reorderRoles({ serverId, roleIds });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Pin API ---

export async function pinMessage(channelId: string, messageId: string) {
  try {
    const res = await chatClient.pinMessage({ channelId, messageId });
    if (res.pinnedMessage) {
      usePinStore.getState().addPin(channelId, res.pinnedMessage);
    }
    return res.pinnedMessage;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function unpinMessage(channelId: string, messageId: string) {
  try {
    await chatClient.unpinMessage({ channelId, messageId });
    usePinStore.getState().removePin(channelId, messageId);
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

/**
 * The `before` cursor for the pins older than one pinned at `pinnedAt`. It
 * keeps the time to the nanosecond: cut to the second or millisecond, it would
 * skip the pins made earlier in that second.
 */
export function pinCursor(pinnedAt: Timestamp): string {
  const whole = new Date(Number(pinnedAt.seconds) * 1000).toISOString();
  return `${whole.slice(0, 19)}.${String(pinnedAt.nanos).padStart(9, '0')}Z`;
}

export async function getPinnedMessages(channelId: string, before?: string) {
  const store = usePinStore.getState();
  store.setLoading(channelId, true);
  store.setError(channelId, null);
  try {
    const res = await chatClient.getPinnedMessages({
      channelId,
      before: before ?? '',
      limit: 50,
    });
    if (before) {
      store.appendPinnedMessages(channelId, res.pinnedMessages, res.hasMore);
    } else {
      store.setPinnedMessages(channelId, res.pinnedMessages, res.hasMore);
    }
    return res.pinnedMessages;
  } catch (err) {
    store.setError(channelId, mapChatError(err));
    throw err;
  }
}

// --- Emoji API ---

const emojiInflight = new Map<string, Promise<CustomEmoji[]>>();

export async function listEmojis(serverId: string) {
  const existing = emojiInflight.get(serverId);
  if (existing) return existing;

  const promise = (async () => {
    const sessionUserId = useAuthStore.getState().user?.id;
    const store = useEmojiStore.getState();
    store.setError(null);
    try {
      const res = await chatClient.listEmojis({ serverId });
      // Only write if still in the same session (prevents stale writes after logout)
      if (useAuthStore.getState().user?.id === sessionUserId) {
        store.setEmojis(serverId, res.emojis);
        store.markServerRefreshed(serverId);
      }
      return res.emojis;
    } catch (err) {
      if (useAuthStore.getState().user?.id === sessionUserId) {
        store.setError(mapChatError(err));
      }
      throw err;
    } finally {
      emojiInflight.delete(serverId);
    }
  })();

  emojiInflight.set(serverId, promise);
  return promise;
}

let personalEmojiInflight: Promise<CustomEmoji[]> | null = null;

export async function listUserEmojis() {
  if (personalEmojiInflight) return personalEmojiInflight;

  personalEmojiInflight = (async () => {
    const sessionUserId = useAuthStore.getState().user?.id;
    const store = useEmojiStore.getState();
    store.setError(null);
    try {
      const res = await chatClient.listUserEmojis({});
      if (useAuthStore.getState().user?.id === sessionUserId) {
        store.setPersonalEmojis(res.emojis);
        store.markPersonalRefreshed();
      }
      return res.emojis;
    } catch (err) {
      if (useAuthStore.getState().user?.id === sessionUserId) {
        store.setError(mapChatError(err));
      }
      throw err;
    } finally {
      personalEmojiInflight = null;
    }
  })();

  return personalEmojiInflight;
}

export async function createEmoji(
  name: string,
  attachmentId: string,
  serverId?: string,
) {
  const store = useEmojiStore.getState();
  store.setError(null);
  try {
    const res = await chatClient.createEmoji({
      serverId: serverId ?? '',
      name,
      attachmentId,
    });
    if (res.emoji) {
      store.addEmoji(res.emoji);
    }
    return res.emoji;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function updateEmoji(emojiId: string, name: string) {
  const store = useEmojiStore.getState();
  store.setError(null);
  try {
    const res = await chatClient.updateEmoji({ emojiId, name });
    if (res.emoji) {
      store.updateEmoji(res.emoji);
    }
    return res.emoji;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function deleteEmoji(emojiId: string) {
  try {
    await chatClient.deleteEmoji({ emojiId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Member API ---

export async function updateMember(
  serverId: string,
  userId: string,
  updates: { nickname?: string },
) {
  try {
    await chatClient.updateMember({ serverId, userId, ...updates });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function setMemberRoles(
  serverId: string,
  userId: string,
  roleIds: string[],
) {
  const before =
    useMemberStore
      .getState()
      .byServer[serverId]?.find((m) => m.userId === userId)?.roleIds ?? [];
  let member: Member | undefined;
  try {
    ({ member } = await chatClient.setMemberRoles({
      serverId,
      userId,
      roleIds,
    }));
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
  // The key recipient guard reads roles from the store, so store the new ones
  // now rather than waiting for the gateway's update.
  if (member) useMemberStore.getState().applyMemberBroadcast(member);
  // A role added can grant ViewChannel; whoever makes the change hands the
  // member the keys (docs/ENCRYPTION.md, Key Distribution Model).
  const added = roleIds.filter((id) => !before.includes(id));
  if (added.length > 0 && isSessionReady()) {
    distributeKeysToMember(serverId, userId, added);
  }
}

export async function timeoutMember(
  serverId: string,
  userId: string,
  timedOutUntil: Date,
) {
  try {
    const res = await chatClient.timeoutMember({
      serverId,
      userId,
      timedOutUntil: {
        seconds: BigInt(Math.floor(timedOutUntil.getTime() / 1000)),
        nanos: 0,
      },
    });
    return res.member;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function removeTimeout(serverId: string, userId: string) {
  try {
    const res = await chatClient.removeTimeout({ serverId, userId });
    return res.member;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Channel Member API ---

export async function addChannelMember(channelId: string, userId: string) {
  try {
    await chatClient.addChannelMember({ channelId, userId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function removeChannelMember(channelId: string, userId: string) {
  try {
    await chatClient.removeChannelMember({ channelId, userId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function listChannelMembers(channelId: string) {
  try {
    const res = await chatClient.listChannelMembers({ channelId });
    return res.members;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Sound API ---

export async function listServerSounds(serverId: string) {
  const store = useSoundStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const res = await chatClient.listServerSounds({ serverId });
    store.setServerSounds(serverId, res.sounds);
    return res.sounds;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function listUserSounds() {
  const store = useSoundStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const res = await chatClient.listUserSounds({});
    store.setPersonalSounds(res.sounds);
    return res.sounds;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function createSound(
  name: string,
  attachmentId: string,
  serverId?: string,
  look: { emoji?: string; volume?: number } = {},
) {
  const store = useSoundStore.getState();
  store.setError(null);
  try {
    const res = await chatClient.createSound({
      name,
      attachmentId,
      serverId: serverId ?? '',
      emoji: look.emoji ?? '',
      volume: look.volume,
    });
    if (res.sound) {
      store.addSound(res.sound);
    }
    return res.sound;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

/** Change a sound's name, emoji or volume; fields left out stay as they are. */
export async function updateSound(
  soundId: string,
  changes: { name?: string; emoji?: string; volume?: number },
) {
  const store = useSoundStore.getState();
  store.setError(null);
  try {
    const res = await chatClient.updateSound({ soundId, ...changes });
    if (res.sound) {
      store.updateSound(res.sound);
    }
    return res.sound;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

/** Delete a sound; `serverId` is the server it belongs to, empty for a personal sound. */
export async function deleteSound(soundId: string, serverId?: string) {
  try {
    await chatClient.deleteSound({ soundId });
    useSoundStore.getState().removeSound(soundId, serverId);
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Read State API ---

/** Pass '' as the message to acknowledge everything in the channel so far. */
export async function ackMessage(channelId: string, messageId: string) {
  try {
    await chatClient.ackMessage({ channelId, messageId });
    // Store update handled by gateway readStateUpdate event.
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Reaction API ---

export async function addReaction(
  channelId: string,
  messageId: string,
  emoji: string,
) {
  try {
    await chatClient.addReaction({ channelId, messageId, emoji });
    // Store update handled by gateway reactionAdd event.
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function removeReaction(
  channelId: string,
  messageId: string,
  emoji: string,
) {
  try {
    await chatClient.removeReaction({ channelId, messageId, emoji });
    // Store update handled by gateway reactionRemove event.
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function getReactions(channelId: string, messageIds: string[]) {
  try {
    const res = await chatClient.getReactions({ channelId, messageIds });
    const reactionStore = useReactionStore.getState();
    const groups: Record<string, (typeof res.reactions)[string]['groups']> = {};
    for (const [msgId, list] of Object.entries(res.reactions)) {
      groups[msgId] = list.groups;
    }
    reactionStore.setBulkReactions(groups);
    // Store enriched custom emoji metadata for rendering foreign emojis.
    if (res.customEmojis && Object.keys(res.customEmojis).length > 0) {
      useEmojiStore.getState().setReactionEmojis(res.customEmojis);
    }
    return res.reactions;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Server Creation from Template ---

export async function createServerFromTemplate(params: {
  name: string;
  iconUrl?: string;
  channels: Array<{
    name: string;
    type: ChannelType;
    isDefault: boolean;
    isPrivate: boolean;
    roleNames?: string[];
    groupName?: string;
  }>;
  roles: Array<{
    name: string;
    permissions: bigint;
    color: number;
    isSelfAssignable: boolean;
  }>;
  welcomeMessage?: string;
  rules?: string;
  onboardingEnabled: boolean;
  rulesRequired: boolean;
  everyonePermissions?: bigint;
  channelGroups: Array<{ name: string; allowedRoleNames?: string[] }>;
}) {
  try {
    const res = await chatClient.createServerFromTemplate(params);
    if (!res.server) {
      return {
        server: res.server,
        channels: res.channels,
        roles: res.roles,
        invite: res.invite,
        inviteUrl: undefined,
      };
    }

    useServerStore.getState().addServer(res.server);
    useChannelGroupStore.getState().setGroups(res.server.id, res.channelGroups);
    useChannelStore.getState().setChannels(res.server.id, res.channels);
    useRoleStore.getState().setRoles(res.server.id, res.roles);

    // Provision encryption keys for all template channels (universal E2EE).
    // We must await each provisioning AND know which ones succeeded — a
    // partial bundle that pretends to be whole would leave joiners decrypting
    // some channels and seeing ciphertext gibberish in others.
    const userId = useAuthStore.getState().user?.id;
    const provisionFailed = new Set<string>();
    if (userId) {
      const results = await Promise.allSettled(
        res.channels.map((ch) => provisionKeyForUsers(ch.id, [userId])),
      );
      results.forEach((r, i) => {
        if (r.status === 'rejected') {
          const ch = res.channels[i];
          if (ch) provisionFailed.add(ch.id);
          console.error(
            '[E2EE] Failed to provision key for template channel:',
            r.reason,
          );
        }
      });
    }

    // The server eagerly creates a default invite during template creation,
    // but it can't include an encrypted key bundle (the channel keys didn't
    // exist yet). Build a fresh invite with the bundle, revoke the orphan,
    // and return a ready-to-share URL with the secret in the URL fragment.
    // The raw 32-byte secret is zeroed before returning so it never leaves
    // this function as live key material.
    let invite = res.invite;
    let inviteUrl: string | undefined;
    const publicChannels = res.channels.filter(
      (ch) => !ch.isPrivate && !provisionFailed.has(ch.id),
    );
    const allPublicProvisioned = res.channels
      .filter((ch) => !ch.isPrivate)
      .every((ch) => !provisionFailed.has(ch.id));
    if (publicChannels.length > 0 && allPublicProvisioned && isSessionReady()) {
      const inviteSecret = crypto.getRandomValues(new Uint8Array(32));
      try {
        const { ciphertext, iv } = await createInviteKeyBundle(
          inviteSecret,
          publicChannels.map((ch) => ch.id),
        );
        const e2eeInvite = await createInvite(res.server.id, {
          encryptedChannelKeys: ciphertext,
          channelKeysIv: iv,
        });
        if (e2eeInvite) {
          inviteUrl = `${getAppOrigin()}/invite/${e2eeInvite.code}#${bytesToBase64Url(inviteSecret)}`;
          // Retire the server's no-bundle invite so it doesn't sit in the
          // DB as a parallel join path that bypasses the key bundle.
          if (res.invite) {
            revokeInvite(res.invite.code).catch((err) =>
              console.error(
                '[invite] Failed to revoke server-created initial invite:',
                err,
              ),
            );
          }
          invite = e2eeInvite;
        }
      } catch (err) {
        console.error(
          '[E2EE] Failed to build key bundle invite for new server:',
          err,
        );
      } finally {
        inviteSecret.fill(0);
      }
    }

    // Fall back to the server's plain invite URL when the bundle couldn't
    // be built (no public channels, provisioning failed, or session not
    // ready). The user still gets a working invite — just without offline
    // key distribution.
    if (!inviteUrl && invite) {
      inviteUrl = `${getAppOrigin()}/invite/${invite.code}`;
    }

    return {
      server: res.server,
      channels: res.channels,
      roles: res.roles,
      invite,
      inviteUrl,
    };
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Onboarding API ---

export async function getServer(serverId: string) {
  try {
    const res = await chatClient.getServer({ serverId });
    if (res.server) {
      useServerStore.getState().addServer(res.server);
    }
    return res.server;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function updateServer(
  serverId: string,
  updates: {
    name?: string;
    iconUrl?: string;
    welcomeMessage?: string;
    rules?: string;
    onboardingEnabled?: boolean;
    rulesRequired?: boolean;
    defaultChannelPrivacy?: boolean;
    bannerUrl?: string;
  },
) {
  try {
    const res = await chatClient.updateServer({ serverId, ...updates });
    if (res.server) {
      useServerStore.getState().addServer(res.server);
    }
    return res.server;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function acknowledgeRules(serverId: string) {
  try {
    const res = await chatClient.acknowledgeRules({ serverId });
    // Patch member store so sidebar reactively unblocks
    const userId = useAuthStore.getState().user?.id;
    if (userId && res.acknowledgedAt) {
      const members = useMemberStore.getState().byServer[serverId] ?? [];
      const me = members.find((m) => m.userId === userId);
      if (me) {
        useMemberStore
          .getState()
          .updateMember({ ...me, rulesAcknowledgedAt: res.acknowledgedAt });
      }
    }
    return res.acknowledgedAt;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function completeOnboarding(
  serverId: string,
  channelIds: string[],
  roleIds: string[],
) {
  try {
    const res = await chatClient.completeOnboarding({
      serverId,
      channelIds,
      roleIds,
    });
    // Patch member store so sidebar reactively shows channels
    const userId = useAuthStore.getState().user?.id;
    if (userId && res.completedAt) {
      const members = useMemberStore.getState().byServer[serverId] ?? [];
      const me = members.find((m) => m.userId === userId);
      if (me) {
        useMemberStore
          .getState()
          .updateMember({ ...me, onboardingCompletedAt: res.completedAt });
      }
    }
    return {
      completedAt: res.completedAt,
      skippedChannelIds: res.skippedChannelIds,
      skippedRoleIds: res.skippedRoleIds,
    };
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- DM API ---

export async function createOrGetDMChannel(recipientId: string) {
  const store = useDMStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const res = await chatClient.createOrGetDMChannel({ recipientId });
    if (res.dmChannel) {
      store.addOrUpdateDMChannel(res.dmChannel);
      cacheDMParticipants([res.dmChannel]);
      // Provision encryption key for newly created DMs
      if (res.created && res.dmChannel.channel) {
        const userId = useAuthStore.getState().user?.id;
        if (userId) {
          const members =
            userId === recipientId
              ? [userId] // self-DM: single member
              : [userId, recipientId];
          try {
            await provisionKeyForUsers(res.dmChannel.channel.id, members);
          } catch (err) {
            console.error('[E2EE] Failed to provision key for new DM:', err);
          }
        }
      }
    }
    store.setLoading(false);
    return res;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function createGroupDMChannel(
  participantIds: string[],
  name?: string,
) {
  const store = useDMStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const res = await chatClient.createGroupDMChannel({
      participantIds,
      name,
    });
    if (res.dmChannel) {
      store.addOrUpdateDMChannel(res.dmChannel);
      cacheDMParticipants([res.dmChannel]);
      // Provision encryption key for newly created group DMs
      if (res.created && res.dmChannel.channel) {
        const userId = useAuthStore.getState().user?.id;
        if (userId) {
          try {
            await provisionKeyForUsers(res.dmChannel.channel.id, [
              userId,
              ...participantIds,
            ]);
          } catch (err) {
            console.error(
              '[E2EE] Failed to provision key for new group DM:',
              err,
            );
          }
        }
      }
    }
    store.setLoading(false);
    return res;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

/** Cache DM participants (identity only) so names and avatars resolve. */
function cacheDMParticipants(dmChannels: DMChannel[]) {
  useUsersStore
    .getState()
    .mergeIdentities(dmChannels.flatMap((dm) => dm.participants));
}

export async function listDMChannels() {
  const store = useDMStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const res = await chatClient.listDMChannels({});
    store.setDMChannels(res.dmChannels);
    cacheDMParticipants(res.dmChannels);
    return res.dmChannels;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

// --- Message Request API ---

export async function listMessageRequests() {
  const store = useDMStore.getState();
  try {
    const res = await chatClient.listMessageRequests({});
    store.setMessageRequests(res.dmChannels);
    cacheDMParticipants(res.dmChannels);
    return res.dmChannels;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function acceptMessageRequest(channelId: string) {
  const store = useDMStore.getState();
  try {
    const res = await chatClient.acceptMessageRequest({ channelId });
    if (res.dmChannel) {
      store.removeMessageRequest(channelId);
      store.addOrUpdateDMChannel(res.dmChannel);
      cacheDMParticipants([res.dmChannel]);
    }
    return res;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function declineMessageRequest(channelId: string) {
  const store = useDMStore.getState();
  try {
    await chatClient.declineMessageRequest({ channelId });
    store.removeMessageRequest(channelId);
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function reverseDecline(channelId: string) {
  const store = useDMStore.getState();
  try {
    const res = await chatClient.reverseDecline({ channelId });
    if (res.dmChannel) {
      store.addOrUpdateDMChannel(res.dmChannel);
      cacheDMParticipants([res.dmChannel]);
    }
    return res;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

// --- Block API ---

export async function blockUser(userId: string) {
  try {
    await chatClient.blockUser({ userId });
    useBlockStore.getState().removeBlockedUser(userId);
    // A block hides their profile: drop the full copy held.
    useUsersStore.getState().markProfileStale(userId);
    // Re-fetch to get the full User object in the store
    listBlocks().catch(() => {});
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function unblockUser(userId: string) {
  try {
    await chatClient.unblockUser({ userId });
    useBlockStore.getState().removeBlockedUser(userId);
    // Their profile may be visible again: drop the limited copy held.
    useUsersStore.getState().markProfileStale(userId);
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function listBlocks() {
  const store = useBlockStore.getState();
  try {
    const res = await chatClient.listBlocks({});
    store.setBlockedUsers(res.blockedUsers);
    return res.blockedUsers;
  } catch (err) {
    throw new Error(mapChatError(err));
  }
}

// --- Report API ---

export type ReportCategoryKey =
  | 'spam'
  | 'harassment'
  | 'hate'
  | 'sexual'
  | 'violence'
  | 'self_harm'
  | 'illegal'
  | 'other';

export const reportCategoryEnum: Record<ReportCategoryKey, ReportCategory> = {
  spam: ReportCategory.SPAM,
  harassment: ReportCategory.HARASSMENT,
  hate: ReportCategory.HATE,
  sexual: ReportCategory.SEXUAL,
  violence: ReportCategory.VIOLENCE,
  self_harm: ReportCategory.SELF_HARM,
  illegal: ReportCategory.ILLEGAL,
  other: ReportCategory.OTHER,
};

function mapReportError(err: unknown): string {
  if (err instanceof ConnectError) {
    if (err.code === Code.AlreadyExists) {
      return "You've already reported this — we're reviewing it.";
    }
    if (err.code === Code.ResourceExhausted) {
      return "You've sent too many reports recently. Please try again later.";
    }
    if (err.code === Code.InvalidArgument) {
      return err.message || 'Please pick a category before submitting.';
    }
  }
  return mapChatError(err);
}

export async function reportMessage(args: {
  messageId: string;
  category: ReportCategoryKey;
  reason?: string;
}): Promise<Report> {
  try {
    const res = await chatClient.reportMessage({
      messageId: args.messageId,
      category: reportCategoryEnum[args.category],
      reason: args.reason ?? '',
    });
    if (!res.report) {
      throw new Error('Server did not return a report');
    }
    return res.report;
  } catch (err) {
    throw new Error(mapReportError(err), { cause: err });
  }
}

export async function reportUser(args: {
  userId: string;
  serverId?: string;
  category: ReportCategoryKey;
  reason?: string;
  idempotencyKey?: string;
}): Promise<Report> {
  try {
    const res = await chatClient.reportUser({
      userId: args.userId,
      serverId: args.serverId ?? '',
      category: reportCategoryEnum[args.category],
      reason: args.reason ?? '',
      idempotencyKey: args.idempotencyKey ?? '',
    });
    if (!res.report) {
      throw new Error('Server did not return a report');
    }
    return res.report;
  } catch (err) {
    throw new Error(mapReportError(err), { cause: err });
  }
}

export async function listReports(args: {
  serverId?: string;
  status?: ReportStatus;
  cursor?: string;
  limit?: number;
}): Promise<{ reports: Report[]; nextCursor: string }> {
  try {
    const res = await chatClient.listReports({
      serverId: args.serverId ?? '',
      status: args.status ?? ReportStatus.UNSPECIFIED,
      cursor: args.cursor ?? '',
      limit: args.limit ?? 50,
    });
    return { reports: res.reports, nextCursor: res.nextCursor };
  } catch (err) {
    throw new Error(mapReportError(err), { cause: err });
  }
}

export async function resolveReport(args: {
  reportId: string;
  action: ResolveAction;
  note?: string;
}): Promise<Report> {
  try {
    const res = await chatClient.resolveReport({
      reportId: args.reportId,
      action: args.action,
      note: args.note ?? '',
    });
    if (!res.report) {
      throw new Error('Server did not return a report');
    }
    return res.report;
  } catch (err) {
    throw new Error(mapReportError(err), { cause: err });
  }
}

// --- Friend API ---

type FriendRequestParams =
  { userId: string; username?: never } | { username: string; userId?: never };

export async function sendFriendRequest(params: FriendRequestParams) {
  try {
    const res = await chatClient.sendFriendRequest(params);
    return { autoAccepted: res.autoAccepted };
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function acceptFriendRequest(userId: string) {
  try {
    await chatClient.acceptFriendRequest({ userId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function declineFriendRequest(userId: string) {
  try {
    await chatClient.declineFriendRequest({ userId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function cancelFriendRequest(userId: string) {
  try {
    await chatClient.cancelFriendRequest({ userId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function removeFriend(userId: string) {
  try {
    await chatClient.removeFriend({ userId });
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function listFriends(opts?: { maxAgeMs?: number }) {
  return cachedFetch(CACHE_KEY.friends, fetchFriends, {
    maxAgeMs: opts?.maxAgeMs,
  });
}

async function fetchFriends() {
  const store = useFriendStore.getState();
  try {
    const res = await chatClient.listFriends({});
    store.setFriends(res.friends);
    return res.friends;
  } catch (err) {
    throw new Error(mapChatError(err));
  }
}

/** Read friends and friend requests again, after acting on one. */
export async function refreshFriends(): Promise<void> {
  await Promise.all([listFriends(), listFriendRequests()]);
}

export async function listFriendRequests(opts?: { maxAgeMs?: number }) {
  return cachedFetch(CACHE_KEY.friendRequests, fetchFriendRequests, {
    maxAgeMs: opts?.maxAgeMs,
  });
}

async function fetchFriendRequests() {
  const store = useFriendStore.getState();
  try {
    const res = await chatClient.listFriendRequests({});
    store.setIncomingRequests(res.incoming);
    store.setOutgoingRequests(res.outgoing);
    return { incoming: res.incoming, outgoing: res.outgoing };
  } catch (err) {
    throw new Error(mapChatError(err));
  }
}

// --- Channel Group API ---

export async function listChannelGroups(serverId: string) {
  const store = useChannelGroupStore.getState();
  store.setLoading(true);
  store.setError(null);
  try {
    const res = await chatClient.listChannelGroups({ serverId });
    store.setGroups(serverId, res.channelGroups);
    return res.channelGroups;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function createChannelGroup(serverId: string, name: string) {
  const store = useChannelGroupStore.getState();
  store.setError(null);
  try {
    const res = await chatClient.createChannelGroup({ serverId, name });
    if (res.channelGroup) {
      store.addGroup(res.channelGroup);
    }
    return res.channelGroup;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function updateChannelGroup(
  channelGroupId: string,
  updates: { name?: string; position?: number },
) {
  const store = useChannelGroupStore.getState();
  store.setError(null);
  try {
    const res = await chatClient.updateChannelGroup({
      channelGroupId,
      ...updates,
    });
    if (res.channelGroup) {
      store.updateGroup(res.channelGroup);
    }
    return res.channelGroup;
  } catch (err) {
    store.setError(mapChatError(err));
    throw err;
  }
}

export async function deleteChannelGroup(channelGroupId: string) {
  try {
    await chatClient.deleteChannelGroup({ channelGroupId });
    // Store update handled by gateway channelGroupDelete event to avoid double-remove race.
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- Permission Override API ---
// No client-side store yet. Overrides are fetched on-demand for settings UI.
// Real-time updates will be added when the channel/group settings pane is built.

export async function setPermissionOverride(
  targetId: string,
  roleId: string,
  allow: bigint,
  deny: bigint,
  userId?: string,
) {
  try {
    const res = await chatClient.setPermissionOverride({
      targetId,
      roleId,
      allow,
      deny,
      userId: userId ?? '',
    });

    // If ViewChannel was allowed (not denied), distribute keys for affected channel(s).
    if ((allow & Permissions.VIEW_CHANNEL) !== 0n && isSessionReady()) {
      distributeKeysForOverrideTarget(targetId);
    }

    return res.permissionOverride;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function deletePermissionOverride(
  targetId: string,
  roleId: string,
  userId?: string,
) {
  try {
    await chatClient.deletePermissionOverride({
      targetId,
      roleId,
      userId: userId ?? '',
    });

    // Removing a deny override may grant ViewChannel — distribute keys.
    if (isSessionReady()) {
      distributeKeysForOverrideTarget(targetId);
    }
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function listPermissionOverrides(targetId: string) {
  try {
    const res = await chatClient.listPermissionOverrides({ targetId });
    return res.permissionOverrides;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

export async function getEffectivePermissions(
  serverId: string,
  channelId?: string,
  userId?: string,
  opts?: { maxAgeMs?: number },
) {
  return cachedFetch(
    `${CACHE_KEY.permissions}${serverId}:${channelId ?? ''}:${userId ?? ''}`,
    () => fetchEffectivePermissions(serverId, channelId, userId),
    { maxAgeMs: opts?.maxAgeMs },
  );
}

async function fetchEffectivePermissions(
  serverId: string,
  channelId?: string,
  userId?: string,
) {
  try {
    const res = await chatClient.getEffectivePermissions({
      serverId,
      channelId: channelId ?? '',
      userId: userId ?? '',
    });
    return res.permissions;
  } catch (err) {
    throw new Error(mapChatError(err), { cause: err });
  }
}

// --- E2EE key distribution helpers ---

/**
 * Before this client wraps a private channel's key for anyone, check them
 * against what it knows: channel members (asked of the chat service, not
 * the key service that listed them), the owner, and administrators. Other
 * channels, and channels this client hasn't loaded, rely on the server.
 */
setKeyRecipientGuard(async (channelId) => {
  const { channelToServer, byServer } = useChannelStore.getState();
  const serverId = channelToServer[channelId];
  if (!serverId) return null;
  const channel = byServer[serverId]?.find((c) => c.id === channelId);
  if (!channel?.isPrivate) return null;

  let memberIds = new Set<string>();
  try {
    const res = await chatClient.listChannelMembers({ channelId });
    memberIds = new Set(res.members.map((m) => m.userId));
  } catch (err) {
    // Can't tell who the members are (rate limited, offline): fail safe,
    // letting only the owner and administrators through. Members missed
    // here get the key on their next key request.
    console.warn(`[E2EE] listChannelMembers failed for ${channelId}:`, err);
  }
  const roles = useRoleStore.getState().byServer[serverId] ?? [];
  const members = useMemberStore.getState().byServer[serverId] ?? [];
  const access = {
    memberIds,
    ownerId: useServerStore.getState().servers[serverId]?.ownerId,
    everyonePermissions:
      roles.find((r) => r.id === serverId)?.permissions ?? 0n,
    rolePermissions: new Map(roles.map((r) => [r.id, r.permissions])),
    memberRoles: new Map(members.map((m) => [m.userId, m.roleIds])),
  };
  return (userId) => mayHoldPrivateChannelKey(userId, access);
});

/**
 * Distribute cached channel keys to all members for every encrypted channel
 * in a server. Called after a role update grants ViewChannel to new users.
 * Runs in the background — errors are logged but not thrown.
 */
function distributeKeysForServer(serverId: string): void {
  const channels = useChannelStore.getState().byServer[serverId] ?? [];
  const channelIds = channels
    .filter((ch) => hasChannelKey(ch.id))
    .map((ch) => ch.id);
  if (channelIds.length === 0) return;
  redistributeChannelKeys(channelIds).catch((err: unknown) =>
    console.error('[E2EE] distributeKeysForServer failed:', err),
  );
}

/**
 * Wrap this server's cached channel keys for one member, for each channel the
 * server says they can now view. Called after roles are added to them.
 * Asking about another member needs ManageRoles, which the caller has just
 * used. Runs in the background; errors are logged, not thrown.
 *
 * ViewChannel ignores private channel membership, so private channels are
 * skipped unless an added role grants Administrator: that is the only way a
 * role opens a private channel (mayHoldPrivateChannelKey). Anyone else would
 * be refused by the recipient guard and the server alike.
 */
function distributeKeysToMember(
  serverId: string,
  userId: string,
  addedRoleIds: string[],
): void {
  const grantsAdmin = (useRoleStore.getState().byServer[serverId] ?? []).some(
    (r) =>
      addedRoleIds.includes(r.id) &&
      (r.permissions & Permissions.ADMINISTRATOR) !== 0n,
  );
  const channelIds = (useChannelStore.getState().byServer[serverId] ?? [])
    .filter((ch) => hasChannelKey(ch.id) && (grantsAdmin || !ch.isPrivate))
    .map((ch) => ch.id);
  if (channelIds.length === 0) return;
  (async () => {
    const pk = (await getPublicKeys([userId]))[userId];
    if (!pk) return;
    let busy = false;
    for (const channelId of channelIds) {
      // Still busy after its retries: the rest would wait as long, so leave
      // them to the next reconnect.
      if (busy) break;
      try {
        const res = await chatClient.getEffectivePermissions({
          serverId,
          channelId,
          userId,
        });
        if (!hasPermission(res.permissions, Permissions.VIEW_CHANNEL)) continue;
        await distributeKeyToMember(channelId, userId, pk).catch((err) => {
          busy = isBusy(err);
          throw err;
        });
      } catch (err) {
        console.error(
          `[E2EE] distributeKeysToMember failed for ${channelId}:`,
          err,
        );
      }
    }
  })().catch((err: unknown) =>
    console.error('[E2EE] distributeKeysToMember failed:', err),
  );
}

/**
 * Distribute cached channel keys for channels affected by a permission
 * override change. The targetId may be a channel or a channel group.
 * Runs in the background — errors are logged but not thrown.
 */
function distributeKeysForOverrideTarget(targetId: string): void {
  // Check if targetId is a channel directly (look it up in channelToServer map).
  const channelToServer = useChannelStore.getState().channelToServer;
  if (channelToServer[targetId]) {
    if (!hasChannelKey(targetId)) return;
    redistributeChannelKeys([targetId]).catch((err: unknown) =>
      console.error('[E2EE] distributeKeysForOverrideTarget failed:', err),
    );
    return;
  }

  // Otherwise, targetId may be a channel group — find all channels in it.
  const allServers = useChannelStore.getState().byServer;
  const channelIds: string[] = [];
  for (const channels of Object.values(allServers)) {
    for (const ch of channels) {
      if (ch.channelGroupId === targetId && hasChannelKey(ch.id)) {
        channelIds.push(ch.id);
      }
    }
  }
  if (channelIds.length === 0) return;
  redistributeChannelKeys(channelIds).catch((err: unknown) =>
    console.error('[E2EE] distributeKeysForOverrideTarget failed:', err),
  );
}

// --- System Message Config ---

export async function getSystemMessageConfig(serverId: string) {
  const resp = await chatClient.getSystemMessageConfig({ serverId });
  return resp.config;
}

export async function updateSystemMessageConfig(
  serverId: string,
  config: {
    welcomeChannelId?: string;
    modLogChannelId?: string;
    joinEnabled?: boolean;
    joinTemplate?: string;
    leaveEnabled?: boolean;
    leaveTemplate?: string;
    kickEnabled?: boolean;
    kickTemplate?: string;
    banEnabled?: boolean;
    banTemplate?: string;
    timeoutEnabled?: boolean;
    timeoutTemplate?: string;
  },
) {
  const resp = await chatClient.updateSystemMessageConfig({
    serverId,
    ...config,
  });
  return resp.config;
}

export async function syncChannelPermissions(channelId: string) {
  const channelStore = useChannelStore.getState();
  channelStore.setError(null);
  try {
    const res = await chatClient.syncChannelPermissions({ channelId });
    if (res.channel) {
      channelStore.updateChannel(res.channel);
    }
    // Clear all overrides for this channel since they are now inherited from the category
    usePermissionOverrideStore.getState().setOverrides(channelId, []);
    return res.channel;
  } catch (err) {
    channelStore.setError(mapChatError(err));
    throw err;
  }
}

// --- Webhooks ---

export async function createWebhook(
  channelId: string,
  name: string,
  avatarUrl?: string,
  source?: 'generic' | 'github',
) {
  const res = await chatClient.createWebhook({
    channelId,
    name,
    avatarUrl,
    source,
  });
  return {
    // biome-ignore lint/style/noNonNullAssertion: protobuf response always includes webhook on success
    webhook: res.webhook!,
    token: res.token,
    url: res.url,
  };
}

export async function getWebhook(webhookId: string) {
  const res = await chatClient.getWebhook({ webhookId });
  // biome-ignore lint/style/noNonNullAssertion: protobuf response always includes webhook on success
  return res.webhook!;
}

export async function updateWebhook(
  webhookId: string,
  name?: string,
  avatarUrl?: string,
) {
  const res = await chatClient.updateWebhook({ webhookId, name, avatarUrl });
  // biome-ignore lint/style/noNonNullAssertion: protobuf response always includes webhook on success
  return res.webhook!;
}

export async function deleteWebhook(webhookId: string) {
  await chatClient.deleteWebhook({ webhookId });
}

export async function listChannelWebhooks(channelId: string) {
  const res = await chatClient.listChannelWebhooks({ channelId });
  return res.webhooks;
}

export async function listServerWebhooks(serverId: string) {
  const res = await chatClient.listServerWebhooks({ serverId });
  return res.webhooks;
}

export async function regenerateWebhookToken(webhookId: string) {
  const res = await chatClient.regenerateWebhookToken({ webhookId });
  return { token: res.token, url: res.url };
}

/** Lets GitHub messages carry issue, PR, comment, review and release body excerpts. */
export async function setWebhookIncludeExcerpts(
  webhookId: string,
  includeExcerpts: boolean,
) {
  const res = await chatClient.updateWebhook({ webhookId, includeExcerpts });
  // biome-ignore lint/style/noNonNullAssertion: protobuf response always includes webhook on success
  return res.webhook!;
}

/** Replaces the GitHub signing secret; the new one is returned once. */
export async function regenerateWebhookSecret(webhookId: string) {
  const res = await chatClient.regenerateWebhookSecret({ webhookId });
  return res.secret;
}

export async function removeWebhookSecret(webhookId: string) {
  await chatClient.removeWebhookSecret({ webhookId });
}

export async function listWebhookDeliveries(webhookId: string, limit?: number) {
  const res = await chatClient.listWebhookDeliveries({
    webhookId,
    limit: limit ?? 25,
  });
  return res.deliveries;
}

/** Posts a test message as the webhook, logged as a test delivery. */
export async function sendTestWebhookMessage(webhookId: string) {
  const res = await chatClient.sendTestWebhookMessage({ webhookId });
  // biome-ignore lint/style/noNonNullAssertion: protobuf response always includes the delivery on success
  return res.delivery!;
}
