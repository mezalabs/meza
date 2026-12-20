import { type MessageState, MessageType } from '@meza/core';
import { describe, expect, it } from 'vitest';
import { groupJoinMessages } from './joinGroups.ts';

type Message = MessageState['byChannel'][string][number];

const join = (id: string, secs: number) =>
  ({
    id,
    type: MessageType.MEMBER_JOIN,
    encryptedContent: new TextEncoder().encode(
      JSON.stringify({ user_id: `user-${id}` }),
    ),
    createdAt: { seconds: BigInt(secs), nanos: 0 },
  }) as unknown as Message;

describe('groupJoinMessages', () => {
  const joins = [join('a', 0), join('b', 60), join('c', 120), join('d', 180)];

  it('folds joins close together into the first one', () => {
    const { joinGroups, hiddenIds } = groupJoinMessages(joins);
    expect([...joinGroups.keys()]).toEqual(['a']);
    expect([...hiddenIds]).toEqual(['b', 'c', 'd']);
  });

  it('starts a new group after the last message read', () => {
    const { joinGroups, hiddenIds } = groupJoinMessages(joins, 'b');
    expect(joinGroups.get('a')?.userIds).toEqual(['user-a', 'user-b']);
    expect(joinGroups.get('c')?.userIds).toEqual(['user-c', 'user-d']);
    expect([...hiddenIds]).toEqual(['b', 'd']);
  });

  it('shows a single new join after a group on its own', () => {
    const { joinGroups, hiddenIds } = groupJoinMessages(joins, 'c');
    expect(joinGroups.has('d')).toBe(false);
    expect(hiddenIds.has('d')).toBe(false);
  });
});
