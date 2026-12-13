import { create } from 'zustand';

const STORAGE_KEY = 'meza:developer_mode';

function load(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

interface DeveloperModeState {
  /** Shows Copy ID in menus. This device only. */
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
}

export const useDeveloperMode = create<DeveloperModeState>()((set) => ({
  enabled: load(),
  setEnabled: (enabled) => {
    try {
      if (enabled) localStorage.setItem(STORAGE_KEY, '1');
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Storage can be unavailable (private mode); keep it for this session.
    }
    set({ enabled });
  },
}));
