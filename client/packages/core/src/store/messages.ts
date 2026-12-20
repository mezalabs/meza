import type { LinkEmbed, Message } from '@meza/gen/meza/v1/models_pb.ts';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import {
  appendLive,
  joinNewer,
  joinOlder,
  MESSAGE_WINDOW_MAX,
  mergeLatest,
  newestMessageId,
  trimWindow,
  type WindowGap,
} from '../utils/message-paging.ts';

/** A direction of history paging that is loading, or failed and awaits a retry. */
export type PagingStatus = 'loading' | 'error';

export interface MessageState {
  byChannel: Record<string, Message[]>;
  /** Fast O(1) lookup by channelId then messageId. Subsumes the old dedup index. */
  byId: Record<string, Record<string, Message>>;
  /** More messages exist before the oldest loaded one. */
  hasMore: Record<string, boolean>;
  /**
   * More messages exist after the newest loaded one: the window stops short
   * of the live end (after a jump, or once paging up pushed the newest out).
   */
  hasMoreAfter: Record<string, boolean>;
  /**
   * Bumped each time a jump replaces the window (setAroundWindow), so views
   * can tell a jump from paging: they hold paging until the jump's scroll
   * has settled.
   */
  jumpEpoch: Record<string, number>;
  /** Paging older / newer history, per channel. Absent when idle. */
  paging: Record<string, { older?: PagingStatus; newer?: PagingStatus }>;
  /** Windows that may miss messages sent while disconnected (markGaps). */
  gaps: Record<string, WindowGap>;
  isLoading: Record<string, boolean>;
  error: Record<string, string>;
  /** 'live' = at conversation tail (default), 'historical' = viewing old messages after jump */
  viewMode: Record<string, 'live' | 'historical'>;
  /** Messages received while in historical mode, buffered until returnToPresent. */
  pendingMessages: Record<string, Message[]>;
  /** The message being replied to per channel, or null if not replying. */
  replyingTo: Record<string, Message | null>;
}

export interface MessageActions {
  setMessages: (channelId: string, messages: Message[]) => void;
  /**
   * Replace messages with a fetched batch, but preserve any real-time messages
   * (from WebSocket) that have IDs newer than the last fetched message. This
   * prevents the race where setMessages overwrites messages that arrived via
   * gateway while the HTTP fetch was in flight.
   */
  hydrateMessages: (
    channelId: string,
    messages: Message[],
    hasMore?: boolean,
  ) => void;
  /**
   * The gateway connection was lost or replaced: messages may have been
   * missed after the newest one each window holds. The channel's next latest
   * page (hydrateMessages) closes the gap or drops what is before it.
   */
  markGaps: () => void;
  /**
   * Replace the window with history around a message (a jump). The window
   * may stop short of either end, so both directions are open for paging and
   * the channel is in historical mode until paging down reaches the present.
   */
  setAroundWindow: (channelId: string, messages: Message[]) => void;
  /**
   * Join a page fetched with `before: cursor` onto the window's front.
   * Returns false, changing nothing, when the window has moved on and the
   * page no longer joins it.
   */
  applyOlderPage: (
    channelId: string,
    page: Message[],
    cursor: string,
    hasMore: boolean,
  ) => boolean;
  /**
   * Join a page fetched with `after: cursor` onto the window's back. When it
   * reaches the present, messages buffered meanwhile are added and the
   * channel goes back to live.
   */
  applyNewerPage: (
    channelId: string,
    page: Message[],
    cursor: string,
    hasMore: boolean,
  ) => boolean;
  setPaging: (
    channelId: string,
    direction: 'older' | 'newer',
    status: PagingStatus | null,
  ) => void;
  prependMessages: (channelId: string, messages: Message[]) => void;
  addMessage: (channelId: string, message: Message) => void;
  updateMessage: (channelId: string, message: Message) => void;
  bulkUpdateMessages: (channelId: string, messages: Message[]) => void;
  removeMessage: (channelId: string, messageId: string) => void;
  removeMessages: (channelId: string, messageIds: string[]) => void;
  setHasMore: (channelId: string, hasMore: boolean) => void;
  setLoading: (channelId: string, loading: boolean) => void;
  setError: (channelId: string, error: string | null) => void;
  setViewMode: (channelId: string, mode: 'live' | 'historical') => void;
  returnToPresent: (channelId: string) => void;
  patchEmbeds: (
    channelId: string,
    messageId: string,
    embeds: LinkEmbed[],
  ) => void;
  setReplyingTo: (channelId: string, message: Message | null) => void;
  reset: () => void;
}

