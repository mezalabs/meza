/**
 * Linux desktop: a screen share's audio without Meza's own.
 *
 * Chromium can't leave its own audio out of Linux system audio, so the
 * desktop app's helper (desktop/native/share-audio.c) makes a PipeWire
 * virtual microphone fed by every app except Meza, and this records it with
 * getUserMedia and publishes it as the share's audio. The share itself asks
 * getDisplayMedia for no audio.
 *
 * The microphone is found by its label, which is its PipeWire description.
 */

import { useStreamSettingsStore, useToastStore } from '@meza/core';
import {
  type LocalParticipant,
  type LocalTrackPublication,
  ParticipantEvent,
  Track,
} from 'livekit-client';
import { SCREEN_SHARE_LOG_PREFIX } from './screenShareErrors.ts';
import { buildPublishOptions } from './streamPresets.ts';

/** What the helper names its microphone, before any " (2)". */
export const SHARE_AUDIO_MIC_LABEL = 'Meza screen share audio';

export const LINUX_OWN_AUDIO_FAILED_NOTICE =
  "Sharing without sound: Meza couldn't set up audio without the call.";

export const LINUX_OWN_AUDIO_ENDED_NOTICE =
  'Your screen share’s sound stopped. The screen is still shared.';

/**
 * On Wayland the system picker doesn't tell Meza what was picked, so the
 * audio is everyone's but Meza's whatever was chosen.
 */
export const WAYLAND_ALL_APPS_NOTE =
  'On Wayland this is every app’s sound, even when you share one window.';

/** Whether a device is one of the helpers' microphones (to hide in lists). */
export function isShareAudioMic(device: { label: string }): boolean {
  return (
    device.label === SHARE_AUDIO_MIC_LABEL ||
    device.label.startsWith(`${SHARE_AUDIO_MIC_LABEL} (`)
  );
}

/** The deviceId of the audio input with this exact label, if listed. */
export function findDeviceId(
  devices: readonly Pick<MediaDeviceInfo, 'kind' | 'label' | 'deviceId'>[],
  label: string,
): string | null {
  return (
    devices.find((d) => d.kind === 'audioinput' && d.label === label)
      ?.deviceId ?? null
  );
}

/**
 * Wait for the microphone to be listed: PulseAudio clients (Chromium) see a
 * new source a moment after PipeWire makes it.
 */
export async function waitForDevice(
  enumerate: () => Promise<MediaDeviceInfo[]>,
  label: string,
  { tries = 20, delayMs = 100 } = {},
): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    const id = findDeviceId(await enumerate(), label);
    if (id) return id;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return null;
}

/** getUserMedia constraints: the share's audio as played, in stereo. */
export function micConstraints(deviceId: string): MediaStreamConstraints {
  return {
    audio: {
      deviceId: { exact: deviceId },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
    },
    video: false,
  };
}

type Api = NonNullable<
  NonNullable<
    NonNullable<Window['electronAPI']>['screenShare']
  >['linuxOwnAudio']
>;

/**
 * After a share started without audio: record the helper's microphone and
 * publish it as the share's audio, until the share or the microphone ends.
 * Returns false (and stops the helper) if it couldn't; the share goes on
 * without sound.
 */
export async function publishLinuxShareAudio(
  localParticipant: LocalParticipant,
  api: Api,
): Promise<boolean> {
  let mst: MediaStreamTrack | null = null;
  try {
    const started = await api.start();
    if ('error' in started) throw new Error(started.error);
    const deviceId = await waitForDevice(
      () => navigator.mediaDevices.enumerateDevices(),
      started.label,
    );
    if (!deviceId) throw new Error(`"${started.label}" is not listed`);
    const stream = await navigator.mediaDevices.getUserMedia(
      micConstraints(deviceId),
    );
    mst = stream.getAudioTracks()[0] ?? null;
    if (!mst) throw new Error('no audio track');
    // The share may have stopped while this was set up.
    if (!localParticipant.isScreenShareEnabled) throw new Error('share ended');
    const publication = await localParticipant.publishTrack(mst, {
      ...buildPublishOptions(useStreamSettingsStore.getState()),
      source: Track.Source.ScreenShareAudio,
    });
    watch(localParticipant, api, publication);
    console.info(SCREEN_SHARE_LOG_PREFIX, 'system audio without Meza’s', {
      label: started.label,
      settings: mst.getSettings(),
    });
    return true;
  } catch (err) {
    console.warn(SCREEN_SHARE_LOG_PREFIX, 'audio without Meza’s failed:', err);
    mst?.stop();
    api.stop();
    return false;
  }
}

/** Tie the helper's life to the published track and the share's video. */
function watch(
  localParticipant: LocalParticipant,
  api: Api,
  publication: LocalTrackPublication,
): void {
  const track = publication.track;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    localParticipant.off(ParticipantEvent.LocalTrackUnpublished, onUnpublished);
    offEnded();
    api.stop();
    track?.mediaStreamTrack.stop();
  };
  const onUnpublished = (pub: LocalTrackPublication) => {
    if (pub === publication) finish();
    // The share ended (LiveKit unpublishes its audio with it, but not when
    // the video ends on its own).
    else if (pub.source === Track.Source.ScreenShare) {
      if (track) {
        void localParticipant.unpublishTrack(track, true).catch(() => {});
      }
      finish();
    }
  };
  // The helper ended mid-share. Its microphone is gone; PulseAudio would
  // move the recording to another microphone, so stop at once.
  const offEnded = api.onEnded((why) => {
    console.warn(SCREEN_SHARE_LOG_PREFIX, 'share audio helper ended:', why);
    track?.mediaStreamTrack.stop();
    if (track) {
      void localParticipant.unpublishTrack(track, true).catch(() => {});
    }
    finish();
    useToastStore.getState().addToast(LINUX_OWN_AUDIO_ENDED_NOTICE, 'info');
  });
  localParticipant.on(ParticipantEvent.LocalTrackUnpublished, onUnpublished);
}
