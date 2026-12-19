import {
  getProfile,
  useAuthStore,
  useMemberStore,
  useUsersStore,
} from '@meza/core';
import { useEffect } from 'react';

/**
 * A user's display name from the stores, or undefined if none has it.
 *
 * Lookup order:
 * 1. Member store nickname (already server-enriched: nickname → display_name → username)
 * 2. Auth store (current user's displayName or username)
 * 3. Users store (cached profile displayName or username)
 */
export function findDisplayName(
  userId: string,
  serverId?: string,
): string | undefined {
  if (serverId) {
    const members = useMemberStore.getState().byServer[serverId];
    const member = members?.find((m) => m.userId === userId);
    if (member?.nickname) return member.nickname;
  }

  const authUser = useAuthStore.getState().user;
  if (authUser?.id === userId) {
    return authUser.displayName || authUser.username;
  }

  const cached = useUsersStore.getState().profiles[userId];
  return cached?.displayName || cached?.username || undefined;
}

/**
 * Resolve a user ID to a human-readable display name (non-hook version),
 * or the start of the ID as a last resort.
 */
export function resolveDisplayName(userId: string, serverId?: string): string {
  return findDisplayName(userId, serverId) ?? userId.slice(0, 8);
}

/** Track in-flight fetches so we don't fire duplicate requests. */
const fetchingProfiles = new Set<string>();
/** How long a profile that failed to load (no such user) isn't retried. */
const PROFILE_RETRY_MS = 60_000;

/** Fetch a profile no store has; its arrival re-renders what reads it. */
export function fetchMissingProfile(userId: string): void {
  if (fetchingProfiles.has(userId)) return;
  fetchingProfiles.add(userId);
  getProfile(userId).then(
    () => fetchingProfiles.delete(userId),
    () => setTimeout(() => fetchingProfiles.delete(userId), PROFILE_RETRY_MS),
  );
}

/**
 * React hook version of findDisplayName — subscribes to store changes.
 *
 * When no cached profile exists, triggers a background fetch so the
 * component re-renders with the real display name once it arrives.
 */
export function useFoundDisplayName(
  userId: string,
  serverId?: string,
): string | undefined {
  const memberNickname = useMemberStore((s) => {
    if (!serverId) return undefined;
    const members = s.byServer[serverId];
    return members?.find((m) => m.userId === userId)?.nickname;
  });

  const authName = useAuthStore((s) => {
    if (s.user?.id !== userId) return undefined;
    return s.user.displayName || s.user.username;
  });

  const cachedName = useUsersStore((s) => {
    const profile = s.profiles[userId];
    if (!profile) return undefined;
    return profile.displayName || profile.username;
  });

  const resolved = memberNickname || authName || cachedName;

  // Lazily fetch the profile when it's not in any store yet.
  useEffect(() => {
    if (!resolved && userId) fetchMissingProfile(userId);
  }, [userId, resolved]);

  return resolved || undefined;
}

/** useFoundDisplayName, or the start of the ID while there is no name. */
export function useDisplayName(userId: string, serverId?: string): string {
  return useFoundDisplayName(userId, serverId) ?? userId.slice(0, 8);
}
