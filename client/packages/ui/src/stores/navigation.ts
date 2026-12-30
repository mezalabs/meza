import type { PaneContent } from '@meza/core';
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';

export interface NavigationState {
  selectedServerId: string | null;
  showDMs: boolean;

  /** Mobile: the channel/DM currently shown in the slide-over (null = channel list visible) */
  mobileActiveChannel: PaneContent | null;
  /** Mobile: which overlay panel is open (null = none) */
  mobileOverlay: 'members' | 'pins' | 'settings' | 'space' | null;
  /** Mobile: whether the full-screen voice view is open */
  mobileVoiceFullscreen: boolean;
  /**
   * Mobile: the voice channel the full-screen view shows, the user's call or
   * one they are only previewing. Kept on close, so the view doesn't change
   * while it slides away.
   */
  mobileVoiceChannelId: string | null;
}

export interface NavigationActions {
  selectServer: (serverId: string) => void;
  selectDMs: () => void;

  openMobileChannel: (content: PaneContent) => void;
  closeMobileChannel: () => void;
  openMobileOverlay: (
    overlay: NonNullable<NavigationState['mobileOverlay']>,
  ) => void;
  closeMobileOverlay: () => void;
  /** Open the full-screen voice view on a voice channel. */
  openMobileVoice: (channelId: string) => void;
  closeMobileVoice: () => void;
  reset: () => void;
}

export const useNavigationStore = create<NavigationState & NavigationActions>()(
  immer((set) => ({
    selectedServerId: null,
    showDMs: false,
    mobileActiveChannel: null,
    mobileOverlay: null,
    mobileVoiceFullscreen: false,
    mobileVoiceChannelId: null,

    selectServer: (serverId) => {
      set((state) => {
        state.selectedServerId = serverId;
        state.showDMs = false;
      });
    },

    selectDMs: () => {
      set((state) => {
        state.selectedServerId = null;
        state.showDMs = true;
      });
    },

    openMobileChannel: (content) => {
      set((state) => {
        state.mobileActiveChannel = content;
        // The call's full-screen view would cover it.
        state.mobileVoiceFullscreen = false;
      });
    },

    closeMobileChannel: () => {
      set((state) => {
        state.mobileActiveChannel = null;
      });
    },

    openMobileOverlay: (overlay) => {
      set((state) => {
        state.mobileOverlay = overlay;
      });
    },

    closeMobileOverlay: () => {
      set((state) => {
        state.mobileOverlay = null;
      });
    },

    openMobileVoice: (channelId) => {
      set((state) => {
        state.mobileVoiceFullscreen = true;
        state.mobileVoiceChannelId = channelId;
      });
    },

    closeMobileVoice: () => {
      set((state) => {
        state.mobileVoiceFullscreen = false;
      });
    },

    reset: () => {
      set((state) => {
        state.selectedServerId = null;
        state.showDMs = false;
        state.mobileActiveChannel = null;
        state.mobileOverlay = null;
        state.mobileVoiceFullscreen = false;
        state.mobileVoiceChannelId = null;
      });
    },
  })),
);
