import type { Message } from '@meza/gen/meza/v1/models_pb.ts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useMessageStore } from '../store/messages.ts';

const { mockClient, decryptFetchedMessages, getReactions } = vi.hoisted(() => ({
  mockClient: { getMessages: vi.fn() },
  decryptFetchedMessages: vi.fn(async () => 0),
  getReactions: vi.fn(async () => {}),
}));

vi.mock('@connectrpc/connect', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  createClient: vi.fn(() => mockClient),
}));
vi.mock('./client.ts', () => ({ transport: {} }));
vi.mock('./chat.ts', () => ({ getReactions }));
vi.mock('../crypto/decrypt-store.ts', () => ({ decryptFetchedMessages }));

import { loadNewerMessages, loadOlderMessages } from './message-history.ts';

const pm = (n: number) =>
  ({
    id: `m${String(n).padStart(3, '0')}`,
    channelId: 'c1',
    authorId: 'u1',
    keyVersion: 1,
  }) as never as Message;
const pmRange = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => pm(from + i));

/** A promise and its resolver, to hold a request open. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  useMessageStore.getState().reset();
});

describe('loadOlderMessages', () => {
  it('asks for the page before the oldest loaded message and decrypts it', async () => {
    useMessageStore.getState().hydrateMessages('c1', pmRange(50, 100), true);
    mockClient.getMessages.mockResolvedValue({
      messages: pmRange(0, 50),
      hasMore: false,
    });

    expect(await loadOlderMessages('c1')).toBe(true);

    expect(mockClient.getMessages).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'c1', before: 'm050', after: '' }),
    );
    const st = useMessageStore.getState();
    expect(st.byChannel.c1).toHaveLength(100);
    expect(st.hasMore.c1).toBe(false);
    expect(st.paging.c1).toBeUndefined();
    expect(decryptFetchedMessages).toHaveBeenCalledWith('c1', pmRange(0, 50));
    expect(getReactions).toHaveBeenCalled();
  });

  it('sends one request per channel at a time', async () => {
    useMessageStore.getState().hydrateMessages('c1', pmRange(50, 100), true);
    const pending = deferred<{ messages: Message[]; hasMore: boolean }>();
    mockClient.getMessages.mockReturnValue(pending.promise);

    const a = loadOlderMessages('c1');
    const b = loadOlderMessages('c1');
    expect(useMessageStore.getState().paging.c1?.older).toBe('loading');
    pending.resolve({ messages: pmRange(0, 50), hasMore: true });

    expect(await a).toBe(true);
    expect(await b).toBe(true);
    expect(mockClient.getMessages).toHaveBeenCalledTimes(1);
  });

  it('does nothing once the start is reached', async () => {
    useMessageStore.getState().hydrateMessages('c1', pmRange(0, 10), false);
    expect(await loadOlderMessages('c1')).toBe(false);
    expect(mockClient.getMessages).not.toHaveBeenCalled();
  });

  it('marks a failure for a retry instead of throwing', async () => {
    useMessageStore.getState().hydrateMessages('c1', pmRange(50, 100), true);
    mockClient.getMessages.mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await loadOlderMessages('c1')).toBe(false);
    expect(useMessageStore.getState().paging.c1?.older).toBe('error');

    // A retry goes out again and clears the error.
    mockClient.getMessages.mockResolvedValue({
      messages: pmRange(0, 50),
      hasMore: true,
    });
    expect(await loadOlderMessages('c1')).toBe(true);
    expect(useMessageStore.getState().paging.c1).toBeUndefined();
  });

  it('skips decrypting a page that no longer joins the window', async () => {
    useMessageStore.getState().hydrateMessages('c1', pmRange(50, 100), true);
    const pending = deferred<{ messages: Message[]; hasMore: boolean }>();
    mockClient.getMessages.mockReturnValue(pending.promise);

    const load = loadOlderMessages('c1');
    useMessageStore.getState().setAroundWindow('c1', pmRange(300, 351));
    pending.resolve({ messages: pmRange(0, 50), hasMore: true });

    expect(await load).toBe(false);
    expect(decryptFetchedMessages).not.toHaveBeenCalled();
    expect(useMessageStore.getState().byChannel.c1[0].id).toBe('m300');
  });
});

describe('loadNewerMessages', () => {
  it('asks for the page after the newest loaded message, until the present', async () => {
    useMessageStore.getState().setAroundWindow('c1', pmRange(100, 151));
    mockClient.getMessages.mockResolvedValue({
      messages: pmRange(151, 170),
      hasMore: false,
    });

    expect(await loadNewerMessages('c1')).toBe(true);
    expect(mockClient.getMessages).toHaveBeenCalledWith(
      expect.objectContaining({ after: 'm150', before: '' }),
    );
    const st = useMessageStore.getState();
    expect(st.viewMode.c1).toBe('live');
    expect(await loadNewerMessages('c1')).toBe(false);
    expect(mockClient.getMessages).toHaveBeenCalledTimes(1);
  });

  it('does nothing at the live end', async () => {
    useMessageStore.getState().hydrateMessages('c1', pmRange(0, 50), true);
    expect(await loadNewerMessages('c1')).toBe(false);
    expect(mockClient.getMessages).not.toHaveBeenCalled();
  });

  it('runs alongside an older page for the same channel', async () => {
    useMessageStore.getState().setAroundWindow('c1', pmRange(100, 151));
    mockClient.getMessages.mockImplementation(
      async (req: { before: string }) =>
        req.before
          ? { messages: pmRange(50, 100), hasMore: true }
          : { messages: pmRange(151, 201), hasMore: true },
    );
    await Promise.all([loadOlderMessages('c1'), loadNewerMessages('c1')]);
    expect(mockClient.getMessages).toHaveBeenCalledTimes(2);
    expect(useMessageStore.getState().byChannel.c1).toHaveLength(151);
  });
});
