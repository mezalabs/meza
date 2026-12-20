import {
  ChannelType,
  getProfile,
  getVoiceChannelState,
  isVoiceAccessDenied,
  useAuthStore,
  useChannelStore,
  useGatewayStore,
  useUsersStore,
  useVoiceParticipantsStore,
  useVoiceStore,
} from '@meza/core';

const POLL_INTERVAL = 10_000;
/** Waits before asking again when a request the sidebar is waiting on fails. */
const RETRY_DELAYS = [1_000, 3_000];

/**
 * Keeps the participants of a server's voice channels current until the
 * returned function is called. Every channel is asked about on an interval,
 * and at once when there is reason to: it appeared in the channel list, or
 * the gateway reconnected.
 */
export function pollVoiceParticipants(serverId: string): () => void {
  let stopped = false;
  let voiceChannelIds = new Set<string>();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();

  /** The local user, while joining or in this channel: the server may not
   * list them until their LiveKit join lands. */
  const pinnedIn = (channelId: string) => {
    const voice = useVoiceStore.getState();
    return voice.channelId === channelId && voice.status !== 'idle'
      ? useAuthStore.getState().user?.id
      : null;
  };

  const refresh = async (channelId: string, retryDelays: number[] = []) => {
    // A tick taken before the request: the answer can only describe the
    // channel as of now, so anything that changes live after this wins.
    const requestedAt = useVoiceParticipantsStore.getState().beginSnapshot();
    try {
      const { participants } = await getVoiceChannelState(channelId);
      if (stopped) return;
      useVoiceParticipantsStore.getState().applySnapshot(
        channelId,
        participants.map((p) => ({
          userId: p.userId,
          isMuted: p.isMuted,
          isStreamingVideo: p.isStreamingVideo,
        })),
        requestedAt,
        pinnedIn(channelId),
      );

      const profiles = useUsersStore.getState().profiles;
      for (const p of participants) {
        if (!profiles[p.userId]) getProfile(p.userId).catch(() => {});
      }
    } catch (err) {
      if (stopped) return;
      if (isVoiceAccessDenied(err)) {
        // Not ours to see: drop what we had from before.
        useVoiceParticipantsStore
          .getState()
          .applySnapshot(channelId, [], requestedAt);
        return;
      }
      // Any other failure says nothing about who is there: keep what we have
      // and ask again, at the latest with the next poll.
      const [delay, ...later] = retryDelays;
      if (delay === undefined) return;
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        if (voiceChannelIds.has(channelId)) refresh(channelId, later);
      }, delay);
      retryTimers.add(timer);
    }
  };

  /** Ask about voice channels new to the list, and forget those gone from it. */
  const syncChannels = () => {
    const previous = voiceChannelIds;
    const channels = useChannelStore.getState().byServer[serverId] ?? [];
    voiceChannelIds = new Set(
      channels.filter((ch) => ch.type === ChannelType.VOICE).map((ch) => ch.id),
    );
    for (const id of previous) {
      if (voiceChannelIds.has(id)) continue;
      // An empty snapshot rather than clearChannel, which would let an answer
      // still on its way bring the old list back.
      const store = useVoiceParticipantsStore.getState();
      store.applySnapshot(id, [], store.beginSnapshot(), pinnedIn(id));
    }
    for (const id of voiceChannelIds) {
      if (!previous.has(id)) refresh(id, RETRY_DELAYS);
    }
  };

  syncChannels();
  const unsubscribeChannels = useChannelStore.subscribe((state, prev) => {
    if (state.byServer[serverId] !== prev.byServer[serverId]) syncChannels();
  });
  const unsubscribeGateway = useGatewayStore.subscribe((state, prev) => {
    if (state.reconnectCount === prev.reconnectCount) return;
    for (const id of voiceChannelIds) refresh(id, RETRY_DELAYS);
  });
  const interval = setInterval(() => {
    for (const id of voiceChannelIds) refresh(id);
  }, POLL_INTERVAL);

  return () => {
    stopped = true;
    unsubscribeChannels();
    unsubscribeGateway();
    clearInterval(interval);
    for (const timer of retryTimers) clearTimeout(timer);
    useVoiceParticipantsStore.getState().clearAll();
  };
}
