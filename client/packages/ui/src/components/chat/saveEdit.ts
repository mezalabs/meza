import {
  buildEditedContent,
  canEditContent,
  editMessage,
  encryptMessage,
  type SpaceRef,
} from '@meza/core';
import { extractMentions } from '../../utils/mezaTokens.ts';

type Editable = {
  id: string;
  channelId: string;
  encryptedContent: Uint8Array;
  keyVersion: number;
};

/** With files to show, a message still stands without its text. */
export function canClearText(
  msg: { attachments: unknown[] },
  spaceRefs: SpaceRef[] | undefined,
): boolean {
  return msg.attachments.length > 0 || !!spaceRefs;
}

/**
 * Save new text for a message, keeping everything else stored with it.
 * Rejects with an Error whose message can be shown to the user.
 */
export async function saveEdit(
  msg: Editable,
  text: string,
  encrypt: boolean,
): Promise<void> {
  // It can stop being editable while the edit box is open: an edit made
  // elsewhere arrives encrypted.
  if (!canEditContent(msg)) {
    throw new Error('This message can’t be edited right now');
  }
  let encryptedContent = buildEditedContent(msg, text);
  let keyVersion: number | undefined;
  if (encrypt) {
    try {
      const encrypted = await encryptMessage(msg.channelId, encryptedContent);
      encryptedContent = encrypted.data;
      keyVersion = encrypted.keyVersion;
    } catch (err) {
      throw new Error('Encryption failed', { cause: err });
    }
  }
  try {
    await editMessage({
      channelId: msg.channelId,
      messageId: msg.id,
      encryptedContent,
      keyVersion,
      ...extractMentions(text),
    });
  } catch (err) {
    throw new Error('Failed to save edit', { cause: err });
  }
}
