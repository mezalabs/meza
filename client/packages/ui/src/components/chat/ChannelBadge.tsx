import {
  type Channel,
  ChannelType,
  type PaneContent,
  useVoiceStore,
} from '@meza/core';
import type { KeyboardEvent, MouseEvent } from 'react';
import { useChannelById } from '../../hooks/useChannelById.ts';
import { useMobile } from '../../hooks/useMobile.ts';
import { useNavigationStore } from '../../stores/navigation.ts';
import { useTilingStore } from '../../stores/tiling.ts';
import { UNKNOWN_CHANNEL } from '../../utils/mezaTokens.ts';

/**
 * What a channel link opens. A voice channel opens without joining the call.
 * On a phone its view only exists during the call, so its chat opens instead.
 */
export function channelLinkContent(
  channel: Pick<Channel, 'id' | 'type' | 'voiceTextChannelId'>,
  isMobile: boolean,
  connectedChannelId: string | null,
): PaneContent {
  if (channel.type !== ChannelType.VOICE)
    return { type: 'channel', channelId: channel.id };
  if (
    isMobile &&
    connectedChannelId !== channel.id &&
    channel.voiceTextChannelId
  )
    return { type: 'channel', channelId: channel.voiceTextChannelId };
  return { type: 'voice', channelId: channel.id };
}

/** A channel link in a message: its current name, and a click opens it. */
export function ChannelBadge({ channelId }: { channelId: string }) {
  const channel = useChannelById(channelId);
  const isMobile = useMobile();

  // Deleted, or not visible to this reader: the two look the same, so a
  // private channel isn't given away.
  if (!channel) {
    return (
      <span className="rounded px-0.5 bg-bg-elevated text-text-muted">
        #{UNKNOWN_CHANNEL}
      </span>
    );
  }

  function open(e: MouseEvent | KeyboardEvent) {
    if (!channel) return;
    // Not also the spoiler or link around it.
    e.preventDefault();
    e.stopPropagation();
    useNavigationStore.getState().selectServer(channel.serverId);
    const { focusedPaneId, setPaneContent } = useTilingStore.getState();
    setPaneContent(
      focusedPaneId,
      channelLinkContent(channel, isMobile, useVoiceStore.getState().channelId),
    );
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
      #{channel.name}
    </span>
  );
}