/** Rebuild the byId index from an array of messages. */
function buildByIdIndex(messages: Message[]): Record<string, Message> {
  const index: Record<string, Message> = {};
  for (const m of messages) {
    index[m.id] = m;
  }
  return index;
}

/**
 * Keep the plaintext this device already decrypted when the server sends
 * the same message again (a refetch on re-entering a channel, a jump into
 * history). Without this the copy on screen reverts to ciphertext until
 * decryption runs again, so the channel flickers.
 *
 * A stored copy is reused only if it is decrypted (keyVersion 0) and the
 * fetched copy is the same revision: same editedAt. Everything else comes
 * from the server's copy, so embeds and other server-side changes still
 * land.
 */
export function carryDecrypted(
  fetched: Message[],
  prev: Record<string, Message> | undefined,
): Message[] {
  if (!prev) return fetched;
  return fetched.map((m) => {
    if (m.keyVersion === 0) return m;
    const old = prev[m.id];
    if (old?.keyVersion !== 0 || !sameEdit(old, m)) return m;
    return {
      ...m,
      encryptedContent: old.encryptedContent,
      keyVersion: 0,
      attachments: old.attachments,
    };
  });
}

function sameEdit(a: Message, b: Message): boolean {
  const x = a.editedAt;
  const y = b.editedAt;
  if (!x || !y) return !x && !y;
  return x.seconds === y.seconds && x.nanos === y.nanos;
}

type Draft = MessageState;

/** Drop messages that left the window from the id index. */
function unindex(state: Draft, channelId: string, dropped: Message[]) {
  const index = state.byId[channelId];
  if (!index) return;
  for (const m of dropped) delete index[m.id];
}

/**
 * Bring the id index in line with a window that gained and lost messages.
 * Incremental, so entries the index holds beyond the window (reply parents
 * fetched by id) stay.
 */
function reindex(
  state: Draft,
  channelId: string,
  window: Message[],
  dropped: Message[],
) {
  if (!state.byId[channelId]) state.byId[channelId] = {};
  const idx = state.byId[channelId];
  for (const m of window) idx[m.id] = m;
  unindex(state, channelId, dropped);
}

