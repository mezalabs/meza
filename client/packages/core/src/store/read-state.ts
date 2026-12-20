import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';

interface ReadStateData {
  lastReadMessageId: string;
  unreadCount: number;
  /**
   * The unread messages that count as mentions (notify/rules.ts); in a DM,
   * every one. The server's count, plus what arrived live since.
   */
  mentionOrDmCount: number;
}

export interface ReadStateState {
  byChannel: Record<string, ReadStateData>;
}

/**
 * The mention count after an update from the server. Older servers send none,
 * which says nothing about mentions: what was counted live stays.
 */
function nextMentions(
  known: ReadStateData | undefined,
  unreadCount: number,
  mentionCount: number | undefined,
): number {
  if (unreadCount === 0) return 0;
  return mentionCount ?? known?.mentionOrDmCount ?? 0;
}

export interface ReadStateActions {
  setReadStates: (
    states: Array<{
      channelId: string;
      lastReadMessageId: string;
      unreadCount: number;
      mentionCount?: number;
    }>,
  ) => void;
  updateReadState: (
    channelId: string,
    lastReadMessageId: string,
    unreadCount: number,
    mentionCount?: number,
  ) => void;
  /**
   * Apply what the server says. Ignored when it is about an older message
   * than this device has read: acknowledgements can be answered out of order,
   * and the late answer would turn the channel unread again.
   */
  applyServerReadState: (
    channelId: string,
    lastReadMessageId: string,
    unreadCount: number,
    mentionCount?: number,
  ) => void;
  /** Forget channels that are gone, so they no longer count toward a badge. */
  removeChannels: (channelIds: Iterable<string>) => void;
  incrementUnread: (channelId: string) => void;
  incrementUnreadWithMention: (channelId: string) => void;
  getUnreadCount: (channelId: string) => number;
  hasUnread: (channelId: string) => boolean;
  getTotalUnreadCount: () => number;
  getTotalMentionOrDmCount: () => number;
  reset: () => void;
}

export const useReadStateStore = create<ReadStateState & ReadStateActions>()(
  immer((set, get) => ({
    byChannel: {},

    setReadStates: (states) => {
      set((state) => {
        // Replace the entire map so stale counts from a previous gateway
        // connection (within the same page session) are cleared.
        const fresh: Record<string, ReadStateData> = {};
        for (const s of states) {
          fresh[s.channelId] = {
            lastReadMessageId: s.lastReadMessageId,
            unreadCount: s.unreadCount,
            mentionOrDmCount: nextMentions(
              state.byChannel[s.channelId],
              s.unreadCount,
              s.mentionCount,
            ),
          };
        }
        state.byChannel = fresh;
      });
    },

    updateReadState: (
      channelId,
      lastReadMessageId,
      unreadCount,
      mentionCount,
    ) => {
      set((state) => {
        state.byChannel[channelId] = {
          lastReadMessageId,
          unreadCount,
          mentionOrDmCount: nextMentions(
            state.byChannel[channelId],
            unreadCount,
            mentionCount,
          ),
        };
      });
    },

    applyServerReadState: (
      channelId,
      lastReadMessageId,
      unreadCount,
      mentionCount,
    ) => {
      const known = get().byChannel[channelId]?.lastReadMessageId ?? '';
      if (lastReadMessageId < known) return;
      get().updateReadState(
        channelId,
        lastReadMessageId,
        unreadCount,
        mentionCount,
      );
    },

    removeChannels: (channelIds) => {
      set((state) => {
        for (const id of channelIds) delete state.byChannel[id];
      });
    },

    incrementUnread: (channelId) => {
      set((state) => {
        const existing = state.byChannel[channelId];
        if (existing) {
          existing.unreadCount++;
        } else {
          state.byChannel[channelId] = {
            lastReadMessageId: '',
            unreadCount: 1,
            mentionOrDmCount: 0,
          };
        }
      });
    },

    incrementUnreadWithMention: (channelId) => {
      set((state) => {
        const existing = state.byChannel[channelId];
        if (existing) {
          existing.unreadCount++;
          existing.mentionOrDmCount++;
        } else {
          state.byChannel[channelId] = {
            lastReadMessageId: '',
            unreadCount: 1,
            mentionOrDmCount: 1,
          };
        }
      });
    },

    getUnreadCount: (channelId) => {
      return get().byChannel[channelId]?.unreadCount ?? 0;
    },

    hasUnread: (channelId) => {
      return (get().byChannel[channelId]?.unreadCount ?? 0) > 0;
    },

    getTotalUnreadCount: () => {
      let total = 0;
      for (const data of Object.values(get().byChannel)) {
        total += data.unreadCount;
      }
      return total;
    },

    getTotalMentionOrDmCount: () => {
      let total = 0;
      for (const data of Object.values(get().byChannel)) {
        total += data.mentionOrDmCount;
      }
      return total;
    },

    reset: () => {
      set((state) => {
        state.byChannel = {};
      });
    },
  })),
);
