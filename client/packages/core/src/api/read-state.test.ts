import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useReadStateStore } from '../store/read-state.ts';

const ackMessage = vi.hoisted(() => vi.fn());
vi.mock('./chat.ts', () => ({ ackMessage }));

import { markChannelRead, markMessagesRead } from './read-state.ts';

const fail = (code: Code) =>
  new Error('mapped', { cause: new ConnectError('x', code) });
const unread = () => useReadStateStore.getState().getUnreadCount('ch');

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  ackMessage.mockReset().mockResolvedValue(undefined);
  useReadStateStore.getState().reset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('markChannelRead', () => {
  it('clears a channel whose messages were never loaded', () => {
    useReadStateStore
      .getState()
      .setReadStates([
        { channelId: 'ch', lastReadMessageId: '01', unreadCount: 4 },
      ]);
    markChannelRead('ch');
    expect(unread()).toBe(0);
    expect(ackMessage).toHaveBeenCalledWith('ch', '');
  });

  it('does not retry over messages that arrived since', async () => {
    ackMessage.mockRejectedValueOnce(fail(Code.Unavailable));
    markChannelRead('ch');
    await vi.advanceTimersByTimeAsync(1_000);
    useReadStateStore.getState().incrementUnread('ch');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ackMessage).toHaveBeenCalledTimes(1);
    expect(unread()).toBe(1);
  });
});

describe('markMessagesRead', () => {
  it('tries again after a passing failure', async () => {
    ackMessage.mockRejectedValueOnce(fail(Code.Unavailable));
    markMessagesRead('ch', '01');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ackMessage.mock.calls).toEqual([
      ['ch', '01'],
      ['ch', '01'],
    ]);
  });

  it('gives way to a later acknowledgement', async () => {
    ackMessage.mockRejectedValueOnce(fail(Code.Unavailable));
    markMessagesRead('ch', '01');
    markMessagesRead('ch', '02');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ackMessage.mock.calls).toEqual([
      ['ch', '01'],
      ['ch', '02'],
    ]);
  });

  it('does not repeat what the server refused', async () => {
    ackMessage.mockRejectedValue(fail(Code.PermissionDenied));
    markMessagesRead('ch', '01');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ackMessage).toHaveBeenCalledTimes(1);
  });
});
