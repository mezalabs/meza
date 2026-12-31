import { describe, expect, it } from 'vitest';
import { arrange } from './layout.ts';
import {
  type ChannelMenuFacts,
  categoryMenu,
  channelMenu,
  dmMenu,
  muteMs,
  type NotificationFacts,
  notificationEntries,
  serverMenu,
} from './sidebar.ts';
import type { MenuEntry } from './types.ts';

const ids = (entries: MenuEntry[]) =>
  arrange(entries).map((r) => (r.type === 'separator' ? '—' : r.entry.id));

const notif: NotificationFacts = {
  noun: 'channel',
  muted: false,
  muteDurations: [
    { label: 'For 1 hour', ms: 3_600_000 },
    { label: 'Until I turn it back on', ms: 0 },
  ],
};
const levels = [
  { value: 'all', label: 'All messages' },
  { value: 'mentions', label: 'Only @mentions' },
  { value: 'nothing', label: 'Nothing' },
];

describe('notificationEntries', () => {
  it('Mute with durations while unmuted', () => {
    const [mute] = notificationEntries(notif);
    expect(mute).toMatchObject({ kind: 'submenu', label: 'Mute channel' });
    expect(mute?.kind === 'submenu' && mute.entries.map((e) => e.id)).toEqual([
      'mute:3600000',
      'mute:0',
    ]);
  });

  it('Unmute, with how long, while muted', () => {
    expect(
      notificationEntries({ ...notif, muted: true, mutedHint: 'Muted · 1h' }),
    ).toEqual([
      expect.objectContaining({
        id: 'unmute',
        label: 'Unmute channel',
        hint: 'Muted · 1h',
      }),
    ]);
  });

  it('Notifications: inherit first, the current level checked', () => {
    const [, level] = notificationEntries({
      ...notif,
      level: {
        own: 'mentions',
        inheritLabel: 'Use category default',
        inheritedLabel: 'All messages',
        levels,
      },
    });
    expect(level).toMatchObject({ hint: 'Only @mentions' });
    if (level?.kind !== 'submenu') throw new Error('not a submenu');
    expect(
      arrange(level.entries).map((r) =>
        r.type === 'separator'
          ? '—'
          : `${r.entry.id}${r.entry.kind === 'check' && r.entry.checked ? '*' : ''}`,
      ),
    ).toEqual([
      'level:inherit',
      '—',
      'level:all',
      'level:mentions*',
      'level:nothing',
    ]);
  });

  it('mute ids carry their duration', () => {
    expect(muteMs('mute:3600000')).toBe(3_600_000);
    expect(muteMs('mute:0')).toBe(0);
    expect(muteMs('unmute')).toBeNull();
  });
});

describe('channelMenu', () => {
  const base: ChannelMenuFacts = {
    unread: false,
    canInvite: false,
    canOpenSettings: true,
    canManage: false,
    isPrivate: false,
    canSplit: false,
    categories: [
      { id: 'g1', name: 'Alpha' },
      { id: 'g2', name: 'Beta' },
    ],
    groupId: 'g1',
    devMode: false,
  };

  it('a member: notifications and settings', () => {
    expect(ids(channelMenu({ ...base, notifications: notif }))).toEqual([
      'mute',
      '—',
      'settings',
    ]);
  });

  it('a voice channel the user is not in: Join Voice first', () => {
    expect(ids(channelMenu({ ...base, canJoinVoice: true }))[0]).toBe(
      'join-voice',
    );
    expect(ids(channelMenu(base))).not.toContain('join-voice');
  });

  it('a channel outside a server: nothing to manage', () => {
    expect(ids(channelMenu({ ...base, canOpenSettings: false }))).toEqual([]);
  });

  it('a manager in a category: everything, Move to elsewhere', () => {
    const entries = channelMenu({
      ...base,
      unread: true,
      notifications: notif,
      canInvite: true,
      canManage: true,
      isPrivate: true,
      canSplit: true,
      devMode: true,
    });
    expect(ids(entries)).toEqual([
      'mark-read',
      '—',
      'split',
      '—',
      'mute',
      '—',
      'invite',
      'settings',
      'members',
      'move',
      '—',
      'copy-id',
      '—',
      'delete',
    ]);
    const move = entries.find((e) => e.id === 'move');
    expect(move?.kind === 'submenu' && ids(move.entries)).toEqual([
      'move:g2',
      '—',
      'move:',
    ]);
  });

  it('an uncategorised channel can go to any category, not to "none"', () => {
    const move = channelMenu({ ...base, canManage: true, groupId: '' }).find(
      (e) => e.id === 'move',
    );
    expect(move?.kind === 'submenu' && ids(move.entries)).toEqual([
      'move:g1',
      'move:g2',
    ]);
  });

  it('Manage Members only for a private channel', () => {
    expect(ids(channelMenu({ ...base, canManage: true }))).not.toContain(
      'members',
    );
  });
});

describe('categoryMenu', () => {
  it('a member', () => {
    expect(
      ids(
        categoryMenu({
          notifications: { ...notif, noun: 'category' },
          canManage: false,
          canOpenSettings: false,
          devMode: false,
        }),
      ),
    ).toEqual(['mute']);
  });

  it('Manage Roles alone opens settings but adds no channels', () => {
    expect(
      ids(
        categoryMenu({
          notifications: { ...notif, noun: 'category' },
          canManage: false,
          canOpenSettings: true,
          devMode: false,
        }),
      ),
    ).toEqual(['mute', '—', 'settings']);
  });

  it('a manager', () => {
    expect(
      ids(
        categoryMenu({
          notifications: { ...notif, noun: 'category' },
          canManage: true,
          canOpenSettings: true,
          devMode: false,
        }),
      ),
    ).toEqual(['mute', '—', 'create-channel', 'settings', '—', 'delete']);
  });
});

describe('serverMenu', () => {
  const s = {
    notifications: { ...notif, noun: 'server' },
    canInvite: false,
    canOpenSettings: false,
    devMode: false,
  };

  it('a member can leave', () => {
    expect(ids(serverMenu(s))).toEqual([
      'mute',
      'notification-settings',
      '—',
      'leave',
    ]);
  });

  // The owner is offered Leave too: it explains they must transfer or delete
  // first (SidebarMenus opens that settings page for them).
  it('an admin gets settings and invites, and Leave last', () => {
    expect(
      ids(serverMenu({ ...s, canInvite: true, canOpenSettings: true })),
    ).toEqual([
      'invite',
      '—',
      'mute',
      'notification-settings',
      '—',
      'settings',
      '—',
      'leave',
    ]);
  });

  it('a federated server has no notification items', () => {
    expect(ids(serverMenu({ ...s, notifications: undefined }))).toEqual([
      'leave',
    ]);
  });
});

describe('dmMenu', () => {
  it('Mark as Read and Mute conversation', () => {
    expect(
      ids(
        dmMenu({
          unread: true,
          notifications: { ...notif, noun: 'conversation' },
          devMode: false,
        }),
      ),
    ).toEqual(['mark-read', '—', 'mute']);
  });
});
