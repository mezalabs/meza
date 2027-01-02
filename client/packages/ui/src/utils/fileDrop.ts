// Decisions for files dragged in from the OS (desktop, file manager) or
// pasted, kept free of React and the DOM so they can be unit-tested in node.
// The chat drop zone, the composer and a Space's drop zone all use them.

import {
  type ElectronAPI,
  isAnimatedImageBytes,
  sanitizeFilename,
} from '@meza/core';
import { plural } from './plural.ts';

/** What the chat composer accepts per message (the server allows 50 MB). */
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/**
 * Whether a drag carries files from outside the app.
 *
 * `types` lists "Files" for OS file drags, but also for images and links
 * dragged from inside the page in Chromium, so a drag that started in this
 * window (`internal`, from a dragstart seen here) never counts. Pointer
 * drags (dnd-kit panes, the sidebar) fire no HTML drag events at all, and
 * a Space entry carries its own type with no "Files".
 */
export function isExternalFileDrag(
  types: Iterable<string> | null | undefined,
  internal: boolean,
): boolean {
  if (internal || !types) return false;
  for (const t of types) if (t === 'Files') return true;
  return false;
}

/** The part of a DataTransferItem a drop reads. */
export interface DropItemLike {
  kind: string;
  getAsFile(): File | null;
  webkitGetAsEntry?: () => { isDirectory: boolean } | null;
}

/** The part of a DataTransfer a drop reads. */
export interface DropDataLike {
  items?: ArrayLike<DropItemLike> | null;
  files?: ArrayLike<File> | null;
}

export interface DroppedFiles {
  files: File[];
  /** Folders in the drop; they aren't attached. */
  folders: number;
  /** File items the browser couldn't hand over. */
  unreadable: number;
}

/**
 * The plain files of a drop. Call it inside the drop handler: the
 * DataTransfer is emptied once the handler returns. Folders are skipped
 * (no recursive upload) and counted, as are items that yield no file.
 */
export function extractDroppedFiles(
  data: DropDataLike | null | undefined,
): DroppedFiles {
  const out: DroppedFiles = { files: [], folders: 0, unreadable: 0 };
  if (!data) return out;
  const items = data.items ? Array.from(data.items) : [];
  if (items.length === 0) {
    out.files = data.files ? Array.from(data.files) : [];
    return out;
  }
  for (const item of items) {
    if (item.kind !== 'file') continue;
    let entry: { isDirectory: boolean } | null = null;
    try {
      entry = item.webkitGetAsEntry?.() ?? null;
    } catch {
      entry = null;
    }
    if (entry?.isDirectory) {
      out.folders++;
      continue;
    }
    const file = item.getAsFile();
    if (file) out.files.push(file);
    else out.unreadable++;
  }
  return out;
}

export interface AttachmentPlan {
  accepted: File[];
  /** Names of files over the size limit. */
  tooLarge: string[];
  /** Files left out because the message was full. */
  overLimit: number;
}

/**
 * Which files join a message that already holds `existing`. The size check
 * comes first, so an oversized file never takes a slot from one that fits.
 */
export function planAttachments(
  files: readonly File[],
  existing: number,
  maxFiles = MAX_ATTACHMENTS,
  maxBytes = MAX_ATTACHMENT_BYTES,
): AttachmentPlan {
  const plan: AttachmentPlan = { accepted: [], tooLarge: [], overLimit: 0 };
  let room = Math.max(0, maxFiles - existing);
  for (const file of files) {
    if (file.size > maxBytes) plan.tooLarge.push(file.name);
    else if (room > 0) {
      plan.accepted.push(file);
      room--;
    } else plan.overLimit++;
  }
  return plan;
}

/** Short messages for what a drop or pick left out; empty when nothing was. */
export function skippedNotices(
  plan: Pick<AttachmentPlan, 'tooLarge' | 'overLimit'>,
  dropped: Pick<DroppedFiles, 'folders' | 'unreadable'> = {
    folders: 0,
    unreadable: 0,
  },
  maxFiles = MAX_ATTACHMENTS,
  maxBytes = MAX_ATTACHMENT_BYTES,
): string[] {
  const out: string[] = [];
  const mb = Math.round(maxBytes / (1024 * 1024));
  if (plan.tooLarge.length === 1)
    out.push(`${plan.tooLarge[0]} is over the ${mb} MB limit.`);
  else if (plan.tooLarge.length > 1)
    out.push(
      `${plural(plan.tooLarge.length, 'file')} are over the ${mb} MB limit.`,
    );
  if (plan.overLimit > 0)
    out.push(
      `A message holds ${maxFiles} files; ${plural(plan.overLimit, 'file')} left out.`,
    );
  if (dropped.folders > 0)
    out.push(
      `Folders can't be attached; ${plural(dropped.folders, 'folder')} skipped.`,
    );
  if (dropped.unreadable > 0)
    out.push(`${plural(dropped.unreadable, 'item')} couldn't be read.`);
  return out;
}

