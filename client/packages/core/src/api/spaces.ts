import { Code, ConnectError, createClient } from '@connectrpc/connect';
import {
  ChatService,
  type SpaceEntry,
  SpaceErrorReason,
  SpaceErrorSchema,
} from '@meza/gen/meza/v1/chat_pb.ts';
import type { Attachment } from '@meza/gen/meza/v1/models_pb.ts';
import { ChannelKeyUnavailableError } from '../crypto/channel-keys.ts';
import { decryptFile, unwrapFileKey } from '../crypto/file-encryption.ts';
import { buildSpaceShareContent, encryptMessage } from '../crypto/messages.ts';
import { planSpaceRefetch, type SpaceUpdate } from '../spaces/sync.ts';
import { useSpaceStore } from '../store/spaces.ts';
import { sendMessage } from './chat.ts';
import { transport } from './client.ts';
import { fetchEncryptedMedia, uploadEncryptedFile } from './media.ts';

const chatClient = createClient(ChatService, transport);

export { SpaceErrorReason };

// --- Errors ------------------------------------------------------------------------

export interface SpaceErrorInfo {
  reason: SpaceErrorReason;
  /** For a stale version: the entry as it is now */
  current?: SpaceEntry;
  code?: Code;
}

/** Read the typed reason a Space call failed, if the server sent one. */
export function spaceErrorInfo(err: unknown): SpaceErrorInfo {
  if (err instanceof ConnectError) {
    const [detail] = err.findDetails(SpaceErrorSchema);
    return {
      reason: detail?.reason ?? SpaceErrorReason.UNSPECIFIED,
      current: detail?.current,
      code: err.code,
    };
  }
  return { reason: SpaceErrorReason.UNSPECIFIED };
}

export function describeSpaceError(err: unknown): string {
  if (err instanceof ChannelKeyUnavailableError) {
    return 'Key unavailable: this device cannot decrypt this file.';
  }
  const { reason, code } = spaceErrorInfo(err);
  switch (reason) {
    case SpaceErrorReason.NOT_ENABLED:
    case SpaceErrorReason.DISABLED:
      return 'Space is turned off for this channel.';
    case SpaceErrorReason.ENTRY_NOT_FOUND:
      return 'That item no longer exists.';
    case SpaceErrorReason.STALE_VERSION:
      return 'Someone changed this item. The view has been refreshed.';
    case SpaceErrorReason.DUPLICATE_NAME:
      return 'An item with that name is already in this folder.';
    case SpaceErrorReason.FOLDER_NOT_EMPTY:
      return 'Only empty folders can be removed.';
    case SpaceErrorReason.INVALID_DESTINATION:
      return 'Files can only go in the Space root or a folder you made.';
    case SpaceErrorReason.RESERVED_ENTRY:
      return 'The Space root and uploads folder cannot be changed.';
    case SpaceErrorReason.CYCLE:
      return 'A folder cannot be moved into itself.';
    case SpaceErrorReason.TOO_DEEP:
      return 'Folders are nested too deeply.';
    case SpaceErrorReason.SOURCE_DELETED:
      return 'The message this file came from was deleted.';
    case SpaceErrorReason.INVALID_NAME:
      return 'That name is not allowed.';
    case SpaceErrorReason.QUOTA_EXCEEDED:
      return 'This Space is full.';
    case SpaceErrorReason.UPLOAD_UNAVAILABLE:
      return 'The upload is no longer available. Try again.';
    case SpaceErrorReason.NOT_FILED:
      return 'File it first: items in uploads cannot be renamed or removed.';
  }
  switch (code) {
    case Code.PermissionDenied:
      return 'You do not have permission to do that.';
    case Code.NotFound:
      return 'Not found.';
    default:
      return 'Something went wrong. Please try again.';
  }
}

// --- Space and listings -------------------------------------------------------------

/** Folders shown at once; folders are listed one page at a time. */
const PAGE_SIZE = 100;

export async function refreshSpace(channelId: string): Promise<void> {
  const store = useSpaceStore.getState();
  try {
    const res = await chatClient.getSpace({ channelId });
    store.setSpace(channelId, res.space ?? null, res.capabilities);
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) {
      // Lost access to the channel: drop everything, names included.
      store.clearChannel(channelId);
      store.setSpace(channelId, null, undefined);
      return;
    }
    store.setSpaceError(channelId, describeSpaceError(err));
  }
}

