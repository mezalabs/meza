import { forgetChannelKeys } from '../crypto/channel-keys.ts';
import { forgetSearchServer } from '../search/indexer.ts';
import { useChannelGroupStore } from './channel-groups.ts';
import { useChannelStore } from './channels.ts';
import { useEmojiStore } from './emojis.ts';
import { useMemberStore } from './members.ts';
import { useRoleStore } from './roles.ts';
import { useServerStore } from './servers.ts';

type ForgottenListener = (serverId: string, channelIds: Set<string>) => void;
const listeners = new Set<ForgottenListener>();

/**
 * Calls `cb` each time a server is forgotten (left, kicked, banned, or
 * federation removed), with the IDs of the channels it had. They're gone from
 * the store by then. Returns an unsubscribe function.
 */
export function onServerForgotten(cb: ForgottenListener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Drops everything held locally for a server the user is no longer in: its
 * channel keys first, while its channels are still in the store, then the
 * server, channels, roles, categories, emojis and members. Listeners hear of it last.
 */
export function forgetServer(serverId: string) {
  const channelIds = new Set(
    (useChannelStore.getState().byServer[serverId] ?? []).map((ch) => ch.id),
  );
  forgetChannelKeys([...channelIds]);
  // Its search indexes too, including any for channels the store didn't have.
  forgetSearchServer(serverId, channelIds);
  useServerStore.getState().removeServer(serverId);
  useChannelStore.getState().removeServerChannels(serverId);
  useRoleStore.getState().removeServerRoles(serverId);
  useChannelGroupStore.getState().removeServerGroups(serverId);
  useEmojiStore.getState().removeServerEmojis(serverId);
  useMemberStore.getState().removeServerMembers(serverId);
  for (const cb of listeners) cb(serverId, channelIds);
}
