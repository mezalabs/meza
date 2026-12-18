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
  /** Back to defaults in memory; the account boundary clears storage. */
  reset: () => void;
}

function loadVoiceLobbyCollapsed(): boolean {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return stored?.voiceLobbyCollapsed === true;
  } catch {
    return false;
  }
}

export const useLayoutPreferencesStore = create<LayoutPreferencesState>()(
  (set) => ({
    voiceLobbyCollapsed: loadVoiceLobbyCollapsed(),

    setVoiceLobbyCollapsed: (voiceLobbyCollapsed) => {
      set({ voiceLobbyCollapsed });
      const { owner, isAuthenticated } = useAuthStore.getState();
      if (isAuthenticated && owner)
        void repository()
          .storePreference(
            owner,
            STORAGE_KEY,
            JSON.stringify({ voiceLobbyCollapsed }),
          )
          .catch(() => {});
    },

    reset: () => set({ voiceLobbyCollapsed: false }),
  }),
);
