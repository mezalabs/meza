import {
  decryptFetchedMessages,
  getMessages,
  useMessageStore,
} from '@meza/core';
import { showChannelPane } from '../../stores/tiling.ts';

/**
 * "Show in chat": bring up the channel and jump to the message a Space file
 * was posted in, the way search results do. The Space pane stays open.
 */
export function showMessageInChat(
  channelId: string,
  messageId: string,
  besidePaneId?: string,
): void {
  if (!messageId) return;
  showChannelPane(channelId, besidePaneId);
  jumpToMessage(channelId, messageId);
}

/** Load history around a message in a channel already on screen and highlight it. */
export function jumpToMessage(channelId: string, messageId: string): void {
  useMessageStore.getState().setViewMode(channelId, 'historical');
  getMessages(channelId, { around: messageId })
    // The window was just replaced with raw history; decrypt before scrolling.
    .then((res) => decryptFetchedMessages(channelId, res.messages))
    .then(() => {
      requestAnimationFrame(() => {
        const el = document.querySelector(
          `[data-message-id="${CSS.escape(messageId)}"]`,
        );
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.animate(
          [
            { backgroundColor: 'rgba(var(--accent-rgb, 99 102 241) / 0.15)' },
            { backgroundColor: 'transparent' },
          ],
          { duration: 1500, easing: 'ease-out' },
        );
      });
    })
    .catch(() => {});
}
