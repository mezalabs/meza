import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  EventSchema,
  FriendRequestEntrySchema,
  TypingEventSchema,
} from '@meza/gen/meza/v1/chat_pb.ts';
import {
  GatewayEnvelopeSchema,
  GatewayOpCode,
} from '@meza/gen/meza/v1/gateway_pb.ts';
import type { Message } from '@meza/gen/meza/v1/models_pb.ts';
import { PresenceStatus } from '@meza/gen/meza/v1/presence_pb.ts';
import { refreshOwnProfile } from '../api/auth.ts';
import {
  listChannels as fetchChannels,
  listDMChannels as fetchDMChannels,
  listEmojis,
  listUserEmojis,
} from '../api/chat.ts';
import { confirmSessionEnded } from '../api/client.ts';
import { getPublicKeys } from '../api/keys.ts';
import { onGatewayReady } from '../api/message-freshness.ts';
import { notifyPrefFromProto } from '../api/notification.ts';
import {
  clearStatusOverride,
  getMyPresence,
  updatePresence,
} from '../api/presence.ts';
import { handleSpaceUpdate, refreshOpenSpaces } from '../api/spaces.ts';
import {
  distributeKeyToMember,
  fetchAndCacheChannelKeys,
  forgetChannelKeys,
  forgetKeyRecipient,
  getCachedChannelIds,
  hasChannelKey,
  isBusy,
  prefetchChannelKeys,
  redistributeChannelKeys,
} from '../crypto/channel-keys.ts';
import { decryptAndUpdateMessage } from '../crypto/decrypt-store.ts';
import { cachePublicKey, clearVerification } from '../crypto/key-monitor.ts';
import { isSessionReady, onSessionReady } from '../crypto/session.ts';
import {
  CACHE_KEY,
  clearCachedFetches,
  invalidateCached,
} from '../lib/cached-fetch.ts';
import { maybeShowDesktopNotification } from '../notify/desktop-notifier.ts';
import {
  channelPlace,
  decideForMessage,
  loadNotificationPreferences,
} from '../notify/prefs.ts';
import { messageSound, type SoundType } from '../sound/catalog.ts';
import { playSound } from '../sound/playSound.ts';
import { soundManager } from '../sound/SoundManager.ts';
import {
  assertAttached,
  boundOwner,
  currentAuth,
  useAuthStore,
} from '../store/auth.ts';
import { useBlockStore } from '../store/blocks.ts';
import { useChannelGroupStore } from '../store/channel-groups.ts';
import { useChannelStore } from '../store/channels.ts';
import { useDMStore } from '../store/dms.ts';
import { useEmojiStore } from '../store/emojis.ts';
import { forgetServer } from '../store/forget-server.ts';
import { useFriendStore } from '../store/friends.ts';
import { useGatewayStore } from '../store/gateway.ts';
import { useMemberStore } from '../store/members.ts';
import { useMessageStore } from '../store/messages.ts';
import { useNotificationPrefsStore } from '../store/notificationPrefs.ts';
import { usePermissionOverrideStore } from '../store/permission-overrides.ts';
import { usePinStore } from '../store/pins.ts';
import { usePresenceStore } from '../store/presence.ts';
import { useReactionStore } from '../store/reactions.ts';
import { useReadStateStore } from '../store/read-state.ts';
import { useRoleStore } from '../store/roles.ts';
import { useServerStore } from '../store/servers.ts';
import { useSoundStore } from '../store/sounds.ts';
import { useSpaceStore } from '../store/spaces.ts';
import { useTypingStore } from '../store/typing.ts';
import { useUsersStore } from '../store/users.ts';
import { useVoiceStore } from '../store/voice.ts';
import { getBaseUrl } from '../utils/platform.ts';
import { retryWithBackoff } from '../utils/retry.ts';

/**
 * Validate the shape of the READY payload to prevent corrupted state.
 * Returns true if the payload has the expected structure.
 */
function validateReadyPayload(data: unknown): data is {
  user_id?: string;
  channel_ids?: string[];
  read_states?: Array<{
    channel_id: string;
    last_read_message_id: string;
    unread_count: number;
    /** Missing when the server doesn't know, or is older. */
    mention_count?: number;
  }>;
  member_roles?: Record<string, string[]> | null;
  /** { [serverId]: { [categoryId or '']: channelId[] } }; not from older servers. */
  server_channels?: Record<string, Record<string, string[]>> | null;
} {
  if (data === null || typeof data !== 'object') return false;
  const obj = data as Record<string, unknown>;

  // user_id must be a string if present
  if ('user_id' in obj && typeof obj.user_id !== 'string') return false;

  // channel_ids must be an array of strings if present (Go encodes nil slices as null)
  if ('channel_ids' in obj && obj.channel_ids !== null) {
    if (!Array.isArray(obj.channel_ids)) return false;
    if (!obj.channel_ids.every((id: unknown) => typeof id === 'string'))
      return false;
  }

  // read_states must be an array of { channel_id, last_read_message_id,
  // unread_count, mention_count? }
  if ('read_states' in obj && obj.read_states !== null) {
    if (!Array.isArray(obj.read_states)) return false;
    for (const rs of obj.read_states) {
      if (rs === null || typeof rs !== 'object') return false;
      if (typeof rs.channel_id !== 'string') return false;
      if (typeof rs.last_read_message_id !== 'string') return false;
      if (typeof rs.unread_count !== 'number') return false;
      if (
        rs.mention_count !== undefined &&
        typeof rs.mention_count !== 'number'
      )
        return false;
    }
  }

  // member_roles: { [serverId]: roleId[] } if present (null when empty)
  if ('member_roles' in obj && obj.member_roles !== null) {
    const mr = obj.member_roles;
    if (typeof mr !== 'object' || Array.isArray(mr)) return false;
    for (const ids of Object.values(mr as Record<string, unknown>)) {
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string'))
        return false;
    }
  }

  if ('server_channels' in obj && obj.server_channels !== null) {
    const isRecord = (v: unknown): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v);
    const sc = obj.server_channels;
    if (!isRecord(sc)) return false;
    for (const categories of Object.values(sc)) {
      if (!isRecord(categories)) return false;
      for (const ids of Object.values(categories)) {
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string'))
          return false;
      }
    }
  }

  return true;
}

let ws: WebSocket | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;
let reconnectAttempts = 0;
let generation = 0;
// Retry the login that owned the socket, never whichever login is current
// when a timer, connectivity event, or delayed open eventually runs.
let socketOwner: string | null = null;
let identified = false;

