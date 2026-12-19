import { useNodeViewContext } from '@prosemirror-adapter/react';
import { memo } from 'react';
import { useChannelName } from '../../../../hooks/useChannelName.ts';
import { UNKNOWN_CHANNEL } from '../../../../utils/mezaTokens.ts';
import type { ChannelLinkAttrs } from '../schema';

const ChannelLinkNodeView = memo(function ChannelLinkNodeView() {
  const { node, selected } = useNodeViewContext();
  const { id } = node.attrs as ChannelLinkAttrs;

  const name = useChannelName(id);

  return (
    <span
      className={`rounded px-0.5 bg-accent/15 text-accent ${
        selected ? 'ring-2 ring-accent/50' : ''
      }`}
      contentEditable={false}
    >
      {'\u200B'}
      <span style={{ display: 'inline-block' }}>
        #{name || UNKNOWN_CHANNEL}
      </span>
      {'\u200B'}
    </span>
  );
});

export { ChannelLinkNodeView };
