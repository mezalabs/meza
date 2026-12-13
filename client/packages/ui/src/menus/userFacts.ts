import {
  canModerate,
  canSetRoles,
  hasPermission,
  memberStanding,
  Permissions,
  type RoleLike,
  roleAssignBlock,
  unassignableHeldRole,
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
    // The server checks every role the target holds, not only the one being
    // toggled: one they hold that the viewer couldn't assign blocks them all.
    const blocker = unassignableHeldRole(actor, targetRoleIds, roles, serverId);
    const has = new Set(targetRoleIds);
    roleChoices = roles
      .filter((r) => r.id !== serverId)
      .sort((a, b) => b.position - a.position)
      .map((r) => {
        const block = roleAssignBlock(actor, r);
        return {
          id: r.id,
          name: r.name,
          color: r.color,
          checked: has.has(r.id),
          disabledReason:
            block === 'position'
              ? 'Above your highest role'
              : block === 'permissions'
                ? "Grants permissions you don't have"
                : blocker
                  ? `They have ${blocker.name}, which you can't assign`
                  : undefined,
        };
      });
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
