import { beforeEach, describe, expect, it } from 'vitest';
import { useMessageStore } from './messages.ts';

const msg1 = { id: 'm1', channelId: 'c1', authorId: 'u1' } as never;
const msg2 = { id: 'm2', channelId: 'c1', authorId: 'u2' } as never;
const msg3 = { id: 'm3', channelId: 'c1', authorId: 'u1' } as never;

beforeEach(() => {
  useMessageStore.setState({
    byChannel: {},
    byId: {},
    hasMore: {},
    isLoading: {},
    error: {},
    viewMode: {},
    pendingMessages: {},
  });
});

describe('message store', () => {
  it('starts with empty messages', () => {
    expect(useMessageStore.getState().byChannel).toEqual({});
  });

  it('setMessages replaces messages for channel', () => {
    useMessageStore.getState().setMessages('c1', [msg1, msg2]);
    expect(useMessageStore.getState().byChannel.c1).toHaveLength(2);

    useMessageStore.getState().setMessages('c1', [msg1]);
    expect(useMessageStore.getState().byChannel.c1).toHaveLength(1);
  });

  it('prependMessages prepends for pagination', () => {
    useMessageStore.getState().setMessages('c1', [msg2, msg3]);
    useMessageStore.getState().prependMessages('c1', [msg1]);

    const messages = useMessageStore.getState().byChannel.c1;
    expect(messages).toHaveLength(3);
    expect(messages[0]).toEqual(msg1);
    expect(messages[1]).toEqual(msg2);
  });

  it('addMessage appends to channel', () => {
    useMessageStore.getState().setMessages('c1', [msg1]);
    useMessageStore.getState().addMessage('c1', msg2);

    const messages = useMessageStore.getState().byChannel.c1;
    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual(msg2);
  });

  it('addMessage creates channel list if missing', () => {
    useMessageStore.getState().addMessage('c2', msg1);
    expect(useMessageStore.getState().byChannel.c2).toHaveLength(1);
  });

  it('setHasMore tracks pagination', () => {
    useMessageStore.getState().setHasMore('c1', true);
    expect(useMessageStore.getState().hasMore.c1).toBe(true);

    useMessageStore.getState().setHasMore('c1', false);
    expect(useMessageStore.getState().hasMore.c1).toBe(false);
  });

  it('setLoading tracks per-channel loading', () => {
    useMessageStore.getState().setLoading('c1', true);
    expect(useMessageStore.getState().isLoading.c1).toBe(true);
    expect(useMessageStore.getState().isLoading.c2).toBeUndefined();

    useMessageStore.getState().setLoading('c1', false);
    expect(useMessageStore.getState().isLoading.c1).toBeUndefined();
  });

  it('setMessages clears loading for channel', () => {
    useMessageStore.getState().setLoading('c1', true);
    useMessageStore.getState().setMessages('c1', [msg1]);
    expect(useMessageStore.getState().isLoading.c1).toBeUndefined();
  });

  it('setError sets per-channel error and clears loading', () => {
    useMessageStore.getState().setLoading('c1', true);
    useMessageStore.getState().setError('c1', 'Failed');

    const state = useMessageStore.getState();
    expect(state.error.c1).toBe('Failed');
    expect(state.isLoading.c1).toBeUndefined();
  });

  it('setError with null clears error for channel', () => {
    useMessageStore.getState().setError('c1', 'old error');
    useMessageStore.getState().setError('c1', null);
    expect(useMessageStore.getState().error.c1).toBeUndefined();
  });

  describe('hydrateMessages', () => {
    it('replaces messages when no existing messages', () => {
      useMessageStore.getState().hydrateMessages('c1', [msg1, msg2]);
      expect(useMessageStore.getState().byChannel.c1).toEqual([msg1, msg2]);
    });

    it('preserves real-time messages newer than fetched batch', () => {
      // Simulate: msg1,msg2 fetched initially, then msg3 arrives via WebSocket
      useMessageStore.getState().setMessages('c1', [msg1, msg2]);
      useMessageStore.getState().addMessage('c1', msg3);

      // HTTP re-fetch returns [msg1, msg2] (msg3 not yet visible to read replica)
      useMessageStore.getState().hydrateMessages('c1', [msg1, msg2]);

      const messages = useMessageStore.getState().byChannel.c1;
      expect(messages).toHaveLength(3);
      expect(messages[2]).toEqual(msg3);
    });

    it('does not duplicate messages already in fetched set', () => {
      useMessageStore.getState().setMessages('c1', [msg1, msg2, msg3]);
      // Re-fetch includes all three
      useMessageStore.getState().hydrateMessages('c1', [msg1, msg2, msg3]);
      expect(useMessageStore.getState().byChannel.c1).toHaveLength(3);
    });

    it('merges pending messages from historical mode', () => {
      // Simulate: viewing old messages, msg3 arrives and is buffered
      useMessageStore.getState().setMessages('c1', [msg1]);
      useMessageStore.getState().setViewMode('c1', 'historical');
      useMessageStore.getState().addMessage('c1', msg3);

      expect(useMessageStore.getState().pendingMessages.c1).toHaveLength(1);

      // Return to present triggers hydrate with fresh fetch
      useMessageStore.getState().hydrateMessages('c1', [msg1, msg2]);

      const messages = useMessageStore.getState().byChannel.c1;
      expect(messages).toHaveLength(3);
      expect(messages[2]).toEqual(msg3);
      expect(useMessageStore.getState().pendingMessages.c1).toBeUndefined();
    });

    it('clears loading state', () => {
      useMessageStore.getState().setLoading('c1', true);
      useMessageStore.getState().hydrateMessages('c1', [msg1]);
      expect(useMessageStore.getState().isLoading.c1).toBeUndefined();
    });
  });
});

