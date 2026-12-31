import { uint8ToBase64 } from '@meza/core';
import { useEffect, useMemo, useState } from 'react';
import { useMediaImage } from '../../hooks/useMediaImage.ts';

/** How long an image takes to fade in over its placeholder, in ms. */
const FADE_MS = 200;

/**
 * The blurred micro-thumbnail, filling its positioned parent. It is drawn
 * 1rem larger than the box on every side, twice the blur radius, and the
 * parent clips it: a blur at the box's own edge would pull in transparency
 * and darken the rim.
 */
function MicroThumbBlur({ data }: { data: Uint8Array }) {
  // Raw micro-thumbnail bytes are a ≤20 px WebP.
  const src = useMemo(
    () => `data:image/webp;base64,${uint8ToBase64(data)}`,
    [data],
  );
  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="pointer-events-none absolute -left-4 -top-4 h-[calc(100%+2rem)] w-[calc(100%+2rem)] max-w-none object-cover blur-[8px] animate-fade-in"
    />
  );
}

type Phase = 'waiting' | 'fading-in' | 'clearing' | 'done';

/**
 * An image over its placeholder, filling its positioned parent.
 *
 * The placeholder is the skeleton's surface colour with the blurred
 * micro-thumbnail on it, when there is one. The image is decoded before it
 * fades in, and the placeholder stays fully opaque under it until the fade
 * has finished; only then does it fade out, which shows only through any
 * transparent parts of the image. Fading both at once would let the
 * background show through the middle of the fade.
 *
 * An image that fails to load leaves the empty box, and is tried again when
 * the app is back (useMediaImage).
 *
 * Under reduced motion the app's global CSS makes each fade instant.
 */
export function ProgressiveImage({
  src,
  alt,
  microThumbnail,
  cover,
  failed,
  lazy,
  concealed,
}: {
  /** null while the image is still being fetched or decrypted */
  src: string | null;
  alt: string;
  microThumbnail: Uint8Array;
  /** Crop to fill the box (grid cells) rather than fit inside it */
  cover?: boolean;
  /** Loading failed: drop the blur, keep the empty box (also on an img error) */
  failed?: boolean;
  /** Let the browser defer loading src until it's near the viewport */
  lazy?: boolean;
  /**
   * Something drawn over it covers it (an animation playing): hide the
   * image, kept loaded, so it doesn't show through transparent parts.
   */
  concealed?: boolean;
}) {
  const image = useMediaImage(src ?? undefined);
  const url = image?.src ?? null;
  // An image already decrypted when this mounted (kept from an earlier
  // visit) shows as soon as it decodes, without fading in again.
  const [readyAtMount] = useState(url);
  const instant = url !== null && url === readyAtMount;
  // Progress belongs to the URL it was made for: a new one starts over at
  // 'waiting' on the same render, without remounting the placeholder.
  const [progress, setProgress] = useState<{
    url: string | null;
    phase: Phase;
  }>({ url, phase: 'waiting' });
  const phase = progress.url === url ? progress.phase : 'waiting';

  useEffect(() => {
    if (phase !== 'fading-in' && phase !== 'clearing') return;
    const t = setTimeout(
      () =>
        setProgress({
          url,
          phase: phase === 'fading-in' ? 'clearing' : 'done',
        }),
      FADE_MS,
    );
    return () => clearTimeout(t);
  }, [phase, url]);

  const gaveUp = failed || (src !== null && !image);
  const showPlaceholder = phase !== 'done';
  const shown = phase !== 'waiting';

  return (
    <>
      {showPlaceholder && (
        <div
          aria-hidden="true"
          className={`absolute inset-0 overflow-hidden bg-bg-surface transition-opacity duration-200 ${
            phase === 'clearing' ? 'opacity-0' : 'opacity-100'
          }`}
        >
          {!gaveUp && microThumbnail.length > 0 && (
            <MicroThumbBlur data={microThumbnail} />
          )}
        </div>
      )}
      {image && !failed && (
        <img
          key={`${image.key} ${image.src}`}
          src={image.src}
          alt={alt}
          loading={lazy ? 'lazy' : undefined}
          decoding="async"
          className={`absolute inset-0 h-full w-full ${
            instant ? '' : 'transition-opacity duration-200'
          } ${
            cover ? 'object-cover' : 'object-contain'
          } ${shown ? 'opacity-100' : 'opacity-0'}${concealed ? ' invisible' : ''}`}
          onError={image.onError}
          onLoad={(e) => {
            image.onLoad();
            const img = e.currentTarget;
            // Decoded before the fade starts, so the fade never begins on a
            // frame the browser hasn't painted yet.
            img
              .decode()
              .catch(() => {})
              .then(() => {
                if (img.isConnected)
                  setProgress({
                    url,
                    phase: instant ? 'done' : 'fading-in',
                  });
              });
          }}
        />
      )}
    </>
  );
}
