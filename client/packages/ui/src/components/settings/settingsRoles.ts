import { Permissions } from '@meza/core';

/**
 * Why a role can't be made self-assignable, or null when it can.
 *
 * - `admin`: an Administrator role would let anyone take every permission.
 * - `exceeds`: the role holds permissions the caller lacks; the server
 *   refuses this for non-owners, since it would let them grant themselves
 *   those permissions through onboarding.
 */
export function selfAssignBlockReason(
  rolePermissions: bigint,
  callerPermissions: bigint,
  isOwner: boolean,
): 'admin' | 'exceeds' | null {
  if ((rolePermissions & Permissions.ADMINISTRATOR) !== 0n) return 'admin';
  if (isOwner || (callerPermissions & Permissions.ADMINISTRATOR) !== 0n) {
    return null;
  }
  return (rolePermissions & ~callerPermissions) === 0n ? null : 'exceeds';
}

/**
 * The self-assignable value to send when saving an existing role, or
 * undefined to leave it as stored. A role the caller can't make
 * self-assignable keeps its stored value until they change it, unless new
 * permissions block it, which the server would refuse.
 */
export function selfAssignableToSend({
  stored,
  chosen,
  blocked,
  permissionsChanged,
}: {
  stored: boolean;
  chosen: boolean;
  blocked: boolean;
  permissionsChanged: boolean;
}): boolean | undefined {
  if (chosen !== stored) return chosen && !blocked;
  if (stored && blocked && permissionsChanged) return false;
  return undefined;
}

/** Permissions that let a member act on other members or the server. */
const ELEVATED =
  Permissions.KICK_MEMBERS |
  Permissions.BAN_MEMBERS |
  Permissions.MANAGE_ROLES |
  Permissions.MANAGE_CHANNELS |
  Permissions.MANAGE_MESSAGES |
  Permissions.TIMEOUT_MEMBERS |
  Permissions.MANAGE_SERVER |
  Permissions.MANAGE_WEBHOOKS |
  Permissions.MANAGE_REPORTS |
  Permissions.MUTE_MEMBERS |
  Permissions.DEAFEN_MEMBERS |
  Permissions.MOVE_MEMBERS |
  Permissions.MANAGE_NICKNAMES;

/** Whether a role carries moderation or management permissions. */
export function hasElevatedPermissions(permissions: bigint): boolean {
  return (permissions & ELEVATED) !== 0n;
}
