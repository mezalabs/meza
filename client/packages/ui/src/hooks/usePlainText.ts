import {
  findChannel,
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
  splitTokens,
  type TextPart,
  type TokenNames,
} from '../utils/mezaTokens.ts';
import { useFindMissingChannels } from './useChannelName.ts';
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
    channel: (id) => findChannel(useChannelStore.getState(), id)?.name,
  };
}

/** Joins parts with current names, re-rendering when the result changes. */
function useJoinedParts(
  parts: readonly TextPart[],
  serverId: string | undefined,
): string {
  const { users, roles, channels } = useMemo(() => {
    const tokens = parts.filter((p) => typeof p !== 'string');
    return {
      users: tokens.flatMap((t) => (t.type === 'user' ? [t.id] : [])),
      roles: tokens.some((t) => t.type === 'role'),
      channels: tokens.flatMap((t) => (t.type === 'channel' ? [t.id] : [])),
    };
  }, [parts]);
  const hasUsers = users.length > 0;
  // Each store the text draws on is watched for a change to the joined
  // string, not to the store: a busy profile store re-renders nothing else.
  const read = () => joinParts(parts, storeTokenNames(serverId)).trim();
  useChannelStore(() => channels.length > 0 && read());
  useFindMissingChannels(channels);
  useRoleStore(() => roles && read());
  useMemberStore(() => hasUsers && read());
  useUsersStore(() => hasUsers && read());
  useAuthStore(() => hasUsers && read());

  useEffect(() => {
    for (const id of users) {
      if (!findDisplayName(id, serverId)) fetchMissingProfile(id);
    }
  }, [users, serverId]);

  return read();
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
