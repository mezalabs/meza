import { useNotificationSettingsStore } from '../store/notificationSettings.ts';
import type { SoundType } from './catalog.ts';
import { soundManager } from './SoundManager.ts';

/** Play a sound unless it, or all sounds, are turned off in settings. */
export function playSound(type: SoundType | null): void {
  if (!type) return;
  const { soundEnabled, enabledSounds } =
    useNotificationSettingsStore.getState();
  if (soundEnabled && enabledSounds[type]) void soundManager.play(type);
}
