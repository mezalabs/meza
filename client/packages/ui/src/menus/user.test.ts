import { Permissions } from '@meza/core';
import { describe, expect, it } from 'vitest';
import { arrange } from './layout.ts';
import {
  type ServerFacts,
  timeoutSeconds,
  type UserMenuFacts,
  userMenu,
} from './user.ts';
import { type NamedRole, userServerFacts } from './userFacts.ts';

const base: UserMenuFacts = {
  isSelf: false,
  relationship: 'none',
  isBlocked: false,
  devMode: false,
};
const noPowers: ServerFacts = {
  canNickname: false,
  roles: null,
  canTimeout: false,
  isTimedOut: false,
  canKick: false,
  canBan: false,
};
const shown = (f: Partial<UserMenuFacts>) =>
  arrange(userMenu({ ...base, ...f })).map((r) =>
    r.type === 'separator' ? '—' : r.entry.id,
  );

describe('userMenu', () => {
  it('someone else, outside a server', () => {
    expect(shown({})).toEqual([
      'profile',
      'message',
      '—',
      'friend-add',
      '—',
      'block',
      'report',
    ]);
  });

  it('yourself: profile, and a nickname where allowed', () => {
    expect(shown({ isSelf: true })).toEqual(['profile']);
    expect(
      shown({ isSelf: true, server: { ...noPowers, canNickname: true } }),
    ).toEqual(['profile', '—', 'nickname']);
  });

  it('friendship follows the relationship', () => {
    expect(shown({ relationship: 'friends' })).toContain('friend-remove');
    expect(shown({ relationship: 'outgoing' })).toContain('friend-cancel');
    const incoming = shown({ relationship: 'incoming' });
    expect(incoming).toContain('friend-accept');
    expect(incoming).toContain('friend-decline');
  });

  it('a blocked user: no Message or friend items, and Unblock', () => {
    const ids = shown({ isBlocked: true, relationship: 'friends' });
    expect(ids).not.toContain('message');
    expect(ids).not.toContain('friend-remove');
    expect(ids).not.toContain('block');
    expect(ids).toContain('unblock');
  });

  it('a moderator with every power', () => {
    expect(
      shown({
        server: {
          canNickname: true,
          roles: [{ id: 'r1', name: 'Mod', checked: false }],
          canTimeout: true,
          isTimedOut: false,
          canKick: true,
          canBan: true,
        },
        devMode: true,
      }),
    ).toEqual([
      'profile',
      'message',
      '—',
      'friend-add',
      '—',
      'nickname',
      'roles',
      'timeout',
      '—',
      'copy-id',
      '—',
      'kick',
      'ban',
      'block',
      'report',
    ]);
  });

  it('a timed-out member offers Remove Timeout instead', () => {
    const ids = shown({
      server: { ...noPowers, canTimeout: true, isTimedOut: true },
    });
    expect(ids).toContain('timeout-remove');
    expect(ids).not.toContain('timeout');
  });

  it('no Roles submenu when there are no roles to show', () => {
    expect(shown({ server: { ...noPowers, roles: [] } })).not.toContain(
      'roles',
    );
  });

  it('timeout ids map to seconds', () => {
    expect(timeoutSeconds('timeout:3600')).toBe(3600);
    expect(timeoutSeconds('kick')).toBeNull();
  });
});

