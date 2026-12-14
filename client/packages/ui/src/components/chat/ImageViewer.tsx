import type { Attachment } from '@meza/core';
import {
  acquireBlobURL,
  acquireCachedBlobURL,
  decryptFile,
  fetchEncryptedMedia,
  getMediaURL,
  isSessionReady,
  onSessionReady,
  peekBlobURL,
  releaseBlobURL,
  unwrapFileKey,
} from '@meza/core';
import {
  CaretLeftIcon,
  CaretRightIcon,
  DotsThreeIcon,
  DownloadSimpleIcon,
  EyeSlashIcon,
  XIcon,
} from '@phosphor-icons/react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useContentWarningStore } from '../../stores/contentWarnings.ts';
import {
  useImageViewerStore,
  type ViewerAttachment,
} from '../../stores/imageViewer.ts';
import { downloadAttachment } from '../../utils/attachmentFile.ts';
import {
  attachmentPreviewPlan,
  type PreviewPlan,
} from '../../utils/filePreview.ts';
import { type ViewerCache, ViewerCacheCtx } from './viewerCache.ts';

const FilePreview = lazy(() => import('./FilePreview.tsx'));

const SWIPE_THRESHOLD = 50;
const DIRECTION_LOCK_THRESHOLD = 10;
const SWIPE_ANIMATE_MS = 200;

/** Check if an attachment is encrypted (has a wrapped file key). */
function isEncrypted(attachment: Attachment): boolean {
  return attachment.encryptedKey.length > 0;
}

function ViewerImage({ attachment }: { attachment: Attachment }) {
  const [loaded, setLoaded] = useState(false);
  const thumbSrc = getMediaURL(attachment.id, attachment.hasThumbnail);
  const fullSrc = getMediaURL(attachment.id);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: stopPropagation wrapper, not interactive
    <div
      className="relative flex items-center justify-center touch-none"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      role="presentation"
    >
      <img
        src={loaded ? fullSrc : thumbSrc}
        alt={attachment.filename}
        className="max-h-[calc(100vh-6rem)] max-w-[calc(100vw-6rem)] object-contain select-none rounded-md"
        style={{
          aspectRatio:
            attachment.width && attachment.height
              ? `${attachment.width}/${attachment.height}`
              : undefined,
        }}
        draggable={false}
        width={attachment.width || undefined}
        height={attachment.height || undefined}
      />
      {!loaded && (
        <img
          key={fullSrc}
          src={fullSrc}
          alt=""
          className="hidden"
          onLoad={() => setLoaded(true)}
        />
      )}
    </div>
  );
}

