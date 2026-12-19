import { type Channel, type ChannelState, useChannelStore } from '@meza/core';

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

/** The current name of a channel findChannel finds. */
export function useChannelName(id: string): string | undefined {
  return useChannelStore((s) => findChannel(s, id)?.name);
}
