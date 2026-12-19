import { MessageType, safeParseMessageText } from '@meza/core';
import { parseWebhookContent } from './webhookContent.ts';

interface PreviewableMessage {
  type: number;
  keyVersion: number;
  encryptedContent: Uint8Array;
}

/**
 * The markdown to preview a message by, in a reply bar or the pinned list;
 * null while it is still encrypted. A webhook message without text is
 * previewed by its first embed.
 */
export function messagePreviewMarkdown(msg: PreviewableMessage): string | null {
  if (msg.keyVersion > 0) return null;
  if (msg.type === MessageType.WEBHOOK) {
    const webhook = parseWebhookContent(msg.encryptedContent);
    const embed = webhook?.embeds?.[0];
    return webhook?.content || embed?.title || embed?.description || '';
  }
  return safeParseMessageText(msg.encryptedContent);
}
