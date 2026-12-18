import type { VoiceConnectionStatus } from '../store/voice.ts';

interface SoundSpec {
  /** Path under the web package's `public/`. */
  file: string;
  /** Minimum milliseconds between two plays. */
  cooldown: number;
}

const CATALOG = {
  message: { file: '/sounds/message.wav', cooldown: 2000 },
  // A mention and a direct message sound the same; each has its own switch.
  dm: { file: '/sounds/dm.wav', cooldown: 0 },
  mention: { file: '/sounds/dm.wav', cooldown: 2000 },
  'voice-join': { file: '/sounds/voice-join.wav', cooldown: 2000 },
  'voice-leave': {
    file: '/sounds/voice-leave.wav',
    cooldown: 2000,
  },
  // You joining sounds the same as someone else joining.
  'call-connect': { file: '/sounds/voice-join.wav', cooldown: 0 },
  'call-end': { file: '/sounds/call-end.wav', cooldown: 0 },
  'stream-start': { file: '/sounds/stream-start.wav', cooldown: 0 },
  'stream-end': { file: '/sounds/stream-end.wav', cooldown: 0 },
  'stream-join': {
    file: '/sounds/stream-join.wav',
    cooldown: 2000,
  },
  'stream-leave': {
    file: '/sounds/stream-leave.wav',
    cooldown: 2000,
  },
  mute: { file: '/sounds/mute.wav', cooldown: 0 },
  unmute: { file: '/sounds/unmute.wav', cooldown: 0 },
  deafen: { file: '/sounds/deafen.wav', cooldown: 0 },
  undeafen: { file: '/sounds/undeafen.wav', cooldown: 0 },
  'ptt-start': { file: '/sounds/ptt-start.wav', cooldown: 0 },
  'ptt-stop': { file: '/sounds/ptt-stop.wav', cooldown: 0 },
} as const satisfies Record<string, SoundSpec>;

export type SoundType = keyof typeof CATALOG;

export const SOUNDS: Record<SoundType, SoundSpec> = CATALOG;
export const SOUND_TYPES = Object.keys(CATALOG) as SoundType[];

// --- Which sound an event plays ---

/** A message that notifies plays one sound: mention > dm > message. */
export function messageSound(message: {
  isDM: boolean;
  /** You are mentioned by name, not through a role or @everyone. */
  mentionsYou: boolean;
  /** The message counts as a mention (notify/rules.ts). */
  isMention: boolean;
}): SoundType {
  if (message.isDM && !message.mentionsYou) return 'dm';
  return message.isMention ? 'mention' : 'message';
}

/** You toggled your microphone. */
export function micSound(micOn: boolean): SoundType {
  return micOn ? 'unmute' : 'mute';
}

/** You toggled deafen. It also mutes you, but only this sound plays. */
export function deafenSound(deafened: boolean): SoundType {
  return deafened ? 'deafen' : 'undeafen';
}

/**
 * You pressed or released Push-to-mute. While you are muted it works as
 * push-to-talk, opening the mic for as long as it is held, and that has
 * sounds. Holding it to mute yourself stays silent.
 */
export function holdMicSound(
  phase: 'press' | 'release',
  micOn: boolean,
): SoundType | null {
  if (phase === 'press') return micOn ? 'ptt-start' : null;
  return micOn ? null : 'ptt-stop';
}

/**
 * The room disconnected while voice was in `status`. Leaving on purpose has
 * already reset it to idle and played its sound, and switching channels
 * (connecting) is not a disconnect.
 */
export function roomDisconnectedSound(
  status: VoiceConnectionStatus,
): SoundType | null {
  return status === 'connected' || status === 'reconnecting'
    ? 'call-end'
    : null;
}

/** A `meza:stream-viewer` message about your own stream. */
export function streamViewerSound(type: unknown): SoundType | null {
  if (type === 'join') return 'stream-join';
  return type === 'leave' ? 'stream-leave' : null;
}
