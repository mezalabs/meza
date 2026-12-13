import { describe, expect, it } from 'vitest';
import {
  assignableRoles,
  canModerate,
  canSetRoles,
  memberStanding,
} from './memberPermissions.ts';
import { ALL_PERMISSIONS, Permissions as P } from './permissions.ts';

const S = 'srv';
const roles = [
  { id: S, permissions: P.KICK_MEMBERS, position: 0 }, // @everyone
  { id: 'admin', permissions: P.ADMINISTRATOR, position: 3 },
  { id: 'mod', permissions: P.KICK_MEMBERS | P.MANAGE_ROLES, position: 2 },
  { id: 'helper', permissions: P.KICK_MEMBERS, position: 1 },
  { id: 'banner', permissions: P.BAN_MEMBERS, position: 1 },
];
const as = (userId: string, roleIds: string[]) =>
  memberStanding({ serverId: S, userId, ownerId: 'owner', roleIds, roles });

describe('memberStanding', () => {
  it('gives the owner everything and the top position', () => {
    expect(as('owner', [])).toEqual({
      isOwner: true,
      permissions: ALL_PERMISSIONS,
      position: Infinity,
    });
  });

  it('unions the member’s own roles, leaving out @everyone as the server does', () => {
    const s = as('u', [S, 'helper', 'banner']);
    expect(s.permissions).toBe(P.KICK_MEMBERS | P.BAN_MEMBERS);
    expect(s.position).toBe(1);
    expect(as('u', [S]).permissions).toBe(0n);
  });
});

describe('canModerate', () => {
  const mod = as('m', ['mod']);
  it('needs the permission and a higher position', () => {
    expect(
      canModerate(mod, as('u', ['helper']), P.KICK_MEMBERS, { self: false }),
    ).toBe(true);
    expect(
      canModerate(mod, as('u', ['mod']), P.KICK_MEMBERS, { self: false }),
    ).toBe(false);
    expect(canModerate(mod, as('u', []), P.BAN_MEMBERS, { self: false })).toBe(
      false,
    );
  });
  it('never acts on the owner or on oneself', () => {
    expect(
      canModerate(mod, as('owner', []), P.KICK_MEMBERS, { self: false }),
    ).toBe(false);
    expect(
      canModerate(as('owner', []), as('owner', []), P.KICK_MEMBERS, {
        self: true,
      }),
    ).toBe(false);
  });
  it('lets an administrator act below their position', () => {
    expect(
      canModerate(as('a', ['admin']), as('u', ['mod']), P.BAN_MEMBERS, {
        self: false,
      }),
    ).toBe(true);
  });
});

describe('assignableRoles', () => {
  const ids = (rs: { id: string }[]) => rs.map((r) => r.id);
  it('offers roles below the actor that grant nothing the actor lacks', () => {
    // mod has Kick and Manage Roles: helper (Kick) yes, banner (Ban) no.
    expect(ids(assignableRoles(as('m', ['mod']), roles, S))).toEqual([
      'helper',
    ]);
  });
  it('treats Administrator as every permission', () => {
    expect(ids(assignableRoles(as('a', ['admin']), roles, S))).toEqual([
      'mod',
      'helper',
      'banner',
    ]);
  });
  it('lets the owner set any role but @everyone', () => {
    expect(ids(assignableRoles(as('owner', []), roles, S))).toEqual([
      'admin',
      'mod',
      'helper',
      'banner',
    ]);
  });
});

describe('canSetRoles', () => {
  const mod = as('m', ['mod']);
  it('needs Manage Roles', () => {
    expect(canSetRoles(as('h', ['helper']), as('u', []), { self: false })).toBe(
      false,
    );
    expect(canSetRoles(mod, as('u', []), { self: false })).toBe(true);
  });
  it('refuses the owner’s roles, and one’s own roles to all but the owner', () => {
    expect(canSetRoles(mod, as('owner', []), { self: false })).toBe(false);
    expect(canSetRoles(mod, mod, { self: true })).toBe(false);
    expect(canSetRoles(as('owner', []), as('owner', []), { self: true })).toBe(
      true,
    );
  });
});
