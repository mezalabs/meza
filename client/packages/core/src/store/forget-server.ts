import { forgetChannelKeys } from '../crypto/channel-keys.ts';
import { useChannelGroupStore } from './channel-groups.ts';
import { useChannelStore } from './channels.ts';
import { useEmojiStore } from './emojis.ts';
import { useRoleStore } from './roles.ts';
import { useServerStore } from './servers.ts';

/**
 * Drops everything held locally for a server the user is no longer in: its
 * channel keys first, while its channels are still in the store, then the
 * server, channels, roles, categories and emojis.
 */
export function forgetServer(serverId: string) {
  forgetChannelKeys(
    (useChannelStore.getState().byServer[serverId] ?? []).map((ch) => ch.id),
  );
  useServerStore.getState().removeServer(serverId);
  useChannelStore.getState().removeServerChannels(serverId);
  useRoleStore.getState().removeServerRoles(serverId);
  useChannelGroupStore.getState().removeServerGroups(serverId);
  useEmojiStore.getState().removeServerEmojis(serverId);
}