function attached(owner: string) {
  const auth = useAuthStore.getState();
  return auth.owner === owner && auth.isAuthenticated && !!auth.accessToken;
}
let lastHeartbeatAck = 0;
let hasConnectedBefore = false;
let lastRedistributeTime = 0;
const REDISTRIBUTE_COOLDOWN_MS = 5_000; // debounce flapping connections; UPSERT makes dupes safe
let lastReconnectRefetch = 0;
// Coalesce the reconnect-driven refetch. A flaky network can connect → READY →
// drop repeatedly, and READY resets the backoff to 1s, so without this the full
// refetch fan-out (ChannelView messages + every Sidebar list) would re-fire about
// once a second. Reset only on a full teardown (logout), never on a preserve-
// reconnect pause, since connect()'s own teardown preserves — resetting there
// would defeat the cooldown for the flap case it exists to throttle.
const RECONNECT_REFETCH_COOLDOWN_MS = 3_000;
let isOnline =
  typeof navigator !== 'undefined' ? (navigator.onLine ?? true) : true;

/** Deduplicate concurrent channel-key retry promises per channel. */
const keyRetryInFlight = new Map<string, Promise<boolean>>();

// --- Signing public key cache for message signature verification ---
const SIGNING_KEY_TTL_MS = 15 * 60 * 1000; // 15 minutes
const signingKeyCache = new Map<
  string,
  { key: Uint8Array; fetchedAt: number }
>();

// Guard: channel IDs for which a fetchDMChannels call is already in flight,
// preventing duplicate API calls when multiple messages arrive in quick
// succession for a brand-new DM channel.
const pendingDMFetchChannels = new Set<string>();

// --- Notification sound infrastructure ---
let reconnectGraceUntil = 0;
let overrideExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let isPrimaryTab = true;

// Multi-tab coordination: only the most recently focused tab plays sounds.
const soundChannel =
  typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel('meza-notification-sounds')
    : null;

if (soundChannel) {
  soundChannel.onmessage = (event) => {
    if (event.data?.type === 'TAB_ACTIVE') isPrimaryTab = false;
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => {
    isPrimaryTab = true;
    soundChannel?.postMessage({ type: 'TAB_ACTIVE' });
  });
}

function isDMChannel(channelId: string): boolean {
  const { dmChannels } = useDMStore.getState();
  return dmChannels.some((dm) => dm.channel?.id === channelId);
}

function maybePlaySound(type: SoundType, authorId?: string): void {
  if (!isPrimaryTab) return;
  if (Date.now() < reconnectGraceUntil) return;

  // DND check
  const { myStatus } = usePresenceStore.getState();
  if (myStatus === PresenceStatus.DND) return;

  // Blocked user check
  if (authorId && useBlockStore.getState().isBlocked(authorId)) return;

  playSound(type);
}

async function getOrFetchPublicKey(userId: string): Promise<Uint8Array | null> {
  const cached = signingKeyCache.get(userId);
  if (cached && Date.now() - cached.fetchedAt < SIGNING_KEY_TTL_MS) {
    return cached.key;
  }
  try {
    const owner = boundOwner();
    const keys = await getPublicKeys([userId]);
    assertAttached(owner);
    const pk = keys[userId];
    if (pk) {
      signingKeyCache.set(userId, { key: pk, fetchedAt: Date.now() });

      // Key change detection: compare against persistent cache
      const result = await cachePublicKey(userId, pk, owner);
      if (result === 'changed') {
        console.warn(`[E2EE] identity key changed for user ${userId}`);
        await clearVerification(userId, owner);
      }

      return pk;
    }
  } catch (err) {
    console.warn(`[E2EE] failed to fetch public key for ${userId}:`, err);
  }
  return null;
}

/**
 * Fetch a user's public key with retry+backoff. Useful when a new user
 * hasn't registered their key yet — they may still be bootstrapping.
 */
async function fetchPublicKeyWithRetry(
  userId: string,
  gen: number,
): Promise<Uint8Array | null> {
  try {
    return await retryWithBackoff(
      async () => {
        const pk = await getOrFetchPublicKey(userId);
        if (!pk) throw new Error('public key not available');
        return pk;
      },
      {
        maxAttempts: 3,
        initialDelayMs: 2_000,
        maxDelayMs: 10_000,
        signal: {
          get cancelled() {
            return gen !== generation;
          },
        },
        onRetry: (attempt, delayMs) => {
          console.warn(
            `[E2EE] retrying public key fetch for ${userId} (attempt ${attempt}, delay ${delayMs}ms)`,
          );
        },
      },
    );
  } catch {
    return null;
  }
}

/**
 * Ensure the channel key is available, retrying with backoff if needed.
 * Deduplicates concurrent requests for the same channel so that a burst
 * of messages (e.g. 50 arriving on reconnect) shares a single retry.
 */
async function ensureChannelKey(
  channelId: string,
  gen: number,
): Promise<boolean> {
  if (hasChannelKey(channelId)) return true;

  const existing = keyRetryInFlight.get(channelId);
  if (existing) return existing;

  const promise = (async () => {
    try {
      await retryWithBackoff(
        async () => {
          await fetchAndCacheChannelKeys(channelId);
          if (!hasChannelKey(channelId))
            throw new Error('key not yet available');
        },
        {
          maxAttempts: 3,
          initialDelayMs: 1_000,
          maxDelayMs: 5_000,
          signal: {
            get cancelled() {
              return gen !== generation;
            },
          },
          onRetry: (attempt, delayMs) => {
            console.warn(
              `[E2EE] retrying channel key fetch for ${channelId} (attempt ${attempt}, delay ${delayMs}ms)`,
            );
          },
        },
      );
      return hasChannelKey(channelId);
    } catch {
      return false;
    } finally {
      keyRetryInFlight.delete(channelId);
    }
  })();

  keyRetryInFlight.set(channelId, promise);
  return promise;
}

/**
 * Attempt to decrypt an encrypted message and update the store in place.
 * Fire-and-forget — failures are logged and the message stays encrypted.
 * Retries key-fetch with backoff if the channel key is not yet available.
 *
 * Note: ChannelView may also decrypt the same messages via its fetch-time
 * handler or its `keysAvailable` effect. Idempotency is handled by the
 * shared {@link decryptAndUpdateMessage} function (keyVersion > 0 guard),
 * so concurrent calls from both paths are safe.
 */
function decryptInBackground(
  channelId: string,
  msg: Pick<
    Message,
    'id' | 'authorId' | 'keyVersion' | 'encryptedContent' | 'attachments'
  >,
  gen: number,
): void {
  (async () => {
    // Bail if the gateway has reconnected since this was queued
    if (gen !== generation) return;

    if (!(await ensureChannelKey(channelId, gen))) return;
    if (gen !== generation) return;

    try {
      const pubKey = await getOrFetchPublicKey(msg.authorId);
      if (!pubKey || gen !== generation) return;
      await decryptAndUpdateMessage(channelId, msg, pubKey);
    } catch (err) {
      console.error(
        `[E2EE] gateway decrypt failed for msg ${msg.id} in ${channelId}:`,
        err,
      );
    }
  })();
}

