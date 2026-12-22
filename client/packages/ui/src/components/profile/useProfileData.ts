import {
  getFreshProfile,
  getMutualFriends,
  getMutualServers,
  getPresence,
  getProfile,
  getUserVoiceActivity,
  ProfileNotFoundError,
  type StoredServer,
  type StoredUser,
  useAuthStore,
  useBlockStore,
  useUsersStore,
  type VoiceActivity,
} from '@meza/core';
import { useEffect, useRef, useState } from 'react';

/** Why there is no profile to show; null while it loads or once it has. */
export type ProfileProblem = 'error' | 'not-found' | null;

/**
 * A person's profile from the store, fetched if it isn't fresh. A
 * userUpdate (identity only) marks it stale while it's on screen, and that
 * refetches it too. `retry` asks the server again after a failure.
 */
export function useProfile(userId: string) {
  const profile = useUsersStore((s) => s.profiles[userId]) ?? null;
  const fetched = useUsersStore(
    (s) => s.profileFetchedAt[userId] !== undefined,
  );
  const [problem, setProblem] = useState<ProfileProblem>(null);
  const [attempt, setAttempt] = useState(0);

  // Per user and per retry, not per profile change: the fetch lands in the
  // store, which re-renders this anyway.
  useEffect(() => {
    let live = true;
    setProblem(null);
    (attempt === 0 ? getFreshProfile(userId) : getProfile(userId)).catch(
      (err) => {
        if (!live) return;
        if (err instanceof ProfileNotFoundError) setProblem('not-found');
        // A stale profile still beats an error.
        else if (!useUsersStore.getState().profiles[userId])
          setProblem('error');
      },
    );
    return () => {
      live = false;
    };
  }, [userId, attempt]);

  const wasFetchedRef = useRef(fetched);
  useEffect(() => {
    if (wasFetchedRef.current && !fetched) getProfile(userId).catch(() => {});
    wasFetchedRef.current = fetched;
  }, [userId, fetched]);

  return { profile, problem, retry: () => setAttempt((n) => n + 1) };
}

// One empty list, so resetting what's already empty doesn't re-render.
const NONE: never[] = [];

/**
 * What a profile shows beside the profile itself: presence, voice activity,
 * mutual servers and, when asked, mutual friends. Skipped for yourself and
 * across a block. Recent answers are reused, so the full profile opened
 * from the card doesn't ask again.
 */
export function useProfileExtras(
  userId: string,
  { withMutualFriends = false } = {},
) {
  const isOwn = useAuthStore((s) => s.user?.id === userId);
  const isBlocked = useBlockStore((s) => s.isBlocked(userId));
  const [voiceActivity, setVoiceActivity] = useState<VoiceActivity[]>(NONE);
  const [mutualServers, setMutualServers] = useState<StoredServer[]>(NONE);
  const [mutualFriends, setMutualFriends] = useState<StoredUser[]>(NONE);

  useEffect(() => {
    getPresence(userId, { maxAgeMs: 30_000 }).catch(() => {});
  }, [userId]);

  const withMutuals = !isOwn && !isBlocked;
  useEffect(() => {
    setVoiceActivity(NONE);
    setMutualServers(NONE);
    setMutualFriends(NONE);
    if (!withMutuals) return;
    let live = true;
    getUserVoiceActivity(userId, { maxAgeMs: 15_000 })
      .then((va) => live && setVoiceActivity(va))
      .catch(() => {});
    getMutualServers(userId, { maxAgeMs: 60_000 })
      .then((ms) => live && setMutualServers(ms))
      .catch(() => {});
    if (withMutualFriends) {
      getMutualFriends(userId, { maxAgeMs: 60_000 })
        .then((mf) => live && setMutualFriends(mf))
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [userId, withMutuals, withMutualFriends]);

  return { isOwn, isBlocked, voiceActivity, mutualServers, mutualFriends };
}
