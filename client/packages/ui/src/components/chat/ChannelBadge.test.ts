import { ChannelType } from '@meza/core';
import { describe, expect, it } from 'vitest';
import { channelLinkContent } from './ChannelBadge.tsx';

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
