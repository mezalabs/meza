import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type { LoginMaterial } from '../auth/boundary-storage.ts';
import {
  type Active,
  OriginOwnership,
  type Snapshot,
} from '../auth/ownership.ts';
import { getApiOrigin } from '../utils/platform.ts';
import { useFederationStore } from './federation.ts';

/** Known social platform identifiers, matching the proto comment on UserConnection.platform. */
export type ConnectionPlatform =
  | 'github'
  | 'twitter'
  | 'twitch'
  | 'youtube'
  | 'linkedin'
  | 'website'
  | 'steam'
  | 'spotify'
  | 'reddit'
  | 'other';

/** Display labels for each platform. */
export const PLATFORM_LABELS: Record<ConnectionPlatform, string> = {
  github: 'GitHub',
  twitter: 'Twitter',
  twitch: 'Twitch',
  youtube: 'YouTube',
  linkedin: 'LinkedIn',
  website: 'Website',
  steam: 'Steam',
  spotify: 'Spotify',
  reddit: 'Reddit',
  other: 'Other',
};

/**
 * Plain serializable subset of the proto User — avoids storing protobuf
 * Message instances in localStorage (they don't survive JSON round-trips).
 */
export interface StoredUserConnection {
  platform: ConnectionPlatform;
  url: string;
  label: string;
}

export interface StoredUser {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string;
  emojiScale: number;
  bio: string;
  pronouns: string;
  bannerUrl: string;
  themeColorPrimary: string;
  themeColorSecondary: string;
  simpleMode: boolean;
  dmPrivacy: string;
  friendRequestPrivacy: string;
  profilePrivacy: string;
  connections: StoredUserConnection[];
  createdAt: string;
}

export interface AuthState {
  owner: string | null;
  revision: number;
  pairRevision: number;
  hydrated: boolean;
  closing: boolean;
  /** In-memory login boundary; ordinary token rotation stays in the same session. */
  sessionGeneration: number;
  accessToken: string | null;
  refreshToken: string | null;
  user: StoredUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
}

export interface AuthActions {
  setAuth: (
    accessToken: string,
    refreshToken: string,
    user: StoredUser,
    expectedOwner: string,
    material?: LoginMaterial,
  ) => Promise<string>;
  clearAuth: (owner: string) => Promise<void>;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
}

export function repository() {
  return new OriginOwnership(getApiOrigin());
}
export function boundOwner() {
  const { owner } = useAuthStore.getState();
  if (!owner) throw new Error('Session unavailable. Reload to sign in.');
  return owner;
}
// The IDB auth transaction cannot include a FlexSearch database. New indexes
// use an owner-specific name; erase only the retired owner's (and never reused
// pre-upgrade) namespace. Lack of enumeration is not authority for a wildcard.
// A delete completes once the retired login's search worker has closed its
// connections, which the auth subscriber does right after publishing.
async function eraseClosedIndexes(owner: string) {
  try {
    const names = (await indexedDB.databases())
      .map((db) => db.name)
      .filter(
        (name): name is string =>
          !!name &&
          (name.startsWith(`flexsearch:meza-index-${owner}-`) ||
            name.startsWith('flexsearch:meza-search-')),
      );
    await Promise.allSettled(
      names.map(
        (name) =>
          new Promise<void>((resolve) => {
            const req = indexedDB.deleteDatabase(name);
            req.onsuccess = req.onerror = () => resolve();
          }),
      ),
    );
  } catch {
    /* enumeration unavailable on older webviews */
  }
}
let erasing: Promise<void> = Promise.resolve();
/**
 * Wait (bounded) for the retired login's search indexes to be deleted, so a
 * logout or account switch returns with them gone. A delete still blocked
 * after the bound (another tab holding a connection) finishes on its own.
 */
