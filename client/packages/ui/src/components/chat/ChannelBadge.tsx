import type { KeyboardEvent, MouseEvent } from 'react';
import { useChannelName } from '../../hooks/useChannelById.ts';
import { openChannelLink } from '../../stores/tiling.ts';
import { UNKNOWN_CHANNEL } from '../../utils/mezaTokens.ts';

/** A channel link in a message: its current name, and a click opens it. */
export function ChannelBadge({ channelId }: { channelId: string }) {
  const name = useChannelName(channelId);

  // Deleted, or not visible to this reader: the two look the same, so a
  // private channel isn't given away.
  if (name === undefined) {
    return (
      <span className="rounded px-0.5 bg-bg-elevated text-text-muted">
        #{UNKNOWN_CHANNEL}
      </span>
    );
  }

  function open(e: MouseEvent | KeyboardEvent) {
    // Not also the spoiler or link around it.
    e.preventDefault();
    e.stopPropagation();
    openChannelLink(channelId);
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: no URL to link to, and a <button> can't sit inside a spoiler's button
    <span
      role="link"
      tabIndex={0}
      className="cursor-pointer rounded px-0.5 bg-accent/15 text-accent hover:bg-accent/25"
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === 'Enter') open(e);
      }}
    >
      #{name}
    </span>
  );
}
