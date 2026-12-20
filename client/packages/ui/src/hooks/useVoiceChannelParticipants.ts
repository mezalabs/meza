import { useVoiceParticipantsStore } from '@meza/core';
import { useEffect } from 'react';
import { pollVoiceParticipants } from './voiceParticipantsPolling.ts';

/** Keeps the sidebar's voice participants current for the selected server. */
export function useVoiceChannelParticipants(
  serverId: string | null,
  isAuthenticated: boolean,
) {
  useEffect(() => {
    if (!isAuthenticated || !serverId) {
      useVoiceParticipantsStore.getState().clearAll();
      return;
    }
    return pollVoiceParticipants(serverId);
  }, [serverId, isAuthenticated]);
}
