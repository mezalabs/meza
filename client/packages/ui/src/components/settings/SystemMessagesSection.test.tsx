import { ChannelType } from '@meza/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ChannelCard,
  systemMessageChannels,
} from './SystemMessagesSection.tsx';

describe('System Messages settings', () => {
  it('offers the private channels you can see as the mod log', () => {
    const channels = systemMessageChannels([
      { id: 'c1', serverId: 's1', name: 'general', type: ChannelType.TEXT },
      {
        id: 'c2',
        serverId: 's1',
        name: 'staff',
        type: ChannelType.TEXT,
        isPrivate: true,
      },
      { id: 'c3', serverId: 's1', name: 'voice', type: ChannelType.VOICE },
    ] as never);
    const html = renderToStaticMarkup(
      <ChannelCard
        title="Mod Log Channel"
        description=""
        defaultLabel="Not set"
        channelId={undefined}
        onChannelChange={() => {}}
        textChannels={channels}
        events={[]}
        config={{}}
        onConfigChange={() => {}}
      />,
    );
    expect(html).toContain('<option value="c2">#staff (private)</option>');
    expect(html).toContain('<option value="c1">#general</option>');
    expect(html).not.toContain('value="c3"');
  });
});
