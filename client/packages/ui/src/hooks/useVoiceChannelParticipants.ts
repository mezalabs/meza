import {
  ChannelType,
  getProfile,
  getVoiceChannelState,
  isVoiceAccessDenied,
  useAuthStore,
  useChannelStore,
  useUsersStore,
  useVoiceParticipantsStore,
  useVoiceStore,
} from '@meza/core';
import { useEffect, useRef } from 'react';

const POLL_INTERVAL = 10_000;

export function useVoiceChannelParticipants(
  serverId: string | null,
  isAuthenticated: boolean,
) {
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!isAuthenticated || !serverId) {
      useVoiceParticipantsStore.getState().clearAll();
      return;
    }

    const fetchAll = () => {
      const channels = useChannelStore.getState().byServer[serverId] ?? [];
      const voiceChannels = channels.filter(
        (ch) => ch.type === ChannelType.VOICE,
      );

      for (const ch of voiceChannels) {
        // A tick taken before the request: the answer can only describe the
        // channel as of now, so anything that changes live after this wins.
        const requestedAt = useVoiceParticipantsStore
          .getState()
          .beginSnapshot();
        getVoiceChannelState(ch.id)
          .then((res) => {
            // The local user, while joining or in this channel: the server
            // may not list them until their LiveKit join lands.
            const voice = useVoiceStore.getState();
            const pinned =
              voice.channelId === ch.id && voice.status !== 'idle'
                ? useAuthStore.getState().user?.id
                : null;
            useVoiceParticipantsStore.getState().applySnapshot(
              ch.id,
              res.participants.map((p) => ({
                userId: p.userId,
                isMuted: p.isMuted,
                isStreamingVideo: p.isStreamingVideo,
              })),
              requestedAt,
              pinned,
            );

            const profiles = useUsersStore.getState().profiles;
            for (const p of res.participants) {
              if (!profiles[p.userId]) {
                getProfile(p.userId).catch(() => {});
              }
            }
          })
          .catch((err) => {
            // Not ours to see: drop what we had from before.
            if (isVoiceAccessDenied(err)) {
              useVoiceParticipantsStore
                .getState()
                .applySnapshot(ch.id, [], requestedAt);
            }
            // Any other failed poll says nothing about who is there; keep
            // what we have and let the next one try again.
          });
      }
    };

    fetchAll();
    intervalRef.current = setInterval(fetchAll, POLL_INTERVAL);

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
      useVoiceParticipantsStore.getState().clearAll();
    };
  }, [serverId, isAuthenticated]);
}
