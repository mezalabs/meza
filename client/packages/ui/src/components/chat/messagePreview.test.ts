import { buildMessageContent, MessageType } from '@meza/core';
import { describe, expect, it } from 'vitest';
import { messagePreviewMarkdown } from './messagePreview.ts';

const utf8 = (s: string) => new TextEncoder().encode(s);

describe('messagePreviewMarkdown', () => {
  it('reads both message formats', () => {
    for (const encryptedContent of [utf8('hi'), buildMessageContent('hi')]) {
      expect(
        messagePreviewMarkdown({ type: 0, keyVersion: 0, encryptedContent }),
      ).toBe('hi');
    }
  });

  it('says so while encrypted', () => {
    expect(
      messagePreviewMarkdown({
        type: 0,
        keyVersion: 2,
        encryptedContent: utf8('\u0007ciphertext'),
      }),
    ).toBe('[Encrypted message]');
  });

  it("shows a webhook message's text or first embed, not its JSON", () => {
    const preview = (content: object) =>
      messagePreviewMarkdown({
        type: MessageType.WEBHOOK,
        keyVersion: 0,
        encryptedContent: utf8(JSON.stringify({ webhook_id: 'w', ...content })),
      });
    expect(preview({ content: 'deployed' })).toBe('deployed');
    expect(preview({ embeds: [{ title: 'PR opened' }] })).toBe('PR opened');
    expect(preview({})).toBe('');
  });
});
