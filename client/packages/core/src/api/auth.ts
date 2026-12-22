import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { AuthService } from '@meza/gen/meza/v1/auth_pb.ts';
import type { AudioPreferences, User } from '@meza/gen/meza/v1/models_pb.ts';
import type { LoginMaterial } from '../auth/boundary-storage.ts';
import { registerPublicKey } from '../crypto/credentials.ts';
import { bootstrapSession, getIdentity } from '../crypto/session.ts';
import { disconnect } from '../gateway/gateway.ts';
import { disconnectAllSpokes } from '../gateway/spoke-gateway.ts';
import {
  CACHE_KEY,
  cachedFetch,
  clearCachedFetches,
} from '../lib/cached-fetch.ts';
import { unsubscribePush } from '../push/push-manager.ts';
import { useAudioSettingsStore } from '../store/audioSettings.ts';
import {
  assertAttached,
  boundOwner,
  type ConnectionPlatform,
  currentAuth,
  detachAuth,
  publishAuth,
  repository,
  type StoredUser,
  useAuthStore,
} from '../store/auth.ts';
import { useBlockStore } from '../store/blocks.ts';
import { useChannelGroupStore } from '../store/channel-groups.ts';
import { useChannelStore } from '../store/channels.ts';
import { useDMStore } from '../store/dms.ts';
import { useEmojiStore } from '../store/emojis.ts';
import { useFederationStore } from '../store/federation.ts';
import { useFriendStore } from '../store/friends.ts';
import { useGatewayStore } from '../store/gateway.ts';
import { useKeybindOverridesStore } from '../store/keybindOverrides.ts';
import { useLayoutPreferencesStore } from '../store/layoutPreferences.ts';
import { useMemberStore } from '../store/members.ts';
import { useMessageStore } from '../store/messages.ts';
import { useNotificationPrefsStore } from '../store/notificationPrefs.ts';
import { useNotificationSettingsStore } from '../store/notificationSettings.ts';
import { useOutboxStore } from '../store/outbox.ts';
import { usePermissionOverrideStore } from '../store/permission-overrides.ts';
import { usePinStore } from '../store/pins.ts';
import { usePresenceStore } from '../store/presence.ts';
import { useReactionStore } from '../store/reactions.ts';
import { useReadStateStore } from '../store/read-state.ts';
import { useRoleStore } from '../store/roles.ts';
import { useServerStore } from '../store/servers.ts';
import { useSoundStore } from '../store/sounds.ts';
import { useSpaceStore } from '../store/spaces.ts';
import { useStreamSettingsStore } from '../store/streamSettings.ts';
import { useTypingStore } from '../store/typing.ts';
import { PROFILE_MAX_AGE_MS, useUsersStore } from '../store/users.ts';
import { useVoiceStore } from '../store/voice.ts';
import { useVoiceParticipantsStore } from '../store/voiceParticipants.ts';
import { getBaseUrl } from '../utils/platform.ts';
import { transport } from './client.ts';
import { clearMediaToken } from './media-token.ts';
import { clearSpaceResolveCache } from './spaces.ts';

export { refreshAccessToken } from './client.ts';

const authClient = createClient(AuthService, transport);

/** Convert a PublicUser (broadcast-safe subset) to a StoredUser with defaults for private fields. */
export function publicUserToStored(user: {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string;
  bio: string;
  pronouns: string;
  bannerUrl: string;
  themeColorPrimary: string;
  themeColorSecondary: string;
  profileLimited?: boolean;
}): StoredUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    emojiScale: 1.0,
    bio: user.bio,
    pronouns: user.pronouns,
    bannerUrl: user.bannerUrl,
    themeColorPrimary: user.themeColorPrimary,
    themeColorSecondary: user.themeColorSecondary,
    simpleMode: false,
    dmPrivacy: '',
    friendRequestPrivacy: '',
    profilePrivacy: '',
    connections: [],
    createdAt: '',
    profileLimited: user.profileLimited ?? false,
  };
}

