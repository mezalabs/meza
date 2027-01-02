import type { Attachment, AttachmentInfo } from '@meza/core';
import {
  acquireBlobURL,
  acquireCachedBlobURL,
  CHAT_IMAGE_MAX_WIDTH,
  decryptFile,
  fetchEncryptedMedia,
  getMediaURL,
  isCapacitor,
  isSessionReady,
  MediaPriority,
  makeMediaQueue,
  onSessionReady,
  peekBlobURL,
  releaseBlobURL,
  unwrapFileKey,
  useMediaCredential,
  useRetrySignal,
} from '@meza/core';
import {
  ArrowsOutSimpleIcon,
  DownloadSimpleIcon,
  EyeSlashIcon,
  FileTextIcon,
} from '@phosphor-icons/react';
import {
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useLoadPriority } from '../../hooks/useLoadPriority.ts';
import { useOnScreen } from '../../hooks/useOnScreen.ts';
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion.ts';
import { useRetryAttempt } from '../../hooks/useRetryAttempt.ts';
import { useContentWarningStore } from '../../stores/contentWarnings.ts';
import { useDangerousDownloadStore } from '../../stores/dangerousDownload.ts';
import { useImageViewerStore } from '../../stores/imageViewer.ts';
import {
  decryptAttachmentBytes,
  downloadAttachment,
  fullBlobKey,
  thumbBlobKey,
} from '../../utils/attachmentFile.ts';
import { isDangerousFile } from '../../utils/dangerousFiles.ts';
import {
  attachmentPreviewPlan,
  splitAttachmentsForDisplay,
} from '../../utils/filePreview.ts';
import { imageBoxStyle } from '../../utils/imageBox.ts';
import {
  fitsInlinePlayback,
  LEAVE_GRACE_MS,
  MAX_PLAYING,
  PlaySlots,
  playsInline,
} from '../../utils/inlineAnimation.ts';
import { saveFile } from '../../utils/saveFile.ts';
import { AttachmentMenu, InnerMenu } from './ContentMenus.tsx';
import { mosaicLayout } from './mediaLayout.ts';
import { ProgressiveImage } from './ProgressiveImage.tsx';