/**
 * Schedule a timer to auto-clear the local override when it expires.
 * Called after getMyPresence() restores override state from the server.
 */
function scheduleOverrideExpiry() {
  if (overrideExpiryTimer) {
    clearTimeout(overrideExpiryTimer);
    overrideExpiryTimer = null;
  }
  const override = usePresenceStore.getState().myOverride;
  if (!override || override.expiresAt === 0) return;

  const remaining = override.expiresAt * 1000 - Date.now();
  if (remaining <= 0) {
    // Already expired — clear immediately
    clearStatusOverride().catch(() => {});
    return;
  }
  overrideExpiryTimer = setTimeout(() => {
    overrideExpiryTimer = null;
    clearStatusOverride().catch(() => {});
  }, remaining);
}

function sendEnvelope(
  op: GatewayOpCode,
  payload: Uint8Array = new Uint8Array(),
) {
  if (!identified || !ws || ws.readyState !== WebSocket.OPEN) return;
  const env = create(GatewayEnvelopeSchema, { op, payload, sequence: 0n });
  ws.send(toBinary(GatewayEnvelopeSchema, env));
}

/** Why the server closed the socket of a revoked device (server gateway.go). */
const SESSION_ENDED = 'session ended';

export async function connect({ owner }: { owner: string }) {
  if (!attached(owner)) return;
  // Tear down any prior socket but preserve reconnect state: a connect() that
  // follows an earlier successful session (network blip, app resume) is a
  // reconnect, so the next READY should bump reconnectCount and refetch. Only
  // an explicit external disconnect (logout) resets that flag.
  disconnect({ preserveReconnect: true });
  const gen = generation;
  socketOwner = owner;

  const gw = useGatewayStore.getState();
  gw.setStatus('connecting');
  gw.setLastError(null);

  try {
    await currentAuth(owner);
  } catch {
    if (generation === gen) disconnect();
    return;
  }
  if (generation !== gen || !attached(owner)) return;
  const base = getBaseUrl();
  let wsUrl: string;
  if (base) {
    const parsed = new URL(base);
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${wsProto}//${parsed.host}/ws`;
  } else {
    const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl = `${wsProto}//${location.host}/ws`;
  }
  let socket: WebSocket;
  try {
    socket = new WebSocket(wsUrl);
  } catch {
    gw.setLastError('Could not open gateway socket');
    gw.setStatus('disconnected');
    return;
  }
  socket.binaryType = 'arraybuffer';
  ws = socket;
  let pairRevision: number | undefined;

  socket.onopen = async () => {
    if (gen !== generation || ws !== socket) return;
    // Opening is asynchronous: the original bearer may have rotated, or a
    // peer may have replaced the login without notifying this document.
    let token: string;
    try {
      const active = await currentAuth(owner);
      token = active.tuple.accessToken;
      pairRevision = active.pairRevision;
    } catch {
      if (gen === generation && ws === socket) disconnect();
      return;
    }
    if (
      gen !== generation ||
      ws !== socket ||
      !attached(owner) ||
      socket.readyState !== WebSocket.OPEN
    )
      return;
    identified = true;
    // V1 simplification: IDENTIFY uses JSON-in-protobuf instead of a dedicated
    // proto message type. The outer envelope is protobuf (GatewayEnvelope), but
    // the auth payload is JSON text encoded as bytes. The server-side
    // authenticateFirstMessage() expects this format. This avoids needing
    // separate IdentifyPayload/ReadyPayload proto messages for the handshake
    // during early development.
    const identifyJson = JSON.stringify({ token });
    sendEnvelope(
      GatewayOpCode.GATEWAY_OP_IDENTIFY,
      new TextEncoder().encode(identifyJson),
    );
    lastHeartbeatAck = Date.now();
    startHeartbeat();
    reconnectAttempts = 0; // the server is reachable; READY resets the delay
    useGatewayStore.getState().setStatus('connected');
    useGatewayStore.getState().setReconnectAttempt(0);
    // Always tell the server we're ONLINE (so it knows we're connected).
    // The server will apply any active override before broadcasting to others.
    updatePresence(PresenceStatus.ONLINE);
    const activeOverride = usePresenceStore.getState().myOverride;
    if (activeOverride) {
      // Keep local status reflecting the override
      usePresenceStore.getState().setMyStatus(activeOverride.status);
    } else {
      usePresenceStore.getState().setMyStatus(PresenceStatus.ONLINE);
    }
  };

  socket.onmessage = (e: MessageEvent) => {
    if (!identified || gen !== generation || ws !== socket) return;
    const data = new Uint8Array(e.data as ArrayBuffer);
    const env = fromBinary(GatewayEnvelopeSchema, data);
    dispatch(env.op, env.payload);
  };

  socket.onclose = (e?: CloseEvent) => {
    if (gen !== generation || ws !== socket) return;
    ws = null;
    identified = false;
    stopHeartbeat();
    useGatewayStore
      .getState()
      .setLastError(e?.reason || `WebSocket closed (code ${e?.code ?? 1006})`);
    scheduleReconnect();
    // This device was signed out from elsewhere. Without this it would keep
    // showing the account until its next request.
    if (e?.reason === SESSION_ENDED && pairRevision !== undefined)
      confirmSessionEnded({ owner, pairRevision });
  };

  socket.onerror = () => {
    // onclose fires after onerror — reconnect handled there
  };
}

/** Events that can change someone's effective permissions somewhere. */
const PERMISSION_EVENTS = new Set<string | undefined>([
  'memberJoin',
  'memberUpdate',
  'memberRemove',
  'roleCreate',
  'roleUpdate',
  'roleDelete',
  'rolesReordered',
  'channelCreate',
  'channelUpdate',
  'channelDelete',
  'channelMemberAdd',
  'channelMemberRemove',
  'channelGroupCreate',
  'channelGroupUpdate',
  'channelGroupDelete',
  'permissionsUpdated',
  'permissionOverrideUpdate',
  'permissionOverrideDelete',
  'serverUpdate',
]);

const FRIEND_EVENTS = new Set<string | undefined>([
  'friendRequestReceived',
  'friendRequestAccepted',
  'friendRequestDeclined',
  'friendRemoved',
  'friendRequestCancelled',
  'userBlocked',
  'userUnblocked',
]);

/**
 * Drop cached reads an event may have made stale. The stores are updated
 * by the handlers below; this only makes the next fetch go to the server.
 */