export function toStoredUser(user: User): StoredUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    emojiScale: user.emojiScale || 1.0,
    bio: user.bio,
    pronouns: user.pronouns,
    bannerUrl: user.bannerUrl,
    themeColorPrimary: user.themeColorPrimary,
    themeColorSecondary: user.themeColorSecondary,
    simpleMode: user.simpleMode,
    dmPrivacy: user.dmPrivacy || 'message_requests',
    friendRequestPrivacy: user.friendRequestPrivacy || 'everyone',
    profilePrivacy: user.profilePrivacy || 'everyone',
    connections: user.connections.map((c) => ({
      platform: c.platform as ConnectionPlatform,
      url: c.url,
      label: c.label,
    })),
    createdAt: user.createdAt
      ? new Date(Number(user.createdAt.seconds) * 1000).toISOString()
      : '',
    profileLimited: user.profileLimited,
  };
}

function mapAuthError(err: unknown): string {
  if (err instanceof ConnectError) {
    switch (err.code) {
      case Code.AlreadyExists:
        return 'Email or username already taken';
      case Code.Unauthenticated:
        return 'Invalid credentials';
      case Code.NotFound:
        return 'Account not found';
      case Code.InvalidArgument:
        return 'Invalid input. Please check your request.';
      default:
        return 'Something went wrong. Please try again.';
    }
  }
  return 'Network error. Please check your connection.';
}

export async function register(
  params: {
    email: string;
    username: string;
    authKey: Uint8Array;
    salt: Uint8Array;
    encryptedKeyBundle: Uint8Array;
    keyBundleIv: Uint8Array;
    initialKeyPackages?: Uint8Array[];
    recoveryEncryptedKeyBundle?: Uint8Array;
    recoveryKeyBundleIv?: Uint8Array;
    recoveryVerifier?: Uint8Array;
  },
  opts?: { deferAuth?: boolean; expectedOwner?: string },
) {
  const store = useAuthStore.getState();
  const expected = opts?.expectedOwner ?? boundOwner();
  store.setError(null);
  store.setLoading(true);
  try {
    const res = await authClient.register(params);
    if (res.user && !opts?.deferAuth) {
      const owner = await store.setAuth(
        res.accessToken,
        res.refreshToken,
        toStoredUser(res.user),
        expected,
      );
      assertAttached(owner);
      hydrateAudioPreferences(res.user.audioPreferences);
    }
    return res;
  } catch (err) {
    if (useAuthStore.getState().owner === expected)
      store.setError(mapAuthError(err));
    throw err;
  } finally {
    if (useAuthStore.getState().owner === expected) store.setLoading(false);
  }
}

/**
 * Finalize a deferred registration by setting auth state.
 * Call this after the user has confirmed their recovery phrase.
 */
export async function finalizeRegistration(
  accessToken: string,
  refreshToken: string,
  user: StoredUser,
  expectedOwner: string,
  material: LoginMaterial,
  prefs?: AudioPreferences,
) {
  const owner = await useAuthStore
    .getState()
    .setAuth(accessToken, refreshToken, user, expectedOwner, material);
  assertAttached(owner);
  hydrateAudioPreferences(prefs);
  if (!(await bootstrapSession())) {
    detachAuth(owner, 'Session setup failed. Sign in again.');
    throw new Error('Session setup failed');
  }
  await currentAuth(owner);
  assertAttached(owner);
  const identity = getIdentity();
  if (identity) await registerPublicKey(identity.publicKey).catch(() => {});
}

export async function login(
  identifier: string,
  authKey: Uint8Array,
  opts?: { deferAuth?: boolean; expectedOwner?: string },
) {
  const store = useAuthStore.getState();
  const expected = opts?.expectedOwner ?? boundOwner();
  store.setError(null);
  store.setLoading(true);
  try {
    const res = await authClient.login({ identifier, authKey });
    if (res.user && !opts?.deferAuth) {
      const owner = await store.setAuth(
        res.accessToken,
        res.refreshToken,
        toStoredUser(res.user),
        expected,
      );
      assertAttached(owner);
      hydrateAudioPreferences(res.user.audioPreferences);
    }
    return res;
  } catch (err) {
    if (useAuthStore.getState().owner === expected)
      store.setError(mapAuthError(err));
    throw err;
  } finally {
    if (useAuthStore.getState().owner === expected) store.setLoading(false);
  }
}

export async function getSalt(identifier: string) {
  const res = await authClient.getSalt({ identifier });
  return res.salt;
}