function formatFileSize(bytes: bigint): string {
  const n = Number(bytes);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Check if an attachment is encrypted (has a wrapped file key). */
function isEncrypted(attachment: Attachment): boolean {
  return attachment.encryptedKey.length > 0;
}

// --- Shared hook for decrypting and displaying an encrypted thumbnail ---

/**
 * Fetch and decrypt an attachment's thumbnail once `priority` is set (see
 * useLoadPriority), queued at that priority. Unmounting drops a request that
 * hasn't started and cancels one in flight. One that failed is tried again
 * when the app is back (useRetryAttempt).
 */
function useDecryptedThumbnail(
  attachment: Attachment,
  channelId: string,
  priority: number | null,
): { blobUrl: string | null; error: boolean } {
  const thumbKey = thumbBlobKey(attachment.id);
  // Already decrypted (still shown elsewhere, or kept from an earlier
  // visit): start with it, so the image is there on the first frame. The
  // effect below takes a reference before anything can evict it, or falls
  // back to fetching if it went in between.
  const [blobUrl, setBlobUrl] = useState<string | null>(() =>
    peekBlobURL(thumbKey),
  );
  const { attempt, failed, begin } = useRetryAttempt();
  const [sessionOk, setSessionOk] = useState(isSessionReady);
  const mountedRef = useRef(true);

  // Wait for E2EE session to be ready before attempting decryption
  useEffect(() => {
    if (sessionOk) return;
    return onSessionReady(() => setSessionOk(true));
  }, [sessionOk]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt runs it again after a failure
  useEffect(() => {
    mountedRef.current = true;
    // Reset error on re-run (e.g., attachment updated with encryptedKey from gateway echo)
    const fail = begin();
    // Release only what this run acquired: releasing a key another
    // component holds would revoke the image it is showing.
    let acquired = false;
    const release = () => {
      if (acquired) releaseBlobURL(thumbKey);
      acquired = false;
    };
    if (attachment.hasThumbnail) {
      const cached = acquireCachedBlobURL(thumbKey);
      if (cached) {
        acquired = true;
        setBlobUrl(cached);
        return () => {
          mountedRef.current = false;
          release();
        };
      }
      // Not here (any more): drop a URL from the first render or an
      // earlier run, which may have been revoked since.
      setBlobUrl(null);
    }
    if (
      !sessionOk ||
      priority === null ||
      !isEncrypted(attachment) ||
      !attachment.hasThumbnail
    )
      return;
    // Skip if encryptedKey is missing — the gateway echo hasn't merged yet.
    // The effect will re-run once the attachment reference updates.
    if (attachment.encryptedKey.length === 0) return;

    const controller = new AbortController();
    const { signal } = controller;
    (async () => {
      let step = 'fetch';
      try {
        const encThumb = await fetchEncryptedMedia(attachment.id, true, {
          priority,
          signal,
        });
        if (signal.aborted) return;
        step = 'unwrap';
        const fileKey = await unwrapFileKey(channelId, attachment.encryptedKey);
        if (signal.aborted) return;
        step = 'decrypt';
        const thumbBytes = await decryptFile(fileKey, encThumb);
        if (signal.aborted) return;
        // Thumbnails are images the sender's client made. Never give the
        // blob the sender's content type: image/svg+xml would make it a
        // document that runs script if the blob URL is opened in a tab.
        // Browsers sniff the real raster format.
        const blob = new Blob([thumbBytes as BlobPart], {
          type: 'image/webp',
        });
        const url = acquireBlobURL(thumbKey, blob);
        acquired = true;
        if (mountedRef.current) setBlobUrl(url);
      } catch (err: unknown) {
        if (signal.aborted) return; // unmounted: dropped or cancelled on purpose
        const e = err as { name?: string; message?: string };
        console.error(
          `[E2EE] Thumbnail ${step} failed for ${attachment.id}:`,
          e.name ?? 'Error',
          e.message ?? String(err),
        );
        if (mountedRef.current) fail();
      }
    })();

    return () => {
      controller.abort();
      mountedRef.current = false;
      release();
    };
  }, [attachment, channelId, thumbKey, sessionOk, priority, attempt, begin]);

  return { blobUrl, error: failed };
}

// --- Images ---

type ImageProps = {
  attachment: Attachment;
  /** Every previewable attachment of the message, as the viewer's gallery */
  gallery: Attachment[];
  channelId: string;
  /** Fill a grid cell rather than size the box from the image */
  cover?: boolean;
  /** Whether the sender recorded it as animated; undefined if not said */
  animated?: boolean;
};

/**
 * An image's box, which opens the viewer at it. The box owns its size (the
 * same box as the skeleton before the message decrypted); its children are
 * all absolutely positioned, so adding or removing them never shifts the
 * layout.
 */
function ImageTile({
  attachment,
  gallery,
  channelId,
  cover,
  ref,
  src,
  failed,
  lazy,
  concealed,
  children,
}: ImageProps & {
  ref?: Ref<HTMLButtonElement>;
  src: string | null;
  failed?: boolean;
  lazy?: boolean;
  /** An animation plays over the image (see ProgressiveImage) */
  concealed?: boolean;
  children?: ReactNode;
}) {
  const openViewer = useImageViewerStore((s) => s.openViewer);
  const index = gallery.indexOf(attachment);

  return (
    <button
      ref={ref}
      type="button"
      onClick={() => index >= 0 && openViewer(gallery, index, channelId)}
      className={`cursor-pointer ${cover ? '' : 'rounded-[14px] '}focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus relative overflow-hidden`}
      aria-label={`View ${attachment.filename} in image viewer`}
      style={
        cover
          ? { width: '100%', height: '100%' }
          : imageBoxStyle(attachment.width, attachment.height)
      }
    >
      <ProgressiveImage
        src={src}
        alt={attachment.filename}
        microThumbnail={attachment.microThumbnail}
        cover={cover}
        failed={failed}
        lazy={lazy}
        concealed={concealed}
      />
      {children}
    </button>
  );
}

function PlaintextImage(props: ImageProps) {
  useMediaCredential();
  const { attachment } = props;
  return (
    <ImageTile
      {...props}
      src={getMediaURL(attachment.id, attachment.hasThumbnail)}
      lazy
    />
  );
}

function EncryptedImage(props: ImageProps) {
  const boxRef = useRef<HTMLButtonElement>(null);
  const priority = useLoadPriority(boxRef);
  const { blobUrl, error } = useDecryptedThumbnail(
    props.attachment,
    props.channelId,
    priority,
  );
  const [playing, setPlaying] = useState(false);
  return (
    <ImageTile
      {...props}
      ref={boxRef}
      src={blobUrl}
      failed={error}
      concealed={playing}
    >
      {blobUrl && playsInline(props.attachment, props.animated) && (
        <InlinePlayback
          attachment={props.attachment}
          channelId={props.channelId}
          boxRef={boxRef}
          cover={props.cover}
          onPlaying={setPlaying}
        />
      )}
      {error && (
        <div className="absolute inset-0 flex items-center justify-center text-text-muted text-xs">
          Decrypt failed
        </div>
      )}
    </ImageTile>
  );
}

/** Who may play an animated image inline at the moment (see PlaySlots). */
const playSlots = new PlaySlots(MAX_PLAYING);

/**
 * An animated image playing over its still thumbnail: while it is on
 * screen, has a turn to play, isn't behind a spoiler cover and the system
 * doesn't ask for less motion, its whole file is decrypted and shown on
 * top. A moment after it leaves the screen the file is let go and the
 * thumbnail shows again. The file shares the viewer's cache key, so
 * opening the viewer shows it at once.
 */
function InlinePlayback({
  attachment,
  channelId,
  boxRef,
  cover,
  onPlaying,
}: {
  attachment: Attachment;
  channelId: string;
  boxRef: React.RefObject<HTMLButtonElement | null>;
  cover?: boolean;
  /** Whether the animation is showing, covering the thumbnail */
  onPlaying: (playing: boolean) => void;
}) {
  const slotId = useId();
  const onScreen = useOnScreen(boxRef);
  const reducedMotion = usePrefersReducedMotion();
  const covered = useContentWarningStore(
    (s) => attachment.isSpoiler && !s.isSpoilerRevealed(attachment.id),
  );
  // A file that failed stays still and gives up its turn until the tile
  // comes back on screen, or the app is back (useRetrySignal).
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!failed) return;
    return useRetrySignal.subscribe(() => setFailed(false));
  }, [failed]);
  // A canvas too large to decode inline stays still for good (see
  // fitsInlinePlayback); it still plays in the viewer.
  const [oversized, setOversized] = useState(() =>
    oversizedFiles.has(attachment.id),
  );
  const still = reducedMotion || covered || failed || oversized;
  const hasTurn = useSyncExternalStore(
    playSlots.subscribe,
    () => playSlots.playing(slotId),
    () => false,
  );
  const url = useDecryptedFull(
    attachment,
    channelId,
    hasTurn && !still,
    setFailed,
    setOversized,
  );
  // Shown once decoded, so the thumbnail is hidden only under a frame.
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const showing = url !== null && loadedUrl === url;
  const showingRef = useRef(showing);
  showingRef.current = showing;

  useEffect(() => {
    // Off screen, the cleanup below has let go (now or in a moment).
    if (!onScreen) {
      setFailed(false);
      return;
    }
    if (still) {
      playSlots.drop(slotId);
      return;
    }
    playSlots.want(slotId);
    // Leaving the screen: a playing animation lingers a moment, so one at
    // the edge of a scroll doesn't fetch its file again on every nudge; a
    // download not yet shown stops at once.
    return () =>
      showingRef.current
        ? playSlots.dropLater(slotId, LEAVE_GRACE_MS)
        : playSlots.drop(slotId);
  }, [onScreen, still, slotId]);
  useEffect(() => () => playSlots.drop(slotId), [slotId]);
  useEffect(() => {
    onPlaying(showing);
    return () => onPlaying(false);
  }, [showing, onPlaying]);

  if (!url) return null;
  return (
    <img
      src={url}
      alt=""
      aria-hidden="true"
      draggable={false}
      decoding="async"
      data-testid="inline-playback"
      onLoad={() => setLoadedUrl(url)}
      className={`pointer-events-none absolute inset-0 h-full w-full ${
        cover ? 'object-cover' : 'object-contain'
      }`}
    />
  );
}

