import {
  assignableRoles,
  canModerate,
  canSetRoles,
  hasPermission,
  memberStanding,
  Permissions,
  type RoleLike,
} from '@meza/core';
import type { RoleChoice, ServerFacts } from './user.ts';

export interface NamedRole extends RoleLike {
  name: string;
  color?: string;
}

/**
 * What the viewer may do to a member, from the same inputs the server uses:
 * roles and positions for kick, ban, timeout and roles
 * (server/cmd/chat/service_moderation.go), plus @everyone for nicknames,
 * which the server resolves with it (service_members.go UpdateMember).
 */
export function userServerFacts({
  serverId,
  ownerId,
  viewerId,
  viewerRoleIds,
  targetId,
  targetRoleIds,
  targetTimedOutUntil,
  roles,
  now = Date.now(),
}: {
  serverId: string;
  ownerId: string | undefined;
  viewerId: string;
  viewerRoleIds: readonly string[];
  targetId: string;
  targetRoleIds: readonly string[];
  /** Milliseconds since the epoch; undefined when not timed out. */
  targetTimedOutUntil?: number;
  roles: readonly NamedRole[];
  now?: number;
}): ServerFacts {
  const self = viewerId === targetId;
  const actor = memberStanding({
    serverId,
    userId: viewerId,
    ownerId,
    roleIds: viewerRoleIds,
    roles,
  });
  const target = memberStanding({
    serverId,
    userId: targetId,
    ownerId,
    roleIds: targetRoleIds,
    roles,
  });

  // Nicknames are the one moderation check where @everyone counts: the server
  // resolves them with it. The owner's standing already holds every bit.
  const everyone = roles.find((r) => r.id === serverId)?.permissions ?? 0n;
  const withEveryone = { ...actor, permissions: actor.permissions | everyone };
  const canNickname = self
    ? hasPermission(withEveryone.permissions, Permissions.CHANGE_NICKNAME)
    : canModerate(withEveryone, target, Permissions.MANAGE_NICKNAMES, {
        self,
      });

  let roleChoices: RoleChoice[] | null = null;
  if (canSetRoles(actor, target, { self })) {
    const allowed = new Set(
      assignableRoles(actor, roles, serverId).map((r) => r.id),
    );
    const has = new Set(targetRoleIds);
    roleChoices = roles
      .filter((r) => r.id !== serverId)
      .sort((a, b) => b.position - a.position)
      .map((r) => ({
        id: r.id,
        name: r.name,
        color: r.color,
        checked: has.has(r.id),
        disabledReason: allowed.has(r.id)
          ? undefined
          : r.position >= actor.position
            ? 'Above your highest role'
            : "Grants permissions you don't have",
      }));
  }

  return {
    canNickname,
    roles: roleChoices,
    canTimeout: canModerate(actor, target, Permissions.TIMEOUT_MEMBERS, {
      self,
    }),
    isTimedOut: targetTimedOutUntil !== undefined && targetTimedOutUntil > now,
    canKick: canModerate(actor, target, Permissions.KICK_MEMBERS, { self }),
    canBan: canModerate(actor, target, Permissions.BAN_MEMBERS, { self }),
  };
}
