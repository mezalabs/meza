import { Permissions } from '@meza/core';
import { describe, expect, it } from 'vitest';
import {
  hasElevatedPermissions,
  selfAssignBlockReason,
} from './settingsRoles.ts';

const P = Permissions;

describe('selfAssignBlockReason', () => {
  it('blocks Administrator roles, even for the owner', () => {
    expect(selfAssignBlockReason(P.ADMINISTRATOR, 0n, true)).toBe('admin');
    expect(
      selfAssignBlockReason(
        P.ADMINISTRATOR | P.SEND_MESSAGES,
        P.ADMINISTRATOR,
        false,
      ),
    ).toBe('admin');
  });

  it('blocks roles holding permissions a non-owner lacks', () => {
    expect(selfAssignBlockReason(P.BAN_MEMBERS, P.MANAGE_ROLES, false)).toBe(
      'exceeds',
    );
  });

  it('allows roles within the caller permissions', () => {
    expect(
      selfAssignBlockReason(
        P.SEND_MESSAGES,
        P.MANAGE_ROLES | P.SEND_MESSAGES,
        false,
      ),
    ).toBeNull();
    expect(selfAssignBlockReason(0n, 0n, false)).toBeNull();
  });

  it('treats a caller with Administrator as holding everything', () => {
    expect(
      selfAssignBlockReason(P.BAN_MEMBERS, P.ADMINISTRATOR, false),
    ).toBeNull();
  });

  it('lets the owner allow any non-admin role', () => {
    expect(selfAssignBlockReason(P.BAN_MEMBERS, 0n, true)).toBeNull();
  });
});

describe('hasElevatedPermissions', () => {
  it('flags moderation and management permissions', () => {
    expect(hasElevatedPermissions(P.KICK_MEMBERS)).toBe(true);
    expect(hasElevatedPermissions(P.MANAGE_SERVER | P.SEND_MESSAGES)).toBe(
      true,
    );
  });

  it('ignores everyday permissions', () => {
    expect(hasElevatedPermissions(P.SEND_MESSAGES | P.CONNECT | P.SPEAK)).toBe(
      false,
    );
    expect(hasElevatedPermissions(0n)).toBe(false);
  });
});