function EncryptedViewerImage({
  attachment,
  channelId,
  mime,
}: {
  attachment: Attachment;
  channelId: string;
  /** Safe type for the full image (see safeImageMime), never the sender's */
  mime: string;
}) {
  const cache = useContext(ViewerCacheCtx).urls;
  // The thumbnail shares the message list's key, so one decrypted there is
  // shown here at once. The full image is kept under its own key.
  const thumbKey = `thumb-${attachment.id}`;
  const fullKey = `viewer-full-${attachment.id}`;
  const [thumbUrl, setThumbUrl] = useState<string | null>(() =>
    peekBlobURL(thumbKey),
  );
  const [fullUrl, setFullUrl] = useState<string | null>(() =>
    peekBlobURL(fullKey),
  );
  const [error, setError] = useState(false);
  const [sessionOk, setSessionOk] = useState(isSessionReady);
  const mountedRef = useRef(true);

  // Wait for E2EE session to be ready before attempting decryption
  useEffect(() => {
    if (sessionOk) return;
    return onSessionReady(() => setSessionOk(true));
  }, [sessionOk]);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    // Release only what this run acquired: the keys are shared with the
    // message list and other viewer items.
    let thumbHeld = false;
    let fullHeld = false;
    const cleanup = () => {
      cancelled = true;
      mountedRef.current = false;
      if (thumbHeld) releaseBlobURL(thumbKey);
      if (fullHeld) releaseBlobURL(fullKey);
    };

    // Already decrypted: earlier in this viewer session, or kept from before.
    const cachedFull = acquireCachedBlobURL(fullKey);
    if (cachedFull) {
      fullHeld = true;
      setFullUrl(cachedFull);
      return cleanup;
    }
    setFullUrl(null);
    const cachedThumb = attachment.hasThumbnail
      ? acquireCachedBlobURL(thumbKey)
      : null;
    if (cachedThumb) thumbHeld = true;
    setThumbUrl(cachedThumb);
    if (!sessionOk) return cleanup;

    (async () => {
      try {
        const fileKey = await unwrapFileKey(channelId, attachment.encryptedKey);
        if (cancelled) return;

        // Decrypt thumbnail first for immediate display
        if (attachment.hasThumbnail && !cachedThumb) {
          const encThumb = await fetchEncryptedMedia(attachment.id, true);
          if (cancelled) return;
          const thumbBytes = await decryptFile(fileKey, encThumb);
          if (cancelled) return;
          const blob = new Blob([thumbBytes as BlobPart], {
            type: 'image/webp',
          });
          const url = acquireBlobURL(thumbKey, blob);
          thumbHeld = true;
          if (mountedRef.current) setThumbUrl(url);
        }

        // Then fetch + decrypt full resolution
        const encFull = await fetchEncryptedMedia(attachment.id);
        if (cancelled) return;
        const fullBytes = await decryptFile(fileKey, encFull);
        if (cancelled) return;
        const blob = new Blob([fullBytes as BlobPart], { type: mime });
        const url = acquireBlobURL(fullKey, blob);
        fullHeld = true;
        // A second reference for the viewer session, released when the
        // viewer closes (see the viewer-close effect), so swiping back and
        // forth keeps it even where nothing unheld is retained (mobile).
        if (!cache.has(fullKey)) {
          acquireBlobURL(fullKey, blob);
          cache.set(fullKey, url);
        }
        if (mountedRef.current) setFullUrl(url);
      } catch (err) {
        console.error(
          `[E2EE] Viewer decrypt failed for ${attachment.id}:`,
          err,
        );
        if (mountedRef.current) setError(true);
      }
    })();

    return cleanup;
  }, [attachment, channelId, thumbKey, fullKey, sessionOk, cache, mime]);

  const displayUrl = fullUrl ?? thumbUrl;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: stopPropagation wrapper, not interactive
    <div
      className="relative flex items-center justify-center touch-none"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      role="presentation"
    >
      {displayUrl ? (
        <img
          src={displayUrl}
          alt={attachment.filename}
          className="max-h-[calc(100vh-6rem)] max-w-[calc(100vw-6rem)] object-contain select-none rounded-md"
          style={{
            aspectRatio:
              attachment.width && attachment.height
                ? `${attachment.width}/${attachment.height}`
                : undefined,
          }}
          draggable={false}
          width={attachment.width || undefined}
          height={attachment.height || undefined}
        />
      ) : error ? (
        <div className="text-text-muted text-sm">Decrypt failed</div>
      ) : (
        <div className="text-text-muted text-sm animate-pulse">
          Decrypting...
        </div>
      )}
    </div>
  );
}

function ViewerSpoilerGate({
  attachment,
  channelId,
  plan,
  onDownload,
}: {
  attachment: ViewerAttachment;
  channelId: string;
  plan: PreviewPlan;
  onDownload: () => void;
}) {
  const revealed = useContentWarningStore((s) =>
    s.isSpoilerRevealed(attachment.id),
  );
  const reveal = useContentWarningStore((s) => s.revealSpoiler);

  if (attachment.isSpoiler && !revealed) {
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: stopPropagation wrapper
      <div
        className="flex items-center justify-center"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        role="presentation"
      >
        <button
          type="button"
          onClick={() => reveal(attachment.id)}
          className="flex flex-col items-center gap-3 rounded-xl bg-bg-elevated/80 px-8 py-6 text-text-muted hover:text-text transition-colors"
          aria-label={`Reveal spoiler ${plan.kind === 'image' ? 'image' : 'file'}`}
        >
          <EyeSlashIcon size={32} aria-hidden="true" />
          <span className="text-sm font-medium">Spoiler — click to reveal</span>
        </button>
      </div>
    );
  }

  if (plan.kind !== 'image') {
    return (
      <Suspense
        fallback={
          <div className="text-sm text-white/70 animate-pulse">Loading…</div>
        }
      >
        <FilePreview
          attachment={attachment}
          channelId={channelId}
          plan={plan}
          onDownload={onDownload}
        />
      </Suspense>
    );
  }

  return isEncrypted(attachment) ? (
    <EncryptedViewerImage
      attachment={attachment}
      channelId={channelId}
      mime={plan.mime}
    />
  ) : (
    <ViewerImage attachment={attachment} />
  );
}

/**
 * Whether a gesture or key that starts at `target` belongs to the content
 * rather than to the gallery: media controls (seeking), and text that
 * scrolls sideways.
 */
function ownsHorizontalInput(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('video, audio')) return true;
  const scroller = target.closest<HTMLElement>('[data-viewer-pan-x]');
  return !!scroller && scroller.scrollWidth > scroller.clientWidth;
}

