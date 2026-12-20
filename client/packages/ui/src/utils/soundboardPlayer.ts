import {
  fetchEncryptedMedia,
  MediaPriority,
  raiseMediaPriority,
  useAudioSettingsStore,
  useVoiceStore,
} from '@meza/core';
import { LocalAudioTrack, type Room, RoomEvent, Track } from 'livekit-client';
import { create } from 'zustand';
import { getVoiceRoom } from './voiceControls.ts';

/** After playing a sound, how long before this user can play another. */
const SOUNDBOARD_COOLDOWN_MS = 2_000;
/** Most sounds one user plays at once; a new one stops the oldest. */
const MAX_OVERLAPPING_SOUNDS = 3;

/** A sound playing now, for the tile's progress ring. */
export interface SoundPlay {
  id: string;
  startedAt: number; // epoch ms
  duration: number; // ms
  /** Only this user hears it: a hover preview. */
  preview: boolean;
}

interface SoundboardPlayback {
  playing: SoundPlay[];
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
  /** The sound's own volume, 0 to 1; 0 on sounds from before it existed. */
  volume?: number;
}

/** A sound's gain: its volume, or full for sounds saved without one. */
export function soundGain(sound: PlayableSound): number {
  return sound.volume === undefined || sound.volume <= 0 ? 1 : sound.volume;
}

let ctx: AudioContext | null = null;

function audioContext(): AudioContext {
  if (!ctx) ctx = new AudioContext();
  return ctx;
}

/**
 * Play the user's own sound to them too, when they ask to hear it, the way
 * toSpeakers plays it. Exported for tests.
 */
export function hearLocally(audio: AudioContext, source: AudioNode) {
  if (useAudioSettingsStore.getState().hearOwnSoundboard) {
    toSpeakers(audio, source);
  }
}

/**
 * Play `node` to this user: at their soundboard volume, on their chosen
 * output, and not while deafened.
 */
function toSpeakers(audio: AudioContext, node: AudioNode) {
  const settings = useAudioSettingsStore.getState();
  if (useVoiceStore.getState().isDeafened) return;
  const sink = (audio as { setSinkId?: (id: string) => Promise<void> })
    .setSinkId;
  // The context outlives the choice, so going back to the default ('') has to
  // be set too.
  if (sink) sink.call(audio, settings.outputDeviceId ?? '').catch(() => {});
  const gain = audio.createGain();
  gain.gain.value = settings.soundboardVolume;
  node.connect(gain).connect(audio.destination);
}

/** Decoded sounds by audio URL; a failed load is dropped so it can retry. */
const buffers = new Map<string, Promise<AudioBuffer>>();

/**
 * Fetch and decode a sound, once. It downloads from a presigned URL, as all
 * media does, and not by fetching /media/{id}: that redirects to the bucket,
 * and from a page on another origin than the API (the desktop app's) the
 * browser sends the redirected request with Origin: null, which the bucket's
 * CORS refuses. `priority` places the download in the shared media queue, and
 * moves up one still waiting there from a less urgent call.
 * Exported for tests.
 */
export function loadSound(
  audioUrl: string,
  priority: number = MediaPriority.user,
): Promise<AudioBuffer> {
  const attachmentId = audioUrl.replace(/^\/media\//, '');
  let buffer = buffers.get(audioUrl);
  if (buffer) {
    raiseMediaPriority(attachmentId, false, priority);
  } else {
    buffer = (async () => {
      const bytes = await fetchEncryptedMedia(attachmentId, false, {
        priority,
      });
      return audioContext().decodeAudioData(bytes.buffer as ArrayBuffer);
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
    useSoundboardPlayback.setState((s) => ({
      playing: s.playing.filter((p) => p.preview),
    }));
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

    const gain = new GainNode(audio, { gain: soundGain(sound) });
    gain.connect(track.output);
    hearLocally(audio, gain);
    const source = new AudioBufferSourceNode(audio, { buffer });
    source.connect(gain);
    for (const oldest of track.sources) {
      if (track.sources.size < MAX_OVERLAPPING_SOUNDS) break;
      oldest.stop(); // Its onended still clears its playing state.
      track.sources.delete(oldest);
    }
    track.sources.add(source);
    const end = trackPlay(sound.id, buffer, false);
    source.onended = () => {
      track.sources.delete(source);
      gain.disconnect();
      end();
    };
    source.start();
    return true;
  } catch {
    return false;
  }
}

/** Mark a sound as playing until the returned function is called. */
function trackPlay(id: string, buffer: AudioBuffer, preview: boolean) {
  const play: SoundPlay = {
    id,
    startedAt: Date.now(),
    duration: buffer.duration * 1000,
    preview,
  };
  useSoundboardPlayback.setState((s) => ({ playing: [...s.playing, play] }));
  return () =>
    useSoundboardPlayback.setState((s) => ({
      playing: s.playing.filter((p) => p !== play),
    }));
}

let preview: AudioBufferSourceNode | null = null;
let previewTicket: object | null = null;

/**
 * Play a sound to this user only, as a hover preview, the way toSpeakers
 * plays it. Starting another preview, or stopPreview, ends it.
 */
export async function previewSoundboardSound(sound: PlayableSound) {
  stopPreview();
  const audio = audioContext();
  if (audio.state === 'suspended') await audio.resume().catch(() => {});
  const ticket = {};
  previewTicket = ticket;
  let buffer: AudioBuffer;
  try {
    buffer = await loadSound(sound.audioUrl);
  } catch {
    return;
  }
  if (previewTicket !== ticket) return; // Another preview, or a stop, since.
  const gain = new GainNode(audio, { gain: soundGain(sound) });
  toSpeakers(audio, gain);
  const source = new AudioBufferSourceNode(audio, { buffer });
  source.connect(gain);
  const end = trackPlay(sound.id, buffer, true);
  source.onended = () => {
    gain.disconnect();
    end();
    if (preview === source) preview = null;
  };
  preview = source;
  source.start();
}

export function stopPreview() {
  previewTicket = null;
  preview?.stop();
  preview = null;
}

/**
 * Play part of a decoded sound to this user, as toSpeakers plays it: the
 * editor's clip preview. Calls onEnd when it ends or is stopped; the returned
 * function stops it.
 */
export function playClip(
  buffer: AudioBuffer,
  clip: { start: number; end: number },
  volume: number,
  onEnd: () => void,
): () => void {
  stopPreview();
  const audio = audioContext();
  audio.resume().catch(() => {});
  const gain = new GainNode(audio, { gain: volume });
  toSpeakers(audio, gain);
  const source = new AudioBufferSourceNode(audio, { buffer });
  source.connect(gain);
  source.onended = () => {
    gain.disconnect();
    onEnd();
  };
  source.start(0, clip.start, clip.end - clip.start);
  return () => source.stop();
}

/**
 * Fetch and decode sounds ahead of a click, so the first play is instant.
 * They queue as on-screen thumbnails do, behind anything the user asked for.
 */
export function preloadSounds(sounds: readonly PlayableSound[]) {
  for (const sound of sounds) {
    loadSound(sound.audioUrl, MediaPriority.visible).catch(() => {});
  }
}