/**
 * Whole files fetched for inline playback, two at a time, so large GIFs
 * never fill the shared media queue and hold up thumbnails behind them.
 */
const enqueueFullFile = makeMediaQueue(2);

/**
 * Attachments whose canvas was too large to play inline, so one scrolled
 * past again isn't downloaded again only to stay still.
 */
const oversizedFiles = new Set<string>();

/**
 * The whole decrypted file of an image attachment while `active`, else
 * null. A failure leaves null, and tells `onError`; so does a canvas too
 * large to decode inline, telling `onOversized`. A file already here (say,
 * opened in the viewer) has been decoded on this device, so plays as it is.
 */
function useDecryptedFull(
  attachment: Attachment,
  channelId: string,
  active: boolean,
  onError: (failed: true) => void,
  onOversized: (oversized: true) => void,
): string | null {
  const { id, encryptedKey } = attachment;
  const plan = attachmentPreviewPlan(attachment);
  // The safe raster type, never the sender's (see safeImageMime).
  const mime = plan.kind === 'image' ? plan.mime : null;
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!active || !mime) return;
    const key = fullBlobKey(id);
    let held = false;
    const controller = new AbortController();
    const cached = acquireCachedBlobURL(key);
    if (cached) {
      held = true;
      setUrl(cached);
    } else {
      const { signal } = controller;
      const opts = { priority: MediaPriority.near, signal };
      enqueueFullFile(
        () => decryptAttachmentBytes(channelId, { id, encryptedKey }, opts),
        opts,
      ).then(
        (bytes) => {
          if (signal.aborted) return;
          if (!fitsInlinePlayback(bytes)) {
            oversizedFiles.add(id);
            onOversized(true);
            return;
          }
          held = true;
          setUrl(
            acquireBlobURL(key, new Blob([bytes as BlobPart], { type: mime })),
          );
        },
        (err) => {
          if (signal.aborted) return;
          console.warn(`[media] inline playback of ${id}:`, err);
          onError(true);
        },
      );
    }
    return () => {
      controller.abort();
      if (held) releaseBlobURL(key);
      setUrl(null);
    };
  }, [active, mime, id, encryptedKey, channelId, onError, onOversized]);
  return active ? url : null;
}

