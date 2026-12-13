import { describe, expect, it } from 'vitest';
import { Permissions } from '../store/permissions.ts';
import {
  mayHoldPrivateChannelKey,
  type PrivateChannelAccess,
} from './private-channel-recipients.ts';

const SERVER = 'srv';
const base: PrivateChannelAccess = {
  memberIds: new Set(['bob']),
  ownerId: 'owner',
  everyonePermissions: Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES,
  rolePermissions: new Map([
    ['admins', Permissions.ADMINISTRATOR],
    ['helpers', Permissions.VIEW_CHANNEL | Permissions.MANAGE_MESSAGES],
  ]),
  memberRoles: new Map<string, string[]>([
    ['frank', ['helpers', 'admins']],
    ['erin', ['helpers']],
    ['charlie', []],
  ]),
};

describe('mayHoldPrivateChannelKey', () => {
  it('allows channel members, the owner and administrators', () => {
    for (const u of ['bob', 'owner', 'frank']) {
      expect(mayHoldPrivateChannelKey(u, base), u).toBe(true);
    }
  });

  it('refuses other server members, whatever ViewChannel they have', () => {
    for (const u of ['charlie', 'erin', 'stranger']) {
      expect(mayHoldPrivateChannelKey(u, base), u).toBe(false);
    }
  });

  it('treats everyone as an administrator when @everyone has Administrator', () => {
    const access = {
      ...base,
      everyonePermissions: base.everyonePermissions | Permissions.ADMINISTRATOR,
    };
    expect(mayHoldPrivateChannelKey('charlie', access)).toBe(true);
  });

  it('refuses everyone but members it knows when it knows nothing else', () => {
    const access: PrivateChannelAccess = {
      memberIds: new Set(['bob']),
      ownerId: undefined,
      everyonePermissions: 0n,
      rolePermissions: new Map(),
      memberRoles: new Map([['frank', ['admins']]]), // role not loaded
    };
    expect(mayHoldPrivateChannelKey('bob', access)).toBe(true);
    expect(mayHoldPrivateChannelKey('frank', access)).toBe(false);
    expect(mayHoldPrivateChannelKey(SERVER, access)).toBe(false);
  });
});
