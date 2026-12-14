import { useEffect, useMemo, useState } from 'react';

/** How long an image takes to fade in over its placeholder, in ms. */
const FADE_MS = 200;

/** Raw micro-thumbnail bytes (a ≤20 px WebP) as a data URI. */
export function microThumbDataURI(data: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i]);
  }
  return `data:image/webp;base64,${btoa(binary)}`;
}

/**
 * The blurred micro-thumbnail, filling its positioned parent. It is drawn
 * 1rem larger than the box on every side, twice the blur radius, and the
 * parent clips it: a blur at the box's own edge would pull in transparency
 * and darken the rim.
 */
export function MicroThumbBlur({ data }: { data: Uint8Array }) {
  const src = useMemo(() => microThumbDataURI(data), [data]);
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
 * Under reduced motion the app's global CSS makes each fade instant.
 */
export function ProgressiveImage({
  src,
  alt,
  microThumbnail,
  cover,
  failed,
  lazy,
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
}) {
  const [phase, setPhase] = useState<Phase>('waiting');
  const [broken, setBroken] = useState(false);

  // A new image starts over.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on src change
  useEffect(() => {
    setPhase('waiting');
    setBroken(false);
  }, [src]);

  useEffect(() => {
    if (phase !== 'fading-in' && phase !== 'clearing') return;
    const t = setTimeout(
      () => setPhase(phase === 'fading-in' ? 'clearing' : 'done'),
      FADE_MS,
    );
    return () => clearTimeout(t);
  }, [phase]);

  const showPlaceholder = phase !== 'done';
  const gaveUp = failed || broken;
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
      {src && !gaveUp && (
        <img
          key={src}
          src={src}
          alt={alt}
          loading={lazy ? 'lazy' : undefined}
          decoding="async"
          className={`absolute inset-0 h-full w-full transition-opacity duration-200 ${
            cover ? 'object-cover' : 'object-contain'
          } ${shown ? 'opacity-100' : 'opacity-0'}`}
          onError={() => setBroken(true)}
          onLoad={(e) => {
            const img = e.currentTarget;
            // Decoded before the fade starts, so the fade never begins on a
            // frame the browser hasn't painted yet.
            img
              .decode()
              .catch(() => {})
              .then(() => {
                if (img.isConnected) setPhase('fading-in');
              });
          }}
        />
      )}
    </>
  );
}
