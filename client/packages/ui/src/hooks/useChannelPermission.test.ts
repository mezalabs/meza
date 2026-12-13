import { describe, expect, it } from 'vitest';
import { serverWidePermissions } from './useChannelPermission.ts';

const SERVER = 'S';
const roles = [
  { id: SERVER, permissions: 0b001n }, // @everyone
  { id: 'mod', permissions: 0b010n },
  { id: 'other', permissions: 0b100n },
];

describe('serverWidePermissions', () => {
  it('counts @everyone for a member with no roles', () => {
    expect(serverWidePermissions(SERVER, roles, [])).toBe(0b001n);
  });

  it('adds the roles the member holds, and no others', () => {
    expect(serverWidePermissions(SERVER, roles, ['mod'])).toBe(0b011n);
  });

  it('is nothing without roles loaded', () => {
    expect(serverWidePermissions(SERVER, [], ['mod'])).toBe(0n);
  });
});
