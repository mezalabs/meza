import {
  type Attachment,
  decryptSpaceAttachment,
  describeSpaceError,
  namesForDangerCheck,
} from '@meza/core';
import { useDangerousDownloadStore } from '../../stores/dangerousDownload.ts';
import { isDangerousFile } from '../../utils/dangerousFiles.ts';
import { saveFile } from '../../utils/saveFile.ts';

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
      await saveFile(blob, name);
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
