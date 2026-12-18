import { create } from 'zustand';
import { repository, useAuthStore } from './auth.ts';

const STORAGE_KEY = 'meza:layout_preferences';

/** Per-user layout choices that aren't settings, such as collapsed panels. */
export interface LayoutPreferencesState {
  /**
   * The voice panel shows a compact strip instead of the full lobby, so the
   * voice channel's text chat takes the rest of the panel.
   */
  voiceLobbyCollapsed: boolean;
  setVoiceLobbyCollapsed: (collapsed: boolean) => void;
  /**
   * Leave the user's own screen share out of the voice panel's thumbnails.
   * Only changes what this user sees; the stream keeps publishing.
   */
  hideOwnScreenShare: boolean;
  setHideOwnScreenShare: (hidden: boolean) => void;
  /** Back to defaults in memory; the account boundary clears storage. */
  reset: () => void;
}

type Preferences = Pick<
  LayoutPreferencesState,
  'voiceLobbyCollapsed' | 'hideOwnScreenShare'
>;

function load(): Preferences {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return {
      voiceLobbyCollapsed: stored?.voiceLobbyCollapsed === true,
      hideOwnScreenShare: stored?.hideOwnScreenShare === true,
    };
  } catch {
    return { voiceLobbyCollapsed: false, hideOwnScreenShare: false };
  }
}

export const useLayoutPreferencesStore = create<LayoutPreferencesState>()(
  (set, get) => {
    const save = (change: Partial<Preferences>) => {
      set(change);
      const { owner, isAuthenticated } = useAuthStore.getState();
      const { voiceLobbyCollapsed, hideOwnScreenShare } = get();
      if (isAuthenticated && owner)
        void repository()
          .storePreference(
            owner,
            STORAGE_KEY,
            JSON.stringify({ voiceLobbyCollapsed, hideOwnScreenShare }),
          )
          .catch(() => {});
    };

    return {
      ...load(),
      setVoiceLobbyCollapsed: (voiceLobbyCollapsed) =>
        save({ voiceLobbyCollapsed }),
      setHideOwnScreenShare: (hideOwnScreenShare) =>
        save({ hideOwnScreenShare }),
      reset: () =>
        set({ voiceLobbyCollapsed: false, hideOwnScreenShare: false }),
    };
  },
);
