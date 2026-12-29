import { memo } from 'react';
import { useMobile } from '../../hooks/useMobile.ts';
import { CustomEmojiImg } from '../shared/CustomEmojiImg.tsx';
import { TwemojiImg } from '../shared/TwemojiImg.tsx';

export interface PreviewEmoji {
  type: 'custom' | 'unicode';
  display: string; // native character, or the custom emoji's image URL
  name: string;
  source: string; // "Personal", server name, or Unicode category label
  animated?: boolean;
}

interface EmojiPickerPreviewProps {
  emoji: PreviewEmoji | null;
}

export const EmojiPickerPreview = memo(function EmojiPickerPreview({
  emoji,
}: EmojiPickerPreviewProps) {
  const isMobile = useMobile();
  if (isMobile) return null;

  return (
    <div className="flex items-center gap-2 border-t border-border px-3 py-1.5 h-10">
      {emoji ? (
        <>
          <div className="flex-shrink-0 flex items-center justify-center w-7 h-7">
            {emoji.type === 'custom' ? (
              <CustomEmojiImg
                key={emoji.display}
                imageUrl={emoji.display}
                name={emoji.name}
                nameBeside
                imgClassName="h-7 w-7 shrink-0 object-contain"
              />
            ) : (
              <TwemojiImg emoji={emoji.display} size={28} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <span className="text-sm font-medium text-text truncate block">
              :{emoji.name}:
            </span>
            {emoji.source && (
              <span className="text-xs text-text-muted truncate block">
                {emoji.source}
              </span>
            )}
          </div>
        </>
      ) : (
        <span className="text-xs text-text-subtle">
          Hover an emoji to preview
        </span>
      )}
    </div>
  );
});