/** An image with its context menu, behind its spoiler cover if it has one. */
function MessageImage(props: ImageProps) {
  const { attachment, gallery, channelId } = props;
  const inner = isEncrypted(attachment) ? (
    <EncryptedImage {...props} />
  ) : (
    <PlaintextImage {...props} />
  );
  return (
    <InnerMenu
      body={AttachmentMenu}
      props={{ attachment, gallery, channelId, kind: 'image' }}
    >
      <div className="contents">
        {attachment.isSpoiler ? (
          <SpoilerOverlay attachmentId={attachment.id} inGrid={props.cover}>
            {inner}
          </SpoilerOverlay>
        ) : (
          inner
        )}
      </div>
    </InnerMenu>
  );
}

/**
 * The cells of a message's image mosaic (2 or more images), each filled by
 * `cell`, iMessage style: cropped tiles on a fixed grid whose aspect ratio is
 * known before anything loads, the last tile counting any images past the
 * sixth as "+N" (the viewer still pages through them all). Shared with the
 * skeleton shown before the message decrypts, so the two always line up.
 */
export function ImageGridLayout<T extends { id: string }>({
  items,
  cell,
}: {
  items: T[];
  cell: (item: T) => ReactNode;
}) {
  const layout = mosaicLayout(items.length);
  const last = layout.tiles.length - 1;
  return (
    <div
      className="grid gap-0.5 overflow-hidden rounded-[14px]"
      style={{
        width: CHAT_IMAGE_MAX_WIDTH,
        maxWidth: '100%',
        aspectRatio: String(layout.aspectRatio),
        gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${layout.rows}, minmax(0, 1fr))`,
      }}
    >
      {layout.tiles.map((t, i) => {
        const item = items[t.index];
        return (
          <div
            key={item.id}
            className="relative overflow-hidden rounded-[5px]"
            style={{
              gridColumn: `${t.column} / span ${t.columnSpan}`,
              gridRow: `${t.row} / span ${t.rowSpan}`,
            }}
          >
            {cell(item)}
            {i === last && layout.overflow > 0 && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/50 text-2xl font-semibold text-white">
                +{layout.overflow}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** One image at its own size, or a grid of cropped cells for 2 or more. */
function ImageGrid({
  images,
  gallery,
  channelId,
  attachmentMeta,
}: {
  images: Attachment[];
  /** Every previewable attachment of the message, images first */
  gallery: Attachment[];
  channelId: string;
  attachmentMeta?: ReadonlyMap<string, AttachmentInfo>;
}) {
  if (images.length === 1) {
    return (
      <MessageImage
        attachment={images[0]}
        gallery={gallery}
        channelId={channelId}
        animated={attachmentMeta?.get(images[0].id)?.animated}
      />
    );
  }
  return (
    <ImageGridLayout
      items={images}
      cell={(img) => (
        <MessageImage
          attachment={img}
          gallery={gallery}
          channelId={channelId}
          animated={attachmentMeta?.get(img.id)?.animated}
          cover
        />
      )}
    />
  );
}

function VideoAttachment({ attachment }: { attachment: Attachment }) {
  const src = getMediaURL(attachment.id);

  return (
    <video
      controls
      preload="metadata"
      className="max-w-[400px] max-h-[300px] rounded-[14px]"
    >
      <source src={src} type={attachment.contentType} />
      <track kind="captions" />
    </video>
  );
}

function FileAttachment({
  attachment,
  channelId,
}: {
  attachment: Attachment;
  channelId: string;
}) {
  const src = getMediaURL(attachment.id);
  const requestDangerousDownload = useDangerousDownloadStore((s) => s.request);

  return (
    <a
      href={src}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        // The mobile apps can't save from a link.
        if (isCapacitor()) {
          e.preventDefault();
          downloadAttachment(channelId, attachment);
          return;
        }
        // Native anchor handles safe files (preserves middle-click etc.); for
        // risky types, intercept and re-open from the confirm button — that
        // click is a fresh user gesture, so window.open isn't popup-blocked.
        if (isDangerousFile(attachment.filename)) {
          e.preventDefault();
          requestDangerousDownload(attachment.filename, () => {
            window.open(src, '_blank', 'noopener,noreferrer');
          });
        }
      }}
      className="flex items-center gap-3 rounded-md border border-border bg-bg-elevated px-3 py-2 hover:bg-bg-surface transition-colors max-w-[300px]"
    >
      <FileTextIcon
        size={20}
        className="flex-shrink-0 text-text-muted"
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <p className="text-sm text-text truncate">{attachment.filename}</p>
        <p className="text-xs text-text-muted">
          {formatFileSize(attachment.sizeBytes)}
        </p>
      </div>
    </a>
  );
}

// --- Encrypted components ---

/** Opens an item of the message's gallery in the viewer. */
function ExpandButton({
  attachment,
  gallery,
  channelId,
}: {
  attachment: Attachment;
  gallery: Attachment[];
  channelId: string;
}) {
  const openViewer = useImageViewerStore((s) => s.openViewer);
  const index = gallery.indexOf(attachment);
  if (index < 0) return null;
  return (
    <button
      type="button"
      onClick={() => openViewer(gallery, index, channelId)}
      className="absolute right-2 top-2 rounded-full bg-black/60 p-1.5 text-white/80 hover:bg-black/80 hover:text-white focus-visible:outline-2 focus-visible:outline-focus"
      aria-label={`Open ${attachment.filename} in viewer`}
    >
      <ArrowsOutSimpleIcon size={16} aria-hidden="true" />
    </button>
  );
}

function EncryptedVideoAttachment({
  attachment,
  channelId,
  gallery,
}: {
  attachment: Attachment;
  channelId: string;
  gallery: Attachment[];
}) {
  const posterRef = useRef<HTMLButtonElement>(null);
  const priority = useLoadPriority(posterRef);
  const { blobUrl: posterUrl } = useDecryptedThumbnail(
    attachment,
    channelId,
    priority,
  );
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  // Whether this player holds a reference to the video's blob URL.
  const acquiredRef = useRef(false);
  const videoKey = `video-${attachment.id}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (acquiredRef.current) releaseBlobURL(videoKey);
      acquiredRef.current = false;
    };
  }, [videoKey]);

  async function handlePlay() {
    if (videoUrl || busyRef.current || !isSessionReady()) return;
    const cached = acquireCachedBlobURL(videoKey);
    if (cached) {
      acquiredRef.current = true;
      setVideoUrl(cached);
      return;
    }
    busyRef.current = true;
    setLoading(true);
    setError(false);
    try {
      const encVideo = await fetchEncryptedMedia(attachment.id);
      if (!mountedRef.current) return;
      const fileKey = await unwrapFileKey(channelId, attachment.encryptedKey);
      if (!mountedRef.current) return;
      const videoBytes = await decryptFile(fileKey, encVideo);
      if (!mountedRef.current) return;
      const blob = new Blob([videoBytes as BlobPart], {
        type: attachment.contentType,
      });
      const url = acquireBlobURL(videoKey, blob);
      acquiredRef.current = true;
      setVideoUrl(url);
    } catch (err) {
      console.error(`[E2EE] Video decrypt failed for ${attachment.id}:`, err);
      if (mountedRef.current) setError(true);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setLoading(false);
    }
  }

  const expand = (
    <ExpandButton
      attachment={attachment}
      gallery={gallery}
      channelId={channelId}
    />
  );

  if (videoUrl) {
    return (
      <div className="relative">
        <video
          controls
          autoPlay
          className="max-w-[400px] max-h-[300px] rounded-[14px]"
          src={videoUrl}
        >
          <track kind="captions" />
        </video>
        {expand}
      </div>
    );
  }

  return (
    <div className="relative">
      <button
        ref={posterRef}
        type="button"
        onClick={handlePlay}
        disabled={loading}
        className="relative block cursor-pointer rounded-[14px] overflow-hidden focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        aria-label={`Play ${attachment.filename}`}
        style={imageBoxStyle(attachment.width, attachment.height)}
      >
        {/* Poster, over the micro-thumbnail until it has loaded */}
        <ProgressiveImage
          src={posterUrl}
          alt=""
          microThumbnail={attachment.microThumbnail}
          cover
        />

        {/* Play button overlay */}
        <div className="absolute inset-0 flex items-center justify-center">
          {loading ? (
            <div className="bg-black/60 text-white text-xs px-3 py-1.5 rounded-full">
              Decrypting...
            </div>
          ) : error ? (
            <div className="bg-black/60 text-white text-xs px-3 py-1.5 rounded-full">
              Decrypt failed
            </div>
          ) : (
            <div className="bg-black/60 rounded-full p-3">
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="white"
                aria-hidden="true"
              >
                <path d="M8 5v14l11-7z" />
              </svg>
            </div>
          )}
        </div>
      </button>
      {expand}
    </div>
  );
}

