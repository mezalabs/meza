import { beforeEach, describe, expect, it } from 'vitest';
import {
  recordPlayedSound,
  toggleFavoriteSound,
  useSoundboardPrefs,
} from './soundboardPrefs.ts';

describe('soundboard prefs', () => {
  beforeEach(() => {
    useSoundboardPrefs.setState({ favorites: [], recents: [] });
  });

  it('toggles a favorite on and off', () => {
    toggleFavoriteSound('a');
    toggleFavoriteSound('b');
    expect(useSoundboardPrefs.getState().favorites).toEqual(['a', 'b']);
    toggleFavoriteSound('a');
    expect(useSoundboardPrefs.getState().favorites).toEqual(['b']);
  });

  it('keeps the 8 most recently played, newest first, without repeats', () => {
    for (const id of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '3'])
      recordPlayedSound(id);
    expect(useSoundboardPrefs.getState().recents).toEqual([
      '3',
      '9',
      '8',
      '7',
      '6',
      '5',
      '4',
      '2',
    ]);
  });
});
