import { create } from 'zustand';

/**
 * The soundboard's favorites and recently played sounds, kept on this device
 * like the emoji picker's frequent emojis.
 */
const STORAGE_KEY = 'meza:soundboard';
const MAX_RECENTS = 8;

interface SoundboardPrefs {
  favorites: string[];
  /** Most recently played first. */
  recents: string[];
}

function read(): SoundboardPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    const ids = (v: unknown) =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === 'string')
        : [];
    return { favorites: ids(raw.favorites), recents: ids(raw.recents) };
  } catch {
    return { favorites: [], recents: [] };
  }
}

export const useSoundboardPrefs = create<SoundboardPrefs>(read);

useSoundboardPrefs.subscribe((prefs) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Storage full or unavailable: keep them for this session only.
  }
});

export function toggleFavoriteSound(id: string) {
  useSoundboardPrefs.setState((s) => ({
    favorites: s.favorites.includes(id)
      ? s.favorites.filter((f) => f !== id)
      : [...s.favorites, id],
  }));
}

export function recordPlayedSound(id: string) {
  useSoundboardPrefs.setState((s) => ({
    recents: [id, ...s.recents.filter((r) => r !== id)].slice(0, MAX_RECENTS),
  }));
}
