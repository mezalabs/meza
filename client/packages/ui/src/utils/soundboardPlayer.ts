import { getMediaURL, useAudioSettingsStore, useVoiceStore } from '@meza/core';
import { LocalAudioTrack, type Room, RoomEvent, Track } from 'livekit-client';
import { create } from 'zustand';
import { getVoiceRoom } from './voiceControls.ts';

/** After playing a sound, how long before this user can play another. */
const SOUNDBOARD_COOLDOWN_MS = 2_000;
/** Most sounds one user plays at once; a new one stops the oldest. */
const MAX_OVERLAPPING_SOUNDS = 3;

interface SoundboardPlayback {
  /** Sounds playing to the call right now, by ID. */
  playing: string[];
  /** When the cooldown after the last play ends (epoch ms); 0 when none. */
  cooldownUntil: number;
}

export const useSoundboardPlayback = create<SoundboardPlayback>(() => ({
  playing: [],
  cooldownUntil: 0,
}));

export interface PlayableSound {
  id: string;
  /** "/media/{attachmentId}", as the server sends it. */
  audioUrl: string;
}

let ctx: AudioContext | null = null;

function audioContext(): AudioContext {
  if (!ctx) ctx = new AudioContext();
  return ctx;
}

/**
 * Play the user's own sound to them too, when they ask to hear it: at their
 * soundboard volume, on their chosen output, and not while deafened.
 * Exported for tests.
 */
export function hearLocally(audio: AudioContext, source: AudioNode) {
  const settings = useAudioSettingsStore.getState();
  if (!settings.hearOwnSoundboard || useVoiceStore.getState().isDeafened)
    return;
  const sink = (audio as { setSinkId?: (id: string) => Promise<void> })
    .setSinkId;
  // The context outlives the choice, so going back to the default ('') has to
  // be set too.
  if (sink) sink.call(audio, settings.outputDeviceId ?? '').catch(() => {});
  const gain = audio.createGain();
  gain.gain.value = settings.soundboardVolume;
  source.connect(gain).connect(audio.destination);
}

/** Decoded sounds by audio URL; a failed load is dropped so it can retry. */
const buffers = new Map<string, Promise<AudioBuffer>>();

function loadSound(audioUrl: string): Promise<AudioBuffer> {
  let buffer = buffers.get(audioUrl);
  if (!buffer) {
    buffer = (async () => {
      const res = await fetch(getMediaURL(audioUrl.replace(/^\/media\//, '')));
      if (!res.ok) throw new Error(`Sound download failed: ${res.status}`);
      return audioContext().decodeAudioData(await res.arrayBuffer());
    })();
    buffers.set(audioUrl, buffer);
    buffer.catch(() => buffers.delete(audioUrl));
  }
  return buffer;
}

/**
 * The call's soundboard track: one Web Audio destination published as an
 * Unknown-source track, which every sound in the call plays into. It lives as
 * long as the connection, not the UI that played the sound, so closing the
 * soundboard or leaving the voice view never cuts a sound off.
 */
interface SoundboardTrack {
  room: Room;
  output: MediaStreamAudioDestinationNode;
  published: Promise<unknown>;
  sources: Set<AudioBufferSourceNode>;
  release: () => void;
}

let current: SoundboardTrack | null = null;

function soundboardTrack(room: Room): SoundboardTrack {
  if (current?.room === room) return current;
  current?.release();

  const output = audioContext().createMediaStreamDestination();
  const [mediaTrack] = output.stream.getAudioTracks();
  if (!mediaTrack) throw new Error('Soundboard output has no audio track');
  const track = new LocalAudioTrack(mediaTrack, undefined, true);
  const sources = new Set<AudioBufferSourceNode>();

  const release = () => {
    room.off(RoomEvent.Disconnected, release);
    for (const source of sources) {
      source.onended = null;
      source.stop();
    }
    sources.clear();
    room.localParticipant.unpublishTrack(track).catch(() => {});
    track.stop();
    if (current?.room === room) current = null;
    useSoundboardPlayback.setState({ playing: [] });
  };
  room.on(RoomEvent.Disconnected, release);

  const published = room.localParticipant.publishTrack(track, {
    source: Track.Source.Unknown,
    dtx: false,
  });
  // A failed publish leaves nothing to keep; the next play tries again.
  published.catch(release);

  current = { room, output, published, sources, release };
  return current;
}

/**
 * Play a sound to everyone in the call. Returns false when it didn't play:
 * no call, no Use Soundboard permission, still cooling down, or the sound
 * failed to load or publish.
 */
export async function playSoundboardSound(
  sound: PlayableSound,
): Promise<boolean> {
  const room = getVoiceRoom();
  const now = Date.now();
  if (
    !room ||
    !useVoiceStore.getState().canUseSoundboard ||
    now < useSoundboardPlayback.getState().cooldownUntil
  ) {
    return false;
  }
  useSoundboardPlayback.setState({
    cooldownUntil: now + SOUNDBOARD_COOLDOWN_MS,
  });

  try {
    const audio = audioContext();
    if (audio.state === 'suspended') await audio.resume();
    const track = soundboardTrack(room);
    const [buffer] = await Promise.all([
      loadSound(sound.audioUrl),
      track.published,
    ]);
    if (current !== track) return false; // Disconnected meanwhile.

    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.connect(track.output);
    hearLocally(audio, source);
    for (const oldest of track.sources) {
      if (track.sources.size < MAX_OVERLAPPING_SOUNDS) break;
      oldest.stop(); // Its onended still clears its playing state.
      track.sources.delete(oldest);
    }
    track.sources.add(source);
    useSoundboardPlayback.setState((s) => ({
      playing: [...s.playing, sound.id],
    }));
    source.onended = () => {
      track.sources.delete(source);
      useSoundboardPlayback.setState((s) => {
        const i = s.playing.indexOf(sound.id);
        return i === -1 ? s : { playing: s.playing.filter((_, j) => j !== i) };
      });
    };
    source.start();
    return true;
  } catch {
    return false;
  }
}
