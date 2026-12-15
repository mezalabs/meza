import {
  getEffectivePermissions,
  hasPermission,
  useChannelStore,
  useMemberStore,
  useRoleStore,
  useServerStore,
} from '@meza/core';
import { useEffect, useMemo, useState } from 'react';

/**
 * The viewer's permissions from roles alone, before channel overrides: every
 * role they hold, and @everyone (the role whose id is the server's).
 */
export function serverWidePermissions(
  serverId: string,
  roles: readonly { id: string; permissions: bigint }[],
  myRoleIds: readonly string[],
): bigint {
  let combined = 0n;
  for (const role of roles) {
    if (role.id === serverId || myRoleIds.includes(role.id))
      combined |= role.permissions;
  }
  return combined;
}

/**
 * Whether the viewer has `permission` in this channel, as the server
 * resolves it.
 *
 * Channel overrides can grant or deny it, and the client doesn't hold every
 * channel's overrides, so this asks the server (GetEffectivePermissions)
 * and asks again whenever a role, the viewer's roles or an override changes.
 * Override events refetch the server's channels, so the channel list stands
 * in for them. Until the answer arrives, it uses the viewer's server-wide
 * roles. Outside a server (DMs) it is `outsideServer`, since the server
 * checks no channel permissions there.
 */
export function useChannelPermission(
  serverId: string | undefined,
  channelId: string,
  currentUserId: string | undefined,
  permission: bigint,
  outsideServer: boolean,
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
    if (!serverId || !myRoleIds || !roles) return false;
    return hasPermission(
      serverWidePermissions(serverId, roles, myRoleIds),
      permission,
    );
  }, [serverId, myRoleIds, roles, permission]);

  const key = `${serverId}/${channelId}/${permission}`;
  const [resolved, setResolved] = useState<{
    key: string;
    value: boolean;
  } | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: myRoleIds, roles and channels only trigger a refetch
  useEffect(() => {
    if (!serverId || !currentUserId || isOwner) return;
    let live = true;
    // Reused for a minute; events that can change permissions drop it.
    getEffectivePermissions(serverId, channelId, undefined, {
      maxAgeMs: 60_000,
    })
      .then((perms) => {
        if (live) setResolved({ key, value: hasPermission(perms, permission) });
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
    permission,
    myRoleIds,
    roles,
    channels,
  ]);

  if (!serverId) return outsideServer;
  if (!currentUserId) return false;
  if (isOwner) return true;
  return resolved?.key === key ? resolved.value : serverWide;
}
