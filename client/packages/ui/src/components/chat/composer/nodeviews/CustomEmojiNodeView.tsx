import { useEmojiStore } from '@meza/core';
import { useNodeViewContext } from '@prosemirror-adapter/react';
import { memo } from 'react';
import { CustomEmojiImg } from '../../../shared/CustomEmojiImg.tsx';
import type { CustomEmojiAttrs } from '../schema';

const CustomEmojiNodeView = memo(function CustomEmojiNodeView() {
  const { node } = useNodeViewContext();
  const { id, name } = node.attrs as CustomEmojiAttrs;

  // Resolve the media attachment ID from the emoji store (entity ID != attachment ID)
  const imageUrl = useEmojiStore((s) => {
    for (const emojis of Object.values(s.byServer)) {
      const emoji = emojis.find((e) => e.id === id);
      if (emoji) return emoji.imageUrl;
    }
    const personal = s.personal?.find((e) => e.id === id);
    return personal?.imageUrl;
  });

  return (
    <CustomEmojiImg
      imageUrl={imageUrl}
      name={name}
      className="inline-block text-xs text-text-muted"
      imgClassName="inline-block h-6 w-6 object-contain align-text-bottom"
      draggable={false}
      contentEditable={false}
    />
  );
});

export { CustomEmojiNodeView };
