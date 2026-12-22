import {
  acceptFriendRequest,
  cancelFriendRequest,
  declineFriendRequest,
  refreshFriends,
  removeFriend,
  sendFriendRequest,
  useFriendStore,
} from '@meza/core';
import { useState } from 'react';

export type FriendAction = 'add' | 'cancel' | 'accept' | 'decline' | 'remove';

const FAILURE: Record<FriendAction, string> = {
  add: 'Couldn’t send the friend request.',
  cancel: 'Couldn’t cancel the friend request.',
  accept: 'Couldn’t accept the friend request.',
  decline: 'Couldn’t decline the friend request.',
  remove: 'Couldn’t remove this friend.',
};

const ACTIONS: Record<FriendAction, (userId: string) => Promise<unknown>> = {
  add: (userId) => sendFriendRequest({ userId }),
  cancel: cancelFriendRequest,
  accept: acceptFriendRequest,
  decline: declineFriendRequest,
  remove: removeFriend,
};

/**
 * Friend actions on one person. Each reads the friend lists again after, as
 * the person menu does: the server sends no event for your own request, so
 * without it "Add friend" would stay on screen after it worked.
 */
export function useFriendActions(userId: string) {
  const relationship = useFriendStore((s) => s.getRelationship(userId));
  const [busy, setBusy] = useState<FriendAction | null>(null);
  const [error, setError] = useState('');

  async function run(action: FriendAction) {
    if (busy) return;
    setBusy(action);
    setError('');
    try {
      await ACTIONS[action](userId);
      await refreshFriends().catch(() => {});
    } catch {
      setError(FAILURE[action]);
    } finally {
      setBusy(null);
    }
  }

  return { relationship, busy, error, run };
}