function EncryptedFileAttachment({
  attachment,
  channelId,
  gallery,
}: {
  attachment: Attachment;
  channelId: string;
  gallery: Attachment[];
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const requestDangerousDownload = useDangerousDownloadStore((s) => s.request);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Decrypt is deferred until the user confirms a risky download, so we don't
  // spend work fetching/decrypting a file they then decline.
  function handleDownload() {
    if (busyRef.current || !isSessionReady()) return;
    if (isDangerousFile(attachment.filename)) {
      requestDangerousDownload(attachment.filename, performDownload);
    } else {
      performDownload();
    }
  }

  async function performDownload() {
    if (busyRef.current || !isSessionReady()) return;
    busyRef.current = true;
    setLoading(true);
    setError(false);
    try {
      const encData = await fetchEncryptedMedia(attachment.id);
      if (!mountedRef.current) return;
      const fileKey = await unwrapFileKey(channelId, attachment.encryptedKey);
      if (!mountedRef.current) return;
      const fileBytes = await decryptFile(fileKey, encData);
      if (!mountedRef.current) return;
      const blob = new Blob([fileBytes as BlobPart], {
        type: attachment.contentType,
      });
      await saveFile(blob, attachment.filename);
    } catch (err) {
      console.error(`[E2EE] File decrypt failed for ${attachment.id}:`, err);
      if (mountedRef.current) setError(true);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setLoading(false);
    }
  }

  const openViewer = useImageViewerStore((s) => s.openViewer);
  const previewIndex = gallery.indexOf(attachment);

  const details = (
    <>
      <FileIcon />
      <div className="min-w-0 flex-1 text-left">
        <p className="text-sm text-text truncate">{attachment.filename}</p>
        <p className="text-xs text-text-muted">
          {loading
            ? 'Decrypting...'
            : error
              ? 'Download failed'
              : formatFileSize(attachment.sizeBytes)}
        </p>
      </div>
    </>
  );

  // Not previewable: the card downloads, as before.
  if (previewIndex < 0) {
    return (
      <button
        type="button"
        onClick={handleDownload}
        disabled={loading}
        className="flex items-center gap-3 rounded-md border border-border bg-bg-elevated px-3 py-2 hover:bg-bg-surface transition-colors max-w-[300px] cursor-pointer"
      >
        {details}
      </button>
    );
  }

  // Previewable: the card opens the viewer; Download is its own button.
  return (
    <div className="flex items-stretch rounded-md border border-border bg-bg-elevated max-w-[300px] overflow-hidden">
      <button
        type="button"
        onClick={() => openViewer(gallery, previewIndex, channelId)}
        className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 hover:bg-bg-surface transition-colors cursor-pointer"
        aria-label={`Preview ${attachment.filename}`}
      >
        {details}
      </button>
      <button
        type="button"
        onClick={handleDownload}
        disabled={loading}
        className="flex flex-shrink-0 items-center border-l border-border px-3 text-text-muted hover:bg-bg-surface hover:text-text transition-colors cursor-pointer"
        aria-label={`Download ${attachment.filename}`}
      >
        <DownloadSimpleIcon size={18} aria-hidden="true" />
      </button>
    </div>
  );
}

function FileIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="flex-shrink-0 text-text-muted"
      aria-hidden="true"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}

