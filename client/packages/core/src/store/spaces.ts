import type {
  Space,
  SpaceCapabilities,
  SpaceEntry,
} from '@meza/gen/meza/v1/chat_pb.ts';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';

export interface SpaceFolderView {
  folder?: SpaceEntry;
  entries: SpaceEntry[];
  breadcrumbs: SpaceEntry[];
  nextCursor: string;
  revision: bigint;
  loading: boolean;
  error?: string;
}

export interface ChannelSpaceView {
  /** null: the channel has no Space this user can see */
  space: Space | null;
  capabilities?: SpaceCapabilities;
  loaded: boolean;
  error?: string;
  folders: Record<string, SpaceFolderView>;
}

export interface SpaceState {
  byChannel: Record<string, ChannelSpaceView>;
}

export interface SpaceActions {
  setSpace: (
    channelId: string,
    space: Space | null,
    capabilities: SpaceCapabilities | undefined,
  ) => void;
  setSpaceError: (channelId: string, error: string) => void;
  setFolderLoading: (channelId: string, folderId: string) => void;
  setFolder: (
    channelId: string,
    folderId: string,
    view: Omit<SpaceFolderView, 'loading' | 'error'>,
    append: boolean,
  ) => void;
  setFolderError: (channelId: string, folderId: string, error: string) => void;
  /** Drop everything for a channel: permission loss, channel deletion. */
  clearChannel: (channelId: string) => void;
  reset: () => void;
}

function channelView(state: SpaceState, channelId: string): ChannelSpaceView {
  let v = state.byChannel[channelId];
  if (!v) {
    v = { space: null, loaded: false, folders: {} };
    state.byChannel[channelId] = v;
  }
  return v;
}

export const useSpaceStore = create<SpaceState & SpaceActions>()(
  immer((set) => ({
    byChannel: {},

    setSpace: (channelId, space, capabilities) =>
      set((state) => {
        const v = channelView(state, channelId);
        v.space = space;
        v.capabilities = capabilities;
        v.loaded = true;
        v.error = undefined;
        if (!space?.enabled || !capabilities?.canView) {
          // Hidden or no longer readable: forget listings, so nothing
          // stale (names included) stays on screen.
          v.folders = {};
        }
      }),

    setSpaceError: (channelId, error) =>
      set((state) => {
        const v = channelView(state, channelId);
        v.loaded = true;
        v.error = error;
      }),

    setFolderLoading: (channelId, folderId) =>
      set((state) => {
        const v = channelView(state, channelId);
        const f = v.folders[folderId];
        if (f) {
          f.loading = true;
          f.error = undefined;
        } else {
          v.folders[folderId] = {
            entries: [],
            breadcrumbs: [],
            nextCursor: '',
            revision: 0n,
            loading: true,
          };
        }
      }),

    setFolder: (channelId, folderId, view, append) =>
      set((state) => {
        const v = channelView(state, channelId);
        const prev = v.folders[folderId];
        const entries =
          append && prev
            ? [
                ...prev.entries,
                ...view.entries.filter(
                  (e) => !prev.entries.some((p) => p.id === e.id),
                ),
              ]
            : view.entries;
        v.folders[folderId] = { ...view, entries, loading: false };
      }),

    setFolderError: (channelId, folderId, error) =>
      set((state) => {
        const v = channelView(state, channelId);
        const f = v.folders[folderId];
        if (f) {
          f.loading = false;
          f.error = error;
        }
      }),

    clearChannel: (channelId) =>
      set((state) => {
        delete state.byChannel[channelId];
      }),

    reset: () =>
      set((state) => {
        state.byChannel = {};
      }),
  })),
);
