import { useAudioSettingsStore, useVoiceStore } from '@meza/core';
import {
  type RemoteParticipant,
  type RemoteTrack,
  Track,
  TrackEvent,
} from 'livekit-client';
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

/**
 * How far ahead a screen share is buffered on the viewer, in ms.
 *
 * Opus codes music at 160 kbps in CELT mode, which has no in-band FEC, and
 * LiveKit turns RED off under E2EE. So the only repair for a lost audio
 * packet is a NACK retransmission. WebRTC's jitter buffer is sized for calls
 * (20-60 ms), so a resent packet arrives after its slot has played and the
 * decoder conceals the gap instead: each lost packet is an audible click or
 * warble. Measured end to end at 80 ms RTT and 2% loss, NACK brought back
 * every packet and 23-25 gaps per 20 s were still concealed. A buffer longer
 * than a round trip lets the retransmissions land in time.
 */
export const STREAM_BUFFER_MS = 250;

function buffer(track: RemoteTrack | undefined) {
  const receiver = track?.receiver;
  // Chromium and Safari; elsewhere the browser keeps its default.
  if (!track || !receiver || !('jitterBufferTarget' in receiver)) return;
  receiver.jitterBufferTarget = STREAM_BUFFER_MS;
  // LiveKit reuses receivers for later tracks (a microphone, a camera), and
  // has dropped its own reference by the time the track ends.
  track.once(TrackEvent.Ended, () => {
    receiver.jitterBufferTarget = null;
  });
}

/**
 * Buffer a sharer's stream audio, and its video by as much. LiveKit gives
 * every track its own media stream, so WebRTC doesn't sync the two: delaying
 * only the audio would leave it behind the picture. A share without audio
 * keeps its video as live as it was.
 */
export function bufferScreenShare(participant: RemoteParticipant): void {
  const audio = participant.getTrackPublication(Track.Source.ScreenShareAudio);
  if (!audio?.track) return;
  buffer(audio.track);
  buffer(participant.getTrackPublication(Track.Source.ScreenShare)?.track);
}
