import { useVoiceStore } from '@meza/core';
import type { Room } from 'livekit-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  pressHoldDeafen,
  pressHoldMute,
  releaseHoldDeafen,
  releaseHoldMute,
  setVoiceRoom,
  toggleDeafen,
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
    publishData: async () => {},
  };
  setVoiceRoom({
    localParticipant: lp,
    remoteParticipants: new Map(),
  } as unknown as Room);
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

it('undoes a held deafen, but not one changed or ended meanwhile', () => {
  const isDeafened = () => useVoiceStore.getState().isDeafened;
  joinRoom(true);
  pressHoldDeafen();
  expect(isDeafened()).toBe(true);
  // A drop in the connection must not leave the user deafened.
  useVoiceStore.getState().setReconnecting();
  releaseHoldDeafen();
  expect(isDeafened()).toBe(false);

  pressHoldDeafen();
  toggleDeafen();
  releaseHoldDeafen();
  expect(isDeafened()).toBe(false);

  pressHoldDeafen();
  useVoiceStore.getState().disconnect();
  releaseHoldDeafen();
  expect(isDeafened()).toBe(false);
});
