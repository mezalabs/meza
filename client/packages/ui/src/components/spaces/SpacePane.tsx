import {
  type ChannelSpaceView,
  createSpaceFolder,
  decryptSpaceAttachment,
  describeSpaceError,
  loadSpaceFolder,
  moveSpaceEntry,
  namesForDangerCheck,
  refreshSpace,
  removeSpaceEntry,
  renameSpaceEntry,
  type SpaceEntry,
  SpaceEntryKind,
  SpaceErrorReason,
  SpaceRetention,
  shareSpaceEntries,
  spaceErrorInfo,
  uploadToSpace,
  useSpaceStore,
  useToastStore,
} from '@meza/core';
import {
  ArrowUpIcon,
  ChatCircleTextIcon,
  DownloadSimpleIcon,
  FileIcon,
  FolderIcon,
  FolderPlusIcon,
  FolderSimpleUserIcon,
  PencilSimpleIcon,
  ShareFatIcon,
  TrashIcon,
  TrayIcon,
  UploadSimpleIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDangerousDownloadStore } from '../../stores/dangerousDownload.ts';
import { isDangerousFile } from '../../utils/dangerousFiles.ts';
import {
  ConfirmDialog,
  FolderPickerDialog,
  NameDialog,
} from './SpaceDialogs.tsx';
import { jumpToMessage, showMessageInChat } from './showInChat.ts';

interface SpacePaneProps {
  channelId: string;
  initialFolderId?: string;
  /** Pane to reuse for "Show in chat" when no pane shows the channel */
  paneId?: string;
  /** Called after "Show in chat" navigates (mobile closes its overlay). */
  onNavigateAway?: () => void;
}

const EMPTY_VIEW: ChannelSpaceView = {
  space: null,
  loaded: false,
  folders: {},
};

function isFile(e: SpaceEntry) {
  return e.kind === SpaceEntryKind.FILE;
}

