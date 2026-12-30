import { useVoiceStore } from '@meza/core';
import { CornersOutIcon } from '@phosphor-icons/react';
import { useVoiceConnection } from '../../hooks/useVoiceConnection.ts';
import { useNavigationStore } from '../../stores/navigation.ts';
import { BAR_ICON_SIZE } from '../shared/barButton.ts';
import { SoundboardButton } from './SoundboardButton.tsx';
import {
  DisconnectButton,
  VOICE_BAR_BUTTON,
  VoiceBar,
} from './VoiceConnectionBar.tsx';

/**
 * Compact persistent bar shown on mobile when the user is in a voice call.
 * Appears above the sidebar footer or above the composer in the channel view.
 * Tap to open the call's full-screen view, the red button to disconnect.
 */
export function MobileVoiceBar() {
  const { disconnect } = useVoiceConnection();
  const openMobileVoice = useNavigationStore((s) => s.openMobileVoice);
  const openCall = () => {
    const { channelId } = useVoiceStore.getState();
    if (channelId) openMobileVoice(channelId);
  };
  const closeMobileVoice = useNavigationStore((s) => s.closeMobileVoice);

  return (
    <VoiceBar onOpen={openCall}>
      <SoundboardButton className={VOICE_BAR_BUTTON} iconSize={BAR_ICON_SIZE} />
      <button
        type="button"
        onClick={openCall}
        className={VOICE_BAR_BUTTON}
        aria-label="Open voice"
        title="Open voice"
      >
        <CornersOutIcon size={BAR_ICON_SIZE} aria-hidden="true" />
      </button>
      <DisconnectButton
        onClick={() => {
          closeMobileVoice();
          disconnect();
        }}
      />
    </VoiceBar>
  );
}
