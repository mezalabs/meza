import {
  findChannel,
  findMissingChannel,
  useChannelStore,
  useServerStore,
} from '@meza/core';
import { useEffect } from 'react';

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
    for (const id of missing.split(',')) void findMissingChannel(id);
  }, [missing, servers]);
}

/** A channel's current name, or undefined if the reader can't see it. */
export function useChannelName(id: string): string | undefined {
  useFindMissingChannels([id]);
  return useChannelStore((s) => findChannel(s, id)?.name);
}