function invalidateCachedFor(kind: string | undefined): void {
  if (PERMISSION_EVENTS.has(kind)) invalidateCached(CACHE_KEY.permissions);
  if (
    kind === 'memberJoin' ||
    kind === 'memberUpdate' ||
    kind === 'memberRemove'
  )
    invalidateCached(CACHE_KEY.members);
  if (
    kind === 'roleCreate' ||
    kind === 'roleUpdate' ||
    kind === 'roleDelete' ||
    kind === 'rolesReordered'
  )
    invalidateCached(CACHE_KEY.roles);
  // These can reveal a channel without a channelCreate for it.
  if (
    kind === 'channelMemberAdd' ||
    kind === 'roleUpdate' ||
    kind === 'permissionsUpdated' ||
    kind === 'permissionOverrideUpdate' ||
    kind === 'permissionOverrideDelete'
  )
    invalidateCached(CACHE_KEY.channels);
  if (FRIEND_EVENTS.has(kind)) {
    invalidateCached(CACHE_KEY.friends);
    invalidateCached(CACHE_KEY.friendRequests);
  }
}

function dispatch(op: GatewayOpCode, payload: Uint8Array) {
  const currentUserId = useAuthStore.getState().user?.id;

  switch (op) {
    case GatewayOpCode.GATEWAY_OP_READY: {
      // V1 simplification: READY payload is JSON text encoded as bytes inside
      // the protobuf envelope (see IDENTIFY comment above). The server sends
      // JSON with { user_id, channel_ids, read_states }.
      try {
        const readyData = JSON.parse(new TextDecoder().decode(payload));
        if (!validateReadyPayload(readyData)) {
          console.error(
            '[Gateway] READY payload failed validation, reconnecting',
          );
          scheduleReconnect();
          return;
        }
        // Reset only now: a gateway that accepts sockets but can't let anyone
        // in (its device blocklist is down) must not be retried every second.
        reconnectDelay = 1000;
        // Events may have been missed before this READY: channel windows
        // fetched earlier are no longer known to be current.
        onGatewayReady();
        useChannelStore
          .getState()
          .setReadyPlaces(readyData.server_channels ?? {});
        if (Array.isArray(readyData.read_states)) {
          useReadStateStore.getState().setReadStates(
            readyData.read_states.map(
              (rs: {
                channel_id: string;
                last_read_message_id: string;
                unread_count: number;
                mention_count?: number;
              }) => ({
                channelId: rs.channel_id,
                lastReadMessageId: rs.last_read_message_id,
                unreadCount: rs.unread_count,
                mentionCount: rs.mention_count,
              }),
            ),
          );
        }
        useNotificationPrefsStore
          .getState()
          .setMyRoles(readyData.member_roles ?? {});
        // Catch up on what may have changed while disconnected: on the
        // first connect, and on a reconnect at most once per
        // RECONNECT_REFETCH_COOLDOWN_MS, so a flapping socket collapses
        // into one refetch instead of one per reconnect.
        const firstConnect = !hasConnectedBefore;
        const catchUp =
          firstConnect ||
          Date.now() - lastReconnectRefetch > RECONNECT_REFETCH_COOLDOWN_MS;
        if (catchUp) {
          // Preferences can change on another device while this one is
          // offline. Best-effort: until it lands, defaults (or the last
          // copy) apply.
          loadNotificationPreferences().catch((err) =>
            console.warn(
              '[Gateway] notification preferences fetch failed:',
              err,
            ),
          );
        }
        if (catchUp && !firstConnect) {
          // Reconnect: bump counter so UI re-fetches, reset ephemeral stores.
          lastReconnectRefetch = Date.now();
          // Events may have been missed: no cached read is trusted.
          clearCachedFetches();
          useGatewayStore.getState().incrementReconnectCount();
          useTypingStore.getState().reset();
          usePresenceStore.getState().reset();
          // Space events may have been missed while disconnected.
          refreshOpenSpaces();
        }
        // E2EE: redistribute cached channel keys to all members.
        // Covers both initial connection (Bob opens a fresh tab while
        // Charlie is waiting for keys) and reconnects (missed memberJoin).
        // Cooldown prevents flooding on flapping connections, and members
        // this session already stored the key for are skipped, so a
        // reconnect wraps only for those who joined meanwhile.
        // UPSERT semantics make duplicates safe. Only channels READY still
        // lists as ours: a key cached for one we have left (removed while
        // offline) would be refused.
        if (
          isSessionReady() &&
          Date.now() - lastRedistributeTime > REDISTRIBUTE_COOLDOWN_MS
        ) {
          const memberOf = new Set<string>(readyData.channel_ids ?? []);
          const channelIds = getCachedChannelIds().filter((id) =>
            memberOf.has(id),
          );
          if (channelIds.length > 0) {
            lastRedistributeTime = Date.now();
            redistributeChannelKeys(channelIds, {
              onlyNewRecipients: true,
            }).catch((err) =>
              console.error(
                '[E2EE] key redistribution on connect failed:',
                err,
              ),
            );
          }
        }
        // Prefetch channel keys for all channels so switching is instant.
        // Runs after session bootstrap completes (may already be ready).
        if (
          Array.isArray(readyData.channel_ids) &&
          readyData.channel_ids.length > 0
        ) {
          const readyChannelIds = readyData.channel_ids;
          const gen = generation;
          const doPrefetch = () => {
            if (gen !== generation) return; // stale READY after reconnect
            prefetchChannelKeys(readyChannelIds).catch((err) =>
              console.error('[E2EE] channel key prefetch failed:', err),
            );
          };
          if (isSessionReady()) {
            doPrefetch();
          } else {
            onSessionReady(doPrefetch);
          }
        }
        hasConnectedBefore = true;
        // Suppress notification sounds for 3s after connect/reconnect
        // to prevent flooding from a backlog of missed events.
        reconnectGraceUntil = Date.now() + 3000;
        // Pre-fetch sound files so they're ready when needed.
        // AudioContext creation is deferred to the first play() call
        // to avoid the browser autoplay policy error.
        soundManager.prefetch();
        // Restore override state from server on connection/reconnection.
        getMyPresence()
          .then((res) => {
            if (res) scheduleOverrideExpiry();
          })
          .catch(() => {});
        // Catch up on any emoji changes missed during disconnection.
        // On first connect the UI components also trigger fetches, but
        // the dedup logic in chat.ts collapses duplicate in-flight requests.
        if (catchUp) {
          const serverIds = Object.keys(useServerStore.getState().servers);
          for (const sid of serverIds) {
            listEmojis(sid).catch(() => {});
          }
          listUserEmojis().catch(() => {});
        }
      } catch (err) {
        console.error(
          '[Gateway] READY payload parse failed, reconnecting:',
          err,
        );
        scheduleReconnect();
        return;
      }
      break;
    }
    case GatewayOpCode.GATEWAY_OP_HEARTBEAT_ACK:
      lastHeartbeatAck = Date.now();
      break;
    case GatewayOpCode.GATEWAY_OP_EVENT: {
      const event = fromBinary(EventSchema, payload);
      invalidateCachedFor(event.payload.case);
      if (event.payload.case === 'messageCreate' && event.payload.value) {
        const msg = event.payload.value;

        // Own encrypted messages: the optimistic path in sendMessage already
        // added the plaintext version (keyVersion=0). The gateway echo has
        // encrypted text but also carries server-enriched attachment metadata
        // (e.g., encryptedKey for file decryption). Merge the attachment data
        // without overwriting the plaintext content.
        const store = useMessageStore.getState();
        const alreadySeen = !!store.byId[msg.channelId]?.[msg.id];
        const existingOwn =
          msg.authorId === currentUserId && msg.keyVersion > 0
            ? store.byId[msg.channelId]?.[msg.id]
            : undefined;
        if (existingOwn) {
          // Keep plaintext content + keyVersion=0, but update attachments
          store.updateMessage(msg.channelId, {
            ...existingOwn,
            attachments: msg.attachments,
          });
        } else {
          store.addMessage(msg.channelId, msg);
          if (msg.keyVersion > 0 && isSessionReady()) {
            decryptInBackground(msg.channelId, msg, generation);
          }
        }
        useTypingStore.getState().clearUser(msg.channelId, msg.authorId);

        // Classify the channel once: known DM, server channel, or unknown
        // (likely a new DM from a friend that hasn't been fetched yet).
        const knownDM = isDMChannel(msg.channelId);
        const isServerCh = !knownDM && !!channelPlace(msg.channelId).serverId;
        const likelyDM = knownDM || !isServerCh;

        // Increment unread count for messages from other users, but only if
        // the channel is not currently being viewed and the message wasn't
        // already processed (guards against duplicate gateway delivery).
        if (!alreadySeen && msg.authorId !== currentUserId) {
          // Level, mute and mention rules (notify/rules.ts). A message that
          // does not notify still counts as unread, but never as a mention,
          // so muted channels track unreads without badge noise.
          const decision = decideForMessage({
            channelId: msg.channelId,
            isDM: likelyDM,
            currentUserId,
            mentionedUserIds: msg.mentionedUserIds,
            mentionedRoleIds: msg.mentionedRoleIds,
            mentionEveryone: msg.mentionEveryone,
          });
          const viewed = useGatewayStore.getState().viewedChannelIds;
          if (!viewed[msg.channelId]) {
            // Atomic increment — avoids firing subscribers twice per message
            if (decision.notify && decision.mention) {
              useReadStateStore
                .getState()
                .incrementUnreadWithMention(msg.channelId);
            } else {
              useReadStateStore.getState().incrementUnread(msg.channelId);
            }
            if (decision.notify) {
              maybePlaySound(
                messageSound({
                  isDM: likelyDM,
                  mentionsYou: msg.mentionedUserIds.includes(
                    currentUserId ?? '',
                  ),
                  isMention: decision.mention,
                }),
                msg.authorId,
              );
            }
          }
          // Native OS notification for desktop (Electron). Kept outside the
          // `!viewed` gate so a tray-minimized window still notifies for the
          // channel that was last open; the notifier's own window-focus gate
          // suppresses it while the app is actually in front of the user.
          if (decision.notify) {
            maybeShowDesktopNotification({
              channelId: msg.channelId,
              authorId: msg.authorId,
              isMention: decision.mention && !likelyDM,
              isDM: likelyDM,
              reconnectGraceUntil,
              currentUserId,
            });
          }
        }
        // Bump the DM channel to the top of the list so the sidebar and
        // DMs home page reflect the most-recently-active conversation.
        if (knownDM) {
          useDMStore.getState().bumpDMChannel(msg.channelId);
        } else if (likelyDM && msg.authorId !== currentUserId) {
          // New DM not yet in the store — fetch once (guard against
          // duplicate fetches while the first request is in flight).
          if (!pendingDMFetchChannels.has(msg.channelId)) {
            pendingDMFetchChannels.add(msg.channelId);
            fetchDMChannels()
              .catch(() => {})
              .finally(() => pendingDMFetchChannels.delete(msg.channelId));
          }
        }
      } else if (
        event.payload.case === 'messageUpdate' &&
        event.payload.value
      ) {
        const msg = event.payload.value;
        useMessageStore.getState().updateMessage(msg.channelId, msg);
        // Decrypt edited content (same as messageCreate)
        if (msg.keyVersion > 0 && isSessionReady()) {
          decryptInBackground(msg.channelId, msg, generation);
        }
      } else if (
        event.payload.case === 'messageDelete' &&
        event.payload.value
      ) {
        const { channelId, messageId } = event.payload.value;
        useMessageStore.getState().removeMessage(channelId, messageId);
      } else if (
        event.payload.case === 'messageBulkDelete' &&
        event.payload.value
      ) {
        const { channelId, messageIds } = event.payload.value;
        useMessageStore.getState().removeMessages(channelId, messageIds);
      } else if (event.payload.case === 'typingStart' && event.payload.value) {
        const { channelId, userId } = event.payload.value;
        if (userId !== currentUserId) {
          useTypingStore.getState().setTyping(channelId, userId);
        }
      } else if (
        event.payload.case === 'channelCreate' &&
        event.payload.value
      ) {
        useChannelStore.getState().addChannel(event.payload.value);
      } else if (
        event.payload.case === 'channelUpdate' &&
        event.payload.value
      ) {
        const updatedChannel = event.payload.value;
        // When permissionsSynced flips to true, eagerly clear local overrides
        // for this channel to prevent flickering from trickle-in delete events.
        if (updatedChannel.permissionsSynced) {
          const channelStore = useChannelStore.getState();
          const existing = channelStore.byServer[updatedChannel.serverId]?.find(
            (c) => c.id === updatedChannel.id,
          );
          if (existing && !existing.permissionsSynced) {
            usePermissionOverrideStore
              .getState()
              .setOverrides(updatedChannel.id, []);
          }
        }
        useChannelStore.getState().updateChannel(updatedChannel);
      } else if (
        event.payload.case === 'channelDelete' &&
        event.payload.value
      ) {
        const { channelId } = event.payload.value;
        useChannelStore.getState().removeChannel(channelId);
        useReadStateStore.getState().removeChannels([channelId]);
        useSpaceStore.getState().clearChannel(channelId);
        // Clean up typing throttle for the deleted channel
        typingThrottles.delete(channelId);
        // Disconnect voice if the deleted channel is the one we're connected to
        const voiceState = useVoiceStore.getState();
        if (voiceState.channelId === channelId) {
          voiceState.disconnect();
        }
      } else if (event.payload.case === 'memberJoin' && event.payload.value) {
        const joinedMember = event.payload.value;
        useMemberStore.getState().addMember(joinedMember);
        // E2EE: any online member distributes channel keys to the new member.
        // The inviter distributes immediately; other members delay 1-3s as backup
        // in case the inviter is offline. UPSERT semantics make duplicates harmless.
        if (
          joinedMember.userId !== currentUserId &&
          joinedMember.serverId &&
          isSessionReady()
        ) {
          const serverId = joinedMember.serverId;
          const newUserId = joinedMember.userId;
          // Only the inviter is told they invited them, in a copy addressed
          // to them; the server's copy has them hand off again, harmlessly.
          const isInviter = joinedMember.inviterUserId === currentUserId;
          const jitterMs = isInviter ? 0 : 1000 + Math.random() * 2000;
          const gen = generation;
          setTimeout(() => {
            if (gen !== generation) return;
            (async () => {
              try {
                const maybePk = await fetchPublicKeyWithRetry(newUserId, gen);
                if (!maybePk || gen !== generation) return;
                const pk: Uint8Array = maybePk;
                // Get all non-private channels in this server.
                // Skip private channels — the new member won't have
                // ViewChannel on them (@everyone deny). They'll lazy-init
                // if they're later granted access.
                // distributeKeyToMember handles cache misses via server fetch,
                // so we don't need to pre-filter by hasChannelKey.
                const channels =
                  useChannelStore.getState().byServer[serverId] ?? [];
                const CONCURRENCY = 5;
                const queue = channels.filter((ch) => !ch.isPrivate);
                async function distributeWorker() {
                  while (queue.length > 0) {
                    const ch = queue.shift();
                    if (!ch) break;
                    try {
                      await distributeKeyToMember(ch.id, newUserId, pk);
                    } catch (err) {
                      console.error(
                        `[E2EE] key distribution to ${newUserId} for ${ch.id}:`,
                        err,
                      );
                      // Still busy after its retries: the rest would wait as
                      // long, so leave them to the next reconnect.
                      if (isBusy(err)) queue.length = 0;
                    }
                  }
                }
                await Promise.all(
                  Array.from(
                    { length: Math.min(CONCURRENCY, queue.length) },
                    () => distributeWorker(),
                  ),
                );
              } catch (err) {
                console.error(
                  `[E2EE] failed to distribute keys to new member ${newUserId}:`,
                  err,
                );
              }
            })();
          }, jitterMs);
        }
      } else if (
        event.payload.case === 'notificationPreferenceUpdate' &&
        event.payload.value?.preference
      ) {
        const pref = notifyPrefFromProto(event.payload.value.preference);
        if (pref) useNotificationPrefsStore.getState().upsert(pref);
      } else if (event.payload.case === 'memberUpdate' && event.payload.value) {
        const member = event.payload.value;
        useMemberStore.getState().applyMemberBroadcast(member);
        if (member.userId === currentUserId) {
          useNotificationPrefsStore
            .getState()
            .setMyRolesForServer(member.serverId, member.roleIds);
        }
      } else if (event.payload.case === 'memberRemove' && event.payload.value) {
        const { serverId, userId } = event.payload.value;
        useMemberStore.getState().removeMember(serverId, userId);
        // Leaving a server deletes the user's envelopes for its channels.
        forgetKeyRecipient(userId);
        // If the removed user is us, clean up all server-related state.
        if (userId === currentUserId) forgetServer(serverId);
      } else if (event.payload.case === 'roleCreate' && event.payload.value) {
        useRoleStore.getState().addRole(event.payload.value);
      } else if (event.payload.case === 'roleUpdate' && event.payload.value) {
        useRoleStore.getState().updateRole(event.payload.value);
      } else if (event.payload.case === 'roleDelete' && event.payload.value) {
        const { serverId, roleId } = event.payload.value;
        useRoleStore.getState().removeRole(serverId, roleId);
        // Strip deleted role from all members (single store update)
        useMemberStore.getState().stripRoleFromAll(serverId, roleId);
      } else if (
        event.payload.case === 'rolesReordered' &&
        event.payload.value
      ) {
        const { serverId, roles } = event.payload.value;
        useRoleStore.getState().setRoles(serverId, roles);
      } else if (event.payload.case === 'pinAdd' && event.payload.value) {
        const pin = event.payload.value;
        if (pin.message) {
          usePinStore.getState().addPin(pin.message.channelId, pin);
        }
      } else if (event.payload.case === 'pinRemove' && event.payload.value) {
        const { channelId, messageId } = event.payload.value;
        usePinStore.getState().removePin(channelId, messageId);
      } else if (event.payload.case === 'reactionAdd' && event.payload.value) {
        const { messageId, emoji, userId, customEmoji } = event.payload.value;
        useReactionStore
          .getState()
          .addReaction(messageId, emoji, userId, userId === currentUserId);
        if (customEmoji?.id) {
          useEmojiStore
            .getState()
            .setReactionEmojis({ [customEmoji.id]: customEmoji });
        }
      } else if (
        event.payload.case === 'reactionRemove' &&
        event.payload.value
      ) {
        const { messageId, emoji, userId } = event.payload.value;
        useReactionStore
          .getState()
          .removeReaction(messageId, emoji, userId, userId === currentUserId);
      } else if (event.payload.case === 'emojiCreate' && event.payload.value) {
        useEmojiStore.getState().addEmoji(event.payload.value);
      } else if (event.payload.case === 'emojiUpdate' && event.payload.value) {
        useEmojiStore.getState().updateEmoji(event.payload.value);
      } else if (event.payload.case === 'emojiDelete' && event.payload.value) {
        const { serverId, emojiId } = event.payload.value;
        useEmojiStore.getState().removeEmoji(serverId, emojiId);
      } else if (event.payload.case === 'soundCreate' && event.payload.value) {
        useSoundStore.getState().addSound(event.payload.value);
      } else if (event.payload.case === 'soundUpdate' && event.payload.value) {
        useSoundStore.getState().updateSound(event.payload.value);
      } else if (event.payload.case === 'soundDelete' && event.payload.value) {
        const { soundId, serverId } = event.payload.value;
        useSoundStore.getState().removeSound(soundId, serverId);
      } else if (event.payload.case === 'embedsUpdate' && event.payload.value) {
        const { channelId, messageId, embeds } = event.payload.value;
        useMessageStore.getState().patchEmbeds(channelId, messageId, embeds);
      } else if (
        event.payload.case === 'readStateUpdate' &&
        event.payload.value
      ) {
        const { channelId, lastReadMessageId, unreadCount, mentionCount } =
          event.payload.value;
        useReadStateStore
          .getState()
          .applyServerReadState(
            channelId,
            lastReadMessageId,
            unreadCount,
            mentionCount,
          );
      } else if (
        event.payload.case === 'channelMemberAdd' &&
        event.payload.value
      ) {
        // Channel member events — re-fetch channels when current user is affected.
        const { serverId, channelId: chId, userId } = event.payload.value;
        if (userId === currentUserId && serverId) {
          fetchChannels(serverId).catch(() => {});
        }
        // Group DM member added — re-fetch DM list to pick up participant changes.
        if (!serverId && chId) {
          fetchDMChannels().catch(() => {});
        }
        // If a new member was added, distribute the channel key to them
        // with retry — the new user may still be bootstrapping.
        // distributeKeyToMember handles cache misses via server fetch.
        if (userId !== currentUserId && chId && isSessionReady()) {
          const gen = generation;
          fetchPublicKeyWithRetry(userId, gen).then((pk) => {
            if (pk && gen === generation) {
              distributeKeyToMember(chId, userId, pk).catch((err) =>
                console.error(
                  `[E2EE] distributeKeyToMember failed for ${userId} in ${chId}:`,
                  err,
                ),
              );
            }
          });
        }
      } else if (
        event.payload.case === 'channelMemberRemove' &&
        event.payload.value
      ) {
        const { serverId, channelId: removeChId, userId } = event.payload.value;
        if (userId === currentUserId && serverId) {
          fetchChannels(serverId).catch(() => {});
        }
        // Group DM member removed — update DM list.
        if (!serverId && removeChId) {
          if (userId === currentUserId) {
            // We were removed — drop from our DM list.
            useDMStore.getState().removeDMChannel(removeChId);
            useReadStateStore.getState().removeChannels([removeChId]);
          } else {
            // Someone else was removed — re-fetch to update participants.
            fetchDMChannels().catch(() => {});
          }
        }
        // The server deleted their envelope for this channel.
        if (removeChId) forgetKeyRecipient(userId, removeChId);
        // We were removed: clean up the typing throttle and drop the
        // channel's key, so it is neither used nor redistributed (the
        // server would refuse) on a later connect.
        if (removeChId && userId === currentUserId) {
          typingThrottles.delete(removeChId);
          forgetChannelKeys([removeChId]);
        }
        // Note: no key rotation on member removal (universal E2EE with static keys)
      } else if (
        event.payload.case === 'channelGroupCreate' &&
        event.payload.value
      ) {
        useChannelGroupStore.getState().addGroup(event.payload.value);
      } else if (
        event.payload.case === 'channelGroupUpdate' &&
        event.payload.value
      ) {
        useChannelGroupStore.getState().updateGroup(event.payload.value);
      } else if (
        event.payload.case === 'channelGroupDelete' &&
        event.payload.value
      ) {
        const { serverId, channelGroupId } = event.payload.value;
        useChannelGroupStore.getState().removeGroup(serverId, channelGroupId);
      } else if (event.payload.case === 'spaceUpdate' && event.payload.value) {
        const { channelId, revision, affectedFolderIds, spaceChanged } =
          event.payload.value;
        handleSpaceUpdate(channelId, {
          revision,
          affectedFolderIds,
          spaceChanged,
        });
      } else if (
        event.payload.case === 'permissionsUpdated' &&
        event.payload.value
      ) {
        // Permission events — re-fetch channels when permissions change (ViewChannel filter may differ).
        const { serverId } = event.payload.value;
        if (serverId) {
          fetchChannels(serverId).catch(() => {});
        }
        // Space capabilities follow channel permissions; a reader who lost
        // access gets an empty pane rather than stale names.
        refreshOpenSpaces();
      } else if (
        event.payload.case === 'permissionOverrideUpdate' &&
        event.payload.value
      ) {
        const { serverId, override } = event.payload.value;
        if (override) {
          usePermissionOverrideStore
            .getState()
            .upsertOverride(override.targetId, override);
        }
        if (serverId) {
          fetchChannels(serverId).catch(() => {});
        }
        refreshOpenSpaces();
      } else if (
        event.payload.case === 'permissionOverrideDelete' &&
        event.payload.value
      ) {
        const { serverId, targetId, overrideId } = event.payload.value;
        if (targetId && overrideId) {
          const overrides =
            usePermissionOverrideStore.getState().byTarget[targetId];
          const match = overrides?.find((o) => o.id === overrideId);
          if (match) {
            usePermissionOverrideStore
              .getState()
              .removeOverride(targetId, match.roleId, match.userId);
          }
        }
        refreshOpenSpaces();
        if (serverId) {
          fetchChannels(serverId).catch(() => {});
        }
      } else if (
        event.payload.case === 'federationRemoved' &&
        event.payload.value
      ) {
        const { serverId, instanceUrl, reason } = event.payload.value;
        if (instanceUrl) {
          // Full cleanup: disconnect spoke, remove from stores.
          import('./spoke-gateway.ts').then(({ cleanupSpoke }) => {
            cleanupSpoke(
              instanceUrl,
              serverId,
              reason || 'Removed from federation',
            );
          });
        }
      } else if (
        event.payload.case === 'dmRequestReceived' &&
        event.payload.value
      ) {
        // Message request events.
        useDMStore.getState().addMessageRequest(event.payload.value);
        maybePlaySound('dm');
      } else if (
        event.payload.case === 'dmRequestAccepted' &&
        event.payload.value
      ) {
        const channelId = event.payload.value.channel?.id;
        if (channelId) {
          useDMStore.getState().moveRequestToActive(channelId);
        }
      } else if (
        event.payload.case === 'dmRequestDeclined' &&
        event.payload.value
      ) {
        useDMStore
          .getState()
          .removeMessageRequest(event.payload.value.channelId);
      } else if (event.payload.case === 'userBlocked' && event.payload.value) {
        // Block events.
        const { userId, channelId } = event.payload.value;
        if (channelId) {
          useDMStore.getState().removeDMChannel(channelId);
        }
        if (userId) {
          useBlockStore.getState().addBlockedUserId(userId);
          // What may be seen of them changed: ask GetProfile again.
          useUsersStore.getState().markProfileStale(userId);
        }
      } else if (
        event.payload.case === 'userUnblocked' &&
        event.payload.value
      ) {
        const { userId } = event.payload.value;
        if (userId) {
          useBlockStore.getState().removeBlockedUser(userId);
          useUsersStore.getState().markProfileStale(userId);
        }
        fetchDMChannels().catch(() => {});
      } else if (
        event.payload.case === 'friendRequestReceived' &&
        event.payload.value
      ) {
        // Friend events.
        const { user } = event.payload.value;
        if (user) {
          useFriendStore.getState().addIncomingRequest(
            create(FriendRequestEntrySchema, {
              user,
              direction: 'incoming',
              createdAt: new Date().toISOString(),
            }),
          );
          maybePlaySound('dm');
        }
      } else if (
        event.payload.case === 'friendRequestAccepted' &&
        event.payload.value
      ) {
        const { user } = event.payload.value;
        if (user) {
          useFriendStore.getState().acceptFriend(user);
        }
      } else if (
        event.payload.case === 'friendRequestDeclined' &&
        event.payload.value
      ) {
        const { user } = event.payload.value;
        if (user) {
          useFriendStore.getState().removeIncomingRequest(user.id);
        }
      } else if (
        event.payload.case === 'friendRemoved' &&
        event.payload.value
      ) {
        const { user } = event.payload.value;
        if (user) {
          useFriendStore.getState().removeFriend(user.id);
        }
      } else if (
        event.payload.case === 'friendRequestCancelled' &&
        event.payload.value
      ) {
        const { user } = event.payload.value;
        if (user) {
          useFriendStore.getState().removeIncomingRequest(user.id);
        }
      } else if (event.payload.case === 'keyRequest' && event.payload.value) {
        // E2EE key request events.
        const { channelId, userId } = event.payload.value;
        // Don't respond to our own request.
        if (
          userId !== currentUserId &&
          isSessionReady() &&
          hasChannelKey(channelId)
        ) {
          const gen = generation;
          // Random jitter (0–2s) to prevent thundering herd when multiple
          // clients receive the same request simultaneously.
          const jitterMs = Math.random() * 2000;
          setTimeout(() => {
            if (gen !== generation) return;
            (async () => {
              try {
                const pk = await fetchPublicKeyWithRetry(userId, gen);
                if (!pk || gen !== generation) return;
                await distributeKeyToMember(channelId, userId, pk);
              } catch (err) {
                console.error(
                  `[E2EE] key request: failed to distribute key for ${channelId} to ${userId}:`,
                  err,
                );
              }
            })();
          }, jitterMs);
        }
      }
      // The server was deleted: drop it, closing whatever showed it.
      if (event.payload.case === 'serverDelete' && event.payload.value) {
        forgetServer(event.payload.value.serverId);
      }
      // Server metadata update events.
      if (event.payload.case === 'serverUpdate' && event.payload.value) {
        const { server } = event.payload.value;
        if (server) {
          useServerStore.getState().addServer(server);
        }
      }
      // User profile update events.
      if (event.payload.case === 'userUpdate' && event.payload.value) {
        const { user } = event.payload.value;
        if (user) {
          // Identity only, for everyone: GetProfile has the rest.
          useUsersStore.getState().mergeIdentities([user]);
          // About yourself: another device (or this one) changed it, so
          // fetch all of it for the session too.
          if (user.id === useAuthStore.getState().user?.id) {
            refreshOwnProfile().catch(() => {});
          }
        }
      }
      // Presence update events.
      if (event.payload.case === 'presenceUpdate' && event.payload.value) {
        const { userId, status, statusText } = event.payload.value;
        if (userId) {
          usePresenceStore.getState().setPresence(userId, status, statusText);
        }
      }
      break;
    }
  }
}