describe('carryDecrypted (no flicker on refetch)', () => {
  const ts = (seconds: bigint) => ({ seconds, nanos: 0 }) as never;
  const plain = new TextEncoder().encode('hello');
  const cipher = new Uint8Array([9, 9, 9]);
  const decrypted = {
    id: 'e1',
    keyVersion: 0,
    encryptedContent: plain,
    attachments: [{ id: 'a1', filename: 'real.png' }],
  } as never;
  const refetched = {
    id: 'e1',
    keyVersion: 3,
    encryptedContent: cipher,
    attachments: [{ id: 'a1', filename: '' }],
    embeds: [{ url: 'https://example.com' }],
  } as never;

  it('keeps the decrypted copy when the server resends the same message', () => {
    useMessageStore.getState().setMessages('c1', [decrypted]);
    useMessageStore.getState().hydrateMessages('c1', [refetched]);
    const m = useMessageStore.getState().byId.c1.e1;
    expect(m.keyVersion).toBe(0);
    expect(m.encryptedContent).toEqual(plain);
    expect(m.attachments[0].filename).toBe('real.png');
    // Server-side fields still come from the fresh copy.
    expect(m.embeds).toHaveLength(1);
  });

  it('keeps it across an around-jump (setMessages) too', () => {
    useMessageStore.getState().setMessages('c1', [decrypted]);
    useMessageStore.getState().setMessages('c1', [refetched]);
    expect(useMessageStore.getState().byId.c1.e1.keyVersion).toBe(0);
  });

  it('takes the server copy when the message was edited since', () => {
    useMessageStore
      .getState()
      .setMessages('c1', [
        { ...(decrypted as object), editedAt: ts(1n) } as never,
      ]);
    useMessageStore
      .getState()
      .hydrateMessages('c1', [
        { ...(refetched as object), editedAt: ts(2n) } as never,
      ]);
    const m = useMessageStore.getState().byId.c1.e1;
    expect(m.keyVersion).toBe(3);
    expect(m.encryptedContent).toEqual(cipher);
  });

  it('never carries a stored copy that is still encrypted', () => {
    useMessageStore.getState().setMessages('c1', [refetched]);
    useMessageStore.getState().hydrateMessages('c1', [refetched]);
    expect(useMessageStore.getState().byId.c1.e1.keyVersion).toBe(3);
  });
});
