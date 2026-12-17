import {
  type ChannelSpaceView,
  createSpaceFolder,
  decryptSpaceAttachment,
  describeSpaceError,
  loadSpaceFolder,
  moveSpaceEntry,
  refreshSpace,
  removeSpaceEntry,
  renameSpaceEntry,
  type SpaceEntry,
  SpaceEntryKind,
  SpaceErrorReason,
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
  CheckIcon,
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
import * as Dialog from '@radix-ui/react-dialog';
import * as Popover from '@radix-ui/react-popover';
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useCoarsePointer } from '../../hooks/useCoarsePointer.ts';
import { isExternalFileDragEvent } from '../../hooks/useFileDrop.ts';
import { useLongPress } from '../../hooks/useLongPress.ts';
import { useComposerDropStore } from '../../stores/composerDrops.ts';
import { useContentWarningStore } from '../../stores/contentWarnings.ts';
import { useImageViewerStore } from '../../stores/imageViewer.ts';
import {
  mobileSpaceBack,
  useMobileSpaceStore,
} from '../../stores/mobileSpace.ts';
import { showChannelPane } from '../../stores/tiling.ts';
import { extractDroppedFiles, skippedNotices } from '../../utils/fileDrop.ts';
import { fileVisual, formatSize } from './fileVisuals.tsx';
import {
  ConfirmDialog,
  FolderPickerDialog,
  NameDialog,
  sheetClass,
} from './SpaceDialogs.tsx';
import { jumpToMessage, showMessageInChat } from './showInChat.ts';
import { downloadSpaceFile } from './spaceDownload.ts';
import {
  copyIntoSpace,
  endSpaceDrag,
  isSpaceFile,
  spaceDragOf,
  startSpaceDrag,
} from './spaceDrag.tsx';
import {
  crumbLabel,
  type EntryActionKey,
  type EntryActionSpec,
  entryActionSpecs,
  entryMeta,
  folderDepth,
  historyBack,
  historyForward,
  historyGo,
  initialHistory,
  initialViewMode,
  isFile,
  isPreviewable,
  openBehavior,
  type ViewMode,
  viewerAttachment,
} from './spaceLogic.ts';

interface SpacePaneProps {
  channelId: string;
  initialFolderId?: string;
  /** Pane to reuse for "Show in chat" when no pane shows the channel */
  paneId?: string;
  /** Called after "Show in chat" navigates (mobile closes its overlay). */
  onNavigateAway?: () => void;
  /**
   * `overlay`: full-screen on a phone. One header row (Back goes up a
   * folder, then closes), the path only below the top, and Back wired to
   * the system back gesture through the mobile Space store.
   */
  variant?: 'pane' | 'overlay';
  /** The channel's name, shown under the folder name in the overlay */
  channelLabel?: string;
  /** A file to scroll to and point out once its folder has loaded */
  highlightEntryId?: string;
}

const VIEW_MODE_KEY = 'meza:space-view-mode';

const EMPTY_VIEW: ChannelSpaceView = {
  space: null,
  loaded: false,
  folders: {},
};

function readStoredViewMode(): string | null {
  try {
    return localStorage.getItem(VIEW_MODE_KEY);
  } catch {
    return null;
  }
}

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
});

const formatDate = (d: Date) => dateFormat.format(d);

function formatModified(e: SpaceEntry): string {
  const ts = e.updatedAt ?? e.createdAt;
  if (!ts) return '';
  return formatDate(new Date(Number(ts.seconds) * 1000));
}