// Throttle map: channelId -> last send timestamp
const typingThrottles = new Map<string, number>();

export function sendTyping(channelId: string) {
  const now = Date.now();
  const lastSent = typingThrottles.get(channelId) ?? 0;
  if (now - lastSent < 3000) return;
  typingThrottles.set(channelId, now);

  const userId = useAuthStore.getState().user?.id ?? '';
  const typingEvent = create(TypingEventSchema, { channelId, userId });
  const payload = toBinary(TypingEventSchema, typingEvent);
  sendEnvelope(GatewayOpCode.GATEWAY_OP_TYPING_START, payload);
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    // If no ACK received for 1.5 heartbeat cycles, force reconnect
    if (lastHeartbeatAck > 0 && Date.now() - lastHeartbeatAck > 45_000) {
      console.warn('[Gateway] Heartbeat ACK timeout, forcing reconnect');
      if (ws) {
        ws.close();
      }
      return;
    }
    sendEnvelope(GatewayOpCode.GATEWAY_OP_HEARTBEAT);
  }, 30_000);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function scheduleReconnect() {
  const owner = socketOwner;
  const gen = generation;
  if (!owner) return;
  // Skip reconnect attempts when offline — the 'online' listener will trigger reconnect
  if (!isOnline) {
    useGatewayStore.getState().setStatus('reconnecting');
    return;
  }
  if (reconnectAttempts >= 10) return;
  reconnectAttempts++;
  const gw = useGatewayStore.getState();
  gw.setStatus('reconnecting');
  gw.setReconnectAttempt(reconnectAttempts);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    if (gen === generation) void connect({ owner });
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
}

