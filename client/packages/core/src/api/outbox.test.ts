import { Code, ConnectError } from '@connectrpc/connect';
import type { Message } from '@meza/gen/meza/v1/models_pb.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGatewayStore } from '../store/gateway.ts';
import { useMessageStore } from '../store/messages.ts';
import { useOutboxStore } from '../store/outbox.ts';
import { useToastStore } from '../store/toasts.ts';

const { mockClient, postMessage, keys } = vi.hoisted(() => ({
  mockClient: { getMessages: vi.fn() },
  postMessage: vi.fn(),
  keys: { has: true, fetch: vi.fn(async () => {}), count: 0 },
}));

vi.mock('@connectrpc/connect', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  createClient: vi.fn(() => mockClient),
}));
vi.mock('./client.ts', () => ({ transport: {} }));
vi.mock('./chat.ts', () => ({ postMessage }));
vi.mock('../crypto/index.ts', () => ({
  buildMessageContent: (text: string) => new TextEncoder().encode(text),
  hasChannelKey: () => keys.has,
  fetchAndCacheChannelKeys: keys.fetch,
  // Each encryption differs, as with a random nonce.
  encryptMessage: async () => {
    if (!keys.has) throw new Error('No channel key');
    return { keyVersion: 1, data: new Uint8Array([++keys.count, 9, 9]) };
  },
}));

import {
  deliverText,
  queueText,
  retryText,
  SEND_SLOW_MS,
  SEND_TIMEOUT_MS,
} from './outbox.ts';

const mentions = {
  mentionedUserIds: ['u2'],
  mentionedRoleIds: [],
  mentionEveryone: false,
};
const replyTo = { id: 'parent', authorId: 'u2' } as unknown as Message;
const queue = (text: string, channelId = 'c1') =>
  queueText({ channelId, text, mentions, replyTo });
const outbox = () => useOutboxStore.getState().messages;
const stored = (id: string, encryptedContent: Uint8Array) =>
  ({
    id,
    channelId: 'c1',
    authorId: 'me',
    encryptedContent,
    keyVersion: 1,
  }) as unknown as Message;
/** The ciphertext of the nth call to the server, from 0. */
const sentData = (n: number): Uint8Array =>
  postMessage.mock.calls[n][0].encryptedContent;
const offline = () =>
  ConnectError.from(new TypeError('Failed to fetch'), Code.Unknown);
const denied = () => new ConnectError('x', Code.PermissionDenied);

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  keys.has = true;
  keys.fetch.mockResolvedValue(undefined);
  mockClient.getMessages.mockResolvedValue({ messages: [], hasMore: false });
  useMessageStore.getState().reset();
  useOutboxStore.getState().reset();
  useToastStore.setState({ toasts: [] });
  useGatewayStore.setState({ viewedChannelIds: { c1: true } });
});
afterEach(() => vi.useRealTimers());

