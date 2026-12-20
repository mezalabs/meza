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

describe('mention count from the server', () => {
  const ch = () => store().byChannel.ch;
  const ready = (unreadCount: number, mentionCount?: number) =>
    store().setReadStates([
      { channelId: 'ch', lastReadMessageId: '01', unreadCount, mentionCount },
    ]);

  it('is known after a reload, with nothing counted live', () => {
    ready(5, 2);
    expect(ch()).toMatchObject({ unreadCount: 5, mentionOrDmCount: 2 });
    expect(store().getTotalMentionOrDmCount()).toBe(2);
  });

  it('replaces the live count, then grows with it', () => {
    store().incrementUnreadWithMention('ch');
    store().incrementUnreadWithMention('ch');
    ready(3, 0);
    expect(ch()?.mentionOrDmCount).toBe(0);
    store().incrementUnreadWithMention('ch');
    store().applyServerReadState('ch', '02', 4, 3);
    expect(ch()?.mentionOrDmCount).toBe(3);
  });

  it('missing is not zero: the live count stays', () => {
    store().incrementUnreadWithMention('ch');
    ready(2);
    expect(ch()?.mentionOrDmCount).toBe(1);
    store().applyServerReadState('ch', '02', 1);
    expect(ch()?.mentionOrDmCount).toBe(1);
  });

  it('is gone once the channel is read, and a late answer does not bring it back', () => {
    ready(5, 2);
    store().updateReadState('ch', '03', 0);
    store().applyServerReadState('ch', '02', 1, 1);
    expect(ch()).toMatchObject({ unreadCount: 0, mentionOrDmCount: 0 });
  });
});
