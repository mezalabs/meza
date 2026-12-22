import { useAuthStore, useRoleStore } from '@meza/core';
import { useDisplayColor } from '../../hooks/useDisplayColor.ts';
import { useFoundDisplayName } from '../../hooks/useDisplayName.ts';
import { roleColorHex } from '../../utils/color.ts';
import { UNKNOWN_ROLE, UNKNOWN_USER } from '../../utils/mezaTokens.ts';
import { UserProfileTrigger } from '../shared/UserProfileTrigger.tsx';
import { MentionMenu } from './ContentMenus.tsx';

interface MentionBadgeProps {
  type: 'user' | 'role' | 'everyone';
  userId?: string;
  serverId?: string;
}

export function MentionBadge({ type, userId, serverId }: MentionBadgeProps) {
  const currentUserId = useAuthStore((s) => s.user?.id);

  const role = useRoleStore((s) =>
    type === 'role' && serverId
      ? s.byServer[serverId]?.find((r) => r.id === userId)
      : undefined,
  );

  const userName = useFoundDisplayName(
    type === 'user' ? (userId ?? '') : '',
    serverId,
  );
  const displayName =
    type === 'everyone'
      ? 'everyone'
      : type === 'role'
        ? role?.name || UNKNOWN_ROLE
        : userName || UNKNOWN_USER;

  // User mention color: resolve from highest role (server) or profile (DM)
  const userDisplayColor = useDisplayColor(
    type === 'user' ? (userId ?? '') : '',
    serverId,
  );

  const isCurrentUser = type === 'user' && userId === currentUserId;

  const colorHex = role ? roleColorHex(role.color) : undefined;

  // Determine effective mention color
  const mentionColor =
    type === 'role' ? colorHex : type === 'user' ? userDisplayColor : undefined;

  const badge = (
    <span
      className={`rounded px-0.5 cursor-pointer ${
        isCurrentUser
          ? 'bg-accent/25 text-accent font-medium'
          : mentionColor
            ? 'font-medium'
            : 'bg-accent/15 text-accent'
      }`}
      style={
        !isCurrentUser && mentionColor
          ? { backgroundColor: `${mentionColor}20`, color: mentionColor }
          : undefined
      }
    >
      @{displayName}
    </span>
  );

  // A person's mention opens their card, as their name does elsewhere.
  return (
    <MentionMenu type={type} id={userId} serverId={serverId}>
      {type === 'user' && userId ? (
        <UserProfileTrigger
          as="span"
          userId={userId}
          serverId={serverId}
          className="inline"
          data-testid="user-mention"
        >
          {badge}
        </UserProfileTrigger>
      ) : (
        badge
      )}
    </MentionMenu>
  );
}
