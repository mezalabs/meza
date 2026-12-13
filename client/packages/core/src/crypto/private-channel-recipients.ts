/**
 * Who a private channel's key may be wrapped for, decided on this device.
 *
 * The server checks every envelope recipient against its channel access rule
 * (server/internal/store/channel_permission_store.go, HasChannelAccess). The
 * client applies the same rule to what it knows locally before it wraps, so a
 * server that lists the wrong people still can't get a private channel's key
 * out of this client: channel members, the server owner and administrators.
 * Overrides and timeouts that grant ViewChannel don't count.
 *
 * What the client knows can be incomplete (members load in pages), so this
 * can refuse someone the server would allow. Such a user still gets the key
 * on demand, through a key request answered by a client that knows them.
 */

import { Permissions } from '../store/permissions.ts';

export interface PrivateChannelAccess {
  /** Channel members, from ListChannelMembers. */
  memberIds: ReadonlySet<string>;
  ownerId: string | undefined;
  /** The @everyone role's permissions (its ID is the server ID). */
  everyonePermissions: bigint;
  /** Role ID → permissions, for the server's roles. */
  rolePermissions: ReadonlyMap<string, bigint>;
  /** User ID → role IDs, for the server members this client has loaded. */
  memberRoles: ReadonlyMap<string, readonly string[]>;
}

export function mayHoldPrivateChannelKey(
  userId: string,
  access: PrivateChannelAccess,
): boolean {
  if (access.memberIds.has(userId) || userId === access.ownerId) return true;
  const isAdmin = (perms: bigint) => (perms & Permissions.ADMINISTRATOR) !== 0n;
  if (isAdmin(access.everyonePermissions)) return true;
  const roleIds = access.memberRoles.get(userId) ?? [];
  return roleIds.some((id) => isAdmin(access.rolePermissions.get(id) ?? 0n));
}
