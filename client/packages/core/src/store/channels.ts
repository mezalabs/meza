import type { Channel } from '@meza/gen/meza/v1/models_pb.ts';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';

/** Where a channel sits: its server and category, or neither for a DM. */
export interface ChannelPlace {
  serverId?: string;
  categoryId?: string;
}

export interface ChannelState {
  byServer: Record<string, Channel[]>;
  channelToServer: Record<string, string>;
  /**
   * Where the channels of servers not opened yet are, from the gateway's
   * READY. A server's entries go once its channels are loaded.
   */
  readyPlaces: Record<string, ChannelPlace>;
  isLoading: boolean;
  error: string | null;
}

export interface ChannelActions {
  setChannels: (serverId: string, channels: Channel[]) => void;
  addChannel: (channel: Channel) => void;
  updateChannel: (channel: Channel) => void;
  removeChannel: (channelId: string) => void;
  removeServerChannels: (serverId: string) => void;
  /** Replaces readyPlaces: { [serverId]: { [categoryId or '']: channelId[] } } */
  setReadyPlaces: (byServer: Record<string, Record<string, string[]>>) => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  reset: () => void;
}

function dropPlaces(places: Record<string, ChannelPlace>, serverId: string) {
  for (const [id, place] of Object.entries(places)) {
    if (place.serverId === serverId) delete places[id];
  }
}

export const useChannelStore = create<ChannelState & ChannelActions>()(
  immer((set) => ({
    byServer: {},
    channelToServer: {},
    readyPlaces: {},
    isLoading: false,
    error: null,

    setChannels: (serverId, channels) => {
      set((state) => {
        state.byServer[serverId] = [...channels].sort(
          (a, b) => a.position - b.position,
        );
        for (const ch of channels) {
          state.channelToServer[ch.id] = serverId;
        }
        dropPlaces(state.readyPlaces, serverId);
        state.isLoading = false;
      });
    },

    addChannel: (channel) => {
      set((state) => {
        const list = state.byServer[channel.serverId] ?? [];
        if (list.some((c) => c.id === channel.id)) return;
        list.push(channel);
        list.sort((a, b) => a.position - b.position);
        state.byServer[channel.serverId] = list;
        state.channelToServer[channel.id] = channel.serverId;
      });
    },

    updateChannel: (channel) => {
      set((state) => {
        const place = state.readyPlaces[channel.id];
        if (place) place.categoryId = channel.channelGroupId || undefined;
        const list = state.byServer[channel.serverId];
        if (!list) return;
        const idx = list.findIndex((c) => c.id === channel.id);
        if (idx !== -1) {
          list[idx] = channel;
          list.sort((a, b) => a.position - b.position);
        }
      });
    },

    removeChannel: (channelId) => {
      set((state) => {
        delete state.readyPlaces[channelId];
        const serverId = state.channelToServer[channelId];
        if (!serverId) return;
        const list = state.byServer[serverId];
        if (list) {
          const idx = list.findIndex((c) => c.id === channelId);
          if (idx !== -1) {
            list.splice(idx, 1);
          }
        }
        delete state.channelToServer[channelId];
      });
    },

    removeServerChannels: (serverId) => {
      set((state) => {
        const list = state.byServer[serverId];
        if (list) {
          for (const ch of list) {
            delete state.channelToServer[ch.id];
          }
        }
        delete state.byServer[serverId];
        dropPlaces(state.readyPlaces, serverId);
      });
    },

    setReadyPlaces: (byServer) => {
      set((state) => {
        state.readyPlaces = {};
        for (const [serverId, categories] of Object.entries(byServer)) {
          for (const [categoryId, ids] of Object.entries(categories)) {
            for (const id of ids) {
              state.readyPlaces[id] = {
                serverId,
                categoryId: categoryId || undefined,
              };
            }
          }
        }
      });
    },

    setLoading: (loading) => {
      set((state) => {
        state.isLoading = loading;
      });
    },

    setError: (error) => {
      set((state) => {
        state.error = error;
        state.isLoading = false;
      });
    },

    reset: () => {
      set((state) => {
        state.byServer = {};
        state.channelToServer = {};
        state.readyPlaces = {};
        state.isLoading = false;
        state.error = null;
      });
    },
  })),
);

/** A server's channels, also when it hasn't been opened yet. */
export function serverChannelIds(
  state: Pick<ChannelState, 'byServer' | 'readyPlaces'>,
  serverId: string,
): string[] {
  const ids = new Set((state.byServer[serverId] ?? []).map((ch) => ch.id));
  for (const [id, place] of Object.entries(state.readyPlaces)) {
    if (place.serverId === serverId) ids.add(id);
  }
  return [...ids];
}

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
