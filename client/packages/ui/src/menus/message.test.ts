import { describe, expect, it } from 'vitest';
import { arrange } from './layout.ts';
import { type MessageMenuFacts, messageMenu } from './message.ts';

const base: MessageMenuFacts = {
  kind: 'user',
  isOwn: false,
  isEditable: true,
  inServer: true,
  canManageMessages: false,
  isPinned: false,
  hasReactions: false,
  hasText: true,
  quickReactions: false,
  devMode: false,
};
/** The menu as shown: ids in order, "—" for separators. */
const shown = (f: Partial<MessageMenuFacts>) =>
  arrange(messageMenu({ ...base, ...f })).map((r) =>
    r.type === 'separator' ? '—' : r.entry.id,
  );

describe('messageMenu', () => {
  it('someone else’s message, no moderation', () => {
    expect(shown({})).toEqual([
      'reply',
      '—',
      'profile',
      '—',
      'copy-text',
      '—',
      'report',
    ]);
  });

  it('own message', () => {
    expect(shown({ isOwn: true })).toEqual([
      'reply',
      'edit',
      '—',
      'profile',
      '—',
      'pin',
      '—',
      'copy-text',
      '—',
      'delete',
    ]);
  });

  it('own message that can’t be edited safely has no Edit', () => {
    expect(shown({ isOwn: true, isEditable: false })).not.toContain('edit');
  });

  it('a moderator on someone else’s pinned message, with reactions', () => {
    expect(
      shown({ canManageMessages: true, isPinned: true, hasReactions: true }),
    ).toEqual([
      'reply',
      '—',
      'profile',
      'reactions',
      '—',
      'unpin',
      '—',
      'copy-text',
      '—',
      'delete',
      'report',
    ]);
  });

  it('anyone may pin in a DM, but only the author deletes', () => {
    expect(shown({ inServer: false, canManageMessages: true })).toEqual([
      'reply',
      '—',
      'profile',
      '—',
      'pin',
      '—',
      'copy-text',
      '—',
      'report',
    ]);
  });

  it('a webhook message: no profile, edit or report; moderators pin and delete', () => {
    expect(shown({ kind: 'webhook' })).toEqual(['reply', '—', 'copy-text']);
    expect(shown({ kind: 'webhook', canManageMessages: true })).toEqual([
      'reply',
      '—',
      'pin',
      '—',
      'copy-text',
      '—',
      'delete',
    ]);
  });

  it('a system notice: copy, and delete for moderators', () => {
    expect(shown({ kind: 'system', canManageMessages: true })).toEqual([
      'copy-text',
      '—',
      'delete',
    ]);
  });

  it('quick reactions lead, Copy ID follows Copy Text in developer mode', () => {
    expect(shown({ quickReactions: true, devMode: true })).toEqual([
      'quick-reactions',
      'reply',
      '—',
      'profile',
      '—',
      'copy-text',
      'copy-id',
      '—',
      'report',
    ]);
  });

  it('drops Copy Text when there is none', () => {
    expect(shown({ hasText: false })).not.toContain('copy-text');
  });
});
