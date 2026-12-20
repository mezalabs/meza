import { beforeEach, describe, expect, it } from 'vitest';
import { useReadStateStore } from './read-state.ts';

const store = () => useReadStateStore.getState();

beforeEach(() => store().reset());

describe('applyServerReadState', () => {
  it('ignores a late answer about an older message', () => {
    store().updateReadState('ch', '02', 0);
    store().applyServerReadState('ch', '01', 1);
    expect(store().byChannel.ch).toMatchObject({
      lastReadMessageId: '02',
      unreadCount: 0,
    });
  });

  it('applies the same and newer messages', () => {
    store().incrementUnread('ch');
    store().applyServerReadState('ch', '01', 0);
    expect(store().getUnreadCount('ch')).toBe(0);
    store().applyServerReadState('ch', '01', 3);
    expect(store().getUnreadCount('ch')).toBe(3);
    store().applyServerReadState('ch', '02', 1);
    expect(store().getUnreadCount('ch')).toBe(1);
  });
});

describe('removeChannels', () => {
  it('drops them from the totals', () => {
    store().incrementUnreadWithMention('gone');
    store().incrementUnread('kept');
    store().removeChannels(['gone']);
    expect(store().getTotalUnreadCount()).toBe(1);
    expect(store().getTotalMentionOrDmCount()).toBe(0);
  });
});
