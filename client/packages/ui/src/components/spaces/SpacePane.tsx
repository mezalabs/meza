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
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CaretRightIcon,
  ChatCircleTextIcon,
  CloudArrowUpIcon,
  DotsThreeIcon,
  DownloadSimpleIcon,
  EyeIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  FolderSimpleUserIcon,
  HardDrivesIcon,
  InfoIcon,
  ListIcon,
  LockSimpleIcon,
  PencilSimpleIcon,
  ShareFatIcon,
  SquaresFourIcon,
  TrashIcon,
  TrayIcon,
  UploadSimpleIcon,
} from '@phosphor-icons/react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import * as Popover from '@radix-ui/react-popover';
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useContentWarningStore } from '../../stores/contentWarnings.ts';
import { useDangerousDownloadStore } from '../../stores/dangerousDownload.ts';
import { useImageViewerStore } from '../../stores/imageViewer.ts';
import { isDangerousFile } from '../../utils/dangerousFiles.ts';
import { fileVisual, formatSize } from './fileVisuals.tsx';
import {
  ConfirmDialog,
  FolderPickerDialog,
  NameDialog,
} from './SpaceDialogs.tsx';
import { jumpToMessage, showMessageInChat } from './showInChat.ts';
import {
  copyIntoSpace,
  endSpaceDrag,
  isSpaceFile,
  spaceDragOf,
  startSpaceDrag,
} from './spaceDrag.tsx';

interface SpacePaneProps {
  channelId: string;
  initialFolderId?: string;
  /** Pane to reuse for "Show in chat" when no pane shows the channel */
  paneId?: string;
  /** Called after "Show in chat" navigates (mobile closes its overlay). */
  onNavigateAway?: () => void;
}

type ViewMode = 'icons' | 'details';
const VIEW_MODE_KEY = 'meza:space-view-mode';

const EMPTY_VIEW: ChannelSpaceView = {
  space: null,
  loaded: false,
  folders: {},
};

function isFile(e: SpaceEntry) {
  return e.kind === SpaceEntryKind.FILE;
}

function isImage(e: SpaceEntry) {
  return isFile(e) && !!e.attachment?.contentType.startsWith('image/');
}

function readViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === 'details'
      ? 'details'
      : 'icons';
  } catch {
    return 'icons';
  }
}

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
});

function formatModified(e: SpaceEntry): string {
  const ts = e.updatedAt ?? e.createdAt;
  if (!ts) return '';
  return dateFormat.format(new Date(Number(ts.seconds) * 1000));
}

const iconButton =
  'flex h-7 w-7 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text focus-visible:outline-2 focus-visible:outline-focus disabled:pointer-events-none disabled:opacity-30';