export const useMessageStore = create<MessageState & MessageActions>()(
  immer((set) => ({
    byChannel: {},
    byId: {},
    hasMore: {},
    hasMoreAfter: {},
    jumpEpoch: {},
    paging: {},
    gaps: {},
    isLoading: {},
    error: {},
    viewMode: {},
    pendingMessages: {},
    replyingTo: {},

    setMessages: (channelId, fetched) => {
      set((state) => {
        const messages = carryDecrypted(fetched, state.byId[channelId]);
        state.byChannel[channelId] = messages;
        state.byId[channelId] = buildByIdIndex(messages);
        delete state.gaps[channelId];
        delete state.isLoading[channelId];
      });
    },

    hydrateMessages: (channelId, raw, serverHasMore) => {
      set((state) => {
        const fetched = carryDecrypted(raw, state.byId[channelId]);
        const existing = state.byChannel[channelId] ?? [];
        const pending = state.pendingMessages[channelId] ?? [];

        // Keep real-time messages that arrived while the request was in
        // flight, messages buffered in historical mode, and the older
        // history already scrolled through when it joins the page (see
        // mergeLatest).
        const merged = mergeLatest(
          existing,
          fetched,
          pending,
          state.gaps[channelId],
        );
        const { kept, dropped } = trimWindow(
          merged.messages,
          MESSAGE_WINDOW_MAX,
          'end',
        );
        state.byChannel[channelId] = kept;
        state.byId[channelId] = buildByIdIndex(kept);
        delete state.gaps[channelId];
        delete state.pendingMessages[channelId];
        delete state.isLoading[channelId];
        delete state.hasMoreAfter[channelId];
        if (dropped.length > 0 || (merged.cut && merged.keptOlder)) {
          state.hasMore[channelId] = true;
        } else if (merged.keptOlder) {
          // The kept prefix's own hasMore stands. A prefix built from live
          // messages alone (they arrived while the channel was elsewhere)
          // never had one: assume more, and paging finds out.
          state.hasMore[channelId] ??= true;
        } else if (serverHasMore !== undefined) {
          // The page is now the window's oldest part, so its hasMore holds.
          state.hasMore[channelId] = serverHasMore;
        }
      });
    },

    markGaps: () => {
      set((state) => {
        for (const [channelId, window] of Object.entries(state.byChannel)) {
          const last = newestMessageId(window);
          if (!last) continue;
          const first = state.gaps[channelId]?.first ?? last;
          state.gaps[channelId] = { first, last };
        }
      });
    },

    setAroundWindow: (channelId, raw) => {
      set((state) => {
        const messages = carryDecrypted(raw, state.byId[channelId]);
        state.byChannel[channelId] = messages;
        state.byId[channelId] = buildByIdIndex(messages);
        delete state.gaps[channelId];
        delete state.isLoading[channelId];
        delete state.paging[channelId];
        // The server's hasMore for an around fetch only says both halves
        // were full; paging finds each end (an empty page closes it).
        state.hasMore[channelId] = messages.length > 0;
        state.hasMoreAfter[channelId] = messages.length > 0;
        state.viewMode[channelId] = 'historical';
        state.jumpEpoch[channelId] = (state.jumpEpoch[channelId] ?? 0) + 1;
      });
    },

    applyOlderPage: (channelId, raw, cursor, serverHasMore) => {
      let joined = false;
      set((state) => {
        const page = carryDecrypted(raw, state.byId[channelId]);
        const window = joinOlder(
          state.byChannel[channelId] ?? [],
          page,
          cursor,
        );
        if (!window) return;
        joined = true;
        // Reading older history: the newest end makes room.
        const { kept, dropped } = trimWindow(
          window,
          MESSAGE_WINDOW_MAX,
          'start',
        );
        state.byChannel[channelId] = kept;
        reindex(state, channelId, kept, dropped);
        // An empty page makes no progress, so treat it as the start even if
        // the server thinks more exist (all of them deleted).
        state.hasMore[channelId] = serverHasMore && raw.length > 0;
        if (dropped.length > 0) {
          state.hasMoreAfter[channelId] = true;
          state.viewMode[channelId] = 'historical';
        }
      });
      return joined;
    },

    applyNewerPage: (channelId, raw, cursor, serverHasMore) => {
      let joined = false;
      set((state) => {
        const page = carryDecrypted(raw, state.byId[channelId]);
        let window = joinNewer(state.byChannel[channelId] ?? [], page, cursor);
        if (!window) return;
        joined = true;
        const atPresent = !serverHasMore || raw.length === 0;
        if (atPresent) {
          // Everything up to the request is in the page; what arrived over
          // the gateway while viewing history (or during the request) follows.
          window = appendLive(window, state.pendingMessages[channelId] ?? []);
          delete state.pendingMessages[channelId];
          delete state.hasMoreAfter[channelId];
          state.viewMode[channelId] = 'live';
        } else {
          state.hasMoreAfter[channelId] = true;
        }
        // Reading toward the present: the oldest end makes room.
        const { kept, dropped } = trimWindow(window, MESSAGE_WINDOW_MAX, 'end');
        state.byChannel[channelId] = kept;
        reindex(state, channelId, kept, dropped);
        if (dropped.length > 0) state.hasMore[channelId] = true;
      });
      return joined;
    },

    setPaging: (channelId, direction, status) => {
      set((state) => {
        const entry = state.paging[channelId] ?? {};
        if (status) entry[direction] = status;
        else delete entry[direction];
        if (entry.older || entry.newer) state.paging[channelId] = entry;
        else delete state.paging[channelId];
      });
    },

    prependMessages: (channelId, messages) => {
      set((state) => {
        const existing = state.byChannel[channelId] ?? [];
        state.byChannel[channelId] = [...messages, ...existing];
        if (!state.byId[channelId]) {
          state.byId[channelId] = {};
        }
        const index = state.byId[channelId];
        if (index) {
          for (const m of messages) {
            index[m.id] = m;
          }
        }
        delete state.isLoading[channelId];
      });
    },

    addMessage: (channelId, message) => {
      set((state) => {
        // Buffer messages received while browsing history instead of dropping them
        if (state.viewMode[channelId] === 'historical') {
          // Dedup check against both live index and pending buffer
          if (state.byId[channelId]?.[message.id]) return;
          if (!state.pendingMessages[channelId]) {
            state.pendingMessages[channelId] = [];
          }
          const pending = state.pendingMessages[channelId];
          if (pending.some((m) => m.id === message.id)) return;
          pending.push(message);
          // Bounded like the window. Paging down to the present fetches
          // anything dropped here from the server again.
          if (pending.length > MESSAGE_WINDOW_MAX) {
            pending.splice(0, pending.length - MESSAGE_WINDOW_MAX);
          }
          return;
        }
        // O(1) duplicate check
        if (state.byId[channelId]?.[message.id]) return;
        if (!state.byChannel[channelId]) {
          state.byChannel[channelId] = [];
        }
        const arr = state.byChannel[channelId];
        arr.push(message);
        // Trim from the front past the window's bound, removing evicted IDs
        // from the index. Paging up fetches them again.
        const excess = arr.length - MESSAGE_WINDOW_MAX;
        if (excess > 0) {
          const evicted = arr.splice(0, excess);
          unindex(state, channelId, evicted);
          state.hasMore[channelId] = true;
        }
        // Index the new message
        if (!state.byId[channelId]) {
          state.byId[channelId] = {};
        }
        state.byId[channelId][message.id] = message;
      });
    },

    updateMessage: (channelId, message) => {
      set((state) => {
        const messages = state.byChannel[channelId];
        if (!messages) return;
        const idx = messages.findIndex((m) => m.id === message.id);
        if (idx === -1) return;
        state.byChannel[channelId][idx] = message;
        if (state.byId[channelId]) {
          state.byId[channelId][message.id] = message;
        }
      });
    },

    bulkUpdateMessages: (channelId, updates) => {
      set((state) => {
        const messages = state.byChannel[channelId];
        if (!messages) return;
        const updateMap = new Map(updates.map((m) => [m.id, m]));
        for (let i = 0; i < messages.length; i++) {
          const updated = updateMap.get(messages[i].id);
          if (updated) {
            state.byChannel[channelId][i] = updated;
            if (state.byId[channelId]) {
              state.byId[channelId][updated.id] = updated;
            }
          }
        }
      });
    },

    removeMessage: (channelId, messageId) => {
      set((state) => {
        const messages = state.byChannel[channelId];
        if (!messages) return;
        state.byChannel[channelId] = messages.filter((m) => m.id !== messageId);
        if (state.byId[channelId]) {
          delete state.byId[channelId][messageId];
        }
      });
    },

    removeMessages: (channelId, messageIds) => {
      set((state) => {
        const messages = state.byChannel[channelId];
        if (!messages) return;
        const idSet = new Set(messageIds);
        state.byChannel[channelId] = messages.filter((m) => !idSet.has(m.id));
        const index = state.byId[channelId];
        if (index) {
          for (const id of messageIds) {
            delete index[id];
          }
        }
      });
    },

    setHasMore: (channelId, hasMore) => {
      set((state) => {
        state.hasMore[channelId] = hasMore;
      });
    },

    setLoading: (channelId, loading) => {
      set((state) => {
        if (loading) {
          state.isLoading[channelId] = true;
        } else {
          delete state.isLoading[channelId];
        }
      });
    },

    setError: (channelId, error) => {
      set((state) => {
        if (error) {
          state.error[channelId] = error;
        } else {
          delete state.error[channelId];
        }
        delete state.isLoading[channelId];
      });
    },

    setViewMode: (channelId, mode) => {
      set((state) => {
        state.viewMode[channelId] = mode;
      });
    },

    returnToPresent: (channelId) => {
      set((state) => {
        delete state.byChannel[channelId];
        delete state.byId[channelId];
        delete state.hasMore[channelId];
        delete state.hasMoreAfter[channelId];
        delete state.paging[channelId];
        delete state.gaps[channelId];
        delete state.viewMode[channelId];
        // Clear pending buffer — the re-fetch from getMessages will pick up
        // any messages that arrived while in historical mode.
        delete state.pendingMessages[channelId];
      });
    },

    patchEmbeds: (channelId, messageId, embeds) => {
      set((state) => {
        const messages = state.byChannel[channelId];
        if (!messages) return;
        const idx = messages.findIndex((m) => m.id === messageId);
        if (idx === -1) return;
        state.byChannel[channelId][idx].embeds = embeds;
        if (state.byId[channelId]?.[messageId]) {
          state.byId[channelId][messageId].embeds = embeds;
        }
      });
    },

    setReplyingTo: (channelId, message) => {
      set((state) => {
        if (message) {
          state.replyingTo[channelId] = message;
        } else {
          delete state.replyingTo[channelId];
        }
      });
    },

    reset: () => {
      set((state) => {
        state.byChannel = {};
        state.byId = {};
        state.hasMore = {};
        state.hasMoreAfter = {};
        state.jumpEpoch = {};
        state.paging = {};
        state.gaps = {};
        state.isLoading = {};
        state.error = {};
        state.viewMode = {};
        state.pendingMessages = {};
        state.replyingTo = {};
      });
    },
  })),
);
