import { safeParseMessageText } from '@meza/core';
import * as ContextMenu from '@radix-ui/react-context-menu';
import type { ReactNode } from 'react';
import type { MessageActions } from './messageActions.ts';

interface MessageContextMenuProps {
  encryptedContent: Uint8Array;
  actions: MessageActions;
  isPinned: boolean;
  hasReactions: boolean;
  children: ReactNode;
  onReply: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onPin: () => void;
  onUnpin: () => void;
  onReport?: () => void;
  onViewProfile?: () => void;
  onViewReactions?: () => void;
}

export function MessageContextMenu({
  encryptedContent,
  actions,
  isPinned,
  hasReactions,
  children,
  onReply,
  onEdit,
  onDelete,
  onPin,
  onUnpin,
  onReport,
  onViewProfile,
  onViewReactions,
}: MessageContextMenuProps) {
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="min-w-[180px] rounded-lg bg-bg-elevated p-1 shadow-lg animate-scale-in">
          {onViewProfile && (
            <>
              <ContextMenu.Item
                className="cursor-default rounded-md px-3 py-1.5 text-sm text-text outline-none data-[highlighted]:bg-accent-subtle"
                onSelect={onViewProfile}
              >
                View Profile
              </ContextMenu.Item>
              <ContextMenu.Separator className="my-1 h-px bg-border" />
            </>
          )}
          <ContextMenu.Item
            className="cursor-default rounded-md px-3 py-1.5 text-sm text-text outline-none data-[highlighted]:bg-accent-subtle"
            onSelect={onReply}
          >
            Reply
          </ContextMenu.Item>
          {hasReactions && onViewReactions && (
            <ContextMenu.Item
              className="cursor-default rounded-md px-3 py-1.5 text-sm text-text outline-none data-[highlighted]:bg-accent-subtle"
              onSelect={onViewReactions}
            >
              View Reactions
            </ContextMenu.Item>
          )}
          <ContextMenu.Separator className="my-1 h-px bg-border" />
          <ContextMenu.Item
            className="cursor-default rounded-md px-3 py-1.5 text-sm text-text outline-none data-[highlighted]:bg-accent-subtle"
            onSelect={() => {
              navigator.clipboard
                .writeText(safeParseMessageText(encryptedContent))
                .catch(() => {});
            }}
          >
            Copy Text
          </ContextMenu.Item>
          {actions.canPin && (
            <>
              <ContextMenu.Separator className="my-1 h-px bg-border" />
              <ContextMenu.Item
                className="cursor-default rounded-md px-3 py-1.5 text-sm text-text outline-none data-[highlighted]:bg-accent-subtle"
                onSelect={isPinned ? onUnpin : onPin}
              >
                {isPinned ? 'Unpin Message' : 'Pin Message'}
              </ContextMenu.Item>
            </>
          )}
          {(actions.canEdit || actions.canDelete) && (
            <>
              <ContextMenu.Separator className="my-1 h-px bg-border" />
              {actions.canEdit && (
                <ContextMenu.Item
                  className="cursor-default rounded-md px-3 py-1.5 text-sm text-text outline-none data-[highlighted]:bg-accent-subtle"
                  onSelect={onEdit}
                >
                  Edit Message
                </ContextMenu.Item>
              )}
              {actions.canDelete && (
                <ContextMenu.Item
                  className="cursor-default rounded-md px-3 py-1.5 text-sm text-error outline-none data-[highlighted]:bg-error/10"
                  onSelect={onDelete}
                >
                  Delete Message
                </ContextMenu.Item>
              )}
            </>
          )}
          {actions.canReport && onReport && (
            <>
              <ContextMenu.Separator className="my-1 h-px bg-border" />
              <ContextMenu.Item
                className="cursor-default rounded-md px-3 py-1.5 text-sm text-error outline-none data-[highlighted]:bg-error/10"
                onSelect={onReport}
                aria-label="Report message"
              >
                Report Message
              </ContextMenu.Item>
            </>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
