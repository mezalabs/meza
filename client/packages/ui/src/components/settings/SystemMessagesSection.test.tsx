import { ChannelType } from '@meza/core';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  ChannelCard,
  systemMessageChannels,
  unlistedLabel,
} from './SystemMessagesSection.tsx';

const all = [
  { id: 'c1', serverId: 's1', name: 'general', type: ChannelType.TEXT },
  {
    id: 'c2',
    serverId: 's1',
    name: 'staff',
    type: ChannelType.TEXT,
    isPrivate: true,
  },
  // Voice channels and their text chats, which ListChannels lists as text
  // channels with the voice channel's name and privacy.
  {
    id: 'v1',
    serverId: 's1',
    name: 'lounge',
    type: ChannelType.VOICE,
    voiceTextChannelId: 'v1-chat',
  },
  { id: 'v1-chat', serverId: 's1', name: 'lounge', type: ChannelType.TEXT },
  {
    id: 'v2',
    serverId: 's1',
    name: 'staff voice',
    type: ChannelType.VOICE,
    isPrivate: true,
    voiceTextChannelId: 'v2-chat',
  },
  {
    id: 'v2-chat',
    serverId: 's1',
    name: 'staff voice',
    type: ChannelType.TEXT,
    isPrivate: true,
  },
] as never;
const channels = systemMessageChannels(all);

function card(props: Partial<ComponentProps<typeof ChannelCard>> = {}) {
  return (
    <ChannelCard
      title="Mod Log Channel"
      description=""
      defaultLabel="Not set"
      channelId={undefined}
      onChannelChange={() => {}}
      textChannels={channels}
      labelUnlisted={(id) => unlistedLabel(id, all)}
      events={[]}
      config={{}}
      onConfigChange={() => {}}
      {...props}
    />
  );
}

/** The first <select> in the tree ChannelCard renders. */
function findSelect(node: ReactNode): ReactElement<{
  onChange: (e: { target: { value: string } }) => void;
}> | null {
  if (!isValidElement<{ children?: ReactNode }>(node)) return null;
  if (node.type === 'select') return node as never;
  for (const child of [node.props.children].flat()) {
    const found = findSelect(child);
    if (found) return found;
  }
  return null;
}

describe('System Messages settings', () => {
  it('offers the text channels you can see, private ones too, but not voice channels or their chats', () => {
    expect(channels.map((c) => c.id)).toEqual(['c1', 'c2']);
    const html = renderToStaticMarkup(card());
    expect(html).toContain('<option value="c2">#staff (private)</option>');
    expect(html).toContain('<option value="c1">#general</option>');
  });

  it('shows a channel you can’t see as set, and lets you clear it', () => {
    const html = renderToStaticMarkup(card({ channelId: 'hidden' }));
    expect(html).toContain(
      '<option value="hidden" selected="">A private channel you can’t see</option>',
    );

    const onChannelChange = vi.fn();
    const select = findSelect(
      ChannelCard(card({ channelId: 'hidden', onChannelChange }).props),
    );
    select?.props.onChange({ target: { value: '' } });
    expect(onChannelChange).toHaveBeenCalledWith('');
  });

  it('names a configured voice channel chat by its voice channel', () => {
    expect(renderToStaticMarkup(card({ channelId: 'v1-chat' }))).toContain(
      '<option value="v1-chat" selected="">#lounge (voice channel chat)</option>',
    );
  });

  it('doesn’t call a channel hidden when the channel list didn’t load', () => {
    const html = renderToStaticMarkup(
      card({
        channelId: 'c1',
        textChannels: [],
        labelUnlisted: (id) => unlistedLabel(id, undefined),
      }),
    );
    expect(html).toContain(
      '<option value="c1" selected="">A channel that didn’t load</option>',
    );
  });

  it('adds no such option for a channel you can see, or none', () => {
    for (const channelId of ['c2', undefined]) {
      expect(renderToStaticMarkup(card({ channelId }))).not.toContain(
        'can’t see',
      );
    }
  });
});
