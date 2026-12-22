import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type { StoredUser } from './auth.ts';

export interface UsersState {
  profiles: Record<string, StoredUser>;
  /** Epoch ms when each profile was last fetched from the server. */
  profileFetchedAt: Record<string, number>;
}

export interface UsersActions {
  setProfile: (userId: string, profile: StoredUser) => void;
  /**
   * Merge broadcast-safe profiles (ListMembers, USER_UPDATE; see
   * publicUserToStored) in a single immer produce. They are partial, so they
   * never count as a fetch: see mergePublicProfile.
   */
  mergePublicProfiles: (profiles: StoredUser[], opts?: MergeOptions) => void;
  getProfile: (userId: string) => StoredUser | undefined;
  /** Returns true if the cached profile is fresh (fetched within `ttlMs`). */
  isProfileFresh: (userId: string, ttlMs: number) => boolean;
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

    mergePublicProfiles: (profiles, opts) => {
      set((state) => {
        for (const profile of profiles) {
          state.profiles[profile.id] = mergePublicProfile(
            state.profiles[profile.id],
            profile,
            opts,
          );
          // A PublicUser has no connections or createdAt, and a limited one
          // may be out of date for a viewer who can see more: the next
          // reader asks GetProfile.
          delete state.profileFetchedAt[profile.id];
        }
      });
    },

    getProfile: (userId) => {
      return get().profiles[userId];
    },

    isProfileFresh: (userId, ttlMs) => {
      const fetchedAt = get().profileFetchedAt[userId];
      return fetchedAt != null && Date.now() - fetchedAt < ttlMs;
    },
  })),
);

export interface MergeOptions {
  /**
   * The source answered for this viewer (ListMembers), so a limited profile
   * means hidden from them: what was held is dropped, not kept. A broadcast
   * or identity-only list is limited for everyone and keeps it.
   */
  forViewer?: boolean;
}

/**
 * Lay a broadcast-safe profile over the one already held. Identity always
 * comes from `incoming`. The extended fields do only when it carries them:
 * a limited one withheld them, so what is held stays. Settings, connections
 * and createdAt are never in a PublicUser and always stay.
 */
export function mergePublicProfile(
  existing: StoredUser | undefined,
  incoming: StoredUser,
  { forViewer = false }: MergeOptions = {},
): StoredUser {
  if (!existing) return incoming;
  // Hidden from this viewer: nothing held survives, and the flag says so.
  if (forViewer && incoming.profileLimited) return incoming;
  const merged: StoredUser = {
    ...existing,
    id: incoming.id,
    username: incoming.username,
    displayName: incoming.displayName,
    avatarUrl: incoming.avatarUrl,
  };
  if (!incoming.profileLimited) {
    merged.bio = incoming.bio;
    merged.pronouns = incoming.pronouns;
    merged.bannerUrl = incoming.bannerUrl;
    merged.themeColorPrimary = incoming.themeColorPrimary;
    merged.themeColorSecondary = incoming.themeColorSecondary;
    merged.profileLimited = false;
  }
  return merged;
}
