import { buildEditedContent, editMessage, encryptMessage } from '@meza/core';
import { extractMentions } from '../../utils/mezaTokens.ts';

type Editable = {
  id: string;
  channelId: string;
  encryptedContent: Uint8Array;
  keyVersion: number;
};

/**
 * Save new text for a message, keeping everything else stored with it.
 * Rejects with an Error whose message can be shown to the user.
 */
export async function saveEdit(
  msg: Editable,
  text: string,
  encrypt: boolean,
): Promise<void> {
  let encryptedContent: Uint8Array;
  try {
    encryptedContent = buildEditedContent(msg, text);
  } catch (err) {
    // It can stop being editable while the edit box is open: an edit made
    // elsewhere arrives encrypted.
    throw new Error('This message can’t be edited right now', { cause: err });
  }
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
  await editMessage({
    channelId: msg.channelId,
    messageId: msg.id,
    encryptedContent,
    keyVersion,
    ...extractMentions(text),
  });
}
