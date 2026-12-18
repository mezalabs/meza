import type { SoundType } from '@meza/core';

/** The per-sound switches in Settings > Notifications, by heading. */
export const SOUND_GROUPS: {
  title: string;
  sounds: { type: SoundType; label: string }[];
}[] = [
  {
    title: 'Messages',
    sounds: [
      { type: 'message', label: 'Channel messages' },
      { type: 'dm', label: 'Direct messages' },
      { type: 'mention', label: 'Mentions (@you, @everyone)' },
    ],
  },
  {
    title: 'Voice and calls',
    sounds: [
      { type: 'voice-join', label: 'Someone joins your voice channel' },
      { type: 'voice-leave', label: 'Someone leaves your voice channel' },
      { type: 'call-connect', label: 'You join a voice channel' },
      { type: 'call-end', label: 'You leave or are disconnected from voice' },
      { type: 'mute', label: 'You mute your microphone' },
      { type: 'unmute', label: 'You unmute your microphone' },
      { type: 'deafen', label: 'You deafen yourself' },
      { type: 'undeafen', label: 'You undeafen yourself' },
      { type: 'ptt-start', label: 'Push-to-mute opens your microphone' },
      { type: 'ptt-stop', label: 'Push-to-mute closes it again' },
    ],
  },
  {
    title: 'Screen share',
    sounds: [
      { type: 'stream-start', label: 'Someone starts sharing their screen' },
      { type: 'stream-end', label: 'A screen share ends' },
      { type: 'stream-join', label: 'A viewer joins your screen share' },
      { type: 'stream-leave', label: 'A viewer leaves your screen share' },
    ],
  },
];
