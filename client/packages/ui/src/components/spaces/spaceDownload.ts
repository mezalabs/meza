import {
  type Attachment,
  decryptSpaceAttachment,
  describeSpaceError,
  namesForDangerCheck,
} from '@meza/core';
import { useDangerousDownloadStore } from '../../stores/dangerousDownload.ts';
import { isDangerousFile } from '../../utils/dangerousFiles.ts';

/**
 * Hand a decrypted file to the platform. Today: a blob link with
 * `download`, which browsers and Electron honour. This is the one place to
 * change for native saving on iOS and Android (Capacitor web views ignore
 * the attribute).
 */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Download a Space file: confirm first when the name looks dangerous, then
 * decrypt on this device and save it under the name shown in the Space.
 * Every Download action in Spaces (pane, action sheet, viewer, share card)
 * goes through here.
 */
export function downloadSpaceFile(params: {
  channelId: string;
  attachment: Attachment;
  /** The name shown in the Space, which may differ from the filename */
  name: string;
  onError: (message: string, err: unknown) => void;
}): void {
  const { channelId, attachment, name, onError } = params;
  const run = async () => {
    try {
      const blob = await decryptSpaceAttachment(channelId, attachment);
      saveBlob(blob, name);
    } catch (err) {
      onError(`${name}: ${describeSpaceError(err)}`, err);
    }
  };
  const risky = namesForDangerCheck(name, attachment.filename).find((n) =>
    isDangerousFile(n),
  );
  if (risky)
    useDangerousDownloadStore.getState().request(risky, () => void run());
  else void run();
}