export async function loadSpaceFolder(
  channelId: string,
  folderId: string,
  more = false,
): Promise<void> {
  const store = useSpaceStore.getState();
  const prev = store.byChannel[channelId]?.folders[folderId];
  const cursor = more ? (prev?.nextCursor ?? '') : '';
  if (more && !cursor) return;
  store.setFolderLoading(channelId, folderId);
  try {
    const res = await chatClient.listSpaceFolder({
      channelId,
      folderId,
      cursor,
      limit: PAGE_SIZE,
    });
    store.setFolder(
      channelId,
      folderId,
      {
        folder: res.folder,
        entries: res.entries,
        breadcrumbs: res.breadcrumbs,
        nextCursor: res.nextCursor,
        revision: res.revision,
      },
      more,
    );
  } catch (err) {
    const { reason, code } = spaceErrorInfo(err);
    if (code === Code.NotFound && reason === SpaceErrorReason.UNSPECIFIED) {
      // The channel itself is gone for us.
      store.clearChannel(channelId);
      store.setSpace(channelId, null, undefined);
      return;
    }
    if (
      reason === SpaceErrorReason.DISABLED ||
      reason === SpaceErrorReason.NOT_ENABLED
    ) {
      await refreshSpace(channelId);
      return;
    }
    store.setFolderError(channelId, folderId, describeSpaceError(err));
  }
}

/** Apply a SPACE_UPDATE event: refetch only what it touched. */
export function handleSpaceUpdate(channelId: string, update: SpaceUpdate) {
  const view = useSpaceStore.getState().byChannel[channelId];
  if (!view) return; // never opened here: nothing to refresh
  const openFolders = Object.keys(view.folders);
  const known = view.space?.revision;
  const plan = planSpaceRefetch(known, openFolders, update);
  if (plan.refetchSpace) {
    refreshSpace(channelId).catch(() => {});
  } else if (view.space && update.revision > view.space.revision) {
    // Record the revision so the next event is not seen as a gap.
    useSpaceStore
      .getState()
      .setSpace(
        channelId,
        { ...view.space, revision: update.revision },
        view.capabilities,
      );
  }
  for (const id of plan.folderIds) {
    loadSpaceFolder(channelId, id).catch(() => {});
  }
}

/** Refetch every Space this client has open (reconnect, permission change). */
export function refreshOpenSpaces(): void {
  const { byChannel } = useSpaceStore.getState();
  for (const [channelId, view] of Object.entries(byChannel)) {
    refreshSpace(channelId)
      .then(() => {
        const now = useSpaceStore.getState().byChannel[channelId];
        if (!now?.space?.enabled) return;
        for (const id of Object.keys(view.folders)) {
          loadSpaceFolder(channelId, id).catch(() => {});
        }
      })
      .catch(() => {});
  }
}

// --- Mutations ---------------------------------------------------------------------

export async function enableSpace(channelId: string) {
  const res = await chatClient.enableSpace({ channelId });
  await refreshSpace(channelId);
  return res.space;
}

export async function disableSpace(channelId: string) {
  const res = await chatClient.disableSpace({ channelId });
  await refreshSpace(channelId);
  return res.space;
}

export async function createSpaceFolder(
  channelId: string,
  parentId: string,
  name: string,
) {
  const res = await chatClient.createSpaceFolder({ channelId, parentId, name });
  await loadSpaceFolder(channelId, parentId);
  return res.entry;
}

/**
 * Move (and optionally rename) an entry; moving an /uploads item files it.
 * On a stale version the affected folders are refetched and the error is
 * rethrown so the caller can say where the item went.
 */
export async function moveSpaceEntry(params: {
  channelId: string;
  entry: SpaceEntry;
  newParentId: string;
  newName?: string;
}) {
  const { channelId, entry, newParentId, newName } = params;
  try {
    const res = await chatClient.moveSpaceEntry({
      channelId,
      entryId: entry.id,
      newParentId,
      expectedVersion: entry.version,
      newName: newName ?? '',
    });
    return res.entry;
  } finally {
    await Promise.all([
      loadSpaceFolder(channelId, entry.parentId),
      loadSpaceFolder(channelId, newParentId),
    ]);
  }
}

export async function renameSpaceEntry(
  channelId: string,
  entry: SpaceEntry,
  name: string,
) {
  try {
    const res = await chatClient.renameSpaceEntry({
      channelId,
      entryId: entry.id,
      expectedVersion: entry.version,
      name,
    });
    return res.entry;
  } finally {
    await loadSpaceFolder(channelId, entry.parentId);
  }
}

