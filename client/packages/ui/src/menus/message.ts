import { messageActions } from '../components/chat/messageActions.ts';
import { copyIdEntry } from './layout.ts';
import type { MenuEntry } from './types.ts';

export interface MessageMenuFacts {
  /** Written by a person, posted by a webhook, or a system notice. */
  kind: 'user' | 'webhook' | 'system';
  isOwn: boolean;
  /** The content can be edited without losing any of it. */
  isEditable: boolean;
  /** False in DMs and group DMs. */
  inServer: boolean;
  /** MANAGE_MESSAGES in this channel, as the server resolves it. */
  canManageMessages: boolean;
  isPinned: boolean;
  hasReactions: boolean;
  /** The message has text to copy. */
  hasText: boolean;
  /** Show the row of quick reactions at the top. */
  quickReactions: boolean;
  devMode: boolean;
}

/**
 * A message's menu, the same on right-click, the hover bar's "⋯" and the
 * touch sheet. Copying text is local: the client already decrypted it.
 */
export function messageMenu(f: MessageMenuFacts): MenuEntry[] {
  const person = f.kind === 'user';
  const can = messageActions({
    isOwn: f.isOwn,
    isEditable: f.isEditable,
    isSystem: !person,
    inServer: f.inServer,
    canManageMessages: f.canManageMessages,
  });
  const out: MenuEntry[] = [];
  if (person && f.quickReactions)
    out.push({ kind: 'custom', id: 'quick-reactions', group: 'primary' });
  if (f.kind !== 'system')
    out.push({ kind: 'action', id: 'reply', label: 'Reply', group: 'primary' });
  if (can.canEdit)
    out.push({
      kind: 'action',
      id: 'edit',
      label: 'Edit Message',
      group: 'primary',
    });
  if (person)
    out.push({
      kind: 'action',
      id: 'profile',
      label: 'View Profile',
      group: 'context',
    });
  if (f.hasReactions)
    out.push({
      kind: 'action',
      id: 'reactions',
      label: 'View Reactions',
      group: 'context',
    });
  if (can.canPin && f.kind !== 'system')
    out.push({
      kind: 'action',
      id: f.isPinned ? 'unpin' : 'pin',
      label: f.isPinned ? 'Unpin Message' : 'Pin Message',
      group: 'manage',
    });
  if (f.hasText)
    out.push({
      kind: 'action',
      id: 'copy-text',
      label: 'Copy Text',
      group: 'copy',
    });
  out.push(...copyIdEntry(f.devMode, 'Copy Message ID'));
  if (can.canDelete)
    out.push({
      kind: 'action',
      id: 'delete',
      label: 'Delete Message',
      group: 'danger',
    });
  if (can.canReport && person)
    out.push({
      kind: 'action',
      id: 'report',
      label: 'Report Message',
      group: 'danger',
    });
  return out;
}
