import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';

export type VoiceConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting';

/** Microphone and deafen to put back when rejoining a call after a restart. */
export interface VoiceRestore {
  muted: boolean;
  deafened: boolean;
}

/** A rejoined call that was muted or deafened starts with the microphone off. */
export function startsMuted(restore: VoiceRestore | null): boolean {
  return !!restore && (restore.muted || restore.deafened);
}

export interface VoiceState {
  status: VoiceConnectionStatus;
  livekitUrl: string | null;
  livekitToken: string | null;
  channelId: string | null;
  channelName: string | null;
  canScreenShare: boolean;
  /** The LiveKit token grants the soundboard's publish source. */
  canUseSoundboard: boolean;
  error: string | null;
  /** Whether the local user is self-deafened (client-side state). */
  isDeafened: boolean;
  /** Mute state before deafening, so undeafen can restore it. */
  preDeafenMuteState: boolean;
  /**
   * Track SIDs of other participants' screen shares hidden for the current
   * call. A new share gets a new SID, so it starts visible.
   */
  hiddenScreenShares: string[];
  /**
   * Set when this call rejoins one the app lost: the controls to put back
   * once the room connects. Null for a call joined by hand.
   */
  restore: VoiceRestore | null;
}

export interface VoiceActions {
  setConnecting: (
    channelId: string,
    channelName: string,
    restore?: VoiceRestore | null,
  ) => void;
  setConnected: (
    url: string,
    token: string,
    canScreenShare: boolean,
    canUseSoundboard: boolean,
  ) => void;
  setReconnecting: () => void;
  disconnect: () => void;
  setError: (error: string | null) => void;
  setDeafened: (deafened: boolean) => void;
  setPreDeafenMuteState: (muted: boolean) => void;
  setScreenShareHidden: (trackSid: string, hidden: boolean) => void;
}

const initialState: VoiceState = {
  status: 'idle',
  livekitUrl: null,
  livekitToken: null,
  channelId: null,
  channelName: null,
  canScreenShare: false,
  canUseSoundboard: false,
  error: null,
  isDeafened: false,
  preDeafenMuteState: false,
  hiddenScreenShares: [],
  restore: null,
};

export const useVoiceStore = create<VoiceState & VoiceActions>()(
  immer((set) => ({
    ...initialState,

    setConnecting: (channelId, channelName, restore = null) => {
      set((state) => {
        state.restore = restore;
        state.status = 'connecting';
        state.channelId = channelId;
        state.channelName = channelName;
        state.livekitUrl = null;
        state.livekitToken = null;
        state.error = null;
        state.hiddenScreenShares = [];
      });
    },

    setConnected: (url, token, canScreenShare, canUseSoundboard) => {
      set((state) => {
        state.status = 'connected';
        state.livekitUrl = url;
        state.livekitToken = token;
        state.canScreenShare = canScreenShare;
        state.canUseSoundboard = canUseSoundboard;
      });
    },

    setReconnecting: () => {
      set((state) => {
        state.status = 'reconnecting';
      });
    },

    disconnect: () => {
      set(() => ({ ...initialState }));
    },

    setError: (error) => {
      set(() => ({ ...initialState, error }));
    },

    setDeafened: (deafened) => {
      set((state) => {
        state.isDeafened = deafened;
      });
    },

    setPreDeafenMuteState: (muted) => {
      set((state) => {
        state.preDeafenMuteState = muted;
      });
    },

    setScreenShareHidden: (trackSid, hidden) => {
      set((state) => {
        const rest = state.hiddenScreenShares.filter((sid) => sid !== trackSid);
        state.hiddenScreenShares = hidden ? [...rest, trackSid] : rest;
      });
    },
  })),
);