export async function settleIndexErasure(timeoutMs = 3000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    erasing,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}
export function publishAuth(expected: string | null, snapshot: Snapshot) {
  const state = useAuthStore.getState();
  if (state.owner !== expected) throw new Error('Session superseded');
  if (state.owner === snapshot.owner && state.revision >= snapshot.revision)
    return;
  if (expected !== null && expected !== snapshot.owner)
    erasing = eraseClosedIndexes(expected);
  if (expected !== snapshot.owner && snapshot.status === 'active')
    useFederationStore.getState().restore(snapshot.directory ?? {});
  const active = snapshot.status === 'active' ? snapshot.tuple : null;
  useAuthStore.setState({
    owner: snapshot.owner,
    revision: snapshot.revision,
    pairRevision: snapshot.pairRevision,
    sessionGeneration:
      state.sessionGeneration + Number(expected !== snapshot.owner),
    hydrated: true,
    closing: false,
    isLoading: expected === snapshot.owner ? state.isLoading : false,
    accessToken: active?.accessToken ?? null,
    refreshToken: active?.refreshToken ?? null,
    user: active ? JSON.parse(active.userJson) : null,
    isAuthenticated: !!active,
    error:
      snapshot.status === 'recovery'
        ? 'Session could not be restored. Sign in again.'
        : null,
  });
}
/** Memory only. Never erase shared storage on evidence from an old request. */
export function detachAuth(
  owner: string,
  message = 'Session changed. Reload to sign in.',
) {
  const s = useAuthStore.getState();
  if (s.owner !== owner || !s.isAuthenticated) return;
  useAuthStore.setState({
    sessionGeneration: s.sessionGeneration + 1,
    accessToken: null,
    refreshToken: null,
    user: null,
    isAuthenticated: false,
    error: message,
  });
}
export async function hydrateAuth() {
  if (useAuthStore.getState().hydrated) return;
  const snapshot = await repository().restore();
  if (!useAuthStore.getState().hydrated) publishAuth(null, snapshot);
}
/** Non-mutating check for best-effort device cleanup after an explicit logout. */
export async function isClosedBoundary(owner: string) {
  const state = await repository().restore();
  return (
    state.owner === owner &&
    state.status === 'signed-out' &&
    useAuthStore.getState().owner === owner
  );
}
export function assertAttached(owner: string) {
  const s = useAuthStore.getState();
  if (s.owner !== owner || !s.isAuthenticated)
    throw new Error('Session superseded');
}
export async function currentAuth(owner: string): Promise<Active> {
  assertAttached(owner);
  try {
    const active = await repository().current(owner);
    assertAttached(owner);
    publishAuth(owner, active);
    assertAttached(owner);
    return active;
  } catch (e) {
    detachAuth(owner);
    throw e;
  }
}
export const useAuthStore = create<AuthState & AuthActions>()(
  immer((set) => ({
    owner: null,
    revision: 0,
    pairRevision: 0,
    hydrated: false,
    closing: false,
    sessionGeneration: 0,
    accessToken: null,
    refreshToken: null,
    user: null,
    isAuthenticated: false,
    isLoading: false,
    error: null,
    setAuth: async (
      accessToken,
      refreshToken,
      user,
      expectedOwner,
      material,
    ) => {
      if (boundOwner() !== expectedOwner) throw new Error('Session superseded');
      detachAuth(expectedOwner, 'Switching session…');
      const active = await repository().replace(
        expectedOwner,
        { accessToken, refreshToken, userJson: JSON.stringify(user) },
        material,
      );
      publishAuth(expectedOwner, active);
      await settleIndexErasure();
      return active.owner;
    },
    clearAuth: async (owner) => {
      assertAttached(owner);
      set({ closing: true });
      detachAuth(owner, 'Signing out…');
      try {
        publishAuth(owner, await repository().closeOwned(owner));
      } catch (e) {
        if (useAuthStore.getState().owner === owner)
          set({
            closing: false,
            error: 'Session could not be closed. Reload to check sign-out.',
          });
        throw e;
      }
      await settleIndexErasure();
    },
    setLoading: (loading) => {
      set((state) => {
        state.isLoading = loading;
      });
    },

    setError: (error) => {
      set((state) => {
        state.error = error;
        state.isLoading = false;
      });
    },
  })),
);
