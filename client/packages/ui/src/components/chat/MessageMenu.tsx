import {
  pinMessage,
  unpinMessage,
  usePinStore,
  useReactionStore,
} from '@meza/core';
import { copyText } from '../../menus/layout.ts';
import { MenuView, useMenuSurface } from '../../menus/MenuView.tsx';
import { messageMenu } from '../../menus/message.ts';
import { useDeveloperMode } from '../../stores/developerMode.ts';
import { TwemojiImg } from '../shared/TwemojiImg.tsx';
import { QUICK_EMOJIS } from './QuickReactionBar.tsx';

export interface MessageMenuProps {
  messageId: string;
  channelId: string;
  kind: 'user' | 'webhook' | 'system';
  isOwn: boolean;
  /** The content can be edited without losing any of it (canEditContent). */
  isEditable: boolean;
  inServer: boolean;
  /** MANAGE_MESSAGES in this channel, as the server resolves it. */
  canManageMessages: boolean;
  /** The decrypted text Copy Text copies; empty for none. */
  text: string;
  onReply: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onReport: () => void;
  onViewProfile: () => void;
  onViewReactions: () => void;
  onReact: (emoji: string) => void;
}

/** A message's menu body, for ObjectMenu, MoreMenu and MenuSheet alike. */
export function MessageMenu(p: MessageMenuProps) {
  const { surface, close } = useMenuSurface();
  const isPinned = usePinStore(
    (s) => !!s.pinnedIds[p.channelId]?.[p.messageId],
  );
  const hasReactions = useReactionStore(
    (s) => (s.byMessage[p.messageId]?.length ?? 0) > 0,
  );
  const devMode = useDeveloperMode((s) => s.enabled);

  const entries = messageMenu({
    kind: p.kind,
    isOwn: p.isOwn,
    isEditable: p.isEditable,
    inServer: p.inServer,
    canManageMessages: p.canManageMessages,
    isPinned,
    hasReactions,
    hasText: p.text.trim().length > 0,
    // On touch, the quick-reaction bar already sits above the sheet.
    quickReactions: surface !== 'sheet',
    devMode,
  });

  return (
    <MenuView
      entries={entries}
      title="Message"
      onSelect={(id) => {
        switch (id) {
          case 'reply':
            return p.onReply();
          case 'edit':
            return p.onEdit();
          case 'profile':
            return p.onViewProfile();
          case 'reactions':
            return p.onViewReactions();
          case 'pin':
            return void pinMessage(p.channelId, p.messageId).catch(() => {});
          case 'unpin':
            return void unpinMessage(p.channelId, p.messageId).catch(() => {});
          case 'copy-text':
            return copyText(p.text);
          case 'copy-id':
            return copyText(p.messageId);
          case 'delete':
            return p.onDelete();
          case 'report':
            return p.onReport();
        }
      }}
      // messageMenu only adds quick reactions off the sheet (see above).
      renderCustom={(id) =>
        id === 'quick-reactions' ? (
          <fieldset
            className="mb-1 flex items-center gap-0.5 border-0 border-b border-border px-1 pb-1"
            aria-label="Quick reactions"
          >
            {QUICK_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-accent-subtle focus-visible:bg-accent-subtle outline-none"
                aria-label={`React with ${emoji}`}
                onClick={() => {
                  p.onReact(emoji);
                  close();
                }}
              >
                <TwemojiImg emoji={emoji} size={20} />
              </button>
            ))}
          </fieldset>
        ) : null
      }
    />
  );
}
