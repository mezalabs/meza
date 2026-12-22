import { resolveIconUrl } from '@meza/core';
import { useMediaImage } from '../../hooks/useMediaImage.ts';

type AvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl';

interface AvatarProps {
  avatarUrl?: string;
  displayName: string;
  size: AvatarSize;
  className?: string;
}

const sizeClasses: Record<AvatarSize, string> = {
  xs: 'h-5 w-5 text-[10px]',
  sm: 'h-6 w-6 text-xs',
  md: 'h-7 w-7 text-xs',
  lg: 'h-8 w-8 text-sm',
  xl: 'h-16 w-16 text-2xl',
  '2xl': 'h-24 w-24 text-4xl',
};

/**
 * Backgrounds for the initial: muted, so white text reads on each in both
 * themes, and none close to the presence colours.
 */
export const AVATAR_COLORS = [
  '#5b6ee1',
  '#8b5cf6',
  '#c0508f',
  '#d0654a',
  '#b7832f',
  '#3f8f6b',
  '#2f8a9e',
  '#6b7a90',
] as const;

/** The same key always gets the same colour. */
export function avatarColor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length] as string;
}

/** The first character a person would read as the initial (emoji included). */
export function avatarInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : '?';
}

/**
 * A person's picture, else their initial on a colour. Every size loads the
 * thumbnail (resolveIconUrl): a 500px WebP, sharp at any of these sizes on
 * any display, and the same URL everywhere, so the browser downloads it once.
 */
export function Avatar({
  avatarUrl,
  displayName,
  size,
  className = '',
}: AvatarProps) {
  const sizeClass = sizeClasses[size];
  // A picture that fails to load (deleted, expired link, cut off in the
  // background) shows the initial, until its URL changes or the app is back.
  const image = useMediaImage(
    avatarUrl ? resolveIconUrl(avatarUrl) : undefined,
  );

  if (image) {
    return (
      <img
        key={image.key}
        src={image.src}
        onError={image.onError}
        onLoad={image.onLoad}
        alt=""
        loading="lazy"
        className={`${sizeClass} flex-shrink-0 rounded-full object-cover ${className}`}
      />
    );
  }

  return (
    <div
      aria-hidden="true"
      className={`${sizeClass} flex flex-shrink-0 select-none items-center justify-center rounded-full font-semibold text-white ${className}`}
      // Keyed on the name, the one thing every place showing an avatar has,
      // so a person has the same colour everywhere.
      style={{ backgroundColor: avatarColor(displayName || '?') }}
    >
      {avatarInitial(displayName ?? '')}
    </div>
  );
}