export async function removeSpaceEntry(channelId: string, entry: SpaceEntry) {
  try {
    await chatClient.removeSpaceEntry({
      channelId,
      entryId: entry.id,
      expectedVersion: entry.version,
    });
  } finally {
    await loadSpaceFolder(channelId, entry.parentId);
  }
}

/**
 * Upload a file straight into a Space folder. Encryption is exactly as for
 * a chat attachment (file key wrapped with the channel key); no chat
 * message is sent. The attach step is retried once with the same
 * operation ID, so a lost response cannot create a second entry.
 */
export async function uploadToSpace(params: {
  channelId: string;
  parentId: string;
  file: File;
  name?: string;
  onProgress?: (percent: number) => void;
}): Promise<SpaceEntry | undefined> {
  const { channelId, parentId, file, name, onProgress } = params;
  const uploaded = await uploadEncryptedFile(file, channelId, onProgress);
  const clientOpId = crypto.randomUUID();
  const attach = () =>
    chatClient.attachSpaceUpload({
      channelId,
      parentId,
      attachmentId: uploaded.attachmentId,
      name: name ?? '',
      clientOpId,
    });
  let res: Awaited<ReturnType<typeof attach>>;
  try {
    res = await attach();
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.Unavailable) {
      res = await attach();
    } else {
      throw err;
    }
  }
  await loadSpaceFolder(channelId, parentId);
  return res.entry;
}

// --- Share references ----------------------------------------------------------------

const resolveCache = new Map<
  string,
  { at: number; entry: SpaceEntry | null }
>();
const RESOLVE_TTL_MS = 30_000;

/**
 * Resolve Space references for one channel in one call (e.g. a history
 * page). Missing entries come back as null: "File no longer available".
 */
export async function resolveSpaceEntries(
  channelId: string,
  entryIds: string[],
): Promise<Map<string, SpaceEntry | null>> {
  const out = new Map<string, SpaceEntry | null>();
  const now = Date.now();
  const missing: string[] = [];
  for (const id of new Set(entryIds)) {
    const hit = resolveCache.get(`${channelId}:${id}`);
    if (hit && now - hit.at < RESOLVE_TTL_MS) out.set(id, hit.entry);
    else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += 200) {
    const batch = missing.slice(i, i + 200);
    const res = await chatClient.resolveSpaceEntries({
      channelId,
      entryIds: batch,
    });
    const found = new Map(res.entries.map((e) => [e.id, e]));
    for (const id of batch) {
      const entry = found.get(id) ?? null;
      out.set(id, entry);
      resolveCache.set(`${channelId}:${id}`, { at: now, entry });
    }
  }
  return out;
}

/**
 * Post a same-channel reference to kept Space files. The message carries
 * entry IDs inside its encrypted content, never attachment IDs, so
 * deleting the share deletes nothing in the Space and adds nothing to
 * /uploads.
 */
export async function shareSpaceEntries(
  channelId: string,
  entries: SpaceEntry[],
  caption = '',
): Promise<void> {
  const plaintext = buildSpaceShareContent(
    entries.map((e) => ({ entryId: e.id, name: e.name })),
    caption,
  );
  const encrypted = await encryptMessage(channelId, plaintext);
  await sendMessage({
    channelId,
    encryptedContent: encrypted.data,
    keyVersion: encrypted.keyVersion,
    nonce: '',
    plaintext,
  });
}

export function clearSpaceResolveCache(): void {
  resolveCache.clear();
}

// --- Bytes -------------------------------------------------------------------------

/**
 * Download and decrypt a Space file (or its thumbnail). Throws
 * ChannelKeyUnavailableError when this device holds no key for the version
 * the file was wrapped with; there is no fallback.
 */
export async function decryptSpaceAttachment(
  channelId: string,
  attachment: Attachment,
  thumbnail = false,
): Promise<Blob> {
  const fileKey = await unwrapFileKey(channelId, attachment.encryptedKey);
  const encrypted = await fetchEncryptedMedia(attachment.id, thumbnail);
  const bytes = await decryptFile(fileKey, encrypted);
  return new Blob([bytes as BlobPart], {
    type: thumbnail ? 'image/webp' : attachment.contentType,
  });
}
