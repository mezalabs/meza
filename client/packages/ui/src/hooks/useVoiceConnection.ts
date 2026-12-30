import {
  deriveVoiceKey,
  fetchAndCacheChannelKeys,
  getChannelKey,
  getLatestKeyVersion,
  joinVoiceChannel,
  leaveVoiceChannel,
  mapVoiceError,
  onServerForgotten,
  playSound,
  soundManager,
  startsMuted,
  useAuthStore,
  useVoiceParticipantsStore,
  useVoiceStore,
  type VoiceRestore,
  type VoiceState,
} from '@meza/core';
import { isE2EESupported } from 'livekit-client';
import {
  resetE2EEKeyProvider,
  voiceKey,
} from '../components/voice/PersistentVoiceConnection.tsx';
import { useTilingStore } from '../stores/tiling.ts';
import { forgetVoiceRejoin } from './voiceRejoin.ts';

function isWebRTCAvailable(): boolean {
  return (
    typeof RTCPeerConnection !== 'undefined' &&
    typeof navigator.mediaDevices !== 'undefined' &&
    typeof navigator.mediaDevices.getUserMedia !== 'undefined'
  );
}

/**
 * The user is in this channel's call. Joining, or reconnecting to, it does not
 * count: a call stuck reconnecting can be joined afresh.
 */
export function isInVoiceCall(
  voice: Pick<VoiceState, 'channelId' | 'status'>,
  channelId: string,
): boolean {
  return voice.channelId === channelId && voice.status === 'connected';
}

export async function voiceConnect(channelId: string, channelName: string) {
  if (!isWebRTCAvailable()) {
    useVoiceStore
      .getState()
      .setError(
        "You're on a privacy-focused browser. Great taste :) If you want to voice chat, enable media.peerconnection.enabled in about:config. You may also need to set media.peerconnection.ice.no_host and media.peerconnection.ice.proxy_only_if_behind_proxy to false.",
      );
    return;
  }

  // Block unsupported browsers — mixed encrypted/unencrypted causes silent failure
  if (!isE2EESupported()) {
    useVoiceStore
      .getState()
      .setError(
        'Your browser does not support encrypted voice calls. Please update to Chrome 86+, Firefox 117+, or Safari 15.4+.',
      );
    return;
  }

  // Prevent double-join, and rejoining the call the user is already in.
  const voice = useVoiceStore.getState();
  if (voice.status === 'connecting' || isInVoiceCall(voice, channelId)) return;

  // Joining by hand replaces whatever call the app meant to put back.
  forgetVoiceRejoin();
  try {
    await joinVoice(channelId, channelName);
  } catch (err) {
    useVoiceStore.getState().setError(mapVoiceError(err));
  }
}

/**
 * Show a voice channel in the focused pane and join its call, moving the user
 * out of any other. Selecting a voice channel only shows it; this is the
 * sidebar's one-step join (double-click, or Join Voice in its menu).
 */
export function openAndJoinVoice(channelId: string, channelName: string) {
  const tiling = useTilingStore.getState();
  tiling.setPaneContent(tiling.focusedPaneId, { type: 'voice', channelId });
  void voiceConnect(channelId, channelName);
}

/**
 * Join a voice channel, leaving the current one. Throws if the join fails,
 * with the call state rolled back. `restore` puts back the microphone and
 * deafen of a call being rejoined.
 */
export async function joinVoice(
  channelId: string,
  channelName: string,
  restore: VoiceRestore | null = null,
): Promise<boolean> {
  const seq = ++joinSeq;
  const state = useVoiceStore.getState();

  // Mark the switch before leaving, so the old room's disconnect reads as a
  // switch rather than a dropped call (no call-end sound, no state reset).
  useVoiceStore.getState().setConnecting(channelId, channelName, restore);

  // Auto-leave previous channel (Discord pattern: no confirmation)
  if (
    state.channelId &&
    state.channelId !== channelId &&
    state.status === 'connected'
  ) {
    await leaveVoiceChannel(state.channelId).catch(() => {});
  }
  // Have every sound ready, so push-to-talk starts without a delay.
  void soundManager.warm();

  // Optimistic: show local user in channel immediately
  const userId = useAuthStore.getState().user?.id;
  if (userId) {
    useVoiceParticipantsStore.getState().upsertParticipant(channelId, {
      userId,
      isMuted: startsMuted(restore),
      isDeafened: !!restore?.deafened,
      isStreamingVideo: false,
    });
  }

  try {
    // Fetch channel key and join RPC in parallel (independent operations)
    const [, res] = await Promise.all([
      fetchAndCacheChannelKeys(channelId),
      joinVoiceChannel(channelId),
    ]);

    // Derive voice-specific subkey via HKDF (domain separation from text encryption)
    const keyVersion = getLatestKeyVersion(channelId);
    if (keyVersion === null) {
      throw new Error('Encryption key unavailable');
    }
    const channelKey = await getChannelKey(channelId, keyVersion);
    if (!channelKey) {
      throw new Error('Encryption key unavailable');
    }
    const derivedKey = await deriveVoiceKey(channelKey, channelId);

    // Set key on provider BEFORE LiveKitRoom connects.
    // Defensive copy — never share the backing ArrayBuffer with the channel key cache.
    await voiceKey.set(new Uint8Array(derivedKey).buffer as ArrayBuffer);

    // Hung up, or another join started, while this one was on its way.
    if (seq !== joinSeq) return false;
    useVoiceStore
      .getState()
      .setConnected(
        res.livekitUrl,
        res.livekitToken,
        res.canScreenShare,
        res.canUseSoundboard,
      );
    // A rejoin sounds once its room is up, not for every attempt.
    if (!restore) playSound('call-connect');
    return true;
  } catch (err) {
    // Rollback optimistic add on failure
    if (userId) {
      useVoiceParticipantsStore.getState().removeParticipant(channelId, userId);
    }
    throw err;
  }
}

/** Bumped by every join and hang-up, so a join can tell it was superseded. */
let joinSeq = 0;

/**
 * Make the join on its way, if any, end without connecting, as a hang-up
 * would. For a rejoin that gave up waiting on it.
 */
export function abandonJoin() {
  joinSeq++;
}

export function voiceDisconnect() {
  joinSeq++;
  // Hanging up is on purpose: nothing to put back after a restart.
  forgetVoiceRejoin();
  const state = useVoiceStore.getState();
  if (state.channelId) {
    // Optimistic: remove local user from channel immediately
    const userId = useAuthStore.getState().user?.id;
    if (userId) {
      useVoiceParticipantsStore
        .getState()
        .removeParticipant(state.channelId, userId);
    }
    leaveVoiceChannel(state.channelId).catch(() => {});
    // Close voice and screen-share panes for this channel in a single update
    const disconnectedChannelId = state.channelId;
    useTilingStore
      .getState()
      .closePanesMatching(
        (content) =>
          (content.type === 'voice' || content.type === 'screenShare') &&
          content.channelId === disconnectedChannelId,
      );
  }
  // Before the store update, which unmounts the room's handlers and its ref.
  resetE2EEKeyProvider();
  useVoiceStore.getState().disconnect();
  playSound('call-end');
}

/** Stable hook — returns the same function references across renders. */
// Leaving a server, or being removed from it, also ends a call in one of its
// channels.
onServerForgotten((_serverId, channelIds) => {
  const { channelId } = useVoiceStore.getState();
  if (channelId && channelIds.has(channelId)) voiceDisconnect();
});

export function useVoiceConnection() {
  return { connect: voiceConnect, disconnect: voiceDisconnect };
}
