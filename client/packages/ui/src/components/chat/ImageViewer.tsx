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
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useMediaImage } from '../../hooks/useMediaImage.ts';
import { useRetryAttempt } from '../../hooks/useRetryAttempt.ts';
import { useContentWarningStore } from '../../stores/contentWarnings.ts';
import {
  useImageViewerStore,
  type ViewerAttachment,
} from '../../stores/imageViewer.ts';
import {
  downloadAttachment,
  fullBlobKey,
  thumbBlobKey,
} from '../../utils/attachmentFile.ts';
import {
  attachmentPreviewPlan,
  type PreviewPlan,
} from '../../utils/filePreview.ts';
import { LoadFailed, lazyWithRetry } from '../shared/lazyWithRetry.tsx';
import { focusFirstConnected } from './messageFocus.ts';
import { type ViewerCache, ViewerCacheCtx } from './viewerCache.ts';

const FilePreview = lazyWithRetry(
  () => import('./FilePreview.tsx'),
  (failure) => (
    <div className="text-sm text-white/70">
      <LoadFailed
        {...failure}
        what="The viewer"
        buttonClassName="text-white underline underline-offset-2"
      />
    </div>
  ),
);

const SWIPE_THRESHOLD = 50;
const DIRECTION_LOCK_THRESHOLD = 10;
const SWIPE_ANIMATE_MS = 200;

/** Check if an attachment is encrypted (has a wrapped file key). */
function isEncrypted(attachment: Attachment): boolean {
  return attachment.encryptedKey.length > 0;
}

/**
 * The picture at its own size, or as large as fits. Its box is the picture
 * exactly, never letterboxed, so a click beside it lands on the backdrop.
 */
function Picture({
  attachment,
  ...img
}: {
  attachment: Attachment;
  src: string;
  onError?: () => void;
  onLoad?: () => void;
}) {
  const { width, height } = attachment;
  const ratio = width && height ? width / height : undefined;
  return (
    <img
      {...img}
      alt={attachment.filename}
      className="max-h-[calc(100vh-6rem)] max-w-[calc(100vw-6rem)] object-contain select-none rounded-md touch-none"
      style={
        ratio
          ? {
              aspectRatio: ratio,
              width: `min(${width}px, (100vh - 6rem) * ${ratio})`,
            }
          : undefined
      }
      draggable={false}
    />
  );
}

