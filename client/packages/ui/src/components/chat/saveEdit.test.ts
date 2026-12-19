import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  editMessage: vi.fn(),
  encryptMessage: vi.fn(),
}));
vi.mock('@meza/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@meza/core')>()),
  ...mocks,
}));

import { buildMessageContent, parseMessageContent } from '@meza/core';
import { canClearText, saveEdit } from './saveEdit.ts';

const USER = '01HZXK5M8E3J6Q9P2RVTYWN4AB';
const msg = {
  id: 'm1',
  channelId: 'c1',
  keyVersion: 0,
  encryptedContent: buildMessageContent(
    'before',
    new Map([
      [
        'att-1',
        {
          microThumb: new Uint8Array([1, 2, 3]),
          filename: 'photo.jpg',
          contentType: 'image/jpeg',
        },
      ],
    ]),
    [{ entryId: 'e1', name: 'deck.pdf' }],
  ),
};
const before = parseMessageContent(msg.encryptedContent);

beforeEach(() => {
  mocks.editMessage.mockReset().mockResolvedValue({});
  // Stands in for ciphertext, so the test can read what was encrypted.
  mocks.encryptMessage
    .mockReset()
    .mockImplementation(async (_channel: string, data: Uint8Array) => ({
      data,
      keyVersion: 7,
    }));
});

describe('saveEdit', () => {
  it.each([
    ['encrypted', true, 7],
    ['unencrypted', false, undefined],
  ])(
    'keeps attachment details and Space files (%s)',
    async (_n, encrypt, keyVersion) => {
      await saveEdit(msg, `hi <@${USER}>`, encrypt);

      const sent = mocks.editMessage.mock.calls[0][0];
      expect(sent).toMatchObject({
        channelId: 'c1',
        messageId: 'm1',
        keyVersion,
        mentionedUserIds: [USER],
      });
      expect(parseMessageContent(sent.encryptedContent)).toEqual({
        ...before,
        text: `hi <@${USER}>`,
      });
    },
  );

  it('saves nothing when the message is encrypted again by an edit elsewhere', async () => {
    await expect(
      saveEdit({ ...msg, keyVersion: 3 }, 'x', true),
    ).rejects.toThrow('can’t be edited');
    expect(mocks.editMessage).not.toHaveBeenCalled();
  });

  it('rejects when encrypting or saving fails, so the edit box keeps the text', async () => {
    mocks.editMessage.mockRejectedValueOnce(new Error('offline'));
    await expect(saveEdit(msg, 'x', true)).rejects.toThrow(
      'Failed to save edit',
    );
    mocks.encryptMessage.mockRejectedValueOnce(new Error('no key'));
    await expect(saveEdit(msg, 'x', true)).rejects.toThrow('Encryption failed');
  });
});

describe('canClearText', () => {
  it('needs an attachment or a Space file', () => {
    expect(canClearText({ attachments: [] }, undefined)).toBe(false);
    expect(canClearText({ attachments: [{}] }, undefined)).toBe(true);
    expect(canClearText({ attachments: [] }, [{ e: 'e1', n: '' }])).toBe(true);
  });
});
