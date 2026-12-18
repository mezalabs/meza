import { Permissions } from '@meza/core';
import { describe, expect, it } from 'vitest';
import {
  hasElevatedPermissions,
  selfAssignableToSend,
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

describe('selfAssignableToSend', () => {
  const base = { blocked: false, permissionsChanged: false };

  it('leaves a stored value alone that the caller cannot change', () => {
    // A moderator opening a role with permissions they lack.
    expect(
      selfAssignableToSend({
        ...base,
        stored: true,
        chosen: true,
        blocked: true,
      }),
    ).toBeUndefined();
  });

  it('sends a value the caller toggled', () => {
    expect(selfAssignableToSend({ ...base, stored: false, chosen: true })).toBe(
      true,
    );
    expect(selfAssignableToSend({ ...base, stored: true, chosen: false })).toBe(
      false,
    );
  });

  it('turns it off when new permissions block it', () => {
    expect(
      selfAssignableToSend({
        stored: true,
        chosen: true,
        blocked: true,
        permissionsChanged: true,
      }),
    ).toBe(false);
  });

  it('never sends true for a blocked role', () => {
    expect(
      selfAssignableToSend({
        stored: false,
        chosen: true,
        blocked: true,
        permissionsChanged: true,
      }),
    ).toBe(false);
  });
});
