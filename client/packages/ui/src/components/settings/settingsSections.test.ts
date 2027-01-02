import { Permissions } from '@meza/core';
import { describe, expect, it } from 'vitest';
import {
  CATEGORY_SECTIONS,
  CHANNEL_SECTIONS,
  filterSections,
  groupSections,
  resolveSection,
  SERVER_SECTIONS,
  USER_SECTIONS,
  visibleSections,
} from './settingsSections.ts';

const ids = (s: readonly { id: string }[]) => s.map((x) => x.id);

describe('visibleSections (server)', () => {
  it('shows a plain member only Invites and Leave', () => {
    const v = visibleSections(SERVER_SECTIONS, {
      permissions: Permissions.CREATE_INVITE,
      isOwner: false,
    });
    expect(ids(v)).toEqual(['invites', 'leave']);
  });

  it('shows a member with no permissions only Leave', () => {
    const v = visibleSections(SERVER_SECTIONS, {
      permissions: 0n,
      isOwner: false,
    });
    expect(ids(v)).toEqual(['leave']);
  });

  it('shows the owner everything, Leave included to explain why they cannot', () => {
    const v = visibleSections(SERVER_SECTIONS, {
      permissions: 0n,
      isOwner: true,
    });
    expect(ids(v)).toEqual(ids(SERVER_SECTIONS));
  });

  it('treats Administrator as every permission, but not as the owner', () => {
    const v = visibleSections(SERVER_SECTIONS, {
      permissions: Permissions.ADMINISTRATOR,
      isOwner: false,
    });
    expect(ids(v)).toEqual(
      ids(SERVER_SECTIONS).filter((id) => id !== 'transfer' && id !== 'delete'),
    );
  });

  it('maps each permission to its pages', () => {
    const v = visibleSections(SERVER_SECTIONS, {
      permissions: Permissions.BAN_MEMBERS,
      isOwner: false,
    });
    expect(ids(v)).toEqual(['members', 'bans', 'leave']);
    const roles = visibleSections(SERVER_SECTIONS, {
      permissions: Permissions.MANAGE_ROLES,
      isOwner: false,
    });
    expect(ids(roles)).toEqual(['members', 'roles', 'leave']);
  });

  it('shows the audit log to whoever may view it', () => {
    const v = visibleSections(SERVER_SECTIONS, {
      permissions: Permissions.VIEW_AUDIT_LOG,
      isOwner: false,
    });
    expect(ids(v)).toEqual(['audit-log', 'leave']);
  });
});

describe('visibleSections (channel and category)', () => {
  it('hides text-only pages on voice channels', () => {
    const v = visibleSections(CHANNEL_SECTIONS, {
      permissions: 0n,
      isOwner: true,
      isTextChannel: false,
    });
    expect(ids(v)).not.toContain('webhooks');
    expect(ids(v)).not.toContain('space');
  });

  it('requires both permissions to delete a category', () => {
    const one = visibleSections(CATEGORY_SECTIONS, {
      permissions: Permissions.MANAGE_CHANNELS,
      isOwner: false,
    });
    expect(ids(one)).toEqual(['overview']);
    const both = visibleSections(CATEGORY_SECTIONS, {
      permissions: Permissions.MANAGE_CHANNELS | Permissions.MANAGE_ROLES,
      isOwner: false,
    });
    expect(ids(both)).toEqual(['overview', 'permissions', 'danger']);
  });

  it('shows a member without channel permissions only Notifications', () => {
    const v = visibleSections(CHANNEL_SECTIONS, {
      permissions: Permissions.CREATE_INVITE,
      isOwner: false,
      isTextChannel: true,
    });
    expect(ids(v)).toEqual(['notifications']);
  });
});

describe('visibleSections (user)', () => {
  it('hides keyboard shortcuts on mobile', () => {
    const v = visibleSections(USER_SECTIONS, {
      permissions: 0n,
      isOwner: false,
      isMobile: true,
    });
    expect(ids(v)).not.toContain('keybinds');
    expect(v).toHaveLength(USER_SECTIONS.length - 1);
  });
});

describe('filterSections', () => {
  it('returns everything for an empty query', () => {
    expect(filterSections(SERVER_SECTIONS, '  ')).toHaveLength(
      SERVER_SECTIONS.length,
    );
  });

  it('matches labels, groups and keywords, case-insensitively', () => {
    expect(ids(filterSections(USER_SECTIONS, 'ECHO'))).toEqual(['voice']);
    expect(ids(filterSections(USER_SECTIONS, 'password'))).toEqual([
      'account',
      'security',
    ]);
    expect(ids(filterSections(USER_SECTIONS, 'pronouns'))).toEqual(['profile']);
    expect(ids(filterSections(USER_SECTIONS, 'push to talk'))).toEqual([
      'keybinds',
    ]);
  });

  it('finds account deletion', () => {
    expect(ids(filterSections(USER_SECTIONS, 'delete account'))).toEqual([
      'delete-account',
    ]);
    expect(ids(filterSections(USER_SECTIONS, 'close account'))).toEqual([
      'delete-account',
    ]);
  });

  it('requires every word to match', () => {
    expect(filterSections(USER_SECTIONS, 'echo badge')).toEqual([]);
  });
});

describe('groupSections', () => {
  it('groups consecutive items and keeps order', () => {
    const listed = filterSections(USER_SECTIONS, '');
    const g = groupSections(listed);
    // Delete Account is a danger item, below the groups.
    expect(g.map((x) => x.group)).toEqual([
      'Account',
      'App',
      'Your content',
      undefined,
    ]);
    expect(g.flatMap((x) => ids(x.items))).toEqual(ids(listed));
  });
});

describe('resolveSection', () => {
  it('falls back to the first visible section', () => {
    expect(resolveSection(USER_SECTIONS, 'nope')?.id).toBe('profile');
    expect(resolveSection(USER_SECTIONS, 'voice')?.id).toBe('voice');
    expect(resolveSection([], 'voice')).toBeUndefined();
  });
});

describe('unlisted pages', () => {
  it('open by id', () => {
    expect(resolveSection(USER_SECTIONS, 'about')?.label).toBe('About');
  });

  it('are left out of the nav until a search finds them', () => {
    expect(ids(filterSections(USER_SECTIONS, ''))).not.toContain('about');
    expect(ids(filterSections(USER_SECTIONS, 'version'))).toEqual(['about']);
    expect(ids(filterSections(USER_SECTIONS, 'update'))).toEqual(['about']);
  });
});
