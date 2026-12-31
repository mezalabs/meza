import {
  getEffectivePermissions,
  useAuthStore,
  useServerStore,
} from '@meza/core';
import { useCallback, useEffect, useState } from 'react';

/**
 * The caller's server-wide permissions, for deciding which settings to show.
 * Presentation only: every action is still checked by the server.
 */
export function useServerAccess(serverId: string) {
  const userId = useAuthStore((s) => s.user?.id);
  const ownerId = useServerStore((s) => s.servers[serverId]?.ownerId);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    serverId: string;
    permissions: bigint;
    loaded: boolean;
    failed: boolean;
  }>({ serverId, permissions: 0n, loaded: false, failed: false });

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt re-runs the fetch on retry; a new owner has new permissions
  useEffect(() => {
    let cancelled = false;
    getEffectivePermissions(serverId)
      .then((permissions) => {
        if (!cancelled)
          setState({ serverId, permissions, loaded: true, failed: false });
      })
      .catch(() => {
        // Not 0n: that would hide every page the caller may in fact open.
        if (!cancelled)
          setState({ serverId, permissions: 0n, loaded: false, failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [serverId, attempt, ownerId]);

  const retry = useCallback(() => {
    setState((s) => ({ ...s, failed: false }));
    setAttempt((n) => n + 1);
  }, []);

  const current = state.serverId === serverId;
  return {
    permissions: current ? state.permissions : 0n,
    isOwner: !!userId && ownerId === userId,
    loaded: current && state.loaded,
    failed: current && state.failed,
    retry,
  };
}
