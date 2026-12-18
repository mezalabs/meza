import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOUND_TYPES } from '../sound/catalog.ts';
import { readEnabledSounds } from './notificationSettings.ts';

describe('readEnabledSounds', () => {
  it('turns on sounds added since the settings were saved', () => {
    const enabled = readEnabledSounds({ message: false, mention: true });
    expect(Object.keys(enabled).sort()).toEqual([...SOUND_TYPES].sort());
    expect(enabled.message).toBe(false);
    expect(enabled['ptt-start']).toBe(true);
  });

  it('keeps deafen silent for whoever had turned the mute sounds off', () => {
    const old = readEnabledSounds({ mute: false, unmute: true });
    expect([old.deafen, old.undeafen]).toEqual([false, true]);
    const chosen = readEnabledSounds({ mute: false, deafen: true });
    expect(chosen.deafen).toBe(true);
  });

  it('ignores unknown sounds and values that are not booleans', () => {
    const enabled = readEnabledSounds({ dm: 'no', gone: false });
    expect(enabled.dm).toBe(true);
    expect(enabled).not.toHaveProperty('gone');
  });
});

describe('useNotificationSettingsStore', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('loads settings saved before the new sounds existed', async () => {
    const saved = JSON.stringify({
      soundEnabled: false,
      enabledSounds: { 'voice-join': false, mute: true, unmute: true },
      notificationVolume: 0.3,
      badgeMode: 'off',
    });
    vi.stubGlobal('localStorage', {
      getItem: (k: string) =>
        k === 'meza:notification_settings' ? saved : null,
      setItem: () => {},
      removeItem: () => {},
    });
    vi.resetModules();
    const { useNotificationSettingsStore } = await import(
      './notificationSettings.ts'
    );
    const s = useNotificationSettingsStore.getState();
    expect(s.soundEnabled).toBe(false);
    expect(s.notificationVolume).toBe(0.3);
    expect(s.badgeMode).toBe('off');
    expect(s.enabledSounds['voice-join']).toBe(false);
    expect(s.enabledSounds.deafen).toBe(true);
  });
});
