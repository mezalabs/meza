import { Permissions } from '@meza/core';
import { useChannelPermission } from './useChannelPermission.ts';

/**
 * Whether the viewer has MANAGE_MESSAGES in this channel, so may pin and
 * delete other people's messages there. Outside a server it is always false.
 */
export function useCanManageMessages(
  serverId: string | undefined,
  channelId: string,
  currentUserId: string | undefined,
): boolean {
  return useChannelPermission(
    serverId,
    channelId,
    currentUserId,
    Permissions.MANAGE_MESSAGES,
    false,
  );
}
