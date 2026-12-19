import type { Room } from 'livekit-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  pressHoldMute,
  releaseHoldMute,
  setVoiceRoom,
  toggleMute,
} from './voiceControls.ts';

/** A room whose microphone takes a moment to change, as LiveKit's does. */
function joinRoom(micOn: boolean) {
  const lp = {
    identity: 'me',
    isMicrophoneEnabled: micOn,
    async setMicrophoneEnabled(enabled: boolean) {
      await new Promise((r) => setTimeout(r, 5));
      lp.isMicrophoneEnabled = enabled;
    },
  };
  setVoiceRoom({ localParticipant: lp } as unknown as Room);
  return lp;
}
// Fake timers: settle runs every pending mic change to completion, however
// many are queued. (A fixed 40ms wait raced six queued 5ms changes and
// failed under load.)
const settle = () => vi.runAllTimersAsync();

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  setVoiceRoom(null);
  vi.useRealTimers();
});

it('closes the mic again after a tap shorter than the mic takes to open', async () => {
  const lp = joinRoom(false);
  expect(pressHoldMute()).toBe(true);
  expect(releaseHoldMute()).toBe(false);
  await settle();
  expect(lp.isMicrophoneEnabled).toBe(false);
});

it('keeps tapping in step', async () => {
  const lp = joinRoom(false);
  for (let i = 0; i < 3; i++) {
    expect(pressHoldMute()).toBe(true);
    expect(releaseHoldMute()).toBe(false);
  }
  await settle();
  expect(lp.isMicrophoneEnabled).toBe(false);
});

it('mutes while held when the mic was on', async () => {
  const lp = joinRoom(true);
  expect(pressHoldMute()).toBe(false);
  await settle();
  expect(lp.isMicrophoneEnabled).toBe(false);
  expect(releaseHoldMute()).toBe(true);
  await settle();
  expect(lp.isMicrophoneEnabled).toBe(true);
});

it('ignores a release whose press was in an earlier call', () => {
  joinRoom(false);
  pressHoldMute();
  joinRoom(false);
  expect(releaseHoldMute()).toBeNull();
});

it('toggles twice in a row back to where it was', async () => {
  const lp = joinRoom(true);
  expect(toggleMute()).toBe(false);
  expect(toggleMute()).toBe(true);
  await settle();
  expect(lp.isMicrophoneEnabled).toBe(true);
});
