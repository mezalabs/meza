import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { SOUND_TYPES, type SoundType } from '../sound/catalog.ts';
import { soundManager } from '../sound/SoundManager.ts';
import { repository, useAuthStore } from './auth.ts';

const NOTIFICATION_SETTINGS_KEY = 'meza:notification_settings';

export type BadgeMode = 'all' | 'mentions_dms' | 'off';

export interface NotificationSettingsState {
  soundEnabled: boolean;
  enabledSounds: Record<SoundType, boolean>;
  notificationVolume: number;
  badgeMode: BadgeMode;
}

export interface NotificationSettingsActions {
  setSoundEnabled: (enabled: boolean) => void;
  setEnabledSound: (type: SoundType, enabled: boolean) => void;
  setNotificationVolume: (volume: number) => void;
  setBadgeMode: (mode: BadgeMode) => void;
  reset: (localOnly?: boolean) => void;
}

function defaultEnabledSounds(): Record<SoundType, boolean> {
  return Object.fromEntries(SOUND_TYPES.map((t) => [t, true])) as Record<
    SoundType,
    boolean
  >;
}

/** Saved per-sound choices, with sounds added since they were saved. */
export function readEnabledSounds(
  saved: Record<string, unknown>,
): Record<SoundType, boolean> {
  const enabled = defaultEnabledSounds();
  for (const type of SOUND_TYPES) {
    const value = saved[type];
    if (typeof value === 'boolean') enabled[type] = value;
  }
  // Deafening played the mute sounds before it had its own; whoever turned
  // those off keeps it silent.
  if (typeof saved.deafen !== 'boolean') enabled.deafen = enabled.mute;
  if (typeof saved.undeafen !== 'boolean') enabled.undeafen = enabled.unmute;
  return enabled;
}

const initialState: NotificationSettingsState = {
  soundEnabled: true,
  enabledSounds: defaultEnabledSounds(),
  notificationVolume: 0.7,
  badgeMode: 'all',
};

function loadFromStorage(): Partial<NotificationSettingsState> {
  try {
    const raw = localStorage.getItem(NOTIFICATION_SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const result: Partial<NotificationSettingsState> = {};
    if (typeof parsed.soundEnabled === 'boolean')
      result.soundEnabled = parsed.soundEnabled;
    if (
      typeof parsed.notificationVolume === 'number' &&
      Number.isFinite(parsed.notificationVolume)
    )
      result.notificationVolume = Math.max(
        0,
        Math.min(1, parsed.notificationVolume),
      );
    if (
      typeof parsed.enabledSounds === 'object' &&
      parsed.enabledSounds !== null &&
      !Array.isArray(parsed.enabledSounds)
    ) {
      result.enabledSounds = readEnabledSounds(parsed.enabledSounds);
    }
    if (
      parsed.badgeMode === 'all' ||
      parsed.badgeMode === 'mentions_dms' ||
      parsed.badgeMode === 'off'
    ) {
      result.badgeMode = parsed.badgeMode;
    }
    return result;
  } catch {
    return {};
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function debouncedSave(
  get: () => NotificationSettingsState & NotificationSettingsActions,
) {
  clearTimeout(saveTimer);
  const { owner, isAuthenticated } = useAuthStore.getState();
  if (!isAuthenticated || !owner) return;
  saveTimer = setTimeout(() => {
    if (useAuthStore.getState().owner === owner)
      void repository()
        .storePreference(
          owner,
          NOTIFICATION_SETTINGS_KEY,
          JSON.stringify(get()),
        )
        .catch(() => {});
  }, 300);
}

export const useNotificationSettingsStore = create<
  NotificationSettingsState & NotificationSettingsActions
>()(
  immer((set, get) => ({
    ...initialState,
    ...loadFromStorage(),

    setSoundEnabled: (enabled) => {
      set((s) => {
        s.soundEnabled = enabled;
      });
      debouncedSave(get);
    },

    setEnabledSound: (type, enabled) => {
      set((s) => {
        s.enabledSounds[type] = enabled;
      });
      debouncedSave(get);
    },

    setNotificationVolume: (volume) => {
      const clamped = Math.max(0, Math.min(1, volume));
      set((s) => {
        s.notificationVolume = clamped;
      });
      soundManager.setVolume(clamped);
      debouncedSave(get);
    },

    setBadgeMode: (mode) => {
      set((s) => {
        s.badgeMode = mode;
      });
      debouncedSave(get);
    },

    reset: (localOnly = false) => {
      clearTimeout(saveTimer);
      try {
        if (!localOnly) localStorage.removeItem(NOTIFICATION_SETTINGS_KEY);
      } catch {
        // Ignore
      }
      set(() => ({ ...initialState }));
      soundManager.setVolume(initialState.notificationVolume);
    },
  })),
);

// Apply initial volume to SoundManager
soundManager.setVolume(
  useNotificationSettingsStore.getState().notificationVolume,
);
