import { type SpaceEntry, SpaceEntryKind, SpaceRetention } from '@meza/core';
import type { ViewerAttachment } from '../../stores/imageViewer.ts';
import { attachmentPreviewPlan } from '../../utils/filePreview.ts';
import { formatSize } from './fileVisuals.tsx';

/**
 * The Space pane's decisions that don't need a DOM: folder history, which
 * actions an entry offers, what a tap does, and how a row is described.
 * Kept pure so node-only Vitest can cover them.
 */

// --- Folder history --------------------------------------------------------------------

export interface FolderHistory {
  /** undefined until a folder is chosen: the root */
  current: string | undefined;
  back: string[];
  forward: string[];
}

export function initialHistory(current?: string): FolderHistory {
  return { current, back: [], forward: [] };
}

/** Open a folder. `from` is the folder on screen (current may be unset). */
export function historyGo(
  h: FolderHistory,
  id: string,
  from: string | undefined = h.current,
): FolderHistory {
  if (id === from) return h;
  return {
    current: id,
    back: from ? [...h.back, from] : h.back,
    forward: [],
  };
}

export function historyBack(
  h: FolderHistory,
  from: string | undefined = h.current,
): FolderHistory {
  if (h.back.length === 0) return h;
  const prev = h.back[h.back.length - 1];
  return {
    current: prev,
    back: h.back.slice(0, -1),
    forward: from ? [from, ...h.forward] : h.forward,
  };
}

export function historyForward(
  h: FolderHistory,
  from: string | undefined = h.current,
): FolderHistory {
  if (h.forward.length === 0) return h;
  const [next, ...rest] = h.forward;
  return {
    current: next,
    back: from ? [...h.back, from] : h.back,
    forward: rest,
  };
}

/**
 * How many levels below the Space's top a folder is, from its breadcrumbs
 * (which start at the root). On phones each level is one press of Back.
 */
export function folderDepth(crumbs: readonly { id: string }[]): number {
  return Math.max(0, crumbs.length - 1);
}

// --- View mode ---------------------------------------------------------------------------

export type ViewMode = 'icons' | 'details';

/** A saved choice wins; otherwise a list on touch, icons with a mouse. */
export function initialViewMode(
  stored: string | null,
  touch: boolean,
): ViewMode {
  if (stored === 'icons' || stored === 'details') return stored;
  return touch ? 'details' : 'icons';
}

// --- Entries -----------------------------------------------------------------------------

export function isFile(e: SpaceEntry): boolean {
  return e.kind === SpaceEntryKind.FILE;
}

/**
 * The entry's file as the viewer gets it: under the name shown in the Space,
 * with the original filename kept to decide its type and danger too.
 */
export function viewerAttachment(e: SpaceEntry): ViewerAttachment | null {
  if (!isFile(e) || !e.attachment) return null;
  return {
    ...e.attachment,
    filename: e.name,
    altFilename: e.attachment.filename,
  };
}

/** Opens in the viewer: images, video, audio, text and code. */
export function isPreviewable(e: SpaceEntry): boolean {
  const att = viewerAttachment(e);
  return !!att && attachmentPreviewPlan(att).kind !== 'none';
}

export function crumbLabel(e: SpaceEntry): string {
  if (e.kind === SpaceEntryKind.ROOT) return 'Space';
  if (e.kind === SpaceEntryKind.INBOX) return 'uploads';
  return e.name;
}

/** What tapping (or clicking) an entry does. */
export type OpenBehavior = 'reveal' | 'folder' | 'view' | 'download' | 'sheet';

export function openBehavior(
  entry: SpaceEntry,
  opts: { touch: boolean; covered: boolean },
): OpenBehavior {
  if (opts.covered) return 'reveal';
  if (!isFile(entry)) return 'folder';
  if (isPreviewable(entry)) return 'view';
  // On a phone a tap shouldn't start a download unasked; offer the sheet.
  return opts.touch ? 'sheet' : 'download';
}

export type EntryActionKey =
  | 'download'
  | 'chat'
  | 'share'
  | 'move'
  | 'rename'
  | 'remove';

export interface EntryActionSpec {
  key: EntryActionKey;
  label: string;
  /** Accessible name: names the entry, as screen readers read it alone. */
  ariaLabel: string;
  danger?: boolean;
  /** Menus start a new group when this changes */
  group: number;
}

/**
 * The actions an entry offers, shared by its menus, the details row and the
 * touch action sheet. On touch, sharing stages a draft in the composer
 * ("Add to message") rather than posting at once.
 */
export function entryActionSpecs(
  entry: SpaceEntry,
  canManage: boolean,
  opts: { touch: boolean },
): EntryActionSpec[] {
  if (entry.kind === SpaceEntryKind.INBOX) return [];
  const file = isFile(entry);
  const inInbox = entry.retention === SpaceRetention.INBOX;
  const n = entry.name;
  const out: EntryActionSpec[] = [];
  if (file)
    out.push({
      key: 'download',
      label: 'Download',
      ariaLabel: `Download ${n}`,
      group: 0,
    });
  if (file && entry.sourceMessageId)
    out.push({
      key: 'chat',
      label: 'Show in chat',
      ariaLabel: `Show ${n} in chat`,
      group: 0,
    });
  if (entry.retention === SpaceRetention.KEPT)
    out.push(
      opts.touch
        ? {
            key: 'share',
            label: 'Add to message',
            ariaLabel: `Add ${n} to a message`,
            group: 0,
          }
        : {
            key: 'share',
            label: 'Share to chat',
            ariaLabel: `Share ${n} to chat`,
            group: 0,
          },
    );
  if (canManage)
    out.push({
      key: 'move',
      label: inInbox ? 'File in Space…' : 'Move to…',
      ariaLabel: inInbox ? `File ${n} in Space` : `Move ${n}`,
      group: 1,
    });
  if (canManage && !inInbox) {
    out.push({
      key: 'rename',
      label: 'Rename…',
      ariaLabel: `Rename ${n}`,
      group: 1,
    });
    out.push({
      key: 'remove',
      label: 'Remove',
      ariaLabel: `Remove ${n}`,
      danger: true,
      group: 2,
    });
  }
  return out;
}

/** The second line of a row: "939.2 KB · Dec 10, 2026", or what's known. */
export function entryMeta(
  entry: SpaceEntry,
  formatDate: (d: Date) => string,
): string {
  const parts: string[] = [];
  if (entry.kind === SpaceEntryKind.INBOX) return 'Posted in this channel';
  if (isFile(entry) && entry.attachment)
    parts.push(formatSize(entry.attachment.sizeBytes));
  else if (!isFile(entry)) parts.push('Folder');
  const ts = entry.updatedAt ?? entry.createdAt;
  if (ts) parts.push(formatDate(new Date(Number(ts.seconds) * 1000)));
  return parts.join(' · ');
}
