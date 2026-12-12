import {
  decryptFile,
  fetchEncryptedMedia,
  getMediaURL,
  unwrapFileKey,
  useToastStore,
} from '@meza/core';
import { saveBlob } from '../components/spaces/spaceDownload.ts';
import { useDangerousDownloadStore } from '../stores/dangerousDownload.ts';
import type { ViewerAttachment } from '../stores/imageViewer.ts';
import { isDangerousFile } from './dangerousFiles.ts';

/** Fetch, unwrap and decrypt an attachment, on this device. */
export async function decryptAttachmentBytes(
  channelId: string,
  attachment: Pick<ViewerAttachment, 'id' | 'encryptedKey'>,
): Promise<Uint8Array> {
  const fileKey = await unwrapFileKey(channelId, attachment.encryptedKey);
  const encrypted = await fetchEncryptedMedia(attachment.id);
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
      if (attachment.encryptedKey.length === 0) {
        window.open(
          getMediaURL(attachment.id),
          '_blank',
          'noopener,noreferrer',
        );
        return;
      }
      const bytes = await decryptAttachmentBytes(channelId, attachment);
      saveBlob(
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