function formatSize(bytes: bigint): string {
  const n = Number(bytes);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A channel's Space: one folder at a time, folders first. Thumbnails and
 * previews are decrypted lazily on this device and released when they
 * leave the screen, the folder changes, or access is lost.
 */
export function SpacePane({
  channelId,
  initialFolderId,
  paneId,
  onNavigateAway,
}: SpacePaneProps) {
  const view = useSpaceStore((s) => s.byChannel[channelId]) ?? EMPTY_VIEW;
  const space = view.space;
  const caps = view.capabilities;
  const [folderId, setFolderId] = useState<string | undefined>(initialFolderId);
  const currentFolderId = folderId ?? space?.rootEntryId;
  const folder = currentFolderId ? view.folders[currentFolderId] : undefined;
  const addToast = useToastStore((s) => s.addToast);

  const [renaming, setRenaming] = useState<SpaceEntry | null>(null);
  const [moving, setMoving] = useState<SpaceEntry | null>(null);
  const [removing, setRemoving] = useState<SpaceEntry | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [preview, setPreview] = useState<SpaceEntry | null>(null);
  const [uploads, setUploads] = useState<Record<string, number>>({});
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initialFolderId) setFolderId(initialFolderId);
  }, [initialFolderId]);

  useEffect(() => {
    refreshSpace(channelId).catch(() => {});
  }, [channelId]);

  const readable = !!space?.enabled && !!caps?.canView;
  useEffect(() => {
    if (readable && currentFolderId && !folder) {
      loadSpaceFolder(channelId, currentFolderId).catch(() => {});
    }
  }, [readable, channelId, currentFolderId, folder]);

  // Refetch on focus: events may have been coalesced while away.
  useEffect(() => {
    const onFocus = () => {
      if (readable && currentFolderId) {
        loadSpaceFolder(channelId, currentFolderId).catch(() => {});
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [readable, channelId, currentFolderId]);

  const isInbox = currentFolderId === space?.inboxEntryId;
  const canManage = !!caps?.canManage;
  const canUpload = !!caps?.canUpload && !isInbox;

  const handleError = useCallback(
    (err: unknown, entry?: SpaceEntry) => {
      const info = spaceErrorInfo(err);
      if (info.reason === SpaceErrorReason.STALE_VERSION && info.current) {
        const where = view.folders[info.current.parentId]?.folder?.name;
        addToast(
          where
            ? `"${info.current.name}" was changed by someone else; it is now in ${where}.`
            : `"${info.current.name}" was changed by someone else. The view has been refreshed.`,
          'error',
        );
        return;
      }
      addToast(
        entry
          ? `${entry.name}: ${describeSpaceError(err)}`
          : describeSpaceError(err),
        'error',
      );
    },
    [addToast, view.folders],
  );

  const startUpload = useCallback(
    async (files: FileList | File[]) => {
      if (!currentFolderId || !canUpload) return;
      for (const file of Array.from(files)) {
        const key = `${file.name}-${crypto.randomUUID()}`;
        setUploads((u) => ({ ...u, [key]: 0 }));
        try {
          await uploadToSpace({
            channelId,
            parentId: currentFolderId,
            file,
            onProgress: (p) => setUploads((u) => ({ ...u, [key]: p })),
          });
        } catch (err) {
          if (spaceErrorInfo(err).reason === SpaceErrorReason.DUPLICATE_NAME) {
            addToast(
              `"${file.name}" is already in this folder. Rename one of them and try again.`,
              'error',
            );
          } else {
            handleError(err);
          }
        } finally {
          setUploads(({ [key]: _, ...rest }) => rest);
        }
      }
    },
    [channelId, currentFolderId, canUpload, addToast, handleError],
  );

  const download = useCallback(
    (entry: SpaceEntry) => {
      const att = entry.attachment;
      if (!att) return;
      const run = async () => {
        try {
          const blob = await decryptSpaceAttachment(channelId, att);
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = entry.name;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (err) {
          handleError(err, entry);
        }
      };
      const names = namesForDangerCheck(entry.name, att.filename);
      const risky = names.find((n) => isDangerousFile(n));
      if (risky) {
        useDangerousDownloadStore.getState().request(risky, () => {
          void run();
        });
      } else {
        void run();
      }
    },
    [channelId, handleError],
  );

  const share = useCallback(
    async (entry: SpaceEntry) => {
      try {
        await shareSpaceEntries(channelId, [entry]);
        addToast(`Shared "${entry.name}" in chat.`, 'info');
      } catch (err) {
        handleError(err, entry);
      }
    },
    [channelId, addToast, handleError],
  );

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      // Native file drops only; pane drags carry no files and pass through.
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer.files.length > 0)
        void startUpload(e.dataTransfer.files);
    },
    [startUpload],
  );

  if (!view.loaded) {
    return <PaneMessage>Loading Space…</PaneMessage>;
  }
  if (view.error) {
    return <PaneMessage>{view.error}</PaneMessage>;
  }
  if (!readable || !space || !currentFolderId) {
    return (
      <PaneMessage>
        {space && !space.enabled
          ? 'Space is turned off for this channel.'
          : 'This channel has no Space, or you no longer have access to it.'}
      </PaneMessage>
    );
  }

  const entries = folder?.entries ?? [];
  const crumbs = folder?.breadcrumbs ?? [];
  const parentId = folder?.folder?.parentId;

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      aria-label="Space"
      onDragOver={(e) => {
        if (canUpload && e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={canUpload ? onDrop : undefined}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <button
          type="button"
          className="rounded-md p-1 text-text-subtle hover:bg-bg-elevated hover:text-text disabled:opacity-40"
          disabled={!parentId}
          onClick={() => parentId && setFolderId(parentId)}
          aria-label="Up one folder"
        >
          <ArrowUpIcon size={18} aria-hidden="true" />
        </button>
        <nav
          aria-label="Folder path"
          className="flex min-w-0 flex-1 items-center gap-1 text-sm"
        >
          {crumbs.map((c, i) => (
            <span key={c.id} className="flex min-w-0 items-center gap-1">
              {i > 0 && <span className="text-text-subtle">/</span>}
              <button
                type="button"
                className={`truncate rounded px-1 hover:bg-bg-elevated ${
                  c.id === currentFolderId
                    ? 'font-semibold text-text'
                    : 'text-text-muted'
                }`}
                aria-current={c.id === currentFolderId ? 'page' : undefined}
                onClick={() => setFolderId(c.id)}
              >
                {crumbLabel(c)}
              </button>
            </span>
          ))}
        </nav>
        {canManage && !isInbox && (
          <button
            type="button"
            className="flex items-center gap-1 rounded-md px-2 py-1 text-sm text-text-muted hover:bg-bg-elevated hover:text-text"
            onClick={() => setCreatingFolder(true)}
          >
            <FolderPlusIcon size={16} aria-hidden="true" /> New folder
          </button>
        )}
        {canUpload && (
          <>
            <button
              type="button"
              className="flex items-center gap-1 rounded-md bg-accent px-2 py-1 text-sm text-black hover:bg-accent-hover"
              onClick={() => fileInputRef.current?.click()}
            >
              <UploadSimpleIcon size={16} aria-hidden="true" /> Upload
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              data-testid="space-upload-input"
              onChange={(e) => {
                if (e.target.files) void startUpload(e.target.files);
                e.target.value = '';
              }}
            />
          </>
        )}
      </header>

      {isInbox && (
        <p className="border-b border-border bg-bg-surface px-3 py-2 text-xs text-text-muted">
          Files posted in this channel land here. They disappear when their
          message is deleted, unless someone files them into a folder.
        </p>
      )}

      {Object.keys(uploads).length > 0 && (
        <div
          className="border-b border-border px-3 py-1 text-xs text-text-muted"
          aria-live="polite"
        >
          Uploading {Object.keys(uploads).length} file(s)…{' '}
          {Object.values(uploads)
            .map((p) => `${p}%`)
            .join(', ')}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {folder?.error && (
          <p className="mb-2 text-sm text-error">{folder.error}</p>
        )}
        {entries.length === 0 && !folder?.loading && (
          <p className="text-sm text-text-muted">
            {isInbox ? 'Nothing posted yet.' : 'This folder is empty.'}
          </p>
        )}
        <ul
          className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-3"
          aria-label="Folder contents"
        >
          {entries.map((entry) => (
            <SpaceTile
              key={entry.id}
              channelId={channelId}
              entry={entry}
              inboxId={space.inboxEntryId}
              canManage={canManage}
              onOpen={() => {
                if (isFile(entry)) setPreview(entry);
                else setFolderId(entry.id);
              }}
              onDownload={() => download(entry)}
              onMove={() => setMoving(entry)}
              onRename={() => setRenaming(entry)}
              onRemove={() => setRemoving(entry)}
              onShare={() => void share(entry)}
              onShowInChat={() => {
                if (onNavigateAway) {
                  // Mobile: the channel is underneath; close and jump.
                  onNavigateAway();
                  jumpToMessage(channelId, entry.sourceMessageId);
                } else {
                  showMessageInChat(channelId, entry.sourceMessageId, paneId);
                }
              }}
            />
          ))}
        </ul>
        {folder?.nextCursor && (
          <button
            type="button"
            className="mt-3 rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text-muted hover:text-text"
            disabled={folder.loading}
            onClick={() => loadSpaceFolder(channelId, currentFolderId, true)}
          >
            {folder.loading ? 'Loading…' : 'Load more'}
          </button>
        )}
      </div>

      {creatingFolder && (
        <NameDialog
          title="New folder"
          confirmLabel="Create"
          initialName=""
          siblingNames={entries.map((e) => e.name)}
          onCancel={() => setCreatingFolder(false)}
          onSubmit={async (name) => {
            await createSpaceFolder(channelId, currentFolderId, name);
            setCreatingFolder(false);
          }}
        />
      )}

      {renaming && (
        <NameDialog
          title={`Rename "${renaming.name}"`}
          confirmLabel="Rename"
          initialName={renaming.name}
          siblingNames={entries
            .filter((e) => e.id !== renaming.id)
            .map((e) => e.name)}
          onCancel={() => setRenaming(null)}
          onSubmit={async (name) => {
            await renameSpaceEntry(channelId, renaming, name);
            setRenaming(null);
          }}
        />
      )}

      {moving && (
        <FolderPickerDialog
          channelId={channelId}
          rootId={space.rootEntryId}
          inboxId={space.inboxEntryId}
          entry={moving}
          onCancel={() => setMoving(null)}
          onMove={async (destId, newName) => {
            try {
              await moveSpaceEntry({
                channelId,
                entry: moving,
                newParentId: destId,
                newName,
              });
              setMoving(null);
            } catch (err) {
              if (
                spaceErrorInfo(err).reason === SpaceErrorReason.DUPLICATE_NAME
              )
                throw err;
              setMoving(null);
              handleError(err, moving);
            }
          }}
        />
      )}

      {removing && (
        <ConfirmDialog
          title={`Remove "${removing.name}"?`}
          body={
            isFile(removing)
              ? removing.sourceMessageId
                ? 'It will be removed from the Space. The message it was posted in keeps its copy.'
                : 'It will be removed from the Space. Shares of it will show "File no longer available."'
              : 'The empty folder will be removed.'
          }
          confirmLabel="Remove"
          onCancel={() => setRemoving(null)}
          onConfirm={async () => {
            try {
              await removeSpaceEntry(channelId, removing);
            } catch (err) {
              handleError(err, removing);
            }
            setRemoving(null);
          }}
        />
      )}

      {preview && (
        <SpacePreview
          channelId={channelId}
          entry={preview}
          onClose={() => setPreview(null)}
          onDownload={() => download(preview)}
        />
      )}
    </section>
  );
}

function crumbLabel(e: SpaceEntry) {
  if (e.kind === SpaceEntryKind.ROOT) return 'Space';
  if (e.kind === SpaceEntryKind.INBOX) return 'uploads';
  return e.name;
}

function PaneMessage({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-text-muted">
      {children}
    </div>
  );
}

// --- Tiles --------------------------------------------------------------------------

/**
 * Decrypt a thumbnail only once the tile is on screen; release the object
 * URL when it unmounts. Full-size files are never fetched to paint a grid.
 */
function useLazyThumbnail(
  channelId: string,
  entry: SpaceEntry,
  enabled: boolean,
) {
  const ref = useRef<HTMLLIElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const att = entry.attachment;

  useEffect(() => {
    if (!enabled || !att?.hasThumbnail || !ref.current) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    const observer = new IntersectionObserver((items) => {
      if (!items.some((i) => i.isIntersecting)) return;
      observer.disconnect();
      decryptSpaceAttachment(channelId, att, true)
        .then((blob) => {
          if (cancelled) return;
          objectUrl = URL.createObjectURL(blob);
          setUrl(objectUrl);
        })
        .catch(() => !cancelled && setFailed(true));
    });
    observer.observe(ref.current);
    return () => {
      cancelled = true;
      observer.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setUrl(null);
    };
  }, [channelId, att, enabled]);

  return { ref, url, failed };
}

function SpaceTile(props: {
  channelId: string;
  entry: SpaceEntry;
  inboxId: string;
  canManage: boolean;
  onOpen: () => void;
  onDownload: () => void;
  onMove: () => void;
  onRename: () => void;
  onRemove: () => void;
  onShare: () => void;
  onShowInChat: () => void;
}) {
  const { entry, canManage } = props;
  const file = isFile(entry);
  const spoiler = !!entry.attachment?.isSpoiler;
  const [revealed, setRevealed] = useState(false);
  const { ref, url } = useLazyThumbnail(
    props.channelId,
    entry,
    !spoiler || revealed,
  );
  const covered = spoiler && !revealed;
  const inInbox = entry.retention === SpaceRetention.INBOX;
  const kept = entry.retention === SpaceRetention.KEPT;
  const reserved = entry.kind === SpaceEntryKind.INBOX;

  const icon = useMemo(() => {
    if (entry.kind === SpaceEntryKind.INBOX)
      return <TrayIcon size={40} aria-hidden="true" />;
    if (!file) return <FolderIcon size={40} aria-hidden="true" />;
    return <FileIcon size={40} aria-hidden="true" />;
  }, [entry.kind, file]);

  const actionBtn =
    'rounded p-1 text-text-subtle hover:bg-bg-elevated hover:text-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent';

  return (
    <li
      ref={ref}
      className="group relative flex flex-col rounded-lg border border-border bg-bg-surface p-2"
      data-testid="space-entry"
      data-entry-name={entry.name}
    >
      <button
        type="button"
        className="flex flex-col items-center gap-1 text-left"
        onClick={covered ? () => setRevealed(true) : props.onOpen}
        aria-label={
          covered
            ? `Reveal spoiler ${entry.name}`
            : file
              ? `Open ${entry.name}`
              : `Open folder ${crumbLabel(entry)}`
        }
      >
        <div className="relative flex h-24 w-full items-center justify-center overflow-hidden rounded bg-bg-base text-text-subtle">
          {url ? (
            <img src={url} alt="" className="h-full w-full object-cover" />
          ) : (
            icon
          )}
          {covered && (
            <span className="absolute inset-0 flex items-center justify-center bg-black/70 text-xs font-semibold text-white">
              SPOILER
            </span>
          )}
        </div>
        <span className="w-full truncate text-sm text-text" title={entry.name}>
          {crumbLabel(entry)}
        </span>
        {file && entry.attachment && (
          <span className="text-xs text-text-subtle">
            {formatSize(entry.attachment.sizeBytes)}
          </span>
        )}
      </button>

      {!reserved && (
        <div className="mt-1 flex flex-wrap justify-center gap-0.5 opacity-100 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100">
          {file && (
            <button
              type="button"
              className={actionBtn}
              onClick={props.onDownload}
              aria-label={`Download ${entry.name}`}
            >
              <DownloadSimpleIcon size={16} aria-hidden="true" />
            </button>
          )}
          {file && entry.sourceMessageId && (
            <button
              type="button"
              className={actionBtn}
              onClick={props.onShowInChat}
              aria-label={`Show ${entry.name} in chat`}
            >
              <ChatCircleTextIcon size={16} aria-hidden="true" />
            </button>
          )}
          {kept && (
            <button
              type="button"
              className={actionBtn}
              onClick={props.onShare}
              aria-label={`Share ${entry.name} to chat`}
            >
              <ShareFatIcon size={16} aria-hidden="true" />
            </button>
          )}
          {canManage && (
            <button
              type="button"
              className={actionBtn}
              onClick={props.onMove}
              aria-label={
                inInbox ? `File ${entry.name} in Space` : `Move ${entry.name}`
              }
              title={inInbox ? 'File in Space…' : 'Move to…'}
            >
              <FolderSimpleUserIcon size={16} aria-hidden="true" />
            </button>
          )}
          {canManage && !inInbox && (
            <button
              type="button"
              className={actionBtn}
              onClick={props.onRename}
              aria-label={`Rename ${entry.name}`}
            >
              <PencilSimpleIcon size={16} aria-hidden="true" />
            </button>
          )}
          {canManage && !inInbox && (
            <button
              type="button"
              className={actionBtn}
              onClick={props.onRemove}
              aria-label={`Remove ${entry.name}`}
            >
              <TrashIcon size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </li>
  );
}

// --- Preview ------------------------------------------------------------------------

function SpacePreview({
  channelId,
  entry,
  onClose,
  onDownload,
}: {
  channelId: string;
  entry: SpaceEntry;
  onClose: () => void;
  onDownload: () => void;
}) {
  const att = entry.attachment;
  const isImage = !!att?.contentType.startsWith('image/');
  const isVideo = !!att?.contentType.startsWith('video/');
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!att || (!isImage && !isVideo)) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    decryptSpaceAttachment(channelId, att)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch((err) => !cancelled && setError(describeSpaceError(err)));
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [channelId, att, isImage, isVideo]);

  let body: React.ReactNode;
  if (error) body = <p className="text-sm text-white">{error}</p>;
  else if (!isImage && !isVideo)
    body = <p className="text-sm text-white">No preview for this file type.</p>;
  else if (!url) body = <p className="text-sm text-white">Decrypting…</p>;
  else if (isImage)
    body = (
      <img
        src={url}
        alt={entry.name}
        className="max-h-[75vh] max-w-full object-contain"
      />
    );
  else
    body = (
      <video controls className="max-h-[75vh] max-w-full">
        <source src={url} type={att?.contentType} />
        <track kind="captions" />
      </video>
    );

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/80" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 p-6"
        >
          <div className="max-h-[75vh] max-w-full">{body}</div>
          <Dialog.Title className="text-sm text-white">
            {entry.name}
          </Dialog.Title>
          <div className="flex gap-2">
            <button
              type="button"
              className="rounded-md bg-accent px-3 py-1.5 text-sm text-black"
              onClick={onDownload}
            >
              Download
            </button>
            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text"
              >
                Close
              </button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