/** A 44px touch target for the phone header */
const touchButton =
  'flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors active:bg-bg-hover hover:text-text focus-visible:outline-2 focus-visible:outline-focus';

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
  variant = 'pane',
  channelLabel,
  highlightEntryId,
}: SpacePaneProps) {
  const view = useSpaceStore((s) => s.byChannel[channelId]) ?? EMPTY_VIEW;
  const space = view.space;
  const caps = view.capabilities;
  const overlay = variant === 'overlay';
  const touch = useCoarsePointer();
  const [history, setHistory] = useState(() => initialHistory(initialFolderId));
  const currentFolderId = history.current ?? space?.rootEntryId;
  const folder = currentFolderId ? view.folders[currentFolderId] : undefined;
  const rootFolder = space ? view.folders[space.rootEntryId] : undefined;
  const addToast = useToastStore((s) => s.addToast);

  const [viewMode, setViewModeState] = useState<ViewMode>(() =>
    initialViewMode(readStoredViewMode(), touch),
  );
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
  /** The entry whose action sheet is open (touch, or ⋯ in the viewer) */
  const [sheetEntry, setSheetEntry] = useState<SpaceEntry | null>(null);
  const [uploads, setUploads] = useState<Record<string, number>>({});
  const [dragDepth, setDragDepth] = useState(0);
  /** Name of a Space file from another channel being dragged in to copy */
  const [copyName, setCopyName] = useState<string | null>(null);
  /** Folder under the pointer during a Space drag */
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const go = useCallback(
    (id: string) => setHistory((h) => historyGo(h, id, currentFolderId)),
    [currentFolderId],
  );
  const goBack = useCallback(
    () => setHistory((h) => historyBack(h, currentFolderId)),
    [currentFolderId],
  );
  const goForward = useCallback(
    () => setHistory((h) => historyForward(h, currentFolderId)),
    [currentFolderId],
  );

  useEffect(() => {
    if (initialFolderId) setHistory((h) => historyGo(h, initialFolderId));
  }, [initialFolderId]);

  // Phones: tell the shell how deep we are and how to go up, so the
  // system back gesture walks up the folders before closing the Space.
  const navDepth = folderDepth(folder?.breadcrumbs ?? []);
  const navParentId = folder?.folder?.parentId;
  useEffect(() => {
    if (!overlay) return;
    useMobileSpaceStore
      .getState()
      .setNav(navDepth, navParentId ? () => go(navParentId) : null);
  }, [overlay, navDepth, navParentId, go]);
  useEffect(() => {
    if (!overlay) return;
    return () => useMobileSpaceStore.getState().setNav(0, null);
  }, [overlay]);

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
      if (!entry.attachment) return;
      downloadSpaceFile({
        channelId,
        attachment: entry.attachment,
        name: entry.name,
        onError: (_message, err) => handleError(err, entry),
      });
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

  /** Leave the Space for the channel's chat (mobile closes its overlay). */
  const toChat = useCallback(() => {
    if (onNavigateAway) onNavigateAway();
    else showChannelPane(channelId, paneId);
  }, [channelId, paneId, onNavigateAway]);

  /**
   * Touch "Add to message": the file waits in the composer as a draft share
   * card, so a caption can go with it, as a desktop drop on the chat does.
   */
  const stageShare = useCallback(
    (entry: SpaceEntry) => {
      useComposerDropStore.getState().addRef(channelId, entry);
      toChat();
    },
    [channelId, toChat],
  );

  // Point out a file the Space was opened for (a share card's "Open in
  // Space"), once, when it has loaded.
  const sectionRef = useRef<HTMLElement>(null);
  const highlighted = useRef<string | null>(null);
  const entryIds = folder?.entries.map((e) => e.id).join(',') ?? '';
  useEffect(() => {
    if (!highlightEntryId || highlighted.current === highlightEntryId) return;
    if (!entryIds.split(',').includes(highlightEntryId)) return;
    highlighted.current = highlightEntryId;
    requestAnimationFrame(() => {
      const el = sectionRef.current?.querySelector<HTMLElement>(
        `[data-entry-id="${CSS.escape(highlightEntryId)}"]`,
      );
      if (!el) return;
      el.scrollIntoView({ block: 'center' });
      el.animate(
        [
          { boxShadow: '0 0 0 2px rgb(106 255 176 / 0.8)' },
          { boxShadow: '0 0 0 2px rgb(106 255 176 / 0)' },
        ],
        { duration: 1800, easing: 'ease-out' },
      );
    });
  }, [highlightEntryId, entryIds]);

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      setDragDepth(0);
      // Files from the OS only, the same test as a chat's drop: pane
      // drags and images dragged within the app pass through.
      if (!isExternalFileDragEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const dropped = extractDroppedFiles(e.dataTransfer);
      if (dropped.files.length > 0) void startUpload(dropped.files);
      for (const notice of skippedNotices(
        { tooLarge: [], overLimit: 0 },
        dropped,
      ))
        addToast(notice, 'warning');
    },
    [startUpload, addToast],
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
    if (isExternalFileDragEvent(e)) return canUpload ? 'files' : null;
    return canUpload && dropAction(e, currentFolderId) === 'copy'
      ? 'copy'
      : null;
  };

  // Previewable files open in the same viewer as chat attachments, as a
  // gallery of this folder's previewable files. Space names can differ from
  // the original filename, so the viewer is given the name shown here, and
  // the original to judge type and danger by too.
  const openPreview = (entry: SpaceEntry) => {
    const images = entries.filter(isPreviewable);
    const attachments = images.flatMap((e) => {
      const att = viewerAttachment(e);
      return att ? [att] : [];
    });
    const index = images.findIndex((e) => e.id === entry.id);
    useImageViewerStore
      .getState()
      .openViewer(attachments, Math.max(0, index), channelId, {
        onDownload: (i) => {
          const e = images[i];
          if (e) download(e);
        },
        onMore: (i) => {
          const e = images[i];
          if (!e) return;
          useImageViewerStore.getState().closeViewer();
          setSheetEntry(e);
        },
      });
  };

  const runAction = (entry: SpaceEntry, key: EntryActionKey) => {
    switch (key) {
      case 'download':
        return download(entry);
      case 'chat':
        if (onNavigateAway) {
          // Mobile: the channel is underneath; close and jump.
          onNavigateAway();
          jumpToMessage(channelId, entry.sourceMessageId);
        } else {
          showMessageInChat(channelId, entry.sourceMessageId, paneId);
        }
        return;
      case 'share':
        return touch ? stageShare(entry) : void share(entry);
      case 'move':
        return setMoving(entry);
      case 'rename':
        return setRenaming(entry);
      case 'remove':
        return setRemoving(entry);
    }
  };

  const actionsFor = (entry: SpaceEntry): EntryAction[] =>
    entryActionSpecs(entry, canManage, { touch }).map((spec) => ({
      ...spec,
      run: () => runAction(entry, spec.key),
    }));

  const openEntry = (entry: SpaceEntry, covered: boolean) => {
    switch (openBehavior(entry, { touch, covered })) {
      case 'reveal':
        if (entry.attachment)
          useContentWarningStore.getState().revealSpoiler(entry.attachment.id);
        return;
      case 'folder':
        return go(entry.id);
      case 'view':
        return openPreview(entry);
      case 'download':
        return download(entry);
      case 'sheet':
        return setSheetEntry(entry);
    }
  };

  const crumbNav = (
    <nav
      aria-label="Folder path"
      className={
        overlay
          ? 'flex h-10 shrink-0 items-center overflow-x-auto border-b border-border bg-bg-secondary px-2 text-sm'
          : 'order-last ml-0 flex h-8 min-w-0 basis-full items-center overflow-x-auto rounded-md bg-bg-base px-1 text-sm @lg:order-none @lg:ml-1 @lg:basis-auto @lg:flex-1'
      }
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
              className={`max-w-48 truncate rounded px-1.5 py-0.5 transition-colors hover:bg-bg-hover pointer-coarse:py-1.5 ${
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
  );

  const uploadInput = canUpload && (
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
  );

  return (
    <section
      ref={sectionRef}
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
      {overlay ? (
        <OverlayHeader
          title={folder?.folder ? crumbLabel(folder.folder) : 'Space'}
          subtitle={
            navDepth > 0
              ? `${channelLabel ?? 'Channel'} · Space`
              : (channelLabel ?? 'Channel')
          }
          backLabel={navDepth > 0 ? 'Up one folder' : 'Close Space'}
          onBack={mobileSpaceBack}
          viewMode={viewMode}
          onViewMode={setViewMode}
          onNewFolder={
            canManage && !isInbox ? () => setCreatingFolder(true) : undefined
          }
          onUpload={canUpload ? () => fileInputRef.current?.click() : undefined}
          uploadInput={uploadInput}
        />
      ) : (
        /* ── Toolbar ─────────────────────────────────────────────── */
        <header className="flex flex-wrap items-center gap-1 border-b border-border bg-bg-secondary px-2 py-1.5">
          <button
            type="button"
            className={iconButton}
            disabled={history.back.length === 0}
            onClick={goBack}
            aria-label="Back"
            title="Back (Alt+Left)"
          >
            <ArrowLeftIcon size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={iconButton}
            disabled={history.forward.length === 0}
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

          {crumbNav}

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
                  <UploadSimpleIcon
                    size={14}
                    weight="bold"
                    aria-hidden="true"
                  />
                  Upload
                </button>
                {uploadInput}
              </>
            )}
          </div>
        </header>
      )}
      {overlay && navDepth > 0 && crumbNav}
      {overlay && uploadValues.length > 0 && (
        <div
          className="h-0.5 shrink-0 bg-bg-tertiary"
          role="progressbar"
          aria-label={`Uploading ${uploadValues.length} file(s)`}
          aria-valuenow={uploadPct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full bg-accent transition-[width] duration-300"
            style={{ width: `${uploadPct}%` }}
          />
        </div>
      )}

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
              <EmptyFolder
                inbox={isInbox}
                canUpload={canUpload}
                touch={touch}
              />
            )}

            {viewMode === 'details' && entries.length > 0 && (
              <div
                className={`${detailsGrid} mb-1 hidden border-b border-border pb-1.5 text-xs text-text-subtle @lg:grid`}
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
                  ? 'grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-x-1 gap-y-2 @lg:grid-cols-[repeat(auto-fill,7.5rem)]'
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
                  touch={touch}
                  list={actionsFor(entry)}
                  onOpen={(covered) => openEntry(entry, covered)}
                  onSheet={() => setSheetEntry(entry)}
                  onDragStart={(e) => startSpaceDrag(e, channelId, entry)}
                  drop={isFile(entry) ? undefined : folderDrop(entry.id)}
                  dropping={dropFolder === entry.id}
                />
              ))}
            </ul>
            {folder?.nextCursor && (
              <div className="mt-4 flex justify-center">
                <LoadMoreWhenVisible
                  disabled={!!folder.loading}
                  onVisible={() =>
                    loadSpaceFolder(channelId, currentFolderId, true).catch(
                      () => {},
                    )
                  }
                />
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
        {!overlay && uploadValues.length > 0 && (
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

      {sheetEntry && (
        <EntrySheet
          channelId={channelId}
          entry={sheetEntry}
          list={actionsFor(sheetEntry)}
          onView={
            isPreviewable(sheetEntry)
              ? () => openPreview(sheetEntry)
              : undefined
          }
          onClose={() => setSheetEntry(null)}
        />
      )}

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

/** Details columns, from @lg up; below that a row is name over size and date. */
const detailsGrid =
  'items-center gap-3 px-2 @lg:grid-cols-[minmax(0,1fr)_4.5rem_5.5rem] @4xl:grid-cols-[minmax(0,1fr)_4.5rem_6.5rem_5.5rem]';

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
  touch,
}: {
  inbox: boolean;
  canUpload: boolean;
  touch: boolean;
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
          {touch
            ? 'Tap Upload to add files.'
            : 'Drop files here, or use Upload.'}
        </p>
      )}
    </div>
  );
}

// --- Tiles --------------------------------------------------------------------------

interface EntryAction extends EntryActionSpec {
  run: () => void;
}

function actionIcon(key: EntryActionKey, size: number): ReactNode {
  switch (key) {
    case 'download':
      return <DownloadSimpleIcon size={size} />;
    case 'chat':
      return <ChatCircleTextIcon size={size} />;
    case 'share':
      return <ShareFatIcon size={size} />;
    case 'move':
      return <FolderSimpleUserIcon size={size} />;
    case 'rename':
      return <PencilSimpleIcon size={size} />;
    case 'remove':
      return <TrashIcon size={size} />;
  }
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
function useLazyThumbnail<T extends HTMLElement = HTMLLIElement>(
  channelId: string,
  entry: SpaceEntry,
  enabled: boolean,
) {
  const ref = useRef<T>(null);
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
  touch,
  list,
  onOpen,
  onSheet,
  onDragStart,
  drop,
  dropping,
}: {
  channelId: string;
  entry: SpaceEntry;
  layout: ViewMode;
  /** Finger input: long-press opens the action sheet; no drag, no hover */
  touch: boolean;
  list: EntryAction[];
  onOpen: (covered: boolean) => void;
  onSheet: () => void;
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
  const hasActions = list.length > 0;
  const longPress = useLongPress(
    useCallback(() => {
      if (hasActions) onSheet();
    }, [hasActions, onSheet]),
  );

  const openLabel = covered
    ? `Reveal spoiler ${entry.name}`
    : file
      ? `Open ${entry.name}`
      : `Open folder ${crumbLabel(entry)}`;
  const onActivate = () => onOpen(covered);
  const size =
    file && entry.attachment ? formatSize(entry.attachment.sizeBytes) : '';
  const highlighted = menuOpen ? 'bg-bg-surface' : '';
  const press = touch ? 'active:bg-bg-surface' : 'hover:bg-bg-surface';

  const body =
    layout === 'icons' ? (
      <div
        className={`relative rounded-lg transition-colors data-[state=open]:bg-bg-surface ${press} ${highlighted}`}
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
                draggable={false}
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
          {size && (
            <span className="text-[11px] leading-none text-text-subtle">
              {size}
            </span>
          )}
        </button>
        {hasActions && !touch && (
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
        className={`${detailsGrid} flex min-h-14 rounded-md py-1.5 transition-colors data-[state=open]:bg-bg-surface @lg:grid @lg:min-h-9 @lg:py-0 ${press}`}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-3 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-focus/60"
          onClick={onActivate}
          aria-label={openLabel}
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-bg-surface/60 @lg:h-6 @lg:w-6 @lg:rounded-sm @lg:bg-transparent">
            {url && !covered ? (
              <img
                src={url}
                alt=""
                draggable={false}
                className="h-full w-full object-cover"
              />
            ) : (
              <EntryGlyph entry={entry} size={file ? 20 : 24} />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span
              className="line-clamp-2 break-words text-sm leading-snug text-text @lg:line-clamp-1 @lg:text-[13px]"
              title={entry.name}
            >
              {crumbLabel(entry)}
            </span>
            <span className="mt-0.5 block truncate text-xs text-text-subtle @lg:hidden">
              {entryMeta(entry, formatDate)}
            </span>
          </span>
          {covered && (
            <span className="shrink-0 text-[10px] font-semibold tracking-wider text-text-subtle">
              SPOILER
            </span>
          )}
        </button>
        <span className="hidden text-right text-xs text-text-muted tabular-nums @lg:block">
          {size || '—'}
        </span>
        <span className="hidden truncate text-xs text-text-subtle @4xl:block">
          {formatModified(entry)}
        </span>
        <span
          className={`flex items-center justify-end gap-0.5 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100 ${
            menuOpen ? 'opacity-100' : 'opacity-0'
          }`}
        >
          {!touch &&
            list
              .filter((a) => a.key === 'download')
              .map((a) => (
                <button
                  key={a.key}
                  type="button"
                  className="hidden h-6 w-6 items-center justify-center rounded text-text-subtle transition-colors hover:bg-bg-hover hover:text-text @lg:flex"
                  onClick={a.run}
                  aria-label={a.ariaLabel}
                  title={a.label}
                >
                  {actionIcon(a.key, 15)}
                </button>
              ))}
          {hasActions &&
            (touch ? (
              <button
                type="button"
                className="flex h-11 w-11 items-center justify-center rounded-full text-text-subtle active:bg-bg-hover"
                aria-label={`More actions for ${entry.name}`}
                onClick={onSheet}
              >
                <DotsThreeIcon size={20} weight="bold" aria-hidden="true" />
              </button>
            ) : (
              <MoreMenu
                entry={entry}
                list={list}
                open={menuOpen}
                onOpenChange={setMenuOpen}
                inline
              />
            ))}
        </span>
      </div>
    );

  return (
    <li
      ref={ref}
      draggable={!touch && entry.kind !== SpaceEntryKind.INBOX}
      onDragStart={touch ? undefined : onDragStart}
      onDragEnd={touch ? undefined : endSpaceDrag}
      {...drop}
      {...(touch ? longPress : {})}
      // Touch: long-press is ours. No browser menu, no iOS image callout.
      onContextMenu={touch ? (e) => e.preventDefault() : undefined}
      className={`group relative rounded-lg ${touch ? 'select-none [-webkit-touch-callout:none]' : ''} ${dropping ? dropRing : ''}`}
      data-testid="space-entry"
      data-entry-name={entry.name}
      data-entry-id={entry.id}
    >
      <ContextMenu.Root>
        <ContextMenu.Trigger asChild disabled={touch}>
          {body}
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content className={menuSurface}>
            {(covered || !file || isPreviewable(entry)) && (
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
                  ? a.group > 0 && (covered || !file || isPreviewable(entry))
                  : a.group !== list[i - 1].group) && (
                  <ContextMenu.Separator className="mx-1 my-1 h-px bg-border" />
                )}
                <ContextMenu.Item
                  className={menuItemClass(a.danger)}
                  onSelect={a.run}
                >
                  <MenuIcon danger={a.danger}>{actionIcon(a.key, 15)}</MenuIcon>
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
                <MenuIcon danger={a.danger}>{actionIcon(a.key, 15)}</MenuIcon>
                {a.label}
              </button>
            </Fragment>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// --- Phones ------------------------------------------------------------------------------

/**
 * The Space's only header row on a phone: Back (up a folder, or close),
 * where you are, Upload, and the rest behind ⋯.
 */
function OverlayHeader({
  title,
  subtitle,
  backLabel,
  onBack,
  viewMode,
  onViewMode,
  onNewFolder,
  onUpload,
  uploadInput,
}: {
  title: string;
  subtitle: string;
  backLabel: string;
  onBack: () => void;
  viewMode: ViewMode;
  onViewMode: (m: ViewMode) => void;
  onNewFolder?: () => void;
  onUpload?: () => void;
  uploadInput: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pick = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  return (
    <header className="flex h-14 shrink-0 items-center gap-1 border-b border-border/40 px-1">
      <button
        type="button"
        className={touchButton}
        onClick={onBack}
        aria-label={backLabel}
      >
        <ArrowLeftIcon size={20} aria-hidden="true" />
      </button>
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-base leading-tight font-semibold text-text">
          {title}
        </h2>
        <p className="truncate text-xs text-text-subtle">{subtitle}</p>
      </div>
      {onUpload && (
        <>
          <button
            type="button"
            className="flex h-11 w-11 shrink-0 items-center justify-center"
            onClick={onUpload}
            aria-label="Upload"
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-accent text-black active:bg-accent-hover">
              <UploadSimpleIcon size={18} weight="bold" aria-hidden="true" />
            </span>
          </button>
          {uploadInput}
        </>
      )}
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            className={touchButton}
            aria-label="Space options"
          >
            <DotsThreeIcon size={22} weight="bold" aria-hidden="true" />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align="end"
            side="bottom"
            sideOffset={4}
            collisionPadding={8}
            className={menuSurface}
          >
            <p className="px-2 pt-1 pb-1 text-[11px] font-medium text-text-subtle">
              View
            </p>
            {(
              [
                ['details', 'List', <ListIcon key="l" size={18} />],
                ['icons', 'Icons', <SquaresFourIcon key="i" size={18} />],
              ] as const
            ).map(([mode, label, icon]) => (
              <button
                key={mode}
                type="button"
                className={`${menuItemClass()} py-2.5`}
                aria-pressed={viewMode === mode}
                onClick={pick(() => onViewMode(mode))}
              >
                <MenuIcon>{icon}</MenuIcon>
                <span className="flex-1">{label}</span>
                {viewMode === mode && (
                  <CheckIcon
                    size={16}
                    className="text-accent"
                    aria-hidden="true"
                  />
                )}
              </button>
            ))}
            {onNewFolder && (
              <>
                <div className="mx-1 my-1 h-px bg-border" />
                <button
                  type="button"
                  className={`${menuItemClass()} py-2.5`}
                  onClick={pick(onNewFolder)}
                >
                  <MenuIcon>
                    <FolderPlusIcon size={18} />
                  </MenuIcon>
                  New folder
                </button>
              </>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </header>
  );
}

/**
 * An entry's actions as a bottom sheet: what long-press and ⋯ open on
 * touch, and ⋯ in the image viewer. A centred dialog from md up.
 */
function EntrySheet({
  channelId,
  entry,
  list,
  onView,
  onClose,
}: {
  channelId: string;
  entry: SpaceEntry;
  list: EntryAction[];
  onView?: () => void;
  onClose: () => void;
}) {
  const { ref, url } = useLazyThumbnail<HTMLSpanElement>(
    channelId,
    entry,
    !entry.attachment?.isSpoiler,
  );
  const run = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const row =
    'flex min-h-12 w-full items-center gap-4 rounded-lg px-3 text-left text-[15px] outline-none active:bg-bg-hover hover:bg-bg-hover focus-visible:bg-bg-hover md:min-h-10 md:text-sm';
  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 animate-fade-in" />
        <Dialog.Content
          className={`${sheetClass} !px-2 !pt-2`}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <div
            className="mx-auto mb-1 h-1 w-9 rounded-full bg-border md:hidden"
            aria-hidden="true"
          />
          <div className="flex items-center gap-3 border-b border-border px-3 pt-2 pb-3">
            <span
              ref={ref}
              className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-md bg-bg-surface"
            >
              {url ? (
                <img src={url} alt="" className="h-full w-full object-cover" />
              ) : (
                <EntryGlyph entry={entry} size={28} />
              )}
            </span>
            <div className="min-w-0">
              <Dialog.Title className="line-clamp-2 break-words text-sm font-medium text-text">
                {crumbLabel(entry)}
              </Dialog.Title>
              <p className="truncate text-xs text-text-subtle">
                {entryMeta(entry, formatDate)}
              </p>
            </div>
          </div>
          <div className="flex flex-col pt-1">
            {onView && (
              <button
                type="button"
                className={`${row} text-text`}
                onClick={run(onView)}
              >
                <span className="text-text-muted" aria-hidden="true">
                  <EyeIcon size={20} />
                </span>
                View
              </button>
            )}
            {list.map((a, i) => (
              <Fragment key={a.key}>
                {i > 0 && a.group !== list[i - 1].group && (
                  <div className="mx-3 my-1 h-px bg-border" />
                )}
                <button
                  type="button"
                  className={`${row} ${a.danger ? 'text-error' : 'text-text'}`}
                  aria-label={a.ariaLabel}
                  onClick={run(a.run)}
                >
                  <span
                    className={a.danger ? '' : 'text-text-muted'}
                    aria-hidden="true"
                  >
                    {actionIcon(a.key, 20)}
                  </span>
                  {a.label}
                </button>
              </Fragment>
            ))}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Loads the next page when it scrolls into view; the button stays as a fallback. */
function LoadMoreWhenVisible({
  disabled,
  onVisible,
}: {
  disabled: boolean;
  onVisible: () => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const latest = useRef(onVisible);
  latest.current = onVisible;
  useEffect(() => {
    if (disabled || !ref.current) return;
    const observer = new IntersectionObserver((items) => {
      if (items.some((i) => i.isIntersecting)) latest.current();
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [disabled]);
  return <span ref={ref} aria-hidden="true" />;
}