export async function updateProfile(params: {
  displayName?: string;
  avatarUrl?: string;
  emojiScale?: number;
  bio?: string;
  pronouns?: string;
  bannerUrl?: string;
  themeColorPrimary?: string;
  themeColorSecondary?: string;
  simpleMode?: boolean;
  audioPreferences?: {
    noiseSuppression: boolean;
    echoCancellation: boolean;
    autoGainControl: boolean;
    noiseCancellationMode?: string;
  };
  dmPrivacy?: string;
  friendRequestPrivacy?: string;
  profilePrivacy?: string;
  connections?: { platform: ConnectionPlatform; url: string; label: string }[];
  clearConnections?: boolean;
}) {
  const owner = boundOwner();
  const userId = useAuthStore.getState().user?.id;
  try {
    const res = await authClient.updateProfile(params);
    if (res.user) {
      if (!userId || res.user.id !== userId)
        throw new Error('Profile superseded');
      const allowed = toStoredUser(res.user);
      const updates = Object.fromEntries(
        Object.keys(params)
          .filter((k) => k in allowed)
          .map((k) => [k, Reflect.get(allowed, k)]),
      );
      if (params.clearConnections) updates.connections = [];
      assertAttached(owner);
      claimProfileWrite(userId, ++profileSeq);
      const updated = await repository().patchProfile(owner, userId, updates);
      assertAttached(owner);
      publishAuth(owner, updated);
      // The card, chat and member list read the users store: show the new
      // profile there now rather than when the gateway echo arrives.
      useUsersStore.getState().setProfile(userId, allowed);
    }
    return res;
  } catch (err) {
    throw new Error(mapAuthError(err), { cause: err });
  }
}

/** GetProfile found no such user (webhook authors, deleted accounts). */
export class ProfileNotFoundError extends Error {
  constructor(options?: ErrorOptions) {
    super('User not found', options);
    this.name = 'ProfileNotFoundError';
  }
}

/** How long a "no such user" answer is remembered. IDs don't come back. */
const PROFILE_NOT_FOUND_MAX_AGE_MS = 10 * 60_000;

/**
 * Fetch a profile into the users store. Concurrent calls for one user share
 * a request, and "not found" is remembered, so authors without a profile
 * (webhooks) are not looked up again on every render or channel visit.
 */
export function getProfile(userId: string): Promise<StoredUser> {
  return cachedFetch(
    `${CACHE_KEY.profile}${userId}`,
    () => fetchProfile(userId),
    {
      isNegative: (err) => err instanceof ProfileNotFoundError,
      negativeMaxAgeMs: PROFILE_NOT_FOUND_MAX_AGE_MS,
    },
  );
}

/**
 * A profile to show: the one held if a full GetProfile fetched it within
 * `maxAgeMs`, else fetched now. Broadcast and member-list profiles never
 * count as fetched (USER_UPDATE carries identity only and is limited), so
 * after one of those the reader asks GetProfile, which applies visibility
 * and blocks.
 */
export function getFreshProfile(
  userId: string,
  maxAgeMs = PROFILE_MAX_AGE_MS,
): Promise<StoredUser> {
  const users = useUsersStore.getState();
  const held = users.profiles[userId];
  if (held && users.isProfileFresh(userId, maxAgeMs)) {
    return Promise.resolve(held);
  }
  return getProfile(userId);
}

/**
 * Orders profile writes per user. A read takes a number when it starts and a
 * save when its answer lands; a read is applied only if nothing with a higher
 * number has been, so an older read never replaces a newer read or a save.
 */
let profileSeq = 0;
const appliedProfileSeq = new Map<string, number>();

/** Record `seq` as applied for `userId`, unless something newer already was. */
function claimProfileWrite(userId: string, seq: number): boolean {
  if ((appliedProfileSeq.get(userId) ?? 0) > seq) return false;
  appliedProfileSeq.set(userId, seq);
  return true;
}

