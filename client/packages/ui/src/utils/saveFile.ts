import { isCapacitor } from '@meza/core';

/**
 * Save a file the user asked to download. Every download in the app ends
 * here. Browsers and Electron take a blob link with `download`. The iOS and
 * Android web views ignore those without an error, so the mobile apps save
 * natively; there the promise lasts until any share sheet closes.
 * Rejects when the file could not be saved.
 */
export async function saveFile(blob: Blob, name: string): Promise<void> {
  if (isCapacitor()) {
    const native = await import('./saveFileNative.ts');
    return native.saveFileNative(blob, name);
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Delete decrypted files that an earlier run of the mobile app wrote for the
 * share sheet and was closed before deleting.
 */
export async function clearSavedFileCache(): Promise<void> {
  if (!isCapacitor()) return;
  const native = await import('./saveFileNative.ts');
  return native.clearShareCache();
}
