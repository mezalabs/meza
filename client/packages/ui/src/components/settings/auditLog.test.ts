import { Permissions } from '@meza/core';
import { describe, expect, it } from 'vitest';
import {
  type AuditEntryLike,
  type AuditNames,
  bitsOf,
  describeAuditEntry,
  parseAuditMetadata,
  permissionNames,
} from './auditLog.ts';

const names: AuditNames = {
  serverId: 'srv',
  user: (id) => ({ alice: 'Alice', bob: 'Bob', carol: 'Carol' })[id] ?? id,
  role: (id) => ({ mod: 'Moderator', srv: '@everyone' })[id],
  channel: (id) => ({ gen: 'general' })[id],
  category: (id) => ({ info: 'Info' })[id],
};

function entry(
  action: string,
  fields: Partial<AuditEntryLike> & { meta?: unknown } = {},
): AuditEntryLike {
  return {
    action,
    actorId: 'alice',
    targetId: 'bob',
    targetType: 'user',
    metadata: fields.meta === undefined ? '' : JSON.stringify(fields.meta),
    ...fields,
  };
}

describe('describeAuditEntry', () => {
  it('names who did what to whom', () => {
    expect(describeAuditEntry(entry('member.kick'), names).summary).toBe(
      'Alice kicked Bob',
    );
    const ban = describeAuditEntry(
      entry('member.ban', { meta: { options: { reason: 'spam' } } }),
      names,
    );
    expect(ban.summary).toBe('Alice banned Bob');
    expect(ban.details).toEqual(['Reason: spam']);
  });

  it('describes permission override changes on a channel', () => {
    const d = describeAuditEntry(
      entry('channel.override_update', {
        actorId: 'carol',
        targetId: 'gen',
        targetType: 'channel',
        meta: {
          target_name: 'general',
          options: { role_id: 'srv' },
          changes: [
            { key: 'deny', old: null, new: String(Permissions.SEND_MESSAGES) },
          ],
        },
      }),
      names,
    );
    expect(d.summary).toBe(
      'Carol changed #general’s permissions for @everyone',
    );
    expect(d.details).toEqual(['Denied: Send Messages']);
  });

  it('shows granted and revoked permissions on a role', () => {
    const d = describeAuditEntry(
      entry('role.update', {
        targetId: 'mod',
        targetType: 'role',
        meta: {
          changes: [
            { key: 'name', old: 'Mods', new: 'Moderator' },
            {
              key: 'permissions',
              old: String(Permissions.KICK_MEMBERS),
              new: String(Permissions.BAN_MEMBERS),
            },
          ],
        },
      }),
      names,
    );
    expect(d.summary).toBe('Alice updated the role @Moderator');
    expect(d.details).toEqual([
      'Name: “Mods” → “Moderator”',
      'Permissions: granted Ban Members; revoked Kick Members',
    ]);
  });

  it('falls back to the name an entry kept once its target is gone', () => {
    const d = describeAuditEntry(
      entry('role.delete', {
        targetId: 'gone',
        targetType: 'role',
        meta: { target_name: 'Helpers' },
      }),
      names,
    );
    expect(d.summary).toBe('Alice deleted the role @Helpers');
    expect(
      describeAuditEntry(
        entry('channel.delete', { targetId: 'gone', targetType: 'channel' }),
        names,
      ).summary,
    ).toBe('Alice deleted #deleted-channel');
  });

  it('says so when the moderator’s account is gone', () => {
    expect(
      describeAuditEntry(entry('member.unban', { actorId: '' }), names).summary,
    ).toBe('A deleted user unbanned Bob');
  });

  it('describes member role changes', () => {
    const gave = describeAuditEntry(
      entry('member.roles_update', {
        meta: {
          options: { added: [{ id: 'mod', name: 'Mods' }], removed: [] },
        },
      }),
      names,
    );
    expect(gave.summary).toBe('Alice gave Bob @Moderator');
    const both = describeAuditEntry(
      entry('member.roles_update', {
        meta: {
          options: {
            added: [{ id: 'mod', name: 'Mods' }],
            removed: [
              { id: 'x', name: 'Helpers' },
              { id: 'y', name: '' },
            ],
          },
        },
      }),
      names,
    );
    expect(both.summary).toBe('Alice changed Bob’s roles');
    expect(both.details).toEqual([
      'Added: @Moderator',
      'Removed: @Helpers, @deleted role',
    ]);
  });

  it('describes a moderator deleting a message, without its content', () => {
    const d = describeAuditEntry(
      entry('message.delete', {
        meta: { options: { channel_id: 'gen', message_id: 'm1' } },
      }),
      names,
    );
    expect(d.summary).toBe('Alice deleted a message by Bob in #general');
    expect(d.details).toEqual([]);
  });

  it('names a private channel the reader can’t see as such', () => {
    const d = describeAuditEntry(
      entry('channel.member_add', {
        meta: { options: { private_channel: true } },
      }),
      names,
    );
    expect(d.summary).toBe('Alice added Bob to a private channel');
  });

  it('shows values that are only marked as changed', () => {
    const d = describeAuditEntry(
      entry('server.update', {
        targetId: 'srv',
        targetType: 'server',
        meta: {
          changes: [
            { key: 'icon', old: null, new: null },
            { key: 'onboarding_enabled', old: false, new: true },
          ],
        },
      }),
      names,
    );
    expect(d.summary).toBe('Alice updated the server settings');
    expect(d.details).toEqual(['Icon changed', 'Onboarding: off → on']);
  });

  it('names a created channel in its summary', () => {
    const d = describeAuditEntry(
      entry('channel.create', {
        targetId: 'gen',
        targetType: 'channel',
        meta: {
          changes: [{ key: 'type', old: null, new: 2 }],
        },
      }),
      names,
    );
    expect(d.summary).toBe('Alice created #general');
    expect(d.details).toEqual(['Type: voice']);
  });

  it('shows an action it doesn’t know by its name', () => {
    expect(describeAuditEntry(entry('thing.future'), names).summary).toBe(
      'Alice: thing.future',
    );
  });
});

describe('parseAuditMetadata', () => {
  it('tolerates empty and malformed metadata', () => {
    expect(parseAuditMetadata('')).toEqual({});
    expect(parseAuditMetadata('{nope')).toEqual({});
    expect(parseAuditMetadata('3')).toEqual({});
  });
});

describe('permissionNames', () => {
  it('names each bit, ignoring junk', () => {
    expect(
      permissionNames(
        bitsOf(String(Permissions.KICK_MEMBERS | Permissions.BAN_MEMBERS)),
      ),
    ).toEqual(['Kick Members', 'Ban Members']);
    expect(permissionNames(bitsOf('not a number'))).toEqual([]);
  });
});
