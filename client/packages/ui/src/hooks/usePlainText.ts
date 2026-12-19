import {
  useAuthStore,
  useChannelStore,
  useMemberStore,
  useRoleStore,
  useUsersStore,
} from '@meza/core';
import { useEffect, useMemo } from 'react';
import { markdownParts } from '../components/shared/markdownParts.ts';
import {
  joinParts,
  type MezaToken,
  splitTokens,
  type TokenNames,
} from '../utils/mezaTokens.ts';
import { findChannel } from './useChannelById.ts';
import { fetchMissingProfile, findDisplayName } from './useDisplayName.ts';

/** Names from the stores, which hold only what this reader may see. */
export function storeTokenNames(serverId: string | undefined): TokenNames {
  return {
    user: (id) => findDisplayName(id, serverId),
    role: (id) =>
      serverId
        ? useRoleStore.getState().byServer[serverId]?.find((r) => r.id === id)
            ?.name
        : undefined,
    channel: (id) => findChannel(useChannelStore.getState().byServer, id)?.name,
  };
}

/** Joins parts with current names, re-rendering when one may have changed. */
function useJoinedParts(
  parts: readonly (string | MezaToken)[],
  serverId: string | undefined,
): string {
  const { users, roles, channels } = useMemo(() => {
    const tokens = parts.filter((p) => typeof p !== 'string');
    return {
      users: tokens.flatMap((t) => (t.type === 'user' ? [t.id] : [])),
      roles: tokens.some((t) => t.type === 'role'),
      channels: tokens.some((t) => t.type === 'channel'),
    };
  }, [parts]);
  const hasUsers = users.length > 0;
  // Subscriptions only, and only to what the text mentions: storeTokenNames
  // reads the stores.
  useChannelStore((s) => (channels ? s.byServer : undefined));
  useRoleStore((s) => (roles && serverId ? s.byServer[serverId] : undefined));
  useMemberStore((s) =>
    hasUsers && serverId ? s.byServer[serverId] : undefined,
  );
  useUsersStore((s) => (hasUsers ? s.profiles : undefined));
  useAuthStore((s) => (hasUsers ? s.user : undefined));

  useEffect(() => {
    for (const id of users) {
      if (!findDisplayName(id, serverId)) fetchMissingProfile(id);
    }
  }, [users, serverId]);

  return joinParts(parts, storeTokenNames(serverId)).trim();
}

/** A message's markdown as one plain string, for a preview. */
export function usePlainText(markdown: string, serverId?: string): string {
  const parts = useMemo(() => markdownParts(markdown), [markdown]);
  return useJoinedParts(parts, serverId);
}

/** Text that isn't markdown, with its tokens as names. */
export function useTokenText(text: string, serverId?: string): string {
  const parts = useMemo(() => splitTokens(text), [text]);
  return useJoinedParts(parts, serverId);
}
