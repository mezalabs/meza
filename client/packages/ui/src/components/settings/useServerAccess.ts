import {
  getEffectivePermissions,
  useAuthStore,
  useServerStore,
} from '@meza/core';
import { useEffect, useState } from 'react';

/**
 * The caller's server-wide permissions, for deciding which settings to show.
 * Presentation only: every action is still checked by the server.
 */
export function useServerAccess(serverId: string) {
  const userId = useAuthStore((s) => s.user?.id);
  const ownerId = useServerStore((s) => s.servers[serverId]?.ownerId);
  const [state, setState] = useState<{
    serverId: string;
    permissions: bigint;
    loaded: boolean;
  }>({ serverId, permissions: 0n, loaded: false });

  useEffect(() => {
    let cancelled = false;
    getEffectivePermissions(serverId)
      .then((permissions) => {
        if (!cancelled) setState({ serverId, permissions, loaded: true });
      })
      .catch(() => {
        if (!cancelled) setState({ serverId, permissions: 0n, loaded: true });
      });
    return () => {
      cancelled = true;
    };
  }, [serverId]);

  const current = state.serverId === serverId;
  return {
    permissions: current ? state.permissions : 0n,
    isOwner: !!userId && ownerId === userId,
    loaded: current && state.loaded,
  };
}
