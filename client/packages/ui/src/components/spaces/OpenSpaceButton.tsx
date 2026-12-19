import { refreshSpace, useSpaceStore } from '@meza/core';
import { FolderOpenIcon } from '@phosphor-icons/react';
import { useEffect } from 'react';
import { openSpacePane } from '../../stores/tiling.ts';

/**
 * Channel toolbar entry to the channel's Space. Shown only while the Space
 * is enabled and this user may view it.
 */
export function OpenSpaceButton({
  channelId,
  onOpen,
  className = 'rounded-md p-1 text-text-subtle transition-colors hover:bg-bg-elevated hover:text-text',
}: {
  channelId: string;
  /** Override for mobile, which shows the Space full-screen. */
  onOpen?: () => void;
  /** The pane header passes its own toolbar style. */
  className?: string;
}) {
  const visible = useSpaceStore((s) => {
    const v = s.byChannel[channelId];
    return !!v?.space?.enabled && !!v.capabilities?.canView;
  });
  const known = useSpaceStore((s) => !!s.byChannel[channelId]?.loaded);

  useEffect(() => {
    if (!known) refreshSpace(channelId).catch(() => {});
  }, [channelId, known]);

  if (!visible) return null;
  return (
    <button
      type="button"
      className={className}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        if (onOpen) onOpen();
        else openSpacePane(channelId);
      }}
      aria-label="Open Space"
      title="Space"
    >
      <FolderOpenIcon size={20} aria-hidden="true" />
    </button>
  );
}
