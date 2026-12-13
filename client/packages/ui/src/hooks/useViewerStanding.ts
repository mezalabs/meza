import {
  memberStanding,
  type Standing,
  useAuthStore,
  useMemberStore,
  useRoleStore,
  useServerStore,
} from '@meza/core';

const EMPTY: never[] = [];

/**
 * The viewer's roles and permissions in a server, as the server reckons them
 * (memberStanding). Undefined until the viewer's member entry has loaded,
 * except for the owner, whose standing doesn't depend on it.
 */
export function useViewerStanding(serverId: string): Standing | undefined {
  const viewerId = useAuthStore((s) => s.user?.id) ?? '';
  const ownerId = useServerStore((s) => s.servers[serverId]?.ownerId);
  const viewer = useMemberStore((s) =>
    s.byServer[serverId]?.find((m) => m.userId === viewerId),
  );
  const roles = useRoleStore((s) => s.byServer[serverId] ?? EMPTY);
  if (!viewer && viewerId !== ownerId) return undefined;
  return memberStanding({
    serverId,
    userId: viewerId,
    ownerId,
    roleIds: viewer?.roleIds ?? [],
    roles,
  });
}