describe('userServerFacts', () => {
  const S = 'srv';
  const P = Permissions;
  const roles: NamedRole[] = [
    { id: S, name: '@everyone', permissions: P.CHANGE_NICKNAME, position: 0 },
    {
      id: 'admin',
      name: 'Admin',
      permissions: P.ADMINISTRATOR,
      position: 4,
    },
    {
      id: 'mod',
      name: 'Mod',
      permissions:
        P.KICK_MEMBERS |
        P.BAN_MEMBERS |
        P.TIMEOUT_MEMBERS |
        P.MANAGE_ROLES |
        P.MANAGE_NICKNAMES,
      position: 3,
    },
    { id: 'helper', name: 'Helper', permissions: P.KICK_MEMBERS, position: 2 },
    {
      id: 'pings',
      name: 'Pings',
      permissions: P.MENTION_EVERYONE,
      position: 1,
    },
  ];
  const facts = (
    viewerRoleIds: string[],
    targetRoleIds: string[],
    extra: Partial<Parameters<typeof userServerFacts>[0]> = {},
  ) =>
    userServerFacts({
      serverId: S,
      ownerId: 'owner',
      viewerId: 'me',
      viewerRoleIds,
      targetId: 'them',
      targetRoleIds,
      roles,
      now: 1000,
      ...extra,
    });

  it('a mod over a helper: everything, roles below them enabled', () => {
    const f = facts(['mod'], ['helper']);
    expect(f).toMatchObject({
      canNickname: true,
      canTimeout: true,
      canKick: true,
      canBan: true,
    });
    expect(f.roles?.map((r) => [r.id, r.checked, r.disabledReason])).toEqual([
      ['admin', false, 'Above your highest role'],
      ['mod', false, 'Above your highest role'],
      ['helper', true, undefined],
      ['pings', false, "Grants permissions you don't have"],
    ]);
  });

  it('a target holding a role the viewer couldn’t assign: no role can change', () => {
    // The server checks the whole new set, which keeps Pings in it.
    const modNoMention = roles.map((r) =>
      r.id === 'mod'
        ? { ...r, permissions: P.KICK_MEMBERS | P.MANAGE_ROLES }
        : r,
    );
    const f = facts(['mod'], ['pings'], { roles: modNoMention });
    expect(f.roles?.map((r) => [r.id, r.checked, r.disabledReason])).toEqual([
      ['admin', false, 'Above your highest role'],
      ['mod', false, 'Above your highest role'],
      ['helper', false, "They have Pings, which you can't assign"],
      ['pings', true, "Grants permissions you don't have"],
    ]);
  });

  it('a target holding a role above the viewer: no role can change', () => {
    const f = facts(['helper', 'pings'], ['helper'], {
      roles: roles.map((r) =>
        r.id === 'pings'
          ? { ...r, permissions: P.MANAGE_ROLES | P.MENTION_EVERYONE }
          : r,
      ),
    });
    // Viewer's highest is helper (2); the target holds helper too.
    expect(f.roles?.find((r) => r.id === 'pings')?.disabledReason).toBe(
      "They have Helper, which you can't assign",
    );
  });

  it('nobody moderates an equal or higher member', () => {
    const f = facts(['mod'], ['mod']);
    expect(f).toMatchObject({
      canNickname: false,
      canTimeout: false,
      canKick: false,
      canBan: false,
    });
  });

  it('nobody moderates the owner, and only the owner sets their roles', () => {
    const f = facts(['admin'], [], { targetId: 'owner' });
    expect(f).toMatchObject({ canKick: false, canBan: false, roles: null });
  });

  it('yourself: nickname from @everyone, no moderation, no roles', () => {
    const f = facts(['mod'], ['mod'], { targetId: 'me' });
    expect(f).toMatchObject({
      canNickname: true,
      canKick: false,
      canTimeout: false,
      roles: null,
    });
  });

  it('the owner may set their own roles, every one enabled', () => {
    const f = facts([], [], { viewerId: 'owner', targetId: 'owner' });
    expect(f.roles?.every((r) => r.disabledReason === undefined)).toBe(true);
  });

  it('a member without powers sees none', () => {
    expect(facts(['pings'], [])).toEqual({
      canNickname: false,
      roles: null,
      canTimeout: false,
      isTimedOut: false,
      canKick: false,
      canBan: false,
    });
  });

  it('timed out only while the timeout is in the future', () => {
    expect(facts([], [], { targetTimedOutUntil: 2000 }).isTimedOut).toBe(true);
    expect(facts([], [], { targetTimedOutUntil: 500 }).isTimedOut).toBe(false);
  });
});