/**
 * A channel's Space, laid out like a desktop file manager: navigation and a
 * location bar on top, Places on the side when there is room, and a status
 * bar underneath. Thumbnails and previews are decrypted lazily on this
 * device and released when they leave the screen, the folder changes, or
 * access is lost.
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
  const [backStack, setBackStack] = useState<string[]>([]);
  const [forwardStack, setForwardStack] = useState<string[]>([]);
  const currentFolderId = folderId ?? space?.rootEntryId;
  const folder = currentFolderId ? view.folders[currentFolderId] : undefined;
  const rootFolder = space ? view.folders[space.rootEntryId] : undefined;
  const addToast = useToastStore((s) => s.addToast);

  const [viewMode, setViewModeState] = useState<ViewMode>(readViewMode);
  const setViewMode = (m: ViewMode) => {
    setViewModeState(m);
    try {
      localStorage.setItem(VIEW_MODE_KEY, m);
    } catch {
      // Storage may be unavailable; the choice just won't persist.
    }
  };

  const [renaming, setRenaming] = useState<SpaceEntry | null>(null);
  const [moving, setMoving] = useState<SpaceEntry | null>(null);
  const [removing, setRemoving] = useState<SpaceEntry | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [uploads, setUploads] = useState<Record<string, number>>({});
  const [dragDepth, setDragDepth] = useState(0);
  /** Name of a Space file from another channel being dragged in to copy */
  const [copyName, setCopyName] = useState<string | null>(null);
  /** Folder under the pointer during a Space drag */
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const go = useCallback(
    (id: string) => {
      if (id === currentFolderId) return;
      if (currentFolderId) setBackStack((b) => [...b, currentFolderId]);
      setForwardStack([]);
      setFolderId(id);
    },
    [currentFolderId],
  );
  const goBack = useCallback(() => {
    const prev = backStack.at(-1);
    if (!prev) return;
    setBackStack((b) => b.slice(0, -1));
    if (currentFolderId) setForwardStack((f) => [currentFolderId, ...f]);
    setFolderId(prev);
  }, [backStack, currentFolderId]);
  const goForward = useCallback(() => {
    const next = forwardStack[0];
    if (!next) return;
    setForwardStack((f) => f.slice(1));
    if (currentFolderId) setBackStack((b) => [...b, currentFolderId]);
    setFolderId(next);
  }, [forwardStack, currentFolderId]);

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

  // Places lists the root's folders, so keep the root loaded too.
  const rootId = space?.rootEntryId;
  useEffect(() => {
    if (readable && rootId && !rootFolder) {
      loadSpaceFolder(channelId, rootId).catch(() => {});
    }
  }, [readable, channelId, rootId, rootFolder]);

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
      setDragDepth(0);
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
  const folderCount = entries.filter((e) => !isFile(e)).length;
  const fileEntries = entries.filter(isFile);
  const totalBytes = fileEntries.reduce(
    (sum, e) => sum + Number(e.attachment?.sizeBytes ?? 0n),
    0,
  );
  const rootFolders = (rootFolder?.entries ?? []).filter(
    (e) => e.kind === SpaceEntryKind.FOLDER,
  );
  const uploadValues = Object.values(uploads);
  const uploadPct =
    uploadValues.length > 0
      ? Math.round(
          uploadValues.reduce((a, b) => a + b, 0) / uploadValues.length,
        )
      : 0;
  const dropActive = dragDepth > 0;

  /**
   * What dropping a dragged Space entry on a folder would do: move it
   * within this Space, copy it in from another channel's Space, or nothing.
   */
  const dropAction = (
    e: React.DragEvent,
    folderId: string,
  ): 'move' | 'copy' | null => {
    const drag = spaceDragOf(e);
    if (!drag || folderId === space.inboxEntryId) return null;
    if (drag.channelId === channelId) {
      const { entry } = drag;
      if (!canManage || entry.kind === SpaceEntryKind.INBOX) return null;
      if (entry.id === folderId || entry.parentId === folderId) return null;
      return 'move';
    }
    return caps?.canUpload && isSpaceFile(drag.entry) ? 'copy' : null;
  };

  const moveByDrop = async (entry: SpaceEntry, folderId: string) => {
    try {
      await moveSpaceEntry({ channelId, entry, newParentId: folderId });
    } catch (err) {
      if (spaceErrorInfo(err).reason === SpaceErrorReason.DUPLICATE_NAME) {
        addToast(`Something named "${entry.name}" is already there.`, 'error');
      } else {
        handleError(err, entry);
      }
    }
  };

  /** Drop-target props for anything that stands for a folder. */
  const folderDrop = (folderId: string) => ({
    onDragOver: (e: React.DragEvent) => {
      const action = dropAction(e, folderId);
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = action;
      if (dropFolder !== folderId) setDropFolder(folderId);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setDropFolder((f) => (f === folderId ? null : f));
    },
    onDrop: (e: React.DragEvent) => {
      const action = dropAction(e, folderId);
      const drag = spaceDragOf(e);
      setDropFolder(null);
      setDragDepth(0);
      setCopyName(null);
      if (!action || !drag) return;
      e.preventDefault();
      e.stopPropagation();
      if (action === 'move') void moveByDrop(drag.entry, folderId);
      else void copyIntoSpace(drag, channelId, folderId);
    },
  });

  /** What the pane as a whole accepts: native files, or a copy in. */
  const paneAccepts = (e: React.DragEvent): 'files' | 'copy' | null => {
    if (e.dataTransfer.types.includes('Files'))
      return canUpload ? 'files' : null;
    return canUpload && dropAction(e, currentFolderId) === 'copy'
      ? 'copy'
      : null;
  };

  // Images open in the same viewer as chat attachments, as a gallery of
  // this folder's images. Space names can differ from the original
  // filename, so the viewer is given the name shown here.
  const openImages = (entry: SpaceEntry) => {
    const images = entries.filter(isImage);
    const attachments = images.flatMap((e) =>
      e.attachment ? [{ ...e.attachment, filename: e.name }] : [],
    );
    const index = images.findIndex((e) => e.id === entry.id);
    useImageViewerStore
      .getState()
      .openViewer(attachments, Math.max(0, index), channelId);
  };

  const tileHandlers = (entry: SpaceEntry): TileActions => ({
    onOpen: () => {
      if (!isFile(entry)) go(entry.id);
      else if (isImage(entry)) openImages(entry);
      else download(entry);
    },
    onDownload: () => download(entry),
    onMove: () => setMoving(entry),
    onRename: () => setRenaming(entry),
    onRemove: () => setRemoving(entry),
    onShare: () => void share(entry),
    onShowInChat: () => {
      if (onNavigateAway) {
        // Mobile: the channel is underneath; close and jump.
        onNavigateAway();
        jumpToMessage(channelId, entry.sourceMessageId);
      } else {
        showMessageInChat(channelId, entry.sourceMessageId, paneId);
      }
    },
  });

  return (
    <section
      className="@container relative flex min-h-0 min-w-0 flex-1 flex-col bg-bg-base"
      aria-label="Space"
      onDragEnter={(e) => {
        const accepts = paneAccepts(e);
        if (!accepts) return;
        setCopyName(
          accepts === 'copy' ? (spaceDragOf(e)?.entry.name ?? null) : null,
        );
        setDragDepth((d) => d + 1);
      }}
      onDragLeave={(e) => {
        if (paneAccepts(e)) setDragDepth((d) => Math.max(0, d - 1));
      }}
      onDragOver={(e) => {
        const accepts = paneAccepts(e);
        if (!accepts) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDrop={(e) => {
        const accepts = paneAccepts(e);
        const drag = spaceDragOf(e);
        setDropFolder(null);
        setCopyName(null);
        if (accepts === 'files') return onDrop(e);
        setDragDepth(0);
        if (accepts === 'copy' && drag) {
          e.preventDefault();
          void copyIntoSpace(drag, channelId, currentFolderId);
        }
      }}
      onMouseUp={(e) => {
        // Mouse back/forward buttons, as in a desktop file manager.
        if (e.button === 3) goBack();
        if (e.button === 4) goForward();
      }}
      onKeyDown={(e) => {
        if (!e.altKey) return;
        if (e.key === 'ArrowLeft') goBack();
        else if (e.key === 'ArrowRight') goForward();
        else if (e.key === 'ArrowUp' && parentId) go(parentId);
        else return;
        e.preventDefault();
      }}
    >
      {/* ── Toolbar ─────────────────────────────────────────────── */}
      <header className="flex flex-wrap items-center gap-1 border-b border-border bg-bg-secondary px-2 py-1.5">
        <button
          type="button"
          className={iconButton}
          disabled={backStack.length === 0}
          onClick={goBack}
          aria-label="Back"
          title="Back (Alt+Left)"
        >
          <ArrowLeftIcon size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={iconButton}
          disabled={forwardStack.length === 0}
          onClick={goForward}
          aria-label="Forward"
          title="Forward (Alt+Right)"
        >
          <ArrowRightIcon size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={iconButton}
          disabled={!parentId}
          onClick={() => parentId && go(parentId)}
          aria-label="Up one folder"
          title="Up (Alt+Up)"
        >
          <ArrowUpIcon size={16} aria-hidden="true" />
        </button>

        <nav
          aria-label="Folder path"
          className="order-last ml-0 flex h-8 min-w-0 basis-full items-center overflow-x-auto rounded-md bg-bg-base px-1 text-sm @lg:order-none @lg:ml-1 @lg:basis-auto @lg:flex-1"
        >
          {crumbs.map((c, i) => {
            const current = c.id === currentFolderId;
            return (
              <span key={c.id} className="flex min-w-0 shrink-0 items-center">
                {i > 0 && (
                  <CaretRightIcon
                    size={10}
                    weight="bold"
                    className="mx-0.5 text-text-subtle"
                    aria-hidden="true"
                  />
                )}
                <button
                  type="button"
                  className={`max-w-48 truncate rounded px-1.5 py-0.5 transition-colors hover:bg-bg-hover ${
                    current ? 'font-medium text-text' : 'text-text-muted'
                  } ${dropFolder === c.id ? dropRing : ''}`}
                  aria-current={current ? 'page' : undefined}
                  onClick={() => go(c.id)}
                  {...folderDrop(c.id)}
                >
                  {crumbLabel(c)}
                </button>
              </span>
            );
          })}
        </nav>

        <div className="ml-auto flex items-center gap-1 @lg:ml-1">
          <fieldset
            className="flex items-center rounded-md bg-bg-base p-0.5"
            aria-label="View"
          >
            <ViewToggle
              active={viewMode === 'icons'}
              onClick={() => setViewMode('icons')}
              label="Icons view"
            >
              <SquaresFourIcon size={15} aria-hidden="true" />
            </ViewToggle>
            <ViewToggle
              active={viewMode === 'details'}
              onClick={() => setViewMode('details')}
              label="Details view"
            >
              <ListIcon size={15} aria-hidden="true" />
            </ViewToggle>
          </fieldset>
          {canManage && !isInbox && (
            <button
              type="button"
              className={iconButton}
              onClick={() => setCreatingFolder(true)}
              aria-label="New folder"
              title="New folder"
            >
              <FolderPlusIcon size={17} aria-hidden="true" />
            </button>
          )}
          {canUpload && (
            <>
              <button
                type="button"
                className="ml-1 flex h-7 items-center gap-1.5 rounded-md bg-accent px-2.5 text-[13px] font-medium text-black transition-colors hover:bg-accent-hover"
                onClick={() => fileInputRef.current?.click()}
              >
                <UploadSimpleIcon size={14} weight="bold" aria-hidden="true" />
                Upload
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
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* ── Places ────────────────────────────────────────────── */}
        <nav
          aria-label="Places"
          className="hidden w-44 shrink-0 flex-col overflow-y-auto border-r border-border bg-bg-secondary px-2 py-3 @2xl:flex"
        >
          <PlacesHeading>Places</PlacesHeading>
          <PlaceItem
            active={currentFolderId === space.rootEntryId}
            icon={<HardDrivesIcon size={16} aria-hidden="true" />}
            onClick={() => go(space.rootEntryId)}
            drop={folderDrop(space.rootEntryId)}
            dropping={dropFolder === space.rootEntryId}
          >
            Space
          </PlaceItem>
          <PlaceItem
            active={isInbox}
            icon={<TrayIcon size={16} aria-hidden="true" />}
            onClick={() => go(space.inboxEntryId)}
          >
            Uploads
          </PlaceItem>
          {rootFolders.length > 0 && (
            <>
              <PlacesHeading>Folders</PlacesHeading>
              {rootFolders.map((f) => (
                <PlaceItem
                  key={f.id}
                  active={
                    currentFolderId === f.id ||
                    crumbs.some((c) => c.id === f.id)
                  }
                  icon={<FolderGlyph size={16} />}
                  onClick={() => go(f.id)}
                  drop={folderDrop(f.id)}
                  dropping={dropFolder === f.id}
                >
                  {f.name}
                </PlaceItem>
              ))}
            </>
          )}
        </nav>

        {/* ── Contents ──────────────────────────────────────────── */}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4">
            {isInbox && (
              <p className="mb-3 flex items-start gap-2 text-xs leading-relaxed text-text-muted">
                <InfoIcon
                  size={14}
                  className="mt-0.5 shrink-0 text-accent"
                  aria-hidden="true"
                />
                Files posted in this channel land here. They disappear when
                their message is deleted, unless someone files them into a
                folder.
              </p>
            )}
            {folder?.error && (
              <p className="mb-3 text-sm text-error">{folder.error}</p>
            )}
            {entries.length === 0 && !folder?.loading && (
              <EmptyFolder inbox={isInbox} canUpload={canUpload} />
            )}

            {viewMode === 'details' && entries.length > 0 && (
              <div
                className={`${detailsGrid} mb-1 border-b border-border pb-1.5 text-xs text-text-subtle`}
                aria-hidden="true"
              >
                <span className="pl-9">Name</span>
                <span className="text-right">Size</span>
                <span className="hidden @4xl:block">Modified</span>
                <span />
              </div>
            )}

            <ul
              className={
                viewMode === 'icons'
                  ? 'grid grid-cols-[repeat(auto-fill,7.5rem)] gap-x-1 gap-y-2'
                  : 'flex flex-col'
              }
              aria-label="Folder contents"
            >
              {entries.map((entry) => (
                <SpaceTile
                  key={entry.id}
                  channelId={channelId}
                  entry={entry}
                  layout={viewMode}
                  canManage={canManage}
                  actions={tileHandlers(entry)}
                  onDragStart={(e) => startSpaceDrag(e, channelId, entry)}
                  drop={isFile(entry) ? undefined : folderDrop(entry.id)}
                  dropping={dropFolder === entry.id}
                />
              ))}
            </ul>
            {folder?.nextCursor && (
              <div className="mt-4 flex justify-center">
                <button
                  type="button"
                  className="rounded-md px-3 py-1.5 text-sm text-text-muted transition-colors hover:bg-bg-surface hover:text-text"
                  disabled={folder.loading}
                  onClick={() =>
                    loadSpaceFolder(channelId, currentFolderId, true)
                  }
                >
                  {folder.loading ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
          </div>

          {dropActive && (
            <div className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-accent/70 bg-bg-base/85 animate-fade-in">
              <CloudArrowUpIcon
                size={36}
                className="text-accent"
                aria-hidden="true"
              />
              <p className="text-sm text-text">
                {copyName ? `Copy "${copyName}" to` : 'Drop to upload to'}{' '}
                {crumbLabelFor(folder?.folder) ?? 'Space'}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* ── Status bar ──────────────────────────────────────────── */}
      <footer className="flex h-6 shrink-0 items-center gap-3 border-t border-border bg-bg-secondary px-3 text-[11px] text-text-subtle">
        <span className="truncate">
          {statusLabel(folderCount, fileEntries.length, totalBytes)}
        </span>
        {uploadValues.length > 0 && (
          <span className="flex min-w-0 items-center gap-2" aria-live="polite">
            <span className="truncate text-text-muted">
              Uploading {uploadValues.length} file(s)… {uploadPct}%
            </span>
            <span className="h-1 w-20 overflow-hidden rounded-full bg-bg-tertiary">
              <span
                className="block h-full rounded-full bg-accent transition-[width] duration-300"
                style={{ width: `${uploadPct}%` }}
              />
            </span>
          </span>
        )}
        <span
          className="ml-auto hidden shrink-0 items-center gap-1 @md:flex"
          title="File contents are end-to-end encrypted. Names and the folder tree are visible to the server."
        >
          <LockSimpleIcon size={11} aria-hidden="true" />
          Encrypted
        </span>
      </footer>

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
    </section>
  );
}

const detailsGrid =
  'grid grid-cols-[minmax(0,1fr)_4.5rem_5.5rem] items-center gap-3 px-2 @4xl:grid-cols-[minmax(0,1fr)_4.5rem_6.5rem_5.5rem]';

function crumbLabel(e: SpaceEntry) {
  if (e.kind === SpaceEntryKind.ROOT) return 'Space';
  if (e.kind === SpaceEntryKind.INBOX) return 'uploads';
  return e.name;
}

function crumbLabelFor(e: SpaceEntry | undefined) {
  return e ? crumbLabel(e) : undefined;
}

function plural(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** "2 folders, 4 files · 1.2 MB", leaving out the parts that are zero. */
function statusLabel(folders: number, files: number, bytes: number) {
  const parts = [];
  if (folders > 0) parts.push(plural(folders, 'folder'));
  if (files > 0) parts.push(plural(files, 'file'));
  if (parts.length === 0) return 'Empty';
  const counts = parts.join(', ');
  return bytes > 0 ? `${counts} · ${formatSize(BigInt(bytes))}` : counts;
}

function PaneMessage({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-text-muted">
      {children}
    </div>
  );
}

function ViewToggle({
  active,
  onClick,
  label,
  children,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`flex h-6 w-7 items-center justify-center rounded-[8px] transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
        active
          ? 'bg-bg-tertiary text-text shadow-sm'
          : 'text-text-subtle hover:text-text'
      }`}
      aria-pressed={active}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function PlacesHeading({ children }: { children: ReactNode }) {
  return (
    <p className="px-2 pt-3 pb-1 text-[11px] font-medium text-text-subtle first:pt-0">
      {children}
    </p>
  );
}

type DropProps = {
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
};

const dropRing = 'bg-accent/15 ring-1 ring-accent/50';

function PlaceItem({
  active,
  icon,
  onClick,
  drop,
  dropping,
  children,
}: {
  active: boolean;
  icon: ReactNode;
  onClick: () => void;
  drop?: DropProps;
  dropping?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${
        active
          ? 'bg-accent/10 text-text'
          : 'text-text-muted hover:bg-bg-hover hover:text-text'
      } ${dropping ? dropRing : ''}`}
      aria-current={active ? 'location' : undefined}
      onClick={onClick}
      {...drop}
    >
      <span
        className={`flex w-4 shrink-0 justify-center ${active ? 'text-accent' : 'text-text-subtle'}`}
      >
        {icon}
      </span>
      <span className="truncate">{children}</span>
    </button>
  );
}

function EmptyFolder({
  inbox,
  canUpload,
}: {
  inbox: boolean;
  canUpload: boolean;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-1 px-6 py-20 text-center">
      {inbox ? (
        <TrayIcon
          size={40}
          className="mb-2 text-text-subtle"
          aria-hidden="true"
        />
      ) : (
        <span className="mb-2 opacity-40 grayscale">
          <FolderGlyph size={48} />
        </span>
      )}
      <p className="text-sm text-text-muted">
        {inbox ? 'Nothing posted yet' : 'This folder is empty'}
      </p>
      {canUpload && (
        <p className="text-xs text-text-subtle">
          Drop files here, or use Upload.
        </p>
      )}
    </div>
  );
}

// --- Tiles --------------------------------------------------------------------------

interface TileActions {
  onOpen: () => void;
  onDownload: () => void;
  onMove: () => void;
  onRename: () => void;
  onRemove: () => void;
  onShare: () => void;
  onShowInChat: () => void;
}

interface EntryAction {
  key: string;
  label: string;
  /** Accessible name: names the entry, as screen readers read it alone. */
  ariaLabel: string;
  icon: ReactNode;
  run: () => void;
  danger?: boolean;
  /** Start a new group in menus */
  group: number;
}

/** The actions an entry offers, shared by its menus and the details row. */
function entryActions(
  entry: SpaceEntry,
  canManage: boolean,
  a: TileActions,
): EntryAction[] {
  if (entry.kind === SpaceEntryKind.INBOX) return [];
  const file = isFile(entry);
  const inInbox = entry.retention === SpaceRetention.INBOX;
  const n = entry.name;
  const out: EntryAction[] = [];
  if (file)
    out.push({
      key: 'download',
      label: 'Download',
      ariaLabel: `Download ${n}`,
      icon: <DownloadSimpleIcon size={15} />,
      run: a.onDownload,
      group: 0,
    });
  if (file && entry.sourceMessageId)
    out.push({
      key: 'chat',
      label: 'Show in chat',
      ariaLabel: `Show ${n} in chat`,
      icon: <ChatCircleTextIcon size={15} />,
      run: a.onShowInChat,
      group: 0,
    });
  if (entry.retention === SpaceRetention.KEPT)
    out.push({
      key: 'share',
      label: 'Share to chat',
      ariaLabel: `Share ${n} to chat`,
      icon: <ShareFatIcon size={15} />,
      run: a.onShare,
      group: 0,
    });
  if (canManage)
    out.push({
      key: 'move',
      label: inInbox ? 'File in Space…' : 'Move to…',
      ariaLabel: inInbox ? `File ${n} in Space` : `Move ${n}`,
      icon: <FolderSimpleUserIcon size={15} />,
      run: a.onMove,
      group: 1,
    });
  if (canManage && !inInbox) {
    out.push({
      key: 'rename',
      label: 'Rename…',
      ariaLabel: `Rename ${n}`,
      icon: <PencilSimpleIcon size={15} />,
      run: a.onRename,
      group: 1,
    });
    out.push({
      key: 'remove',
      label: 'Remove',
      ariaLabel: `Remove ${n}`,
      icon: <TrashIcon size={15} />,
      run: a.onRemove,
      danger: true,
      group: 2,
    });
  }
  return out;
}

const menuSurface =
  'z-50 min-w-[190px] rounded-lg border border-border bg-bg-elevated p-1 shadow-lg animate-scale-in';
const menuItem =
  'flex w-full cursor-default items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] outline-none';

function menuItemClass(danger?: boolean) {
  return `${menuItem} ${
    danger
      ? 'text-error hover:bg-error/10 data-[highlighted]:bg-error/10'
      : 'text-text hover:bg-bg-hover data-[highlighted]:bg-bg-hover'
  }`;
}

function MenuIcon({
  danger,
  children,
}: {
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={`flex w-4 justify-center ${danger ? '' : 'text-text-muted'}`}
      aria-hidden="true"
    >
      {children}
    </span>
  );
}

/**
 * A Breeze-style folder in Meza mint: a darker back plate with a tab and a
 * lit front plate. Brightens with its tile on hover. Small sizes drop the
 * shading so the shape stays crisp.
 */
function FolderGlyph({ size, emblem }: { size: number; emblem?: 'inbox' }) {
  const small = size < 32;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      className="shrink-0 drop-shadow-[0_2px_3px_rgb(0_0_0/0.35)] transition-[filter] group-hover:brightness-110"
    >
      <path
        d="M6 13a4 4 0 0 1 4-4h14.3a4 4 0 0 1 2.9 1.2l3.6 3.6a4 4 0 0 0 2.9 1.2H54a4 4 0 0 1 4 4V50a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4Z"
        fill="#2c6b48"
      />
      {!small && (
        <rect
          x="10"
          y="18"
          width="44"
          height="12"
          rx="1.5"
          fill="#e8e8e8"
          opacity="0.85"
        />
      )}
      <path
        d="M6 24.5a4 4 0 0 1 4-4h44a4 4 0 0 1 4 4V50a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4Z"
        fill={small ? '#4ea374' : 'url(#meza-folder-front)'}
      />
      {!small && (
        <path
          d="M10 21.5h44"
          stroke="#b6ffd6"
          strokeOpacity="0.55"
          strokeWidth="1"
        />
      )}
      {emblem === 'inbox' && (
        <path
          d="M22 34v8.5a1.5 1.5 0 0 0 1.5 1.5h17a1.5 1.5 0 0 0 1.5-1.5V34m-20 4h5.5l1.5 2.5h6l1.5-2.5H42"
          fill="none"
          stroke="#0f2b1e"
          strokeOpacity="0.75"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      <defs>
        <linearGradient id="meza-folder-front" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#6affb0" />
          <stop offset="1" stopColor="#3f9467" />
        </linearGradient>
      </defs>
    </svg>
  );
}

function EntryGlyph({ entry, size }: { entry: SpaceEntry; size: number }) {
  if (entry.kind === SpaceEntryKind.INBOX)
    return <FolderGlyph size={size} emblem="inbox" />;
  if (!isFile(entry)) return <FolderGlyph size={size} />;
  const v = fileVisual(
    entry.attachment?.contentType ?? '',
    entry.attachment?.filename || entry.name,
  );
  return (
    <v.Icon
      size={size}
      weight="duotone"
      className={v.tone}
      aria-hidden="true"
    />
  );
}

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

function SpaceTile({
  channelId,
  entry,
  layout,
  canManage,
  actions,
  onDragStart,
  drop,
  dropping,
}: {
  channelId: string;
  entry: SpaceEntry;
  layout: ViewMode;
  canManage: boolean;
  actions: TileActions;
  onDragStart: (e: React.DragEvent) => void;
  drop?: DropProps;
  dropping: boolean;
}) {
  const file = isFile(entry);
  const spoiler = !!entry.attachment?.isSpoiler;
  const attachmentId = entry.attachment?.id ?? '';
  const revealed = useContentWarningStore((s) =>
    s.isSpoilerRevealed(attachmentId),
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const { ref, url } = useLazyThumbnail(channelId, entry, !spoiler || revealed);
  const covered = spoiler && !revealed;
  const list = entryActions(entry, canManage, actions);

  const openLabel = covered
    ? `Reveal spoiler ${entry.name}`
    : file
      ? `Open ${entry.name}`
      : `Open folder ${crumbLabel(entry)}`;
  const onActivate = covered
    ? () => useContentWarningStore.getState().revealSpoiler(attachmentId)
    : actions.onOpen;
  const meta =
    file && entry.attachment ? formatSize(entry.attachment.sizeBytes) : '';
  const highlighted = menuOpen ? 'bg-bg-surface' : '';

  const body =
    layout === 'icons' ? (
      <div
        className={`relative rounded-lg transition-colors hover:bg-bg-surface data-[state=open]:bg-bg-surface ${highlighted}`}
      >
        <button
          type="button"
          className="flex w-full flex-col items-center gap-1 rounded-lg px-1.5 pt-2 pb-2 text-center outline-none focus-visible:ring-2 focus-visible:ring-focus/60"
          onClick={onActivate}
          aria-label={openLabel}
        >
          <div className="relative flex h-[72px] w-full items-center justify-center">
            {url ? (
              <img
                src={url}
                alt=""
                className="max-h-full max-w-[96px] rounded object-contain shadow-sm ring-1 ring-white/10"
              />
            ) : (
              <EntryGlyph entry={entry} size={file ? 44 : 56} />
            )}
            {covered && (
              <span className="absolute inset-x-3 inset-y-1 flex items-center justify-center rounded bg-bg-tertiary text-[10px] font-semibold tracking-widest text-text-muted">
                SPOILER
              </span>
            )}
          </div>
          <span
            className="line-clamp-2 w-full break-words text-xs leading-snug text-text"
            title={entry.name}
          >
            {crumbLabel(entry)}
          </span>
          {meta && (
            <span className="text-[11px] leading-none text-text-subtle">
              {meta}
            </span>
          )}
        </button>
        {list.length > 0 && (
          <MoreMenu
            entry={entry}
            list={list}
            open={menuOpen}
            onOpenChange={setMenuOpen}
          />
        )}
      </div>
    ) : (
      <div
        className={`${detailsGrid} h-9 rounded-md transition-colors hover:bg-bg-surface data-[state=open]:bg-bg-surface`}
      >
        <button
          type="button"
          className="flex min-w-0 items-center gap-3 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-focus/60"
          onClick={onActivate}
          aria-label={openLabel}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-sm">
            {url && !covered ? (
              <img src={url} alt="" className="h-full w-full object-cover" />
            ) : (
              <EntryGlyph entry={entry} size={file ? 18 : 20} />
            )}
          </span>
          <span className="truncate text-[13px] text-text" title={entry.name}>
            {crumbLabel(entry)}
          </span>
          {covered && (
            <span className="shrink-0 text-[10px] font-semibold tracking-wider text-text-subtle">
              SPOILER
            </span>
          )}
        </button>
        <span className="text-right text-xs text-text-muted tabular-nums">
          {meta || '—'}
        </span>
        <span className="hidden truncate text-xs text-text-subtle @4xl:block">
          {formatModified(entry)}
        </span>
        <span
          className={`flex items-center justify-end gap-0.5 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100 ${
            menuOpen ? 'opacity-100' : 'opacity-0'
          }`}
        >
          {list
            .filter((a) => a.key === 'download')
            .map((a) => (
              <button
                key={a.key}
                type="button"
                className="flex h-6 w-6 items-center justify-center rounded text-text-subtle transition-colors hover:bg-bg-hover hover:text-text"
                onClick={a.run}
                aria-label={a.ariaLabel}
                title={a.label}
              >
                {a.icon}
              </button>
            ))}
          {list.length > 0 && (
            <MoreMenu
              entry={entry}
              list={list}
              open={menuOpen}
              onOpenChange={setMenuOpen}
              inline
            />
          )}
        </span>
      </div>
    );

  return (
    <li
      ref={ref}
      draggable={entry.kind !== SpaceEntryKind.INBOX}
      onDragStart={onDragStart}
      onDragEnd={endSpaceDrag}
      {...drop}
      className={`group relative rounded-lg ${dropping ? dropRing : ''}`}
      data-testid="space-entry"
      data-entry-name={entry.name}
    >
      <ContextMenu.Root>
        <ContextMenu.Trigger asChild>{body}</ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content className={menuSurface}>
            {(covered || !file || isImage(entry)) && (
              <ContextMenu.Item
                className={menuItemClass()}
                onSelect={onActivate}
              >
                <MenuIcon>
                  {file ? <EyeIcon size={15} /> : <FolderOpenIcon size={15} />}
                </MenuIcon>
                {covered ? 'Reveal spoiler' : file ? 'View' : 'Open'}
              </ContextMenu.Item>
            )}
            {list.map((a, i) => (
              <Fragment key={a.key}>
                {(i === 0
                  ? a.group > 0 && (covered || !file || isImage(entry))
                  : a.group !== list[i - 1].group) && (
                  <ContextMenu.Separator className="mx-1 my-1 h-px bg-border" />
                )}
                <ContextMenu.Item
                  className={menuItemClass(a.danger)}
                  onSelect={a.run}
                >
                  <MenuIcon danger={a.danger}>{a.icon}</MenuIcon>
                  {a.label}
                </ContextMenu.Item>
              </Fragment>
            ))}
          </ContextMenu.Content>
        </ContextMenu.Portal>
      </ContextMenu.Root>
    </li>
  );
}

/** The "⋯" button on an icon tile: the same actions as its context menu. */
function MoreMenu({
  entry,
  list,
  open,
  onOpenChange,
  inline,
}: {
  entry: SpaceEntry;
  list: EntryAction[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** In a details row rather than floating over an icon tile */
  inline?: boolean;
}) {
  const place = inline
    ? 'text-text-subtle hover:bg-bg-hover'
    : `absolute top-1 right-1 border border-border bg-bg-elevated text-text-muted shadow-sm transition-opacity focus-visible:opacity-100 [@media(hover:none)]:opacity-100 ${
        open ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
      }`;
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`flex h-6 w-6 items-center justify-center rounded-md hover:text-text ${place}`}
          aria-label={`More actions for ${entry.name}`}
          title="More"
        >
          <DotsThreeIcon size={16} weight="bold" aria-hidden="true" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          side="bottom"
          sideOffset={4}
          className={menuSurface}
        >
          {list.map((a, i) => (
            <Fragment key={a.key}>
              {i > 0 && a.group !== list[i - 1].group && (
                <div className="mx-1 my-1 h-px bg-border" />
              )}
              <button
                type="button"
                className={menuItemClass(a.danger)}
                aria-label={a.ariaLabel}
                onClick={() => {
                  onOpenChange(false);
                  a.run();
                }}
              >
                <MenuIcon danger={a.danger}>{a.icon}</MenuIcon>
                {a.label}
              </button>
            </Fragment>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
