import { type Channel, ChannelType, useChannelStore } from '@meza/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNavigationStore } from './navigation.ts';
import {
  channelLinkContent,
  openChannelLink,
  useTilingStore,
} from './tiling.ts';

const text = { id: 't', type: ChannelType.TEXT, voiceTextChannelId: '' };
const voice = { id: 'v', type: ChannelType.VOICE, voiceTextChannelId: 'vc' };

describe('channelLinkContent', () => {
  it('opens a text channel', () => {
    expect(channelLinkContent(text, true, null)).toEqual({
      type: 'channel',
      channelId: 't',
    });
  });

  it('opens a voice channel, or its chat on a phone outside the call', () => {
    const view = { type: 'voice', channelId: 'v' };
    expect(channelLinkContent(voice, false, null)).toEqual(view);
    expect(channelLinkContent(voice, true, 'v')).toEqual(view);
    expect(channelLinkContent(voice, true, 'other')).toEqual({
      type: 'channel',
      channelId: 'vc',
    });
  });
});

describe('openChannelLink', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useChannelStore.getState().reset();
    useNavigationStore.getState().reset();
  });

  it('opens the channel and its server', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    useChannelStore
      .getState()
      .setChannels('s1', [{ ...text, serverId: 's1' } as Channel]);
    openChannelLink('t');
    const { panes, focusedPaneId } = useTilingStore.getState();
    expect(panes[focusedPaneId]).toEqual({ type: 'channel', channelId: 't' });
    expect(useNavigationStore.getState().selectedServerId).toBe('s1');
  });
});

describe('openMobileChannel', () => {
  it("closes a call's full-screen view, which would cover it", () => {
    const nav = useNavigationStore.getState();
    nav.openMobileVoice('v');
    nav.openMobileChannel({ type: 'channel', channelId: 't' });
    expect(useNavigationStore.getState().mobileVoiceFullscreen).toBe(false);
    nav.reset();
  });
});

describe('openMobileVoice', () => {
  it('shows the channel it is given, and keeps it while closing', () => {
    const nav = useNavigationStore.getState();
    nav.openMobileVoice('v');
    expect(useNavigationStore.getState().mobileVoiceChannelId).toBe('v');
    nav.closeMobileVoice();
    expect(useNavigationStore.getState().mobileVoiceChannelId).toBe('v');
    nav.reset();
    expect(useNavigationStore.getState().mobileVoiceChannelId).toBeNull();
  });
});
