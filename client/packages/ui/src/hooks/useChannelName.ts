import {
  type Channel,
  type ChannelState,
  findMissingChannel,
  useChannelStore,
  useServerStore,
} from '@meza/core';
import { useEffect } from 'react';

/**
 * A channel the reader can see, on any of their loaded servers. The store
 * holds only channels the server returned for this user, so a private
 * channel they aren't in is undefined, like a deleted one.
 */
export function findChannel(
  state: Pick<ChannelState, 'byServer' | 'channelToServer'>,
  id: string,
): Channel | undefined {
  const serverId = state.channelToServer[id];
  return serverId
    ? state.byServer[serverId]?.find((c) => c.id === id)
    : undefined;
}

/**
 * Looks on servers not opened yet for the channels no store has (again when
 * the list of servers arrives); finding one re-renders what names it.
 */
export function useFindMissingChannels(ids: readonly string[]): void {
  const missing = useChannelStore((s) =>
    ids.filter((id) => !findChannel(s, id)).join(),
  );
  const servers = useServerStore((s) => (missing ? s.servers : undefined));
  useEffect(() => {
    if (!missing || !servers) return;
    for (const id of missing.split(',')) findMissingChannel(id).catch(() => {});
  }, [missing, servers]);
}

/** A channel's current name, or undefined if the reader can't see it. */
export function useChannelName(id: string): string | undefined {
  useFindMissingChannels([id]);
  return useChannelStore((s) => findChannel(s, id)?.name);
}
