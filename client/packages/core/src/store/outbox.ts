import type { Message } from '@meza/gen/meza/v1/models_pb.ts';
import { create } from 'zustand';
import type { MessageMentions } from '../utils/mentions.ts';

/** A text message from the moment it is entered until the server has it. */
export interface OutgoingMessage {
  id: string;
  channelId: string;
  /** What was typed, mentions and custom emoji as wire tokens. */
  text: string;
  mentions: MessageMentions;
  replyTo: Message | null;
  status: 'sending' | 'failed';
  /** Shown in its channel: it failed, or is taking a while. */
  visible: boolean;
  /** Why it failed, readable. */
  error: string;
  /** False when sending the same thing again can't work. */
  canRetry: boolean;
  /**
   * The ciphertexts of attempts that ended without an answer. The server may
   * have stored any of them. Each is unique, so finding one in the channel's
   * messages means this one was sent.
   */
  unanswered: Uint8Array[];
  /** The channel's newest message before the first attempt, '' for none. */
  after: string;
}

export interface OutboxState {
  /** In the order they were entered, across channels. */
  messages: OutgoingMessage[];
  /**
   * The server said it deduplicates sends by nonce: an attempt sent again is
   * answered with the message an earlier one stored, if any.
   */
  serverDedupes: boolean;
}

export interface OutboxActions {
  add: (message: OutgoingMessage) => void;
  patch: (id: string, patch: Partial<OutgoingMessage>) => void;
  /** Sent after all, or discarded. */
  remove: (id: string) => void;
  reset: () => void;
}

/**
 * Text messages not sent yet, including those that failed. They are plaintext
 * outside the E2EE boundary, so like the composer's drafts they stay in
 * memory: do NOT persist them.
 */
export const useOutboxStore = create<OutboxState & OutboxActions>()((set) => ({
  messages: [],
  serverDedupes: false,

  add: (message) => set((s) => ({ messages: [...s.messages, message] })),

  patch: (id, patch) =>
    set((s) =>
      s.messages.some((m) => m.id === id)
        ? {
            messages: s.messages.map((m) =>
              m.id === id ? { ...m, ...patch } : m,
            ),
          }
        : s,
    ),

  remove: (id) =>
    set((s) =>
      s.messages.some((m) => m.id === id)
        ? { messages: s.messages.filter((m) => m.id !== id) }
        : s,
    ),

  reset: () => set({ messages: [], serverDedupes: false }),
}));
