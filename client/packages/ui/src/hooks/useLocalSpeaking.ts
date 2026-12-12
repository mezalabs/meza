import { useTracks } from '@livekit/components-react';
import { Track } from 'livekit-client';
import { useEffect, useState } from 'react';
import {
  nextSpeakingState,
  POLL_MS,
  rms,
  type SpeakingState,
} from '../audio/speaking.ts';

interface Monitor {
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  timer: ReturnType<typeof setInterval>;
  state: SpeakingState;
  listeners: Set<(speaking: boolean) => void>;
}

/**
 * One analyser per mic track, shared by every component that asks.
 *
 * This used to run per hook call: a new AudioContext and a
 * requestAnimationFrame loop for the voice panel, the sidebar footer and
 * every voice participant row in the sidebar. Each AudioContext is its own
 * real-time audio stream, and a rAF loop keeps the renderer producing frames
 * at the display's refresh rate (144 Hz or more on gaming monitors), which
 * competes with a game for CPU and GPU. A timer does neither.
 */
const monitors = new Map<MediaStreamTrack, Monitor>();

function subscribe(
  track: MediaStreamTrack,
  listener: (speaking: boolean) => void,
): () => void {
  let monitor = monitors.get(track);
  if (!monitor) {
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    // ~43 ms at 48 kHz: each poll measures nearly the whole interval since
    // the last one, not a 5 ms slice of it.
    analyser.fftSize = 2048;
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    source.connect(analyser);
    const data = new Float32Array(analyser.fftSize);

    const m: Monitor = {
      ctx,
      source,
      state: { speaking: false, silentCount: 0 },
      listeners: new Set(),
      timer: setInterval(() => {
        analyser.getFloatTimeDomainData(data);
        const next = nextSpeakingState(m.state, rms(data));
        const changed = next.speaking !== m.state.speaking;
        m.state = next;
        if (changed) for (const l of m.listeners) l(next.speaking);
      }, POLL_MS),
    };
    monitor = m;
    monitors.set(track, m);
  }

  const m = monitor;
  m.listeners.add(listener);
  listener(m.state.speaking);

  return () => {
    m.listeners.delete(listener);
    if (m.listeners.size > 0) return;
    clearInterval(m.timer);
    m.source.disconnect();
    m.ctx.close().catch(() => {});
    monitors.delete(track);
  };
}

/**
 * Detects speaking state for the local participant using Web Audio API
 * (AnalyserNode) for near-instant feedback (~50ms) instead of LiveKit's
 * server-round-tripped ActiveSpeakersChanged event (~600-1500ms).
 */
export function useLocalSpeaking(): boolean {
  const tracks = useTracks([Track.Source.Microphone], {
    onlySubscribed: false,
  });
  const localTrack = tracks.find((t) => t.participant.isLocal);
  const mediaStreamTrack = localTrack?.publication?.track?.mediaStreamTrack;
  const isMuted = localTrack?.publication?.isMuted ?? true;

  const [speaking, setSpeaking] = useState(false);

  useEffect(() => {
    if (!mediaStreamTrack || isMuted) {
      setSpeaking(false);
      return;
    }
    return subscribe(mediaStreamTrack, setSpeaking);
  }, [mediaStreamTrack, isMuted]);

  return speaking;
}
