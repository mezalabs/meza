/**
 * Paging through a channel's history from the window the store holds:
 * older pages as the reader scrolls up, newer ones (after a jump into
 * history) as they scroll back down to the present.
 *
 * One request per channel and direction is in flight at a time, however
 * many panes show the channel. Each page is decrypted through the same path
 * as every other fetch (decryptFetchedMessages), which fetches channel keys
 * for older key versions on demand.
 */

import { createClient } from '@connectrpc/connect';
import { ChatService } from '@meza/gen/meza/v1/chat_pb.ts';
import { decryptFetchedMessages } from '../crypto/decrypt-store.ts';
import { useMessageStore } from '../store/messages.ts';
import { MESSAGE_PAGE_SIZE } from '../utils/message-paging.ts';
import { getReactions } from './chat.ts';
import { transport } from './client.ts';

const chatClient = createClient(ChatService, transport);

type Direction = 'older' | 'newer';

const inFlight = new Map<string, Promise<boolean>>();

/**
 * Load the page before the oldest loaded message. Resolves true if a page
 * joined the window; false if there is nothing more, one was already
 * loading (its result is shared), or the request failed (the store's paging
 * status says 'error' until a retry).
 */
export function loadOlderMessages(channelId: string): Promise<boolean> {
  return loadPage(channelId, 'older');
}

/** Load the page after the newest loaded message, toward the present. */
export function loadNewerMessages(channelId: string): Promise<boolean> {
  return loadPage(channelId, 'newer');
}

function loadPage(channelId: string, direction: Direction): Promise<boolean> {
  const key = `${channelId}:${direction}`;
  const running = inFlight.get(key);
  if (running) return running;

  const state = useMessageStore.getState();
  const window = state.byChannel[channelId] ?? [];
  const more =
    direction === 'older'
      ? state.hasMore[channelId]
      : state.hasMoreAfter[channelId];
  const edge = direction === 'older' ? window[0] : window[window.length - 1];
  if (!more || !edge) return Promise.resolve(false);
  const cursor = edge.id;

  const run = (async () => {
    const store = useMessageStore.getState();
    store.setPaging(channelId, direction, 'loading');
    try {
      const res = await chatClient.getMessages({
        channelId,
        before: direction === 'older' ? cursor : '',
        after: direction === 'newer' ? cursor : '',
        around: '',
        limit: MESSAGE_PAGE_SIZE,
      });
      const joined =
        direction === 'older'
          ? store.applyOlderPage(channelId, res.messages, cursor, res.hasMore)
          : store.applyNewerPage(channelId, res.messages, cursor, res.hasMore);
      if (joined && res.messages.length > 0) {
        getReactions(
          channelId,
          res.messages.map((m) => m.id),
        ).catch(() => {});
        // Left encrypted on failure; ChannelView re-decrypts once keys arrive.
        await decryptFetchedMessages(channelId, res.messages).catch(() => 0);
      }
      useMessageStore.getState().setPaging(channelId, direction, null);
      return joined;
    } catch (err) {
      console.warn(`[history] loading ${direction} messages failed:`, err);
      useMessageStore.getState().setPaging(channelId, direction, 'error');
      return false;
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, run);
  return run;
}
