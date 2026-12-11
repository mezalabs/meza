import type { Attachment } from '@meza/core';
import { create } from 'zustand';

/**
 * Actions on the image shown, for viewers opened from somewhere that has
 * them (a Space). Adds a bar with the name, Download and ⋯.
 */
export interface ImageViewerActions {
  onDownload: (index: number) => void;
  onMore?: (index: number) => void;
}

interface ImageViewerState {
  open: boolean;
  attachments: Attachment[];
  channelId: string;
  currentIndex: number;
  actions: ImageViewerActions | null;
}

interface ImageViewerStoreActions {
  openViewer: (
    attachments: Attachment[],
    startIndex: number,
    channelId: string,
    actions?: ImageViewerActions,
  ) => void;
  closeViewer: () => void;
  setIndex: (index: number) => void;
}

export const useImageViewerStore = create<
  ImageViewerState & ImageViewerStoreActions
>((set, get) => ({
  open: false,
  attachments: [],
  channelId: '',
  currentIndex: 0,
  actions: null,

  openViewer: (attachments, startIndex, channelId, actions) =>
    set({
      open: true,
      attachments,
      currentIndex: startIndex,
      channelId,
      actions: actions ?? null,
    }),

  closeViewer: () =>
    set({
      open: false,
      attachments: [],
      currentIndex: 0,
      channelId: '',
      actions: null,
    }),

  setIndex: (index) => {
    const { attachments } = get();
    if (index >= 0 && index < attachments.length) {
      set({ currentIndex: index });
    }
  },
}));
