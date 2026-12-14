import { getMediaURL } from '@meza/core';

type AvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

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
};

/**
 * Build a renderable URL for an avatar.
 * If the stored URL is a `/media/{id}` path, convert it via getMediaURL
 * so the browser gets a presigned S3 URL with auth token. Every size uses the
 * thumbnail: it is a 500px WebP, sharp at any of these sizes on any display,
 * and the same URL everywhere, so the browser downloads it once.
 */
function resolveAvatarSrc(avatarUrl: string): string {
  const match = avatarUrl.match(/^\/media\/([^/?]+)/);
  if (match) {
    return getMediaURL(match[1], true);
  }
  return avatarUrl;
}

export function Avatar({
  avatarUrl,
  displayName,
  size,
  className = '',
}: AvatarProps) {
  const sizeClass = sizeClasses[size];
  const initial = displayName?.[0]?.toUpperCase() ?? '?';

  if (avatarUrl) {
    return (
      <img
        src={resolveAvatarSrc(avatarUrl)}
        alt=""
        loading="lazy"
        className={`${sizeClass} flex-shrink-0 rounded-full object-cover ${className}`}
      />
    );
  }

  return (
    <div
      className={`${sizeClass} flex flex-shrink-0 items-center justify-center rounded-full bg-bg-surface font-medium text-text-muted ${className}`}
    >
      {initial}
    </div>
  );
}