/**
 * Tear down the gateway connection.
 *
 * @param opts.preserveReconnect - When true, keep the internal
 *   `hasConnectedBefore` flag set so the next successful connect is treated as a
 *   reconnect (bumps `reconnectCount`, which makes the UI refetch messages).
 *   Used when pausing on app background: messages can arrive via push while the
 *   socket is closed, so on resume we want a refetch. Defaults to false
 *   (logout/teardown), which resets the flag so the next login is a cold start
 *   with no spurious refetch.
 */
export function disconnect(opts?: { preserveReconnect?: boolean }) {
  if (socketOwner && attached(socketOwner))
    updatePresence(PresenceStatus.OFFLINE);
  usePresenceStore.getState().setMyStatus(PresenceStatus.OFFLINE);
  generation++;
  socketOwner = null;
  identified = false;
  stopHeartbeat();
  if (overrideExpiryTimer) {
    clearTimeout(overrideExpiryTimer);
    overrideExpiryTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    ws.close();
    ws = null;
  }
  typingThrottles.clear();
  keyRetryInFlight.clear();
  signingKeyCache.clear();
  lastHeartbeatAck = 0;
  if (!opts?.preserveReconnect) {
    reconnectDelay = 1000;
    reconnectAttempts = 0;
    hasConnectedBefore = false;
    lastReconnectRefetch = 0;
  }
  useGatewayStore.getState().setStatus('disconnected');
}

// --- Browser connectivity listeners ---
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    isOnline = true;
    const { status } = useGatewayStore.getState();
    if (status === 'reconnecting') {
      // Network returned — reset backoff and attempt immediately
      reconnectDelay = 1000;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (socketOwner) void connect({ owner: socketOwner });
    }
  });

  window.addEventListener('offline', () => {
    isOnline = false;
    // Pause scheduled reconnect attempts
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    const { status } = useGatewayStore.getState();
    if (status === 'reconnecting') {
      // Tab became visible while reconnecting — reset backoff for fast retry
      reconnectDelay = 1000;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (socketOwner) void connect({ owner: socketOwner });
    } else if (status === 'connected' && ws) {
      // If connected but heartbeat ACK is stale, force reconnect
      if (lastHeartbeatAck > 0 && Date.now() - lastHeartbeatAck > 45_000) {
        console.warn(
          '[Gateway] Stale heartbeat ACK on visibility change, forcing reconnect',
        );
        ws.close();
      }
    }
  });
}
