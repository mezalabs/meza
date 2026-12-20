import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { stripInvisibleControls, useToastStore } from '@meza/core';
import { nanoid } from 'nanoid';

/** Where files wait for the share sheet, inside the app's private cache. */
const SHARE_DIR = 'downloads';
/** How long the app a file was shared to may take to read it. */
const SHARED_FILE_TTL_MS = 10 * 60_000;
/**
 * Bytes per call to the native side, which takes base64 strings. A multiple
 * of 3, so that no chunk but the last is padded.
 */
const CHUNK_BYTES = 3 * 256 * 1024;
/** Name length limit in UTF-8 bytes: 255 on both systems, less a number. */
const MAX_NAME_BYTES = 200;

interface Target {
  path: string;
  directory: Directory;
}

/** One at a time: names are picked by looking, and only one sheet can open. */
let queue: Promise<unknown> = Promise.resolve();

export function saveFileNative(blob: Blob, name: string): Promise<void> {
  const run = queue.then(() => save(blob, safeFileName(name)));
  queue = run.catch(() => {});
  return run;
}

async function save(blob: Blob, name: string): Promise<void> {
  if (Capacitor.getPlatform() === 'android') {
    const saved = await saveToDownloads(blob, name);
    if (saved) {
      useToastStore.getState().addToast(`Saved ${saved} to Downloads.`, 'info');
      return;
    }
  }
  await share(blob, name);
}

/**
 * Android 11 and later let an app add files to Downloads without asking.
 * Returns the name used, or null where that isn't allowed (older versions).
 */
async function saveToDownloads(
  blob: Blob,
  name: string,
): Promise<string | null> {
  const { stem, ext } = splitName(name);
  for (let n = 0; n < 100; n++) {
    const candidate = n === 0 ? name : `${stem} (${n})${ext}`;
    const target = {
      path: `Download/${candidate}`,
      directory: Directory.ExternalStorage,
    };
    const taken = await Filesystem.stat(target).then(
      () => true,
      () => false,
    );
    if (taken) continue;
    try {
      await write(target, blob);
      return candidate;
    } catch (err) {
      console.warn('[download] could not write to Downloads:', err);
      return null;
    }
  }
  return null;
}

async function share(blob: Blob, name: string): Promise<void> {
  const folder = {
    path: `${SHARE_DIR}/${nanoid()}`,
    directory: Directory.Cache,
  };
  const remove = () =>
    Filesystem.rmdir({ ...folder, recursive: true }).catch(() => {});
  try {
    const uri = await write(
      { ...folder, path: `${folder.path}/${name}` },
      blob,
    );
    await Share.share({ files: [uri] });
  } catch (err) {
    await remove();
    if (err instanceof Error && err.message === 'Share canceled') return;
    throw err;
  }
  // The sheet closes before the receiving app has necessarily read the file.
  setTimeout(() => void remove(), SHARED_FILE_TTL_MS);
}

export function clearShareCache(): Promise<void> {
  const run = queue.then(async () => {
    await Filesystem.rmdir({
      path: SHARE_DIR,
      directory: Directory.Cache,
      recursive: true,
    }).catch(() => {}); // Nothing there
  });
  queue = run;
  return run;
}

/** Write the whole blob, or leave nothing. Returns the file's URI. */
async function write(target: Target, blob: Blob): Promise<string> {
  const { uri } = await Filesystem.writeFile({
    ...target,
    data: await base64(blob.slice(0, CHUNK_BYTES)),
    recursive: true,
  });
  try {
    for (let at = CHUNK_BYTES; at < blob.size; at += CHUNK_BYTES) {
      await Filesystem.appendFile({
        ...target,
        data: await base64(blob.slice(at, at + CHUNK_BYTES)),
      });
    }
  } catch (err) {
    await Filesystem.deleteFile(target).catch(() => {});
    throw err;
  }
  return uri;
}

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // An empty blob reads as "data:", with no comma.
      resolve((reader.result as string).split(',')[1] ?? '');
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** The sender chose the name: make it one plain, visible path component. */
function safeFileName(name: string): string {
  const cleaned = stripInvisibleControls(name)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
  if (!cleaned) return 'download';
  const { stem, ext } = splitName(cleaned);
  const size = (s: string) => new TextEncoder().encode(s).length;
  const chars = Array.from(stem);
  while (chars.length > 1 && size(chars.join('') + ext) > MAX_NAME_BYTES)
    chars.pop();
  return chars.join('') + ext;
}

/** `ext` includes the dot; a long "extension" is part of the name. */
function splitName(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || name.length - dot > 20) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}