export function ImageViewer() {
  const {
    open,
    attachments,
    channelId,
    currentIndex,
    actions,
    closeViewer,
    setIndex,
  } = useImageViewerStore();

  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < attachments.length - 1;

  // Swipe tracking state persisted across renders via refs
  const touchRef = useRef({
    startX: 0,
    startY: 0,
    tracking: false,
    directionLocked: false,
    swiped: false,
    animating: false,
  });

  // Session-scoped cache for decrypted results
  const cacheRef = useRef<ViewerCache>({
    urls: new Map(),
    texts: new Map(),
    files: new Map(),
  });

  // Release all cached blob URLs when the viewer closes
  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (prevOpenRef.current && !open) {
      for (const key of cacheRef.current.urls.keys()) {
        releaseBlobURL(key);
      }
      cacheRef.current.urls.clear();
      cacheRef.current.texts.clear();
      cacheRef.current.files.clear();
    }
    prevOpenRef.current = open;
  }, [open]);

  const current = attachments[currentIndex] as ViewerAttachment | undefined;
  const plan = useMemo(
    () => (current ? attachmentPreviewPlan(current) : null),
    [current],
  );

  const animateSwipe = useCallback(
    (el: HTMLElement, direction: 'left' | 'right') => {
      const t = touchRef.current;
      t.animating = true;
      t.swiped = true;
      el.style.transition = `transform ${SWIPE_ANIMATE_MS}ms ease-out`;
      el.style.transform = `translateX(${direction === 'left' ? '-100vw' : '100vw'})`;

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        el.removeEventListener('transitionend', finish);
        el.style.transition = '';
        el.style.transform = '';
        t.animating = false;
        if (direction === 'left') {
          setIndex(currentIndex + 1);
        } else {
          setIndex(currentIndex - 1);
        }
      };
      el.addEventListener('transitionend', finish, { once: true });
      // Safety fallback in case transitionend doesn't fire
      setTimeout(finish, SWIPE_ANIMATE_MS + 50);
    },
    [currentIndex, setIndex],
  );

  const handleOpenChange = (value: boolean) => {
    if (!value) {
      closeViewer();
    }
  };

  if (!open || !current || !plan) {
    return null;
  }

  const hasMultiple = attachments.length > 1;
  const onDownload = () =>
    actions
      ? actions.onDownload(currentIndex)
      : downloadAttachment(channelId, current);

  return (
    <ViewerCacheCtx.Provider value={cacheRef.current}>
      <Dialog.Root open={open} onOpenChange={handleOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/80 data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out" />
          <Dialog.Content
            className="fixed inset-0 z-50 flex items-center justify-center data-[state=open]:animate-fade-in data-[state=closed]:animate-fade-out touch-pan-y"
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              (e.currentTarget as HTMLElement | null)?.focus();
            }}
            onKeyDown={(e) => {
              if (ownsHorizontalInput(e.target)) return;
              if (e.key === 'ArrowLeft' && hasPrev) {
                e.preventDefault();
                setIndex(currentIndex - 1);
              }
              if (e.key === 'ArrowRight' && hasNext) {
                e.preventDefault();
                setIndex(currentIndex + 1);
              }
            }}
            onTouchStart={(e) => {
              const t = touchRef.current;
              if (t.animating) return;
              t.swiped = false;
              if (ownsHorizontalInput(e.target)) return;
              const touch = e.touches[0];
              if (!touch) return;
              t.startX = touch.clientX;
              t.startY = touch.clientY;
              t.tracking = true;
              t.directionLocked = false;
              t.swiped = false;

              const imageEl =
                e.currentTarget.querySelector<HTMLElement>(
                  '[data-viewer-body]',
                );
              if (imageEl) imageEl.style.transition = 'none';
            }}
            onTouchMove={(e) => {
              const t = touchRef.current;
              if (!t.tracking) return;
              const touch = e.touches[0];
              if (!touch) return;
              const dx = touch.clientX - t.startX;
              const dy = touch.clientY - t.startY;

              if (
                !t.directionLocked &&
                (Math.abs(dx) > DIRECTION_LOCK_THRESHOLD ||
                  Math.abs(dy) > DIRECTION_LOCK_THRESHOLD)
              ) {
                t.directionLocked = true;
                if (Math.abs(dy) > Math.abs(dx)) {
                  t.tracking = false;
                  const imageEl =
                    e.currentTarget.querySelector<HTMLElement>(
                      '[data-viewer-body]',
                    );
                  if (imageEl) {
                    imageEl.style.transition = '';
                    imageEl.style.transform = '';
                  }
                  return;
                }
              }

              if (t.directionLocked) {
                const imageEl =
                  e.currentTarget.querySelector<HTMLElement>(
                    '[data-viewer-body]',
                  );
                if (imageEl) {
                  let clampedDx = dx;
                  if (dx > 0 && !hasPrev) clampedDx = dx * 0.3;
                  if (dx < 0 && !hasNext) clampedDx = dx * 0.3;
                  imageEl.style.transform = `translateX(${clampedDx}px)`;
                }
              }
            }}
            onTouchEnd={(e) => {
              const t = touchRef.current;
              if (!t.tracking) return;
              t.tracking = false;
              const touch = e.changedTouches[0];
              if (!touch) {
                const imageEl =
                  e.currentTarget.querySelector<HTMLElement>(
                    '[data-viewer-body]',
                  );
                if (imageEl) {
                  imageEl.style.transition = '';
                  imageEl.style.transform = '';
                }
                return;
              }
              const dx = touch.clientX - t.startX;

              const imageEl =
                e.currentTarget.querySelector<HTMLElement>(
                  '[data-viewer-body]',
                );

              if (dx < -SWIPE_THRESHOLD && hasNext && imageEl) {
                // Animate off to the left, then advance
                animateSwipe(imageEl, 'left');
              } else if (dx > SWIPE_THRESHOLD && hasPrev && imageEl) {
                // Animate off to the right, then go back
                animateSwipe(imageEl, 'right');
              } else if (imageEl) {
                // Snap back to center
                imageEl.style.transition = `transform ${SWIPE_ANIMATE_MS}ms ease-out`;
                imageEl.style.transform = '';
                const cleanup = () => {
                  imageEl.removeEventListener('transitionend', cleanup);
                  imageEl.style.transition = '';
                };
                imageEl.addEventListener('transitionend', cleanup, {
                  once: true,
                });
              }
            }}
            tabIndex={-1}
            aria-roledescription="file viewer"
            aria-describedby={undefined}
            onClick={() => {
              if (!touchRef.current.swiped) closeViewer();
            }}
          >
            <Dialog.Title className="sr-only">
              Viewing {current.filename}
            </Dialog.Title>
            {hasMultiple && hasPrev && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setIndex(currentIndex - 1);
                }}
                className="absolute left-4 top-1/2 -translate-y-1/2 bg-black/50 hover:bg-black/70 text-white/80 hover:text-white rounded-full p-2"
                aria-label="Previous file"
              >
                <CaretLeftIcon size={20} aria-hidden="true" />
              </button>
            )}
            <div
              key={current.id}
              data-viewer-body=""
              className="flex items-center justify-center"
            >
              <ViewerSpoilerGate
                attachment={current}
                channelId={channelId}
                plan={plan}
                onDownload={onDownload}
              />
            </div>
            {hasMultiple && hasNext && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setIndex(currentIndex + 1);
                }}
                className="absolute right-4 top-1/2 -translate-y-1/2 bg-black/50 hover:bg-black/70 text-white/80 hover:text-white rounded-full p-2"
                aria-label="Next file"
              >
                <CaretRightIcon size={20} aria-hidden="true" />
              </button>
            )}
            {hasMultiple && (
              <div className="absolute left-1/2 -translate-x-1/2 bg-black/50 text-white/80 text-sm px-3 py-1 rounded-full bottom-[calc(4.5rem+env(safe-area-inset-bottom,0px))]">
                {currentIndex + 1} / {attachments.length}
              </div>
            )}
            {
              // biome-ignore lint/a11y/noStaticElementInteractions: only stops taps on the bar from closing the viewer
              // biome-ignore lint/a11y/useKeyWithClickEvents: as above; its buttons are keyboard reachable
              <div
                className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-gradient-to-t from-black/80 to-black/0 px-4 pt-6 pb-[max(0.75rem,env(safe-area-inset-bottom))] text-white"
                onClick={(e) => e.stopPropagation()}
              >
                <span className="min-w-0 flex-1 truncate text-sm text-white/90">
                  {current.filename}
                </span>
                <button
                  type="button"
                  onClick={onDownload}
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-black/50 text-white/80 hover:bg-black/70 hover:text-white"
                  aria-label={`Download ${current.filename}`}
                >
                  <DownloadSimpleIcon size={20} aria-hidden="true" />
                </button>
                {actions?.onMore && (
                  <button
                    type="button"
                    onClick={() => actions.onMore?.(currentIndex)}
                    className="flex h-11 w-11 items-center justify-center rounded-full bg-black/50 text-white/80 hover:bg-black/70 hover:text-white"
                    aria-label={`More actions for ${current.filename}`}
                  >
                    <DotsThreeIcon size={20} weight="bold" aria-hidden="true" />
                  </button>
                )}
              </div>
            }
            <Dialog.Close className="absolute right-4 top-[max(1rem,env(safe-area-inset-top,1rem))] bg-black/50 hover:bg-black/70 text-white/80 hover:text-white rounded-full p-2">
              <XIcon weight="regular" size={14} aria-hidden="true" />
            </Dialog.Close>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </ViewerCacheCtx.Provider>
  );
}
