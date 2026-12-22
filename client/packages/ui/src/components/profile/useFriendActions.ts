import {
  acceptFriendRequest,
  cancelFriendRequest,
  declineFriendRequest,
  listFriendRequests,
  listFriends,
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

/** Each action, and the lists it changes, read again after. */
const ACTIONS: Record<
  FriendAction,
  { send: (userId: string) => Promise<unknown>; reread: () => Promise<unknown> }
> = {
  // A request may be accepted at once (they had asked you): both lists.
  add: {
    send: (userId) => sendFriendRequest({ userId }),
    reread: () => Promise.all([listFriends(), listFriendRequests()]),
  },
  cancel: { send: cancelFriendRequest, reread: listFriendRequests },
  accept: {
    send: acceptFriendRequest,
    reread: () => Promise.all([listFriends(), listFriendRequests()]),
  },
  decline: { send: declineFriendRequest, reread: listFriendRequests },
  remove: { send: removeFriend, reread: listFriends },
};

/**
 * Friend actions on one person. Each reads the lists it changed again: the
 * server sends no event for your own request, so without it "Add friend"
 * would stay on screen after it worked.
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
      await ACTIONS[action].send(userId);
      await ACTIONS[action].reread().catch(() => {});
    } catch {
      setError(FAILURE[action]);
    } finally {
      setBusy(null);
    }
  }

  return { relationship, busy, error, run };
}