function ViewerImage({ attachment }: { attachment: Attachment }) {
  const thumb = useMediaImage(
    getMediaURL(attachment.id, attachment.hasThumbnail),
  );
  const full = useMediaImage(getMediaURL(attachment.id));
  const shown = full?.loaded ? full : thumb;

  return (
    <>
      {shown ? (
        <Picture
          key={shown.key}
          attachment={attachment}
          src={shown.src}
          onError={shown.onError}
          onLoad={shown.onLoad}
        />
      ) : (
        !full && (
          <div className="text-text-muted text-sm">
            Couldn’t load this image
          </div>
        )
      )}
      {full && !full.loaded && (
        <img
          key={`${full.key} ${full.src}`}
          src={full.src}
          onError={full.onError}
          alt=""
          className="hidden"
          onLoad={full.onLoad}
        />
      )}
    </>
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
  const thumbKey = thumbBlobKey(attachment.id);
  const fullKey = fullBlobKey(attachment.id);
  const [thumbUrl, setThumbUrl] = useState<string | null>(() =>
    peekBlobURL(thumbKey),
  );
  const [fullUrl, setFullUrl] = useState<string | null>(() =>
    peekBlobURL(fullKey),
  );
  const { attempt, failed, begin } = useRetryAttempt();
  const [sessionOk, setSessionOk] = useState(isSessionReady);

  // Wait for E2EE session to be ready before attempting decryption
  useEffect(() => {
    if (sessionOk) return;
    return onSessionReady(() => setSessionOk(true));
  }, [sessionOk]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt runs it again after a failure
  useEffect(() => {
    const fail = begin();
    let cancelled = false;
    // Release only what this run acquired: the keys are shared with the
    // message list and other viewer items.
    let thumbHeld = false;
    let fullHeld = false;
    const cleanup = () => {
      cancelled = true;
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
          setThumbUrl(url);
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
        setFullUrl(url);
      } catch (err) {
        console.error(
          `[E2EE] Viewer decrypt failed for ${attachment.id}:`,
          err,
        );
        if (!cancelled) fail();
      }
    })();

    return cleanup;
  }, [
    attachment,
    channelId,
    thumbKey,
    fullKey,
    sessionOk,
    cache,
    mime,
    attempt,
    begin,
  ]);

  // Held while shown, on its own: a retry of the full image lets go of what
  // the last try acquired, which on mobile would drop the thumbnail.
  useEffect(() => {
    if (!thumbUrl || !acquireCachedBlobURL(thumbKey)) return;
    return () => releaseBlobURL(thumbKey);
  }, [thumbUrl, thumbKey]);

  const displayUrl = fullUrl ?? thumbUrl;

  if (displayUrl) return <Picture attachment={attachment} src={displayUrl} />;
  return failed ? (
    <div className="text-text-muted text-sm">Decrypt failed</div>
  ) : (
    <div className="text-text-muted text-sm animate-pulse">Decrypting...</div>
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
      <button
        type="button"
        onClick={() => reveal(attachment.id)}
        className="flex flex-col items-center gap-3 rounded-xl bg-bg-elevated/80 px-8 py-6 text-text-muted hover:text-text transition-colors"
        aria-label={`Reveal spoiler ${plan.kind === 'image' ? 'image' : 'file'}`}
      >
        <EyeSlashIcon size={32} aria-hidden="true" />
        <span className="text-sm font-medium">Spoiler — click to reveal</span>
      </button>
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
    animating: false,
  });

  // Where the current press began, if it began on the backdrop
  const backdropPressRef = useRef<{ x: number; y: number } | null>(null);

  // What had focus when the viewer opened, to give it back on close. Radix
  // only does so for a Dialog.Trigger, which this dialog doesn't have.
  const openerRef = useRef<HTMLElement | null>(null);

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
              openerRef.current = document.activeElement as HTMLElement | null;
              (e.currentTarget as HTMLElement | null)?.focus();
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              focusFirstConnected([openerRef.current]);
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
              if (ownsHorizontalInput(e.target)) return;
              const touch = e.touches[0];
              if (!touch) return;
              t.startX = touch.clientX;
              t.startY = touch.clientY;
              t.tracking = true;
              t.directionLocked = false;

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
            onPointerDown={(e) => {
              // A second finger makes it a pinch, not a press.
              backdropPressRef.current =
                e.isPrimary && e.target === e.currentTarget
                  ? { x: e.clientX, y: e.clientY }
                  : null;
            }}
            onClick={(e) => {
              // Close on a click on the backdrop itself. A drag ends in a
              // click there too when it crosses the content's edge, so the
              // press must have begun on the backdrop and stayed put.
              const press = backdropPressRef.current;
              if (
                press &&
                e.target === e.currentTarget &&
                Math.hypot(e.clientX - press.x, e.clientY - press.y) <=
                  DIRECTION_LOCK_THRESHOLD
              ) {
                closeViewer();
              }
            }}
          >
            <Dialog.Title className="sr-only">
              Viewing {current.filename}
            </Dialog.Title>
            {hasMultiple && hasPrev && (
              <button
                type="button"
                onClick={() => setIndex(currentIndex - 1)}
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
                onClick={() => setIndex(currentIndex + 1)}
                className="absolute right-4 top-1/2 -translate-y-1/2 bg-black/50 hover:bg-black/70 text-white/80 hover:text-white rounded-full p-2"
                aria-label="Next file"
              >
                <CaretRightIcon size={20} aria-hidden="true" />
              </button>
            )}
            {hasMultiple && (
              <div className="pointer-events-none absolute left-1/2 -translate-x-1/2 bg-black/50 text-white/80 text-sm px-3 py-1 rounded-full bottom-[calc(4.5rem+env(safe-area-inset-bottom,0px))]">
                {currentIndex + 1} / {attachments.length}
              </div>
            )}
            {/* Only its name and buttons take clicks; the rest is backdrop. */}
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center gap-2 bg-gradient-to-t from-black/80 to-black/0 px-4 pt-6 pb-[max(0.75rem,env(safe-area-inset-bottom))] text-white">
              <span className="min-w-0 flex-1 truncate text-sm text-white/90">
                <span className="pointer-events-auto">{current.filename}</span>
              </span>
              <button
                type="button"
                onClick={onDownload}
                className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-full bg-black/50 text-white/80 hover:bg-black/70 hover:text-white"
                aria-label={`Download ${current.filename}`}
              >
                <DownloadSimpleIcon size={20} aria-hidden="true" />
              </button>
              {actions?.onMore && (
                <button
                  type="button"
                  onClick={() => {
                    // Its sheet takes over from the viewer: focus must not
                    // go back to the opener, now behind that sheet.
                    openerRef.current = null;
                    actions.onMore?.(currentIndex);
                  }}
                  className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-full bg-black/50 text-white/80 hover:bg-black/70 hover:text-white"
                  aria-label={`More actions for ${current.filename}`}
                >
                  <DotsThreeIcon size={20} weight="bold" aria-hidden="true" />
                </button>
              )}
            </div>
            <Dialog.Close className="absolute right-4 top-[max(1rem,env(safe-area-inset-top,1rem))] bg-black/50 hover:bg-black/70 text-white/80 hover:text-white rounded-full p-2">
              <XIcon weight="regular" size={14} aria-hidden="true" />
            </Dialog.Close>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </ViewerCacheCtx.Provider>
  );
}
