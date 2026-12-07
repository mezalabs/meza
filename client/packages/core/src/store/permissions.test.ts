import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  hasAllPermissions,
  hasAnyPermission,
  hasPermission,
  PERMISSION_INFO,
  PERMISSIONS_BY_CATEGORY,
  Permissions,
} from './permissions.ts';

describe('permission bits', () => {
  it('ALL_PERMISSIONS is every generated bit', () => {
    const union = Object.values(Permissions).reduce((a, v) => a | v, 0n);
    expect(ALL_PERMISSIONS).toBe(union);
    expect(Permissions.MANAGE_REPORTS).toBe(1n << 30n);
  });

  it('lists every permission in exactly one matching UI category', () => {
    const listed = Object.entries(PERMISSIONS_BY_CATEGORY).flatMap(
      ([category, keys]) =>
        keys.map((key) => {
          expect(PERMISSION_INFO[key].category).toBe(category);
          return key;
        }),
    );
    expect([...listed].sort()).toEqual(Object.keys(Permissions).sort());
  });
});

describe('permission checks', () => {
  const kickBan = Permissions.KICK_MEMBERS | Permissions.BAN_MEMBERS;

  it('hasAllPermissions needs every bit', () => {
    expect(hasAllPermissions(kickBan, kickBan)).toBe(true);
    expect(hasAllPermissions(Permissions.KICK_MEMBERS, kickBan)).toBe(false);
  });

  it('hasAnyPermission needs one bit', () => {
    expect(hasAnyPermission(Permissions.KICK_MEMBERS, kickBan)).toBe(true);
    expect(hasAnyPermission(Permissions.MANAGE_ROLES, kickBan)).toBe(false);
  });

  it('hasPermission treats a mask as all of it', () => {
    expect(hasPermission(Permissions.KICK_MEMBERS, kickBan)).toBe(false);
    expect(hasPermission(kickBan, Permissions.BAN_MEMBERS)).toBe(true);
  });

  it('administrator grants everything, an empty mask nothing', () => {
    expect(hasAllPermissions(Permissions.ADMINISTRATOR, kickBan)).toBe(true);
    expect(hasAnyPermission(Permissions.ADMINISTRATOR, kickBan)).toBe(true);
    expect(hasAllPermissions(ALL_PERMISSIONS, 0n)).toBe(false);
    expect(hasAnyPermission(ALL_PERMISSIONS, 0n)).toBe(false);
  });
});
