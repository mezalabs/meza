import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type { StoredUser } from './auth.ts';

export interface UsersState {
  profiles: Record<string, StoredUser>;
  /** Epoch ms when each profile was last fetched from the server. */
  profileFetchedAt: Record<string, number>;
}

/** How long a fetched profile is shown without asking the server again. */
export const PROFILE_MAX_AGE_MS = 300_000;

/** Who someone is: all a broadcast or a DM list says about them. */
export type Identity = Pick<
  StoredUser,
  'id' | 'username' | 'displayName' | 'avatarUrl'
>;

export interface UsersActions {
  setProfile: (userId: string, profile: StoredUser) => void;
  /**
   * Take new names and avatars (USER_UPDATE, DM lists). The rest of what is
   * held stays, but the profile counts as stale: something may have changed
   * that the next reader must ask GetProfile for, which applies visibility.
   */
  mergeIdentities: (users: Identity[]) => void;
  /**
   * Take ListMembers' profiles, which the server cut for this viewer. A
   * limited one is hidden from them, so nothing held survives it.
   */
  mergeMemberProfiles: (profiles: StoredUser[]) => void;
  /** What may be seen of them changed (a block): ask GetProfile again. */
  markProfileStale: (userId: string) => void;
  getProfile: (userId: string) => StoredUser | undefined;
  /** Whether a GetProfile fetched it within `ttlMs`. */
  isProfileFresh: (userId: string, ttlMs?: number) => boolean;
}

export const useUsersStore = create<UsersState & UsersActions>()(
  immer((set, get) => ({
    profiles: {},
    profileFetchedAt: {},

    setProfile: (userId, profile) => {
      set((state) => {
        state.profiles[userId] = profile;
        state.profileFetchedAt[userId] = Date.now();
      });
    },

    mergeIdentities: (users) => {
      set((state) => {
        for (const user of users) {
          state.profiles[user.id] = withIdentity(state.profiles[user.id], user);
          delete state.profileFetchedAt[user.id];
        }
      });
    },

    mergeMemberProfiles: (profiles) => {
      set((state) => {
        for (const profile of profiles) {
          const existing = state.profiles[profile.id];
          // Hidden before, visible now: the held copy lacks connections and
          // createdAt, so the next reader must ask GetProfile for them.
          if (existing?.profileLimited && !profile.profileLimited) {
            delete state.profileFetchedAt[profile.id];
          }
          state.profiles[profile.id] = mergeMemberProfile(existing, profile);
        }
      });
    },

    markProfileStale: (userId) => {
      set((state) => {
        delete state.profileFetchedAt[userId];
      });
    },

    getProfile: (userId) => {
      return get().profiles[userId];
    },

    isProfileFresh: (userId, ttlMs = PROFILE_MAX_AGE_MS) => {
      const fetchedAt = get().profileFetchedAt[userId];
      return fetchedAt != null && Date.now() - fetchedAt < ttlMs;
    },
  })),
);

/** `existing` with `user`'s name and avatar, or just those if none is held. */
export function withIdentity(
  existing: StoredUser | undefined,
  user: Identity,
): StoredUser {
  const identity = {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
  };
  if (existing) return { ...existing, ...identity };
  return {
    ...identity,
    emojiScale: 1,
    bio: '',
    pronouns: '',
    bannerUrl: '',
    themeColorPrimary: '',
    themeColorSecondary: '',
    simpleMode: false,
    dmPrivacy: '',
    friendRequestPrivacy: '',
    profilePrivacy: '',
    connections: [],
    createdAt: '',
  };
}

/**
 * Lay a member-list profile over the one held. A limited one is hidden from
 * this viewer and replaces it whole. A full one brings the extended fields;
 * connections and createdAt, which a PublicUser never carries, stay.
 */
export function mergeMemberProfile(
  existing: StoredUser | undefined,
  incoming: StoredUser,
): StoredUser {
  if (!existing || incoming.profileLimited) return incoming;
  return {
    ...incoming,
    connections: existing.connections,
    createdAt: existing.createdAt,
  };
}
