import { type Channel, type ChannelState, useChannelStore } from '@meza/core';

/**
 * A channel the reader can see, on any of their loaded servers. The store
 * holds only channels the server returned for this user, so a private
 * channel they aren't in is undefined, like a deleted one.
 */
export function findChannel(
  byServer: ChannelState['byServer'],
  id: string,
): Channel | undefined {
  for (const channels of Object.values(byServer)) {
    const channel = channels.find((c) => c.id === id);
    if (channel) return channel;
  }
  return undefined;
}

export function useChannelById(id: string): Channel | undefined {
  return useChannelStore((s) => findChannel(s.byServer, id));
}
