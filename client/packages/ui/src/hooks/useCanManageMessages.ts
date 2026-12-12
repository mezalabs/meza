import {
  getEffectivePermissions,
  hasPermission,
  Permissions,
  useChannelStore,
  useMemberStore,
  useRoleStore,
  useServerStore,
} from '@meza/core';
import { useEffect, useMemo, useState } from 'react';

/**
 * Whether the viewer has MANAGE_MESSAGES in this channel, so may pin and
 * delete other people's messages there.
 *
 * Channel overrides can grant or deny it, and the client doesn't hold every
 * channel's overrides, so this asks the server (GetEffectivePermissions)
 * and asks again whenever a role, the viewer's roles or an override changes.
 * Override events refetch the server's channels, so the channel list stands
 * in for them. Until the answer arrives, it uses the viewer's server-wide
 * roles. Outside a server it is always false.
 */
export function useCanManageMessages(
  serverId: string | undefined,
  channelId: string,
  currentUserId: string | undefined,
): boolean {
  const ownerId = useServerStore((s) =>
    serverId ? s.servers[serverId]?.ownerId : undefined,
  );
  const isOwner = !!currentUserId && currentUserId === ownerId;
  const myRoleIds = useMemberStore((s) =>
    serverId && currentUserId
      ? s.byServer[serverId]?.find((m) => m.userId === currentUserId)?.roleIds
      : undefined,
  );
  const roles = useRoleStore((s) =>
    serverId ? s.byServer[serverId] : undefined,
  );
  const channels = useChannelStore((s) =>
    serverId ? s.byServer[serverId] : undefined,
  );

  const serverWide = useMemo(() => {
    if (!myRoleIds || !roles) return false;
    let combined = 0n;
    for (const role of roles) {
      if (myRoleIds.includes(role.id)) combined |= role.permissions;
    }
    return hasPermission(combined, Permissions.MANAGE_MESSAGES);
  }, [myRoleIds, roles]);

  const key = `${serverId}/${channelId}`;
  const [resolved, setResolved] = useState<{
    key: string;
    value: boolean;
  } | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: myRoleIds, roles and channels only trigger a refetch
  useEffect(() => {
    if (!serverId || !currentUserId || isOwner) return;
    let live = true;
    getEffectivePermissions(serverId, channelId)
      .then((perms) => {
        if (live)
          setResolved({
            key,
            value: hasPermission(perms, Permissions.MANAGE_MESSAGES),
          });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [
    key,
    serverId,
    channelId,
    currentUserId,
    isOwner,
    myRoleIds,
    roles,
    channels,
  ]);

  if (!serverId || !currentUserId) return false;
  if (isOwner) return true;
  return resolved?.key === key ? resolved.value : serverWide;
}
