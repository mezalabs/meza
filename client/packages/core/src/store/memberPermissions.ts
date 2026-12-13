import { ALL_PERMISSIONS, hasPermission, Permissions } from './permissions.ts';

/**
 * Server-level standing of a member, for gating moderation in menus. Mirrors
 * the server's requirePermission and getEffectivePosition
 * (server/cmd/chat/service.go, service_moderation.go): the owner has every
 * permission and outranks everyone; anyone else has the union of their own
 * roles and the highest of their positions. @everyone (id = serverId) is not
 * one of a member's roles there, so it counts for neither.
 *
 * Channel-scoped permissions (Manage Messages in one channel, say) need the
 * channel's overrides, which only the server has: ask GetEffectivePermissions.
 */
export interface Standing {
  isOwner: boolean;
  permissions: bigint;
  /** Infinity for the owner, 0 for a member with no roles. */
  position: number;
}

export interface RoleLike {
  id: string;
  permissions: bigint;
  position: number;
}

export function memberStanding({
  serverId,
  userId,
  ownerId,
  roleIds,
  roles,
}: {
  serverId: string;
  userId: string;
  ownerId: string | undefined;
  roleIds: readonly string[];
  roles: readonly RoleLike[];
}): Standing {
  if (userId === ownerId) {
    return { isOwner: true, permissions: ALL_PERMISSIONS, position: Infinity };
  }
  const mine = new Set(roleIds);
  let permissions = 0n;
  let position = 0;
  for (const role of roles) {
    if (role.id === serverId || !mine.has(role.id)) continue;
    permissions |= role.permissions;
    if (role.position > position) position = role.position;
  }
  return { isOwner: false, permissions, position };
}

/** Whether `actor` may use `perm` on `target`: kick, ban, nickname, timeout. */
export function canModerate(
  actor: Standing,
  target: Standing,
  perm: bigint,
  { self }: { self: boolean },
): boolean {
  if (self || target.isOwner) return false;
  return (
    hasPermission(actor.permissions, perm) && actor.position > target.position
  );
}

/**
 * Why `actor` couldn't assign `role`, or undefined when they could: it must be
 * below the actor's highest role and grant nothing the actor lacks. The owner
 * may assign any role.
 */
export function roleAssignBlock(
  actor: Standing,
  role: RoleLike,
): 'position' | 'permissions' | undefined {
  if (actor.isOwner) return undefined;
  if (role.position >= actor.position) return 'position';
  const own = hasPermission(actor.permissions, Permissions.ADMINISTRATOR)
    ? ALL_PERMISSIONS
    : actor.permissions;
  return (role.permissions & ~own) === 0n ? undefined : 'permissions';
}

/**
 * Roles `actor` may give or take away. @everyone is never one of them.
 *
 * The server's rule in SetMemberRoles (service_moderation.go) is about the
 * member, not one role: every role they hold and every role in the new set
 * must pass roleAssignBlock. So while the target holds one that doesn't
 * (see unassignableHeldRole), none of these can be changed on them.
 */
export function assignableRoles<R extends RoleLike>(
  actor: Standing,
  roles: readonly R[],
  serverId: string,
): R[] {
  return roles.filter(
    (r) => r.id !== serverId && roleAssignBlock(actor, r) === undefined,
  );
}

/**
 * The highest of the target's roles that `actor` couldn't assign, if any.
 * While there is one, the server refuses every change to the target's roles.
 */
export function unassignableHeldRole<R extends RoleLike>(
  actor: Standing,
  targetRoleIds: readonly string[],
  roles: readonly R[],
  serverId: string,
): R | undefined {
  const held = new Set(targetRoleIds);
  let worst: R | undefined;
  for (const r of roles) {
    if (r.id === serverId || !held.has(r.id)) continue;
    if (roleAssignBlock(actor, r) === undefined) continue;
    if (!worst || r.position > worst.position) worst = r;
  }
  return worst;
}

/**
 * Whether `actor` may change `target`'s roles at all. The server refuses the
 * owner's roles to anyone else, and a member's own roles to anyone but the
 * owner.
 */
export function canSetRoles(
  actor: Standing,
  target: Standing,
  { self }: { self: boolean },
): boolean {
  if (!hasPermission(actor.permissions, Permissions.MANAGE_ROLES)) return false;
  if (self) return actor.isOwner;
  return !target.isOwner;
}
