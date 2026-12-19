import {
  participantGain,
  useAudioSettingsStore,
  useVoiceParticipantsStore,
  useVoiceStore,
} from '@meza/core';
import {
  type AudioCaptureOptions,
  createLocalAudioTrack,
  type Room,
  Track,
} from 'livekit-client';
import { applyScreenShareAudioVolume } from '../stores/streamAudio.ts';

/**
 * Module-scoped ref to the LiveKit room instance.
 * Set by PersistentVoiceConnection on mount, cleared on unmount.
 */
let roomRef: Room | null = null;

/** Microphone changes run one at a time, in the order they were asked for. */
let micQueue: Promise<void> = Promise.resolve();
/** What the last queued change asks for, until it has been applied. */
let micTarget: boolean | null = null;
/** While Push-to-mute is held: whether pressing it opened the microphone. */
let holdOpenedMic: boolean | null = null;
/** While Push-to-deafen is held: whether pressing it deafened. */
let holdDeafened: boolean | null = null;

function isMicOn(room: Room): boolean {
  return micTarget ?? room.localParticipant.isMicrophoneEnabled;
}

/**
 * Turn the microphone on or off. LiveKit applies it asynchronously, so a
 * quick second change must not go by the state from before the first.
 */
function setMic(room: Room, enabled: boolean) {
  micTarget = enabled;
  const change = micQueue
    .then(async () => {
      await room.localParticipant.setMicrophoneEnabled(enabled);
    })
    .catch(() => {})
    .then(() => {
      if (micQueue === change) micTarget = null;
    });
  micQueue = change;
}

export function setVoiceRoom(room: Room | null) {
  roomRef = room;
  micQueue = Promise.resolve();
  micTarget = null;
  holdOpenedMic = null;
  holdDeafened = null;
}

export function getVoiceRoom(): Room | null {
  return roomRef;
}

/** Whether the microphone is on, or about to be; false with no room. */
export function isLocalMicOn(): boolean {
  return !!roomRef && isMicOn(roomRef);
}

/**
 * Put back the microphone and deafen of a rejoined call, as the room
 * connects. A muted microphone is published muted, so no sound leaves before
 * the user unmutes, and unmuting then keeps these capture settings.
 */
export function restoreVoiceControls(
  room: Room,
  restore: { muted: boolean; deafened: boolean },
  capture: AudioCaptureOptions,
) {
  if (restore.muted || restore.deafened) {
    const change = micQueue
      .then(async () => {
        const lp = room.localParticipant;
        if (lp.getTrackPublication(Track.Source.Microphone)) return;
        const track = await createLocalAudioTrack(capture);
        await track.mute();
        if (roomRef !== room) {
          track.stop();
          return;
        }
        await lp.publishTrack(track, { source: Track.Source.Microphone });
      })
      .catch(() => {});
    micQueue = change;
  }
  if (restore.deafened && roomRef === room) {
    toggleDeafen();
    // Undeafening goes back to the microphone they had before.
    useVoiceStore.getState().setPreDeafenMuteState(restore.muted);
  }
}

/**
 * Toggle the local microphone. Returns the new enabled state
 * (true = mic on, false = mic off), or null if no room.
 */
export function toggleMute(): boolean | null {
  if (!roomRef) return null;
  return applyMic(roomRef, !isMicOn(roomRef));
}

/**
 * Push-to-mute pressed: flip the microphone for as long as it is held.
 * Returns the new enabled state, or null if no room.
 */
export function pressHoldMute(): boolean | null {
  if (!roomRef) return null;
  holdOpenedMic = !isMicOn(roomRef);
  return applyMic(roomRef, holdOpenedMic);
}

/** Push-to-mute released: put the microphone back as it was. */
export function releaseHoldMute(): boolean | null {
  if (!roomRef || holdOpenedMic === null) return null;
  const restore = !holdOpenedMic;
  holdOpenedMic = null;
  return applyMic(roomRef, restore);
}

/** Push-to-deafen pressed: flip deafen for as long as it is held. */
export function pressHoldDeafen(): void {
  holdDeafened = toggleDeafen();
}

/** Push-to-deafen released: undo the press, unless something else already did. */
export function releaseHoldDeafen(): void {
  const set = holdDeafened;
  holdDeafened = null;
  if (set !== null && useVoiceStore.getState().isDeafened === set) {
    toggleDeafen();
  }
}

function applyMic(room: Room, newEnabled: boolean): boolean {
  setMic(room, newEnabled);

  // Update participants store for immediate sidebar feedback
  const channelId = useVoiceStore.getState().channelId;
  if (channelId) {
    useVoiceParticipantsStore
      .getState()
      .updateParticipant(channelId, room.localParticipant.identity, {
        isMuted: !newEnabled,
      });
  }

  return newEnabled;
}

/**
 * Toggle self-deafen. Returns the new deafened state
 * (true = deafened, false = undeafened), or null if no room.
 *
 * Deafen: mutes mic + silences all incoming audio.
 * Undeafen: restores pre-deafen mute state + restores remote volumes.
 */
export function toggleDeafen(): boolean | null {
  if (!roomRef) return null;
  const voiceState = useVoiceStore.getState();
  const newDeafened = !voiceState.isDeafened;

  if (newDeafened) {
    // Save current mute state before deafening
    voiceState.setPreDeafenMuteState(!isMicOn(roomRef));
    // Mute mic
    setMic(roomRef, false);
    // Silence all remote audio
    for (const p of roomRef.remoteParticipants.values()) {
      try {
        p.setVolume(0);
      } catch {
        // GainNode may not be ready
      }
    }
  } else {
    // Restore pre-deafen mute state
    const wasMuted = voiceState.preDeafenMuteState;
    if (!wasMuted) {
      setMic(roomRef, true);
    }
    // Restore remote audio to per-user/global volumes
    const audio = useAudioSettingsStore.getState();
    for (const p of roomRef.remoteParticipants.values()) {
      try {
        p.setVolume(participantGain(audio, p.identity, false));
      } catch {
        // GainNode may not be ready
      }
    }
  }

  // Update store state
  voiceState.setDeafened(newDeafened);
  // Screen share audio follows deafen too (it reads the store just set).
  for (const p of roomRef.remoteParticipants.values()) {
    applyScreenShareAudioVolume(p);
  }

  // Update participants store for immediate sidebar feedback
  const channelId = voiceState.channelId;
  if (channelId && roomRef) {
    useVoiceParticipantsStore
      .getState()
      .updateParticipant(channelId, roomRef.localParticipant.identity, {
        isDeafened: newDeafened,
        isMuted: newDeafened ? true : voiceState.preDeafenMuteState,
      });
  }

  // Broadcast deafen state via LiveKit data channel
  const encoder = new TextEncoder();
  roomRef.localParticipant
    .publishData(
      encoder.encode(
        JSON.stringify({ type: 'deafen', isDeafened: newDeafened }),
      ),
      { reliable: true },
    )
    .catch(() => {});

  return newDeafened;
}
