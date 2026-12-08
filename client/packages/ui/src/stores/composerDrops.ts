import { MAX_SPACE_REFS, type SpaceEntry } from '@meza/core';
import { create } from 'zustand';

/**
 * Things dropped on a channel's chat from elsewhere in the app, waiting
 * for that channel's composer to take them as drafts. Nothing is sent
 * until the user sends.
 *
 * - files: decrypted copies, attached like any picked file (a Space file
 *   from another channel)
 * - refs: Space entries of this same channel, sent as a share card
 */
interface ComposerDropState {
  files: Record<string, File[]>;
  refs: Record<string, SpaceEntry[]>;
  addFiles: (channelId: string, files: File[]) => void;
  addRef: (channelId: string, entry: SpaceEntry) => void;
  take: (channelId: string) => { files: File[]; refs: SpaceEntry[] };
}

export const useComposerDropStore = create<ComposerDropState>((set, get) => ({
  files: {},
  refs: {},
  addFiles: (channelId, files) =>
    set((s) => ({
      files: {
        ...s.files,
        [channelId]: [...(s.files[channelId] ?? []), ...files],
      },
    })),
  addRef: (channelId, entry) =>
    set((s) => {
      const existing = s.refs[channelId] ?? [];
      if (existing.some((e) => e.id === entry.id)) return s;
      return {
        refs: {
          ...s.refs,
          [channelId]: [...existing, entry].slice(0, MAX_SPACE_REFS),
        },
      };
    }),
  take: (channelId) => {
    const files = get().files[channelId] ?? [];
    const refs = get().refs[channelId] ?? [];
    if (files.length > 0 || refs.length > 0) {
      set((s) => {
        const { [channelId]: _f, ...restFiles } = s.files;
        const { [channelId]: _r, ...restRefs } = s.refs;
        return { files: restFiles, refs: restRefs };
      });
    }
    return { files, refs };
  },
}));
