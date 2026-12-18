/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import {
  deafenSound,
  holdMicSound,
  messageSound,
  micSound,
  roomDisconnectedSound,
  SOUND_TYPES,
  SOUNDS,
  streamViewerSound,
} from './catalog.ts';

describe('sound files', () => {
  const onDisk = Object.keys(
    import.meta.glob('../../../web/public/sounds/*', { query: '?url' }),
  ).map((path) => path.replace('../../../web/public', ''));
  const used = new Set(SOUND_TYPES.map((type) => SOUNDS[type].file));

  it('has a file for every sound type', () => {
    expect([...used].filter((file) => !onDisk.includes(file))).toEqual([]);
  });

  it('ships no file that nothing plays', () => {
    expect(onDisk.filter((file) => !used.has(file))).toEqual([]);
  });
});

describe('which sound an event plays', () => {
  it('ranks mention over dm over message', () => {
    const channel = { isDM: false, mentionsYou: false, isMention: false };
    expect(messageSound(channel)).toBe('message');
    expect(messageSound({ ...channel, isMention: true })).toBe('mention');
    // Direct messages always count as mentions (notify/rules.ts).
    const dm = { isDM: true, mentionsYou: false, isMention: true };
    expect(messageSound(dm)).toBe('dm');
    expect(messageSound({ ...dm, mentionsYou: true })).toBe('mention');
  });

  it('gives mute and deafen their own pairs', () => {
    expect([micSound(false), micSound(true)]).toEqual(['mute', 'unmute']);
    expect([deafenSound(true), deafenSound(false)]).toEqual([
      'deafen',
      'undeafen',
    ]);
  });

  it('plays push-to-talk sounds only when the hold opened the mic', () => {
    expect(holdMicSound('press', true)).toBe('ptt-start');
    expect(holdMicSound('release', false)).toBe('ptt-stop');
    // Held to mute: silent.
    expect(holdMicSound('press', false)).toBeNull();
    expect(holdMicSound('release', true)).toBeNull();
  });

  it('never throttles push-to-talk', () => {
    expect(SOUNDS['ptt-start'].cooldown).toBe(0);
    expect(SOUNDS['ptt-stop'].cooldown).toBe(0);
  });

  it('plays the disconnect sound only for a call that was cut off', () => {
    expect(roomDisconnectedSound('connected')).toBe('call-end');
    expect(roomDisconnectedSound('reconnecting')).toBe('call-end');
    // Left on purpose (already played), or switching channels.
    expect(roomDisconnectedSound('idle')).toBeNull();
    expect(roomDisconnectedSound('connecting')).toBeNull();
  });

  it('reads stream viewer messages', () => {
    expect(streamViewerSound('join')).toBe('stream-join');
    expect(streamViewerSound('leave')).toBe('stream-leave');
    expect(streamViewerSound('other')).toBeNull();
    expect(streamViewerSound(undefined)).toBeNull();
  });
});