describe('sending text', () => {
  it('leaves nothing behind when it works, and never showed it', async () => {
    postMessage.mockResolvedValue({});
    const id = queue('hi');
    expect(outbox()[0].visible).toBe(false);
    await deliverText(id);
    expect(outbox()).toEqual([]);
    await vi.advanceTimersByTimeAsync(SEND_SLOW_MS);
    expect(outbox()).toEqual([]);
  });

  it.each([
    ['offline', offline(), /reach the server/, true],
    ['server error', new ConnectError('x', Code.Internal), /went wrong/, true],
    ['rate limit', new ConnectError('x', Code.ResourceExhausted), /fast/, true],
    [
      'no permission',
      new ConnectError('x', Code.PermissionDenied),
      /can’t send/,
      true,
    ],
    [
      'too long',
      new ConnectError('message content too large', Code.InvalidArgument),
      /too long/,
      false,
    ],
    [
      'reply gone',
      new ConnectError(
        'reply_to_id references a deleted message',
        Code.InvalidArgument,
      ),
      /replied to is gone/,
      false,
    ],
  ])('keeps the message: %s', async (_, err, reason, canRetry) => {
    postMessage.mockRejectedValue(err);
    await deliverText(queue('keep me'));
    expect(outbox()).toMatchObject([
      {
        channelId: 'c1',
        text: 'keep me',
        mentions,
        replyTo,
        status: 'failed',
        visible: true,
        canRetry,
      },
    ]);
    expect(outbox()[0].error).toMatch(reason);
  });

  it('keeps the message when the key is missing, and gets it on Retry', async () => {
    keys.has = false;
    await deliverText(queue('secret'));
    expect(outbox()[0].error).toMatch(/encryption key/);
    expect(postMessage).not.toHaveBeenCalled();

    keys.fetch.mockImplementation(async () => {
      keys.has = true;
    });
    postMessage.mockResolvedValue({});
    await retryText(outbox()[0].id);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(outbox()).toEqual([]);
  });

  it('shows a slow message, and gives up when no answer comes', async () => {
    postMessage.mockReturnValue(new Promise(() => {}));
    const done = deliverText(queue('slow'));
    await vi.advanceTimersByTimeAsync(SEND_SLOW_MS);
    expect(outbox()[0]).toMatchObject({ status: 'sending', visible: true });
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    await done;
    expect(outbox()[0].status).toBe('failed');
    expect(outbox()[0].error).toMatch(/too long to answer/);
    expect(postMessage.mock.calls[0][1].aborted).toBe(true);
  });

  it('says so when the channel is not on screen', async () => {
    postMessage.mockRejectedValue(offline());
    await deliverText(queue('here'));
    expect(useToastStore.getState().toasts).toEqual([]);
    await deliverText(queue('there', 'c2'));
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it('sends nothing after sign-out emptied the outbox', async () => {
    const id = queue('mine');
    useOutboxStore.getState().reset();
    await deliverText(id);
    expect(postMessage).not.toHaveBeenCalled();
  });
});

// A server that ignores nonces answers {} here, so these look first.
describe('retryText', () => {
  it('sends the same text, reply and mentions to the same channel', async () => {
    postMessage.mockRejectedValueOnce(
      new ConnectError('x', Code.ResourceExhausted),
    );
    postMessage.mockResolvedValueOnce({});
    await deliverText(queue('again'));
    await retryText(outbox()[0].id);

    // Refused outright, so there is nothing to look for first.
    expect(mockClient.getMessages).not.toHaveBeenCalled();
    expect(postMessage.mock.calls[1][0]).toMatchObject({
      channelId: 'c1',
      plaintext: new TextEncoder().encode('again'),
      replyToId: 'parent',
      mentionedUserIds: ['u2'],
    });
    expect(outbox()).toEqual([]);
  });

  it('sends once however often it is pressed', async () => {
    postMessage.mockRejectedValueOnce(
      new ConnectError('x', Code.ResourceExhausted),
    );
    postMessage.mockResolvedValue({});
    const id = queue('once');
    await deliverText(id);
    await Promise.all([retryText(id), retryText(id)]);
    expect(postMessage).toHaveBeenCalledTimes(2);
  });

  it('does not post again what the server stored without answering', async () => {
    useMessageStore.getState().addMessage('c1', stored('m1', new Uint8Array()));
    postMessage.mockRejectedValue(offline());
    await deliverText(queue('stored'));
    mockClient.getMessages
      .mockResolvedValueOnce({
        messages: [stored('m2', new Uint8Array([0, 9, 9]))],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        messages: [stored('m3', sentData(0))],
        hasMore: false,
      });

    await retryText(outbox()[0].id);

    expect(mockClient.getMessages.mock.calls.map((c) => c[0].after)).toEqual([
      'm1',
      'm2',
    ]);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(outbox()).toEqual([]);
    expect(useMessageStore.getState().byId.c1.m3).toMatchObject({
      keyVersion: 0,
      encryptedContent: new TextEncoder().encode('stored'),
    });
  });

  it('sends again when the server never got it', async () => {
    postMessage.mockRejectedValueOnce(offline());
    postMessage.mockResolvedValueOnce({});
    await deliverText(queue('lost'));
    await retryText(outbox()[0].id);
    expect(mockClient.getMessages).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(outbox()).toEqual([]);
  });

  it.each([
    ['offline', offline()],
    ['server error', new ConnectError('x', Code.Internal)],
    ['no answer', null],
  ])('does not send blind when the check fails: %s', async (_, err) => {
    postMessage.mockRejectedValue(offline());
    await deliverText(queue('unsure'));
    if (err) mockClient.getMessages.mockRejectedValue(err);
    else mockClient.getMessages.mockReturnValue(new Promise(() => {}));
    const done = retryText(outbox()[0].id);
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    await done;
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(outbox()[0].status).toBe('failed');
    expect(outbox()[0].error).toMatch(err ? /may have been sent/ : /too long/);
    expect(outbox()[0].unanswered).toHaveLength(1);
  });

  it('sends when the person may not read the history to check', async () => {
    postMessage.mockRejectedValueOnce(offline());
    postMessage.mockResolvedValueOnce({});
    await deliverText(queue('no history'));
    mockClient.getMessages.mockRejectedValue(denied());
    await retryText(outbox()[0].id);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(outbox()).toEqual([]);
  });

  it('says the send was refused when they may not send either', async () => {
    postMessage.mockRejectedValueOnce(offline());
    postMessage.mockRejectedValueOnce(denied());
    await deliverText(queue('no access'));
    mockClient.getMessages.mockRejectedValue(denied());
    await retryText(outbox()[0].id);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(outbox()[0].status).toBe('failed');
    expect(outbox()[0].error).toMatch(/can’t send messages here/);
  });
});

describe('a server that deduplicates sends', () => {
  it('gets every attempt at a message with the same nonce', async () => {
    postMessage.mockRejectedValueOnce(offline());
    postMessage.mockResolvedValueOnce({});
    const id = queue('same');
    await deliverText(id);
    await retryText(id);
    const sent = postMessage.mock.calls.map((c) => c[0].nonce);
    expect(sent).toEqual([id, id]);
    // Different ciphertexts: the nonce, not the content, makes them one send.
    expect(sentData(1)).not.toEqual(sentData(0));
  });

  it('is sent again without looking for the message first', async () => {
    postMessage.mockResolvedValueOnce({ idempotent: true });
    await deliverText(queue('learns'));
    postMessage.mockRejectedValueOnce(offline());
    postMessage.mockResolvedValueOnce({ idempotent: true });
    await deliverText(queue('retried'));

    await retryText(outbox()[0].id);

    expect(mockClient.getMessages).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledTimes(3);
    expect(postMessage.mock.calls[2][0].nonce).toBe(
      postMessage.mock.calls[1][0].nonce,
    );
    expect(outbox()).toEqual([]);
  });

  it('is forgotten at sign-out', async () => {
    postMessage.mockResolvedValueOnce({ idempotent: true });
    await deliverText(queue('learns'));
    expect(useOutboxStore.getState().serverDedupes).toBe(true);
    useOutboxStore.getState().reset();
    expect(useOutboxStore.getState().serverDedupes).toBe(false);
  });
});

describe('a message that got through after all', () => {
  it.each(['live', 'historical'] as const)(
    'leaves the outbox when it arrives (%s)',
    async (mode) => {
      useMessageStore.getState().setViewMode('c1', mode);
      postMessage.mockRejectedValue(offline());
      await deliverText(queue('arrives'));
      await deliverText(queue('does not'));
      useMessageStore.getState().addMessage('c1', stored('m9', sentData(0)));
      expect(outbox().map((m) => m.text)).toEqual(['does not']);
    },
  );

  it('does not fail when it arrived before the send gave up', async () => {
    postMessage.mockImplementation(async (p) => {
      useMessageStore
        .getState()
        .addMessage('c1', stored('m9', p.encryptedContent));
      throw offline();
    });
    await deliverText(queue('arrived'));
    expect(outbox()).toEqual([]);
  });
});
