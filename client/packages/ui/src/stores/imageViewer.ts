import type { Attachment } from '@meza/core';
import { create } from 'zustand';

/**
 * An item in the viewer. `altFilename` is a second name to consider when
 * deciding how to preview it and whether it's dangerous: a Space entry passes
 * its shown name as `filename` and the original here.
 */
export type ViewerAttachment = Attachment & { altFilename?: string };

/**
 * Actions on the item shown, for viewers opened from somewhere that has them
 * (a Space). Without them, Download decrypts and saves the file directly, and
 * there is no ⋯.
 */
export interface ImageViewerActions {
  onDownload: (index: number) => void;
  /** Takes over from the viewer: focus doesn't go back to what opened it. */
  onMore?: (index: number) => void;
}

interface ImageViewerState {
  open: boolean;
  attachments: ViewerAttachment[];
  channelId: string;
  currentIndex: number;
  actions: ImageViewerActions | null;
}

interface ImageViewerStoreActions {
  openViewer: (
    attachments: ViewerAttachment[],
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
