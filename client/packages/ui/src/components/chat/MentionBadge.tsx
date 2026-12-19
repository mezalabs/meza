import { useAuthStore, useRoleStore } from '@meza/core';
import { useMemo } from 'react';
import { useDisplayColor } from '../../hooks/useDisplayColor.ts';
import { useFoundDisplayName } from '../../hooks/useDisplayName.ts';
import { roleColorHex } from '../../utils/color.ts';
import { UNKNOWN_ROLE, UNKNOWN_USER } from '../../utils/mezaTokens.ts';
import { MentionMenu } from './ContentMenus.tsx';

interface MentionBadgeProps {
  type: 'user' | 'role' | 'everyone';
  userId?: string;
  serverId?: string;
}

const EMPTY_ROLES: ReturnType<
  typeof useRoleStore.getState
>['byServer'][string] = [];

export function MentionBadge({ type, userId, serverId }: MentionBadgeProps) {
  const currentUserId = useAuthStore((s) => s.user?.id);

  const roles = useRoleStore((s) =>
    serverId ? (s.byServer[serverId] ?? EMPTY_ROLES) : EMPTY_ROLES,
  );

  const userName = useFoundDisplayName(
    type === 'user' ? (userId ?? '') : '',
    serverId,
  );
  const displayName =
    type === 'everyone'
      ? 'everyone'
      : type === 'role'
        ? roles.find((r) => r.id === userId)?.name || UNKNOWN_ROLE
        : userName || UNKNOWN_USER;

  const roleColor = useMemo(() => {
    if (type !== 'role' || !userId) return undefined;
    const role = roles.find((r) => r.id === userId);
    return role?.color || undefined;
  }, [type, userId, roles]);

  // User mention color: resolve from highest role (server) or profile (DM)
  const userDisplayColor = useDisplayColor(
    type === 'user' ? (userId ?? '') : '',
    serverId,
  );

  const isCurrentUser = type === 'user' && userId === currentUserId;

  const colorHex = roleColor ? roleColorHex(roleColor) : undefined;

  // Determine effective mention color
  const mentionColor =
    type === 'role' ? colorHex : type === 'user' ? userDisplayColor : undefined;

  return (
    <MentionMenu type={type} id={userId} serverId={serverId}>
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
    </MentionMenu>
  );
}
