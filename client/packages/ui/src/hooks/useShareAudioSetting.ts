import { useStreamSettingsStore } from '@meza/core';
import { useCanExcludeOwnAudio } from './useCanExcludeOwnAudio.ts';

export interface ShareAudioSetting {
  /** Whether a share from this computer asks for system audio. */
  checked: boolean;
  toggle: () => void;
  /**
   * Whether that audio leaves Meza's own sound out; null while unknown.
   * When false, the switch is a separate, off-by-default setting and the
   * UI should say viewers will hear the call.
   */
  canExclude: boolean | null;
}

/**
 * The "Share audio" switch on desktop. It reads and writes `shareAudio`
 * where Meza's own sound can be kept out of system audio and
 * `shareAudioWithCall` where it can't, so a choice made knowing about the
 * echo doesn't carry over to a computer without it, and back.
 */
export function useShareAudioSetting(): ShareAudioSetting {
  const canExclude = useCanExcludeOwnAudio();
  const shareAudio = useStreamSettingsStore((s) => s.shareAudio);
  const withCall = useStreamSettingsStore((s) => s.shareAudioWithCall);
  // Until known, show the conservative one; the hook resolves at once.
  const filtered = canExclude === true;
  const checked = filtered ? shareAudio : withCall;
  const toggle = () => {
    const store = useStreamSettingsStore.getState();
    if (filtered) store.setShareAudio(!checked);
    else store.setShareAudioWithCall(!checked);
  };
  return { checked, toggle, canExclude };
}