// --- Spoiler overlay ---

function SpoilerOverlay({
  attachmentId,
  inGrid,
  children,
}: {
  attachmentId: string;
  /** In a mosaic cell, which does its own rounding */
  inGrid?: boolean;
  children: React.ReactNode;
}) {
  const revealed = useContentWarningStore((s) =>
    s.isSpoilerRevealed(attachmentId),
  );
  const reveal = useContentWarningStore((s) => s.revealSpoiler);

  if (revealed) return <>{children}</>;

  return (
    <div
      className={`relative h-full overflow-hidden ${inGrid ? '' : 'rounded-[14px]'}`}
    >
      <div
        className="blur-xl pointer-events-none select-none h-full"
        aria-hidden="true"
      >
        {children}
      </div>
      <button
        type="button"
        onClick={() => reveal(attachmentId)}
        className="absolute inset-0 flex items-center justify-center bg-black/40 cursor-pointer"
        aria-label="Reveal spoiler image"
      >
        <div className="flex items-center gap-2 rounded-full bg-black/60 px-4 py-2 text-sm text-white">
          <EyeSlashIcon size={16} aria-hidden="true" />
          Spoiler
        </div>
      </button>
    </div>
  );
}

// --- Main renderer ---

export function AttachmentRenderer({
  attachments,
  channelId,
  attachmentMeta,
}: {
  attachments: Attachment[];
  channelId: string;
  /** What the sender's encrypted message says of each attachment, by ID */
  attachmentMeta?: ReadonlyMap<string, AttachmentInfo>;
}) {
  // Images (with a thumbnail tile) are those shown as images: not, say, an
  // "image/png" named setup.exe, which gets a plain download card.
  const {
    images: imageAttachments,
    others: nonImageAttachments,
    gallery,
  } = useMemo(() => splitAttachmentsForDisplay(attachments), [attachments]);

  if (attachments.length === 0) return null;

  function renderVideoOrFile(att: Attachment) {
    // By plan, not content type: a .ts file labelled video/mp2t is code.
    const video = attachmentPreviewPlan(att).kind === 'video';
    const inner = video ? (
      isEncrypted(att) ? (
        <EncryptedVideoAttachment
          attachment={att}
          channelId={channelId}
          gallery={gallery}
        />
      ) : (
        <VideoAttachment attachment={att} />
      )
    ) : isEncrypted(att) ? (
      <EncryptedFileAttachment
        attachment={att}
        channelId={channelId}
        gallery={gallery}
      />
    ) : (
      <FileAttachment attachment={att} channelId={channelId} />
    );

    return (
      <InnerMenu
        key={att.id}
        body={AttachmentMenu}
        props={{
          attachment: att,
          gallery,
          channelId,
          kind: video ? 'video' : 'file',
        }}
      >
        {att.isSpoiler && video ? (
          <div className="contents">
            <SpoilerOverlay attachmentId={att.id}>{inner}</SpoilerOverlay>
          </div>
        ) : (
          <div>{inner}</div>
        )}
      </InnerMenu>
    );
  }

  return (
    <div className="mt-1 flex flex-col items-start gap-2">
      {imageAttachments.length > 0 && (
        <ImageGrid
          images={imageAttachments}
          gallery={gallery}
          channelId={channelId}
          attachmentMeta={attachmentMeta}
        />
      )}
      {nonImageAttachments.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {nonImageAttachments.map(renderVideoOrFile)}
        </div>
      )}
    </div>
  );
}
