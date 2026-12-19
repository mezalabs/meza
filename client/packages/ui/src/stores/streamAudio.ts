import { useAudioSettingsStore, useVoiceStore } from '@meza/core';
import { type RemoteParticipant, Track } from 'livekit-client';
import { create } from 'zustand';

/**
 * Which screen shares this viewer is listening to, by the sharer's identity.
 * Streams start silent: a viewer opts in with the stream's Unmute button.
 * Kept here rather than in that button, so a reconnect, a re-published
 * audio track or a remounted pane applies the viewer's choice instead of
 * silently muting a stream the button still shows as playing.
 */
interface StreamAudioState {
  listening: Record<string, boolean>;
  setListening: (identity: string, on: boolean) => void;
  reset: () => void;
}

export const useStreamAudioStore = create<StreamAudioState>()((set) => ({
  listening: {},
  setListening: (identity, on) =>
    set((s) => ({ listening: { ...s.listening, [identity]: on } })),
  reset: () => set({ listening: {} }),
}));

/**
 * Silent, as a gain. Not 0: LiveKit's RemoteAudioTrack reapplies a stored
 * volume on attach only `if (this.elementVolume)`, so a 0 set before the
 * audio element attaches is dropped and the stream plays at full volume.
 * ~-80 dB is inaudible.
 */
export const STREAM_SILENT_GAIN = 0.0001;

/**
 * The gain a screen share's audio plays at: silent unless the viewer
 * unmuted it, and while deafened; otherwise the output volume times the
 * stream's own.
 */
export function screenShareGain(opts: {
  listening: boolean;
  deafened: boolean;
  outputVolume: number;
  streamVolume: number;
}): number {
  if (!opts.listening || opts.deafened) return STREAM_SILENT_GAIN;
  return Math.max(opts.outputVolume * opts.streamVolume, STREAM_SILENT_GAIN);
}

/** A sharer's stream volume on this device; full until the viewer sets one. */
export function streamVolumeOf(
  streamVolumes: Record<string, number>,
  identity: string,
): number {
  return streamVolumes[identity] ?? 1;
}

/** Apply a remote participant's screen share audio gain from the stores. */
export function applyScreenShareAudioVolume(participant: RemoteParticipant) {
  const { outputVolume, streamVolumes } = useAudioSettingsStore.getState();
  const gain = screenShareGain({
    listening: !!useStreamAudioStore.getState().listening[participant.identity],
    deafened: useVoiceStore.getState().isDeafened,
    outputVolume,
    streamVolume: streamVolumeOf(streamVolumes, participant.identity),
  });
  try {
    participant.setVolume(gain, Track.Source.ScreenShareAudio);
  } catch {
    // GainNode may not be ready during track attach
  }
}
