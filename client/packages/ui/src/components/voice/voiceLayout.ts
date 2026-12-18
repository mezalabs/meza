import type { PaneContent } from '@meza/core';

export interface VoiceLayoutInput {
  /** The voice channel's companion text channel, if it has one. */
  voiceTextChannelId: string | undefined;
  panes: Record<string, PaneContent>;
  paneCount: number;
  maxPanes: number;
  /** Simple mode (and mobile) shows one pane at a time. */
  simpleMode: boolean;
  lobbyCollapsed: boolean;
}

export interface VoiceLayout {
  /** The chat to embed below the lobby; undefined while it has its own pane. */
  chatId: string | undefined;
  /** Show the compact strip instead of the full lobby. */
  collapsed: boolean;
  /**
   * The chat can open in a new pane. Otherwise showChannelPane would replace
   * the voice pane itself.
   */
  canSplit: boolean;
}

export function voiceLayout({
  voiceTextChannelId,
  panes,
  paneCount,
  maxPanes,
  simpleMode,
  lobbyCollapsed,
}: VoiceLayoutInput): VoiceLayout {
  const chatInOwnPane =
    !simpleMode &&
    voiceTextChannelId !== undefined &&
    Object.values(panes).some(
      (c) => c.type === 'channel' && c.channelId === voiceTextChannelId,
    );
  const chatId = chatInOwnPane ? undefined : voiceTextChannelId;
  return {
    chatId,
    collapsed: chatId !== undefined && lobbyCollapsed,
    canSplit: !simpleMode && paneCount < maxPanes,
  };
}
