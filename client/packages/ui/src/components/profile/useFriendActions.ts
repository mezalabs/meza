import {
  acceptFriendRequest,
  cancelFriendRequest,
  declineFriendRequest,
  type FriendRequestEntry,
  removeFriend,
  type StoredUser,
  sendFriendRequest,
  type User,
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

/** The friend list keeps proto Users; a profile has the fields it shows. */
function asUser(profile: StoredUser): User {
  return profile as unknown as User;
}

/**
 * Friend actions on one person, with the friend store kept in step: the
 * server sends the sender no event for their own request, so without this
 * "Add Friend" would stay on screen after it worked.
 */
export function useFriendActions(userId: string, profile: StoredUser | null) {
  const relationship = useFriendStore((s) => s.getRelationship(userId));
  const [busy, setBusy] = useState<FriendAction | null>(null);
  const [error, setError] = useState('');

  async function run(action: FriendAction) {
    if (busy) return;
    setBusy(action);
    setError('');
    const friends = useFriendStore.getState();
    try {
      switch (action) {
        case 'add': {
          const res = await sendFriendRequest({ userId });
          if (!profile) break;
          if (res.autoAccepted) friends.acceptFriend(asUser(profile));
          else
            friends.addOutgoingRequest({
              user: asUser(profile),
              direction: 'outgoing',
              createdAt: new Date().toISOString(),
            } as unknown as FriendRequestEntry);
          break;
        }
        case 'cancel':
          await cancelFriendRequest(userId);
          friends.removeOutgoingRequest(userId);
          break;
        case 'accept':
          await acceptFriendRequest(userId);
          if (profile) friends.acceptFriend(asUser(profile));
          break;
        case 'decline':
          await declineFriendRequest(userId);
          friends.removeIncomingRequest(userId);
          break;
        case 'remove':
          await removeFriend(userId);
          friends.removeFriend(userId);
          break;
      }
    } catch {
      setError(FAILURE[action]);
    } finally {
      setBusy(null);
    }
  }

  return { relationship, busy, error, run };
}
