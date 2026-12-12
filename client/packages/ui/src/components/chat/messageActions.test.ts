import { describe, expect, it } from 'vitest';
import { messageActions } from './messageActions.ts';

const base = {
  isOwn: false,
  isSystem: false,
  inServer: true,
  canManageMessages: false,
};

describe('messageActions', () => {
  it('lets the author edit, pin and delete their own message', () => {
    expect(messageActions({ ...base, isOwn: true })).toEqual({
      canEdit: true,
      canPin: true,
      canDelete: true,
      canReport: false,
    });
  });

  it('offers only Report on someone else’s message without Manage Messages', () => {
    expect(messageActions(base)).toEqual({
      canEdit: false,
      canPin: false,
      canDelete: false,
      canReport: true,
    });
  });

  it('lets a moderator pin and delete, but not edit, someone else’s message', () => {
    expect(messageActions({ ...base, canManageMessages: true })).toEqual({
      canEdit: false,
      canPin: true,
      canDelete: true,
      canReport: true,
    });
  });

  it('lets anyone in a DM pin, but only the author delete', () => {
    const dm = { ...base, inServer: false };
    expect(messageActions(dm)).toMatchObject({
      canPin: true,
      canDelete: false,
    });
    // Manage Messages means nothing outside a server.
    expect(messageActions({ ...dm, canManageMessages: true })).toMatchObject({
      canDelete: false,
    });
  });

  it('never offers Edit or Report on a system message', () => {
    expect(
      messageActions({ ...base, isSystem: true, canManageMessages: true }),
    ).toEqual({
      canEdit: false,
      canPin: true,
      canDelete: true,
      canReport: false,
    });
  });
});
