import {
  decryptFile,
  fetchEncryptedMedia,
  getMediaURL,
  isCapacitor,
  type MediaTaskOptions,
  unwrapFileKey,
  useToastStore,
} from '@meza/core';
import { useDangerousDownloadStore } from '../stores/dangerousDownload.ts';
import type { ViewerAttachment } from '../stores/imageViewer.ts';
import { isDangerousFile } from './dangerousFiles.ts';
import { saveFile } from './saveFile.ts';

/**
 * Blob cache keys for an attachment's decrypted thumbnail and whole file,
 * shared by the message list and the viewer so each shows what the other
 * already decrypted.
 */
export const thumbBlobKey = (attachmentId: string) => `thumb-${attachmentId}`;
export const fullBlobKey = (attachmentId: string) =>
  `viewer-full-${attachmentId}`;

/** Fetch, unwrap and decrypt an attachment, on this device. */
export async function decryptAttachmentBytes(
  channelId: string,
  attachment: Pick<ViewerAttachment, 'id' | 'encryptedKey'>,
  opts: MediaTaskOptions = {},
): Promise<Uint8Array> {
  const fileKey = await unwrapFileKey(channelId, attachment.encryptedKey);
  const encrypted = await fetchEncryptedMedia(attachment.id, false, opts);
  return decryptFile(fileKey, encrypted);
}

/**
 * Save an attachment from the viewer: confirm first when either of its names
 * looks dangerous, then decrypt on this device and save it. The blob is typed
 * octet-stream; the name, not the sender's content type, decides how the
 * system treats it.
 */
export function downloadAttachment(
  channelId: string,
  attachment: ViewerAttachment,
): void {
  const run = async () => {
    try {
      const encrypted = attachment.encryptedKey.length > 0;
      // The apps can't save from a URL; they fetch the bytes like the rest.
      if (!encrypted && !isCapacitor()) {
        window.open(
          getMediaURL(attachment.id),
          '_blank',
          'noopener,noreferrer',
        );
        return;
      }
      const bytes = encrypted
        ? await decryptAttachmentBytes(channelId, attachment)
        : await fetchEncryptedMedia(attachment.id);
      await saveFile(
        new Blob([bytes as BlobPart], { type: 'application/octet-stream' }),
        attachment.filename,
      );
    } catch (err) {
      console.error(`[E2EE] Download failed for ${attachment.id}:`, err);
      useToastStore
        .getState()
        .addToast(`Couldn't download ${attachment.filename}.`, 'error');
    }
  };
  const risky = [attachment.filename, attachment.altFilename ?? ''].find(
    (n) => n && isDangerousFile(n),
  );
  if (risky)
    useDangerousDownloadStore.getState().request(risky, () => void run());
  else void run();
}
