import type { MenuEntry } from './types.ts';

export interface VoiceMenuFacts {
  isSelf: boolean;
  /** Sharing their screen right now. */
  streaming: boolean;
  /** Muted on this device only ("Mute for Me"). */
  locallyMuted: boolean;
}

/**
 * What a voice channel adds to a person's menu. Everything here is local to
 * this device: their volume, muting them for you, and opening their stream.
 * Server-side moderation (server mute, deafen, move, disconnect) is separate.
 */
export function voiceEntries(f: VoiceMenuFacts): MenuEntry[] {
  if (f.isSelf) return [];
  const out: MenuEntry[] = [];
  if (f.streaming) {
    out.push({
      kind: 'action',
      id: 'watch-stream',
      label: 'Watch Stream',
      group: 'primary',
    });
  }
  out.push(
    { kind: 'custom', id: 'voice-volume', group: 'context' },
    {
      kind: 'check',
      id: 'voice-mute',
      label: 'Mute for Me',
      group: 'context',
      checked: f.locallyMuted,
    },
  );
  return out;
}