async function fetchProfile(userId: string): Promise<StoredUser> {
  const owner = boundOwner();
  const seq = ++profileSeq;
  try {
    const res = await authClient.getProfile({ userId });
    if (!res.user) {
      throw new ProfileNotFoundError();
    }
    const profile = toStoredUser(res.user);
    assertAttached(owner);
    // A read started later, or a save, landed while this was in flight:
    // keep it rather than put an older read back.
    if (!claimProfileWrite(userId, seq)) return profile;
    useUsersStore.getState().setProfile(userId, profile);
    const isOwn = useAuthStore.getState().user?.id === userId;
    if (isOwn) await syncOwnProfile(owner, profile);
    return profile;
  } catch (err) {
    if (err instanceof ProfileNotFoundError) throw err;
    if (err instanceof ConnectError && err.code === Code.NotFound) {
      throw new ProfileNotFoundError({ cause: err });
    }
    throw new Error(mapAuthError(err), { cause: err });
  }
}

/** The profile fields of the signed-in user that another device can change. */
const OWN_PROFILE_FIELDS = [
  'displayName',
  'avatarUrl',
  'bio',
  'pronouns',
  'bannerUrl',
  'themeColorPrimary',
  'themeColorSecondary',
  'connections',
] as const satisfies readonly (keyof StoredUser)[];

/**
 * Write a freshly fetched own profile into the session, so Settings and the
 * sidebar follow an edit made on another device. Writes nothing when it
 * matches what the session holds.
 */
async function syncOwnProfile(owner: string, profile: StoredUser) {
  const current = useAuthStore.getState().user;
  if (!current || current.id !== profile.id) return;
  const updates: Record<string, unknown> = {};
  for (const key of OWN_PROFILE_FIELDS) {
    if (JSON.stringify(current[key]) !== JSON.stringify(profile[key])) {
      updates[key] = profile[key];
    }
  }
  if (Object.keys(updates).length === 0) return;
  const updated = await repository().patchProfile(owner, profile.id, updates);
  assertAttached(owner);
  publishAuth(owner, updated);
}

/**
 * Fetch the signed-in user's profile again, bypassing the shared request
 * cache: a USER_UPDATE about yourself means another device changed it.
 */
export async function refreshOwnProfile(): Promise<void> {
  const userId = useAuthStore.getState().user?.id;
  if (!userId) return;
  await fetchProfile(userId);
}

function hydrateAudioPreferences(prefs: AudioPreferences | undefined) {
  if (prefs) {
    useAudioSettingsStore.getState().hydrateFromProfile({
      noiseCancellationMode:
        (prefs.noiseCancellationMode as 'off' | 'standard' | 'giga') ||
        undefined,
      noiseSuppression: prefs.noiseSuppression,
      echoCancellation: prefs.echoCancellation,
      autoGainControl: prefs.autoGainControl,
    });
  }
}

/** What a password change did to the account's other devices. */
export type OtherDevices = 'signed-out' | 'signing-out' | 'kept';

/**
 * Replace the password, which signs out every other device. With the current
 * key and salt it only saves the new bundles, and no device is signed out.
 */
export async function changePassword(params: {
  oldAuthKey: Uint8Array;
  newAuthKey: Uint8Array;
  newSalt: Uint8Array;
  newEncryptedKeyBundle: Uint8Array;
  newKeyBundleIv: Uint8Array;
  newRecoveryEncryptedKeyBundle: Uint8Array;
  newRecoveryKeyBundleIv: Uint8Array;
  newRecoveryVerifier?: Uint8Array;
}): Promise<OtherDevices> {
  try {
    const res = await authClient.changePassword(params);
    if (!res.otherDevicesSignedOut) return 'kept';
    return res.signOutDelayed ? 'signing-out' : 'signed-out';
  } catch (err) {
    throw new Error(mapAuthError(err), { cause: err });
  }
}

export async function listDevices() {
  try {
    const res = await authClient.listDevices({});
    return res.devices;
  } catch (err) {
    throw new Error(mapAuthError(err), { cause: err });
  }
}

export async function revokeDevice(deviceId: string) {
  try {
    await authClient.revokeDevice({ deviceId });
  } catch (err) {
    throw new Error(mapAuthError(err), { cause: err });
  }
}

export async function revokeAllOtherDevices(): Promise<number> {
  try {
    const res = await authClient.revokeAllOtherDevices({});
    return res.revokedCount;
  } catch (err) {
    throw new Error(mapAuthError(err), { cause: err });
  }
}

export async function getRecoveryBundle(email: string) {
  try {
    const res = await authClient.getRecoveryBundle({ email });
    return {
      recoveryEncryptedKeyBundle: res.recoveryEncryptedKeyBundle,
      recoveryKeyBundleIv: res.recoveryKeyBundleIv,
    };
  } catch (err) {
    throw new Error(mapAuthError(err), { cause: err });
  }
}

