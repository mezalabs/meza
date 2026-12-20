import type { Message } from '@meza/gen/meza/v1/models_pb.ts';
import { beforeEach, describe, expect, it } from 'vitest';
import { MESSAGE_WINDOW_MAX } from '../utils/message-paging.ts';
import { useMessageStore } from './messages.ts';

const msg1 = { id: 'm1', channelId: 'c1', authorId: 'u1' } as never;
const msg2 = { id: 'm2', channelId: 'c1', authorId: 'u2' } as never;
const msg3 = { id: 'm3', channelId: 'c1', authorId: 'u1' } as never;

beforeEach(() => {
  useMessageStore.setState({
    byChannel: {},
    byId: {},
    hasMore: {},
    hasMoreAfter: {},
    jumpEpoch: {},
    paging: {},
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

// ---------------------------------------------------------------------------
// History paging
// ---------------------------------------------------------------------------

/** Encrypted messages c1/m000, m001, ...: ids sort like ULIDs. */
const pm = (n: number, extra: Record<string, unknown> = {}) =>
  ({
    id: `m${String(n).padStart(4, '0')}`,
    channelId: 'c1',
    authorId: 'u1',
    keyVersion: 2,
    ...extra,
  }) as never as Message;
const pmRange = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => pm(from + i));
const windowIds = () =>
  (useMessageStore.getState().byChannel.c1 ?? []).map((x) => x.id);
const idOf = (n: number) => `m${String(n).padStart(4, '0')}`;

describe('history paging', () => {
  it('applyOlderPage joins a page in front and indexes it', () => {
    const s = useMessageStore.getState();
    s.hydrateMessages('c1', pmRange(50, 100), true);
    expect(s.applyOlderPage('c1', pmRange(0, 50), idOf(50), false)).toBe(true);

    const st = useMessageStore.getState();
    expect(windowIds()).toEqual(pmRange(0, 100).map((x) => x.id));
    expect(st.byId.c1[idOf(0)]).toBeDefined();
    expect(st.hasMore.c1).toBe(false);
    expect(st.viewMode.c1).toBeUndefined();
  });

  it('applyOlderPage drops a page that no longer joins the window', () => {
    const s = useMessageStore.getState();
    s.hydrateMessages('c1', pmRange(50, 100), true);
    // A jump replaced the window while the page was loading.
    s.setAroundWindow('c1', pmRange(200, 250));
    expect(s.applyOlderPage('c1', pmRange(0, 50), idOf(50), true)).toBe(false);
    expect(windowIds()).toEqual(pmRange(200, 250).map((x) => x.id));
  });

  it('an empty older page ends paging even if the server says more', () => {
    const s = useMessageStore.getState();
    s.hydrateMessages('c1', pmRange(50, 100), true);
    s.applyOlderPage('c1', [], idOf(50), true);
    expect(useMessageStore.getState().hasMore.c1).toBe(false);
  });

  it('keeps plaintext this device already decrypted when a page repeats it', () => {
    const s = useMessageStore.getState();
    const plain = new TextEncoder().encode('hi');
    s.setMessages('c1', [
      pm(49, { keyVersion: 0, encryptedContent: plain }),
      ...pmRange(50, 60),
    ]);
    s.applyOlderPage('c1', pmRange(40, 50), idOf(49), true);
    // m049 came again, encrypted; the window kept the decrypted copy.
    expect(useMessageStore.getState().byId.c1[idOf(49)].keyVersion).toBe(0);
    expect(windowIds()[0]).toBe(idOf(40));
  });

  it('paging up past the bound drops the newest and leaves the present', () => {
    const s = useMessageStore.getState();
    const start = 1000;
    s.hydrateMessages('c1', pmRange(start, start + MESSAGE_WINDOW_MAX), true);
    s.applyOlderPage('c1', pmRange(start - 50, start), idOf(start), true);

    const st = useMessageStore.getState();
    expect(st.byChannel.c1).toHaveLength(MESSAGE_WINDOW_MAX);
    expect(windowIds()[0]).toBe(idOf(start - 50));
    // The newest 50 went, from the window and from the index.
    const newest = idOf(start + MESSAGE_WINDOW_MAX - 1);
    expect(windowIds()).not.toContain(newest);
    expect(st.byId.c1[newest]).toBeUndefined();
    expect(st.hasMoreAfter.c1).toBe(true);
    expect(st.viewMode.c1).toBe('historical');
  });

  it('paging keeps reply parents fetched by id in the index', () => {
    const s = useMessageStore.getState();
    s.hydrateMessages('c1', pmRange(50, 100), true);
    // A reply's parent, fetched on its own, is indexed outside the window.
    useMessageStore.setState((st) => {
      st.byId.c1.p01 = pm(1, { id: 'p01' });
    });
    s.applyOlderPage('c1', pmRange(0, 50), idOf(50), true);
    expect(useMessageStore.getState().byId.c1.p01).toBeDefined();
  });

  it('setAroundWindow opens both ends and enters historical mode', () => {
    const s = useMessageStore.getState();
    s.setAroundWindow('c1', pmRange(100, 151));
    let st = useMessageStore.getState();
    expect(st.hasMore.c1).toBe(true);
    expect(st.hasMoreAfter.c1).toBe(true);
    expect(st.viewMode.c1).toBe('historical');
    expect(st.jumpEpoch.c1).toBe(1);
    s.setAroundWindow('c1', pmRange(10, 61));
    st = useMessageStore.getState();
    expect(st.jumpEpoch.c1).toBe(2);
  });

  it('applyNewerPage joins pages toward the present, then goes live with what was buffered', () => {
    const s = useMessageStore.getState();
    s.setAroundWindow('c1', pmRange(100, 151));
    // Arrived over the gateway while viewing history: buffered, not shown.
    s.addMessage('c1', pm(300));
    expect(windowIds()).not.toContain(idOf(300));

    expect(s.applyNewerPage('c1', pmRange(151, 201), idOf(150), true)).toBe(
      true,
    );
    let st = useMessageStore.getState();
    expect(st.viewMode.c1).toBe('historical');
    expect(st.hasMoreAfter.c1).toBe(true);

    // The last page reaches the present (hasMore false).
    s.applyNewerPage('c1', pmRange(201, 230), idOf(200), false);
    st = useMessageStore.getState();
    expect(st.viewMode.c1).toBe('live');
    expect(st.hasMoreAfter.c1).toBeUndefined();
    expect(st.pendingMessages.c1).toBeUndefined();
    expect(windowIds().at(-1)).toBe(idOf(300));
    expect(windowIds()).toHaveLength(130 + 1);
  });

  it('applyNewerPage drops a page that no longer joins the window', () => {
    const s = useMessageStore.getState();
    s.setAroundWindow('c1', pmRange(100, 151));
    expect(s.applyNewerPage('c1', pmRange(151, 201), idOf(140), true)).toBe(
      false,
    );
    expect(windowIds()).toHaveLength(51);
  });

  it('paging down past the bound drops the oldest and reopens older paging', () => {
    const s = useMessageStore.getState();
    s.setAroundWindow('c1', pmRange(0, MESSAGE_WINDOW_MAX));
    // Say paging up had found the start.
    s.applyOlderPage('c1', [], idOf(0), false);
    expect(useMessageStore.getState().hasMore.c1).toBe(false);

    s.applyNewerPage(
      'c1',
      pmRange(MESSAGE_WINDOW_MAX, MESSAGE_WINDOW_MAX + 50),
      idOf(MESSAGE_WINDOW_MAX - 1),
      true,
    );
    const st = useMessageStore.getState();
    expect(st.byChannel.c1).toHaveLength(MESSAGE_WINDOW_MAX);
    expect(windowIds()[0]).toBe(idOf(50));
    expect(st.byId.c1[idOf(0)]).toBeUndefined();
    expect(st.hasMore.c1).toBe(true);
  });

  it('hydrateMessages keeps history scrolled back through, and its hasMore', () => {
    const s = useMessageStore.getState();
    s.hydrateMessages('c1', pmRange(150, 200), true);
    s.applyOlderPage('c1', pmRange(100, 150), idOf(150), true);
    // A reconnect refetches the latest page; two new messages arrived.
    s.hydrateMessages('c1', pmRange(152, 202), true);
    expect(windowIds()).toEqual(pmRange(100, 202).map((x) => x.id));
    expect(useMessageStore.getState().hasMore.c1).toBe(true);

    // Had paging found the start, a refetch must not reopen it.
    s.applyOlderPage('c1', [], idOf(100), false);
    s.hydrateMessages('c1', pmRange(152, 202), true);
    expect(useMessageStore.getState().hasMore.c1).toBe(false);
  });

  it('hydrateMessages opens paging for history built from live messages alone', () => {
    // The channel was not on screen: its window is just what the gateway
    // delivered, with no hasMore. Opening it fetches the latest page, which
    // overlaps those messages.
    const s = useMessageStore.getState();
    for (let i = 100; i < 180; i++) s.addMessage('c1', pm(i));
    expect(useMessageStore.getState().hasMore.c1).toBeUndefined();
    s.hydrateMessages('c1', pmRange(130, 180), true);
    expect(windowIds()).toEqual(pmRange(100, 180).map((x) => x.id));
    expect(useMessageStore.getState().hasMore.c1).toBe(true);
  });

  describe('after a disconnect', () => {
    /** Live 0-19, 20-29 sent while disconnected, then live from 30. */
    const missTen = (to: number) => {
      const s = useMessageStore.getState();
      for (let i = 0; i < 20; i++) s.addMessage('c1', pm(i));
      s.markGaps(); // the socket dropped
      s.markGaps(); // READY
      for (let i = 30; i < to; i++) s.addMessage('c1', pm(i));
      return s;
    };

    it('paging back loads the messages missed while disconnected', () => {
      const s = missTen(95);
      s.hydrateMessages('c1', pmRange(45, 95), true);
      // What is kept joins up, and paging goes on from its oldest message.
      expect(windowIds()).toEqual(pmRange(30, 95).map((x) => x.id));
      expect(useMessageStore.getState().hasMore.c1).toBe(true);
      s.applyOlderPage('c1', pmRange(0, 30), idOf(30), false);
      expect(windowIds()).toEqual(pmRange(0, 95).map((x) => x.id));
    });

    it('opens paging again in a channel that had reached its start', () => {
      const s = useMessageStore.getState();
      s.hydrateMessages('c1', pmRange(0, 20), false);
      missTen(95);
      s.hydrateMessages('c1', pmRange(45, 95), true);
      expect(windowIds()[0]).toBe(idOf(30));
      expect(useMessageStore.getState().hasMore.c1).toBe(true);
    });

    it('keeps loaded history when the latest page covers the gap', () => {
      const s = missTen(60);
      s.hydrateMessages('c1', pmRange(10, 60), true);
      expect(windowIds()).toEqual(pmRange(0, 60).map((x) => x.id));
      // Closed: the next page is judged on its own.
      for (let i = 60; i < 120; i++) s.addMessage('c1', pm(i));
      s.hydrateMessages('c1', pmRange(70, 120), true);
      expect(windowIds()).toEqual(pmRange(0, 120).map((x) => x.id));
    });

    it('minds every disconnect, not only the last', () => {
      const s = missTen(40);
      s.markGaps(); // 40-44 missed as well
      for (let i = 45; i < 80; i++) s.addMessage('c1', pm(i));
      // Covers the second gap but not the first.
      s.hydrateMessages('c1', pmRange(30, 80), true);
      expect(windowIds()).toEqual(pmRange(30, 80).map((x) => x.id));
      expect(useMessageStore.getState().hasMore.c1).toBe(true);
    });
  });

  it('hydrateMessages takes the server hasMore when the page replaces the window', () => {
    const s = useMessageStore.getState();
    s.hydrateMessages('c1', pmRange(0, 10), false);
    expect(useMessageStore.getState().hasMore.c1).toBe(false);
    // Long gone: 100 new messages, no overlap. The page is the new window.
    s.hydrateMessages('c1', pmRange(100, 150), true);
    expect(windowIds()).toEqual(pmRange(100, 150).map((x) => x.id));
    expect(useMessageStore.getState().hasMore.c1).toBe(true);
  });

  it('live messages past the bound push out the oldest and reopen older paging', () => {
    const s = useMessageStore.getState();
    s.hydrateMessages('c1', pmRange(0, MESSAGE_WINDOW_MAX), false);
    s.addMessage('c1', pm(MESSAGE_WINDOW_MAX));
    const st = useMessageStore.getState();
    expect(st.byChannel.c1).toHaveLength(MESSAGE_WINDOW_MAX);
    expect(st.byId.c1[idOf(0)]).toBeUndefined();
    expect(st.hasMore.c1).toBe(true);
  });

  it('bounds the buffer of live messages while viewing history', () => {
    const s = useMessageStore.getState();
    s.setAroundWindow('c1', pmRange(0, 10));
    for (let i = 0; i < MESSAGE_WINDOW_MAX + 20; i++) {
      s.addMessage('c1', pm(1000 + i));
    }
    const pending = useMessageStore.getState().pendingMessages.c1;
    expect(pending).toHaveLength(MESSAGE_WINDOW_MAX);
    // The oldest went; paging down fetches them from the server again.
    expect(pending[0].id).toBe(idOf(1020));
  });

  it('setPaging tracks each direction and clears when idle', () => {
    const s = useMessageStore.getState();
    s.setPaging('c1', 'older', 'loading');
    s.setPaging('c1', 'newer', 'error');
    expect(useMessageStore.getState().paging.c1).toEqual({
      older: 'loading',
      newer: 'error',
    });
    s.setPaging('c1', 'older', null);
    s.setPaging('c1', 'newer', null);
    expect(useMessageStore.getState().paging.c1).toBeUndefined();
  });

  it('returnToPresent clears paging state', () => {
    const s = useMessageStore.getState();
    s.setAroundWindow('c1', pmRange(0, 10));
    s.setPaging('c1', 'older', 'error');
    s.returnToPresent('c1');
    const st = useMessageStore.getState();
    expect(st.hasMoreAfter.c1).toBeUndefined();
    expect(st.paging.c1).toBeUndefined();
    expect(st.viewMode.c1).toBeUndefined();
  });
});
