import type { PaneContent } from '@meza/core';
import { describe, expect, it } from 'vitest';
import { type VoiceLayoutInput, voiceLayout } from './voiceLayout.ts';

const voicePane: PaneContent = { type: 'voice', channelId: 'vc' };
const chatPane: PaneContent = { type: 'channel', channelId: 'vc-chat' };
const otherPane: PaneContent = { type: 'channel', channelId: 'general' };

function layout(overrides: Partial<VoiceLayoutInput> = {}) {
  return voiceLayout({
    voiceTextChannelId: 'vc-chat',
    panes: { a: voicePane },
    paneCount: 1,
    maxPanes: 8,
    simpleMode: false,
    lobbyCollapsed: false,
    ...overrides,
  });
}

describe('voiceLayout', () => {
  it('embeds the chat below the lobby by default', () => {
    expect(layout()).toEqual({
      chatId: 'vc-chat',
      collapsed: false,
      canSplit: true,
    });
  });

  it('collapses the lobby when the user chose to', () => {
    expect(layout({ lobbyCollapsed: true }).collapsed).toBe(true);
  });

  it('leaves the chat out while a pane shows it, and never collapses then', () => {
    const result = layout({
      panes: { a: voicePane, b: chatPane },
      paneCount: 2,
      lobbyCollapsed: true,
    });
    expect(result.chatId).toBeUndefined();
    expect(result.collapsed).toBe(false);
  });

  it('keeps the chat when another channel has a pane', () => {
    expect(
      layout({ panes: { a: voicePane, b: otherPane }, paneCount: 2 }).chatId,
    ).toBe('vc-chat');
  });

  it('ignores panes in simple mode, where they are not on screen', () => {
    const result = layout({
      panes: { a: voicePane, b: chatPane },
      paneCount: 2,
      simpleMode: true,
    });
    expect(result.chatId).toBe('vc-chat');
    expect(result.canSplit).toBe(false);
  });

  it('has nothing to collapse without a companion chat', () => {
    expect(
      layout({ voiceTextChannelId: undefined, lobbyCollapsed: true }),
    ).toEqual({ chatId: undefined, collapsed: false, canSplit: true });
  });

  it('cannot split once every pane is in use', () => {
    expect(layout({ paneCount: 8 }).canSplit).toBe(false);
    expect(layout({ paneCount: 7 }).canSplit).toBe(true);
  });
});
