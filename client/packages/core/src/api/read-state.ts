import { Code, ConnectError } from '@connectrpc/connect';
import { useAuthStore } from '../store/auth.ts';
import { useReadStateStore } from '../store/read-state.ts';
import { ackMessage } from './chat.ts';

const RETRY_DELAYS_MS = [2_000, 8_000, 30_000];

/** Failures worth another try; the rest would only fail the same way again. */
const TRANSIENT = new Set([
  Code.Unknown,
  Code.DeadlineExceeded,
  Code.ResourceExhausted,
  Code.Aborted,
  Code.Internal,
  Code.Unavailable,
]);

/** The newest acknowledgement per channel; a retry gives way to a later one. */
const newest = new Map<string, symbol>();

/** Marks a channel read up to a message the reader has seen. */
export function markMessagesRead(channelId: string, messageId: string): void {
  useReadStateStore.getState().updateReadState(channelId, messageId, 0);
  void acknowledge(channelId, messageId);
}

/** Marks everything in a channel or DM read, whether or not it is loaded. */
export function markChannelRead(channelId: string): void {
  const { byChannel, updateReadState } = useReadStateStore.getState();
  // The server knows what the newest message is, and its answer moves the
  // marker there.
  updateReadState(channelId, byChannel[channelId]?.lastReadMessageId ?? '', 0);
  void acknowledge(channelId, '');
}

async function acknowledge(channelId: string, messageId: string) {
  const token = Symbol();
  newest.set(channelId, token);
  const userId = useAuthStore.getState().user?.id;

  for (let attempt = 0; ; attempt++) {
    try {
      await ackMessage(channelId, messageId);
      break;
    } catch (err) {
      const cause = err instanceof Error ? (err.cause ?? err) : err;
      const delay = RETRY_DELAYS_MS[attempt];
      if (
        delay === undefined ||
        !TRANSIENT.has(ConnectError.from(cause).code)
      ) {
        console.warn('[read-state] mark read failed:', err);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (
        newest.get(channelId) !== token ||
        useAuthStore.getState().user?.id !== userId
      ) {
        return;
      }
      // "Everything" now would take in messages that arrived since.
      if (!messageId && useReadStateStore.getState().hasUnread(channelId)) {
        break;
      }
    }
  }
  if (newest.get(channelId) === token) newest.delete(channelId);
}
