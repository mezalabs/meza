import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ScreenSharePresetKey =
  | 'h360fps3'
  | 'h360fps15'
  | 'h720fps5'
  | 'h720fps15'
  | 'h720fps30'
  | 'h720fps60'
  | 'h1080fps15'
  | 'h1080fps30'
  | 'h1080fps60'
  | 'original';

/**
 * "Optimize for" in Streaming settings. 'detail' and 'motion' are manual
 * choices and are also the MediaStreamTrack hint; 'auto' starts as 'detail'
 * and moves to 'motion' while the screen keeps moving, as a game does (see
 * screenShareAuto.ts in @meza/ui).
 */
export type ContentHint = 'auto' | TrackContentHint;
/** The hint actually set on the screen share track. */
export type TrackContentHint = 'detail' | 'motion';
export type ViewerQuality = 'auto' | 'low' | 'medium' | 'high';

export interface StreamSettingsState {
  // Publisher
  preset: ScreenSharePresetKey;
  contentHint: ContentHint;
  simulcast: boolean;
  /**
   * Ask for system audio along with the screen, where Meza's own sound
   * (the call, other streams) can be kept out of it.
   */
  shareAudio: boolean;
  /**
   * Ask for system audio where it can't be kept out (Windows 10, older
   * macOS, Linux): viewers would hear the call echo. Off unless chosen.
   */
  shareAudioWithCall: boolean;

  // Viewer
  defaultQuality: ViewerQuality;
}

export interface StreamSettingsActions {
  setPreset: (preset: ScreenSharePresetKey) => void;
  setContentHint: (hint: ContentHint) => void;
  setSimulcast: (enabled: boolean) => void;
  setShareAudio: (enabled: boolean) => void;
  setShareAudioWithCall: (enabled: boolean) => void;
  setDefaultQuality: (quality: ViewerQuality) => void;
  reset: (localOnly?: boolean) => void;
}

// ---------------------------------------------------------------------------
// localStorage persistence
// ---------------------------------------------------------------------------

const STREAM_SETTINGS_KEY = 'meza:stream_settings';

const initialState: StreamSettingsState = {
  preset: 'h1080fps30',
  contentHint: 'auto',
  simulcast: false,
  shareAudio: true,
  shareAudioWithCall: false,
  defaultQuality: 'auto',
};

const VALID_PRESETS: ReadonlySet<string> = new Set([
  'h360fps3',
  'h360fps15',
  'h720fps5',
  'h720fps15',
  'h720fps30',
  'h720fps60',
  'h1080fps15',
  'h1080fps30',
  'h1080fps60',
  'original',
]);
const VALID_HINTS: ReadonlySet<string> = new Set(['auto', 'detail', 'motion']);

/**
 * Saved with the settings since 'auto' was added. Before it, every setter
 * saved the whole state, so a stored 'detail' is usually the old default
 * persisted by another change, not a choice. Only 'motion' was certainly
 * picked by hand.
 */
const CONTENT_HINT_VERSION = 2;

/** The stored hint, moved to 'auto' unless the user chose it explicitly. */
export function migrateContentHint(
  stored: ContentHint,
  version: unknown,
): ContentHint {
  if (version === CONTENT_HINT_VERSION) return stored;
  return stored === 'motion' ? 'motion' : 'auto';
}
const VALID_QUALITIES: ReadonlySet<string> = new Set([
  'auto',
  'low',
  'medium',
  'high',
]);

function loadFromStorage(): Partial<StreamSettingsState> {
  try {
    const raw = localStorage.getItem(STREAM_SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const result: Partial<StreamSettingsState> = {};
    if (typeof parsed.preset === 'string' && VALID_PRESETS.has(parsed.preset))
      result.preset = parsed.preset as ScreenSharePresetKey;
    if (
      typeof parsed.contentHint === 'string' &&
      VALID_HINTS.has(parsed.contentHint)
    )
      result.contentHint = migrateContentHint(
        parsed.contentHint as ContentHint,
        parsed.contentHintVersion,
      );
    if (typeof parsed.simulcast === 'boolean')
      result.simulcast = parsed.simulcast;
    if (typeof parsed.shareAudio === 'boolean')
      result.shareAudio = parsed.shareAudio;
    if (typeof parsed.shareAudioWithCall === 'boolean')
      result.shareAudioWithCall = parsed.shareAudioWithCall;
    if (
      typeof parsed.defaultQuality === 'string' &&
      VALID_QUALITIES.has(parsed.defaultQuality)
    )
      result.defaultQuality = parsed.defaultQuality as ViewerQuality;
    return result;
  } catch {
    return {};
  }
}

function saveToStorage(state: StreamSettingsState) {
  try {
    localStorage.setItem(
      STREAM_SETTINGS_KEY,
      JSON.stringify({ ...state, contentHintVersion: CONTENT_HINT_VERSION }),
    );
  } catch {
    // Storage full or unavailable — silently ignore.
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useStreamSettingsStore = create<
  StreamSettingsState & StreamSettingsActions
>()(
  immer((set, get) => ({
    ...initialState,
    ...loadFromStorage(),

    setPreset: (preset) => {
      set((s) => {
        s.preset = preset;
      });
      saveToStorage(get());
    },

    setContentHint: (hint) => {
      set((s) => {
        s.contentHint = hint;
      });
      saveToStorage(get());
    },

    setSimulcast: (enabled) => {
      set((s) => {
        s.simulcast = enabled;
      });
      saveToStorage(get());
    },

    setShareAudio: (enabled) => {
      set((s) => {
        s.shareAudio = enabled;
      });
      saveToStorage(get());
    },

    setShareAudioWithCall: (enabled) => {
      set((s) => {
        s.shareAudioWithCall = enabled;
      });
      saveToStorage(get());
    },

    setDefaultQuality: (quality) => {
      set((s) => {
        s.defaultQuality = quality;
      });
      saveToStorage(get());
    },

    reset: (localOnly = false) => {
      try {
        if (!localOnly) localStorage.removeItem(STREAM_SETTINGS_KEY);
      } catch {
        // Ignore
      }
      set(() => ({ ...initialState }));
    },
  })),
);