export async function recoverAccount(
  params: {
    email: string;
    newAuthKey: Uint8Array;
    newSalt: Uint8Array;
    newEncryptedKeyBundle: Uint8Array;
    newKeyBundleIv: Uint8Array;
    newRecoveryEncryptedKeyBundle: Uint8Array;
    newRecoveryKeyBundleIv: Uint8Array;
    recoveryVerifier?: Uint8Array;
    newRecoveryVerifier?: Uint8Array;
  },
  opts?: { deferAuth?: boolean; expectedOwner?: string },
) {
  const store = useAuthStore.getState();
  const expected = opts?.expectedOwner ?? boundOwner();
  store.setError(null);
  store.setLoading(true);
  try {
    const res = await authClient.recoverAccount(params);
    if (res.user && !opts?.deferAuth) {
      await store.setAuth(
        res.accessToken,
        res.refreshToken,
        toStoredUser(res.user),
        expected,
      );
    }
    return res;
  } catch (err) {
    if (useAuthStore.getState().owner === expected)
      store.setError(mapAuthError(err));
    throw err;
  } finally {
    if (useAuthStore.getState().owner === expected) store.setLoading(false);
  }
}

/** How long logout waits for the server before finishing without it. */
export const LOGOUT_NOTIFY_TIMEOUT_MS = 5_000;

export async function logout() {
  // Notify the server to invalidate the session (revoke refresh tokens and
  // block the device's access tokens). This is best-effort: local state is
  // cleared whether the call fails or never answers, so logout can't fail or
  // hang. If the server can't block the device right away, it retries that
  // itself (see deviceBlockRetrier in the auth service).
  const { owner, accessToken, clearAuth } = useAuthStore.getState();
  if (!owner || !accessToken) return;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), LOGOUT_NOTIFY_TIMEOUT_MS);
  const notification = fetch(`${getBaseUrl()}/meza.v1.AuthService/Logout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      Authorization: `Bearer ${accessToken}`,
    },
    body: '{}',
    signal: abort.signal,
  })
    .catch(() => {})
    .finally(() => clearTimeout(timer));
  const close = clearAuth(owner);
  await Promise.all([
    close,
    notification,
    unsubscribePush(LOGOUT_NOTIFY_TIMEOUT_MS),
  ]);
}

// Every local loss of authority (including a foreign replacement) gets the
// same synchronous disconnect. Shared erasure belongs to the committed CAS.
useAuthStore.subscribe((state, previous) => {
  if (!previous.isAuthenticated || state.isAuthenticated) return;
  clearMediaToken();
  useFederationStore.getState().reset();
  useAudioSettingsStore.getState().reset(true);
  useNotificationSettingsStore.getState().reset(true);
  useStreamSettingsStore.getState().reset(true);
  useKeybindOverridesStore.getState().resetAll(true);
  useLayoutPreferencesStore.getState().reset();
  disconnect();
  disconnectAllSpokes();

  useVoiceStore.getState().disconnect();
  useVoiceParticipantsStore.getState().clearAll();
  useServerStore.getState().reset();
  clearCachedFetches();
  useUsersStore.setState({ profiles: {}, profileFetchedAt: {} });
  appliedProfileSeq.clear();
  useChannelStore.getState().reset();
  useChannelGroupStore.getState().reset();
  useMessageStore.getState().reset();
  useOutboxStore.getState().reset();
  usePresenceStore.getState().reset();
  useTypingStore.getState().reset();
  useRoleStore.getState().reset();
  useMemberStore.getState().reset();
  useEmojiStore.getState().reset();
  usePermissionOverrideStore.getState().reset();
  usePinStore.getState().reset();
  // Spaces: listings carry names; decrypted previews are released by the
  // pane when the store empties.
  useSpaceStore.getState().reset();
  clearSpaceResolveCache();
  useReactionStore.getState().reset();
  useReadStateStore.getState().reset();
  useNotificationPrefsStore.getState().reset();
  useDMStore.getState().reset();
  useGatewayStore.getState().reset();
  useSoundStore.getState().reset();
  useBlockStore.getState().reset();
  useFriendStore.getState().reset();
});