export interface ChatDropState {
  /** SEND_MESSAGES here (always true in DMs). */
  maySend: boolean;
  /** ATTACH_FILES here (always true in DMs). */
  mayAttach: boolean;
  /** The channel key is held, so the composer is shown. */
  keysAvailable: boolean;
  /** Encryption is set up and ready to encrypt. */
  encryptionReady: boolean;
  /** Viewing older messages, where the composer is disabled. */
  historical: boolean;
}

/** Why files can't be dropped on this chat, or null when they can. */
export function chatDropBlockReason(s: ChatDropState): string | null {
  if (!s.maySend) return 'You can’t send messages here.';
  if (!s.mayAttach) return 'You can’t attach files here.';
  if (!s.keysAvailable || !s.encryptionReady)
    return 'Waiting for encryption keys. Try again in a moment.';
  if (s.historical) return 'Return to the present to attach files.';
  return null;
}

/** Overlay text naming where the files go. */
export function chatDropLabel(target: {
  channelName?: string;
  dmName?: string;
}): string {
  if (target.channelName) return `Drop to attach to #${target.channelName}`;
  if (target.dmName) return `Drop to attach to your chat with ${target.dmName}`;
  return 'Drop to attach';
}

/** The part of a clipboard DataTransfer a paste reads. */
export interface PasteDataLike extends DropDataLike {
  types: ArrayLike<string>;
  getData?(format: string): string;
}

/**
 * Files a paste should attach: a screenshot, files copied in a file
 * manager, or an image copied from a web page or an app. Empty when the
 * paste is text: rich text (HTML with words in it) from an office app or a
 * browser often carries a picture of itself too, and that paste means its
 * text.
 *
 * An image copied in a browser comes as HTML too, a bare `<img>` with no
 * words (Chromium: text/html and the image as a PNG, no text/plain; others
 * may add the image's URL as text/plain), so it is the HTML's words that decide,
 * not its presence. `htmlText` reads them; it must parse inert.
 */
export function pastedFiles(
  data: PasteDataLike | null | undefined,
  htmlText: (html: string) => string,
): File[] {
  if (!data) return [];
  if (Array.from(data.types).includes('text/html')) {
    const html = data.getData?.('text/html') ?? '';
    if (htmlText(html).trim() !== '') return [];
  }
  return extractDroppedFiles(data).files;
}

/** The desktop app's fetch of the GIF behind a copied image. */
export type OriginalGifFetcher = NonNullable<
  ElectronAPI['clipboard']
>['originalGif'];

/** A name for a GIF: its URL's last path segment. */
export function gifFileName(url: string): string {
  let name = '';
  try {
    name = new URL(url).pathname.split('/').pop() ?? '';
    name = decodeURIComponent(name);
  } catch {}
  name = sanitizeFilename(name.replace(/[/\\]/g, ''));
  return /\.gif$/i.test(name) ? name : `${name}.gif`;
}

/**
 * An image copied in Chromium comes as a still PNG, even from a GIF. Where
 * the desktop app can fetch the original (`fetchGif`, which reads the URL
 * from the clipboard itself), and the paste is that one PNG beside an
 * <img> naming a .gif, this gives a function that fetches the GIF, for the
 * composer to call once it would take the paste. That resolves to the PNG
 * when the GIF can't be had, doesn't animate, or is over the attachment
 * limit. Anything else passes through as it is.
 *
 * The web app can't do this: the image's site would have to allow it
 * (CORS), and almost none do.
 */
export function preferOriginalGif(
  files: File[],
  html: string,
  fetchGif: OriginalGifFetcher | undefined,
): File[] | (() => Promise<File[]>) {
  if (
    !fetchGif ||
    files.length !== 1 ||
    files[0].type !== 'image/png' ||
    !/<img\b[^>]*\.gif\b/i.test(html)
  )
    return files;
  return () =>
    fetchGif().then(
      (gif) =>
        gif &&
        gif.bytes.length <= MAX_ATTACHMENT_BYTES &&
        isAnimatedImageBytes(gif.bytes, 'image/gif')
          ? [
              new File([gif.bytes as BlobPart], gifFileName(gif.url), {
                type: 'image/gif',
              }),
            ]
          : files,
      () => files,
    );
}
