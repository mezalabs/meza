import { describe, expect, it } from 'vitest';
import { arrange } from './layout.ts';
import {
  attachmentMenu,
  emojiMenu,
  inviteFromUrl,
  linkMenu,
  reactionMenu,
  roleMenu,
} from './objects.ts';
import type { MenuEntry } from './types.ts';

const ids = (entries: MenuEntry[]) =>
  arrange(entries).map((r) => (r.type === 'separator' ? '—' : r.entry.id));

const APP = 'https://app.meza.chat';

describe('inviteFromUrl', () => {
  it('reads a code, lower-cased, and its secret', () => {
    expect(inviteFromUrl(`${APP}/invite/AbCd1234#s3cret`, APP)).toEqual({
      code: 'abcd1234',
      secret: 's3cret',
    });
    expect(inviteFromUrl(`${APP}/invite/abcd1234`, APP)).toEqual({
      code: 'abcd1234',
    });
  });

  it('ignores other origins, paths and malformed codes', () => {
    expect(inviteFromUrl('https://evil.example/invite/abcd1234', APP)).toBe(
      null,
    );
    expect(inviteFromUrl(`${APP}/invite/abc`, APP)).toBe(null);
    expect(inviteFromUrl(`${APP}/invite/abcd1234/x`, APP)).toBe(null);
    expect(inviteFromUrl(`${APP}/channels/abcd1234`, APP)).toBe(null);
    expect(inviteFromUrl('not a url ::', APP)).toBe(null);
  });
});

describe('linkMenu', () => {
  it('a link: open, then copy', () => {
    expect(ids(linkMenu({ invite: false }))).toEqual([
      'open',
      '—',
      'copy-link',
    ]);
  });
  it('an invite offers Join first', () => {
    expect(ids(linkMenu({ invite: true }))).toEqual([
      'join',
      'open',
      '—',
      'copy-link',
    ]);
  });
});

describe('attachmentMenu', () => {
  const base = {
    kind: 'image' as const,
    viewable: true,
    hidden: false,
    devMode: false,
  };
  it('an image: view, download, copy image', () => {
    expect(ids(attachmentMenu(base))).toEqual([
      'view',
      'download',
      '—',
      'copy-image',
    ]);
  });
  it('a hidden spoiler reveals first and is not copied', () => {
    expect(ids(attachmentMenu({ ...base, hidden: true }))).toEqual([
      'reveal',
      'view',
      'download',
    ]);
  });
  it('a file that cannot be previewed: download only', () => {
    expect(
      ids(attachmentMenu({ ...base, kind: 'file', viewable: false })),
    ).toEqual(['download']);
  });
  it('developer mode adds the id', () => {
    expect(
      ids(attachmentMenu({ ...base, kind: 'video', devMode: true })),
    ).toEqual(['view', 'download', '—', 'copy-id']);
  });
});

describe('reactionMenu', () => {
  it('labels the toggle by whether it is mine', () => {
    const label = (mine: boolean) =>
      reactionMenu({ mine }).find((e) => e.id === 'toggle');
    expect(label(true)).toMatchObject({ label: 'Remove My Reaction' });
    expect(label(false)).toMatchObject({ label: 'Add Reaction' });
  });
});

describe('emojiMenu', () => {
  it('copy name, and the id in developer mode', () => {
    expect(ids(emojiMenu({ devMode: false }))).toEqual(['copy-name']);
    expect(ids(emojiMenu({ devMode: true }))).toEqual(['copy-name', 'copy-id']);
  });
});

describe('roleMenu', () => {
  it('a member sees members and copy', () => {
    expect(ids(roleMenu({ canEdit: false, devMode: false }))).toEqual([
      'members',
      '—',
      'copy-name',
    ]);
  });
  it('a manager on a profile can edit and remove', () => {
    expect(
      ids(
        roleMenu({
          canEdit: true,
          removal: { allowed: true },
          devMode: false,
        }),
      ),
    ).toEqual(['members', '—', 'edit', '—', 'copy-name', '—', 'remove']);
  });
  it('a role above yours is shown with the reason', () => {
    const remove = roleMenu({
      canEdit: false,
      removal: { allowed: false, reason: 'Above your highest role' },
      devMode: false,
    }).find((e) => e.id === 'remove');
    expect(remove).toMatchObject({
      disabledReason: 'Above your highest role',
    });
  });
});
