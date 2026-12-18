import { useLocalParticipant } from '@livekit/components-react';
import type { ScreenSource } from '@meza/core';
import { useStreamSettingsStore, useToastStore } from '@meza/core';
import { type LocalParticipant, ParticipantEvent, Track } from 'livekit-client';
import { useCallback, useState } from 'react';
import {
  audioFallbackNotice,
  classifyScreenShareError,
  SCREEN_SHARE_LOG_PREFIX,
  type ScreenShareErrorContext,
  type ScreenSharePhase,
  shouldRetryWithoutAudio,
} from '../utils/screenShareErrors.ts';
import {
  displayAudioConstraints,
  keepCapturedAudio,
  OWN_AUDIO_DROPPED_NOTICE,
  PORTAL_AUDIO_HINT,
  wantsShareAudio,
} from '../utils/screenShareOwnAudio.ts';
import {
  buildCaptureOptions,
  buildPublishOptions,
} from '../utils/streamPresets.ts';
import { loadCanExcludeOwnAudio } from './useCanExcludeOwnAudio.ts';

// IMPORTANT: Module-level guard, NOT a useRef().
// Two components (VoicePanel, VoiceConnectionBar) call this hook
// independently. A useRef would give each its own guard, creating
// a race condition where both components start screen sharing
// simultaneously.
let isToggling = false;

/** Shown once per app run: on Wayland no picker offers the audio switch. */
let portalAudioHintShown = false;

export interface UseScreenShareToggleResult {
  toggle: () => Promise<void>;
  isSharing: boolean;
  pickerOpen: boolean;
  sources: ScreenSource[] | null;
  selectedSourceId: string | null;
  setSelectedSourceId: (id: string | null) => void;
  confirmShare: () => Promise<void>;
  cancelPicker: () => void;
  pickerError: string | null;
  retryGetSources: () => Promise<void>;
}

/** A failed share, with the step it failed at. */
class ScreenShareFailure {
  constructor(
    readonly phase: ScreenSharePhase,
    readonly error: unknown,
  ) {}
}

/**
 * Capture and publish the screen. Throws a ScreenShareFailure saying whether
 * capture (getDisplayMedia) or publishing (LiveKit, E2EE) failed: LiveKit
 * emits MediaDevicesError for the first and not the second.
 */
async function startScreenShare(
  localParticipant: LocalParticipant,
  audio: boolean,
  excludeSystemAudio = false,
): Promise<void> {
  const state = useStreamSettingsStore.getState();
  let captureFailed = false;
  const onMediaDevicesError = () => {
    captureFailed = true;
  };
  localParticipant.on(ParticipantEvent.MediaDevicesError, onMediaDevicesError);
  try {
    await localParticipant.setScreenShareEnabled(
      true,
      {
        ...buildCaptureOptions(state),
        // Ask Chromium to leave Meza's own audio (the call, streams being
        // watched) out of system audio.
        audio: displayAudioConstraints(audio),
        ...(excludeSystemAudio ? { systemAudio: 'exclude' as const } : {}),
      },
      buildPublishOptions(state),
    );
  } catch (error) {
    throw new ScreenShareFailure(captureFailed ? 'capture' : 'publish', error);
  } finally {
    localParticipant.off(
      ParticipantEvent.MediaDevicesError,
      onMediaDevicesError,
    );
  }
}

/** Whether to ask for audio, and whether this computer can leave ours out. */
async function shareAudioPlan(): Promise<{
  audio: boolean;
  canExclude: boolean;
}> {
  const canExclude = await loadCanExcludeOwnAudio();
  return {
    audio: wantsShareAudio(useStreamSettingsStore.getState(), canExclude),
    canExclude,
  };
}

/**
 * Desktop system audio (loopback) carries everything the computer plays.
 * If the share's audio turns out to include Meza's own although the user
 * only agreed to audio without it, unpublish the audio and say so.
 */
async function dropOwnAudioIfLeaking(
  localParticipant: LocalParticipant,
  canExclude: boolean,
): Promise<void> {
  const track = localParticipant.getTrackPublication(
    Track.Source.ScreenShareAudio,
  )?.track;
  if (!track) return;
  const mst = track.mediaStreamTrack;
  const settings = mst.getSettings() as { restrictOwnAudio?: boolean };
  const caps = (mst.getCapabilities?.() ?? {}) as {
    restrictOwnAudio?: boolean[];
  };
  const info = {
    setting: settings.restrictOwnAudio,
    capability: caps.restrictOwnAudio,
  };
  if (keepCapturedAudio({ expectedExclusion: canExclude, track: info })) {
    console.info(SCREEN_SHARE_LOG_PREFIX, 'system audio:', {
      ownAudioExcluded: canExclude,
      ...info,
    });
    return;
  }
  console.warn(
    SCREEN_SHARE_LOG_PREFIX,
    'system audio would include the call, dropping it:',
    info,
  );
  try {
    await localParticipant.unpublishTrack(track, true);
  } catch (err) {
    // Still keep the call out of the stream: a stopped track sends silence.
    console.error(SCREEN_SHARE_LOG_PREFIX, 'unpublishing audio failed:', err);
    mst.stop();
  }
  useToastStore.getState().addToast(OWN_AUDIO_DROPPED_NOTICE, 'info');
}

/** Log a failure and tell the user, unless it was their own cancel. */
function reportFailure(
  failure: unknown,
  ctx: Omit<ScreenShareErrorContext, 'phase' | 'platform'>,
) {
  const { phase, error } =
    failure instanceof ScreenShareFailure
      ? failure
      : new ScreenShareFailure('capture', failure);
  const { kind, message } = classifyScreenShareError(error, {
    ...ctx,
    phase,
    platform: window.electronAPI?.app?.getPlatform?.(),
  });
  if (!message) {
    console.info(SCREEN_SHARE_LOG_PREFIX, `${kind}:`, error);
    return;
  }
  console.error(SCREEN_SHARE_LOG_PREFIX, `${kind} (${phase}):`, error);
  useToastStore.getState().addToast(message, 'error');
}

export function useScreenShareToggle(
  canScreenShare: boolean,
): UseScreenShareToggleResult {
  const { localParticipant } = useLocalParticipant();
  const isSharing = localParticipant.isScreenShareEnabled;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sources, setSources] = useState<ScreenSource[] | null>(null);
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [pickerError, setPickerError] = useState<string | null>(null);

  /**
   * Enumerate sources for the picker. Returns false when the main process
   * says to skip the picker (Wayland, where the OS portal picks).
   */
  const fetchSources = useCallback(async (): Promise<boolean> => {
    setPickerError(null);
    setSources(null);
    try {
      const result = await window.electronAPI?.screenShare?.getSources();
      if (result === null || result === undefined) return false;
      setSources(result);
    } catch (err) {
      console.error(SCREEN_SHARE_LOG_PREFIX, 'listing sources failed:', err);
      setPickerError('Unable to list screens. Please check permissions.');
    }
    return true; // open the picker, showing the sources or the error
  }, []);

  const toggle = useCallback(async () => {
    if (!canScreenShare || isToggling) return;
    isToggling = true;
    try {
      if (isSharing) {
        try {
          await localParticipant.setScreenShareEnabled(false);
        } catch (err) {
          console.error(SCREEN_SHARE_LOG_PREFIX, 'stopping failed:', err);
          const reason = err instanceof Error ? err.message : String(err);
          useToastStore
            .getState()
            .addToast(
              `Couldn't stop sharing your screen (${reason}).`,
              'error',
            );
        }
        return;
      }
      if (window.electronAPI?.screenShare && (await fetchSources())) {
        setPickerOpen(true);
        return;
      }
      // Web (the browser's picker) or Wayland (the OS portal's picker).
      // The web keeps asking for audio as before, since the browser's
      // picker has its own audio checkbox and tab audio never carries the
      // call. Where Chromium can't keep the call out of system audio, it
      // isn't offered (systemAudio: 'exclude').
      const desktop = !!window.electronAPI;
      const { audio: planned, canExclude } = await shareAudioPlan();
      const audio = desktop
        ? planned
        : useStreamSettingsStore.getState().shareAudio;
      try {
        await startScreenShare(
          localParticipant,
          audio,
          !desktop && audio && !canExclude,
        );
        if (desktop && audio) {
          await dropOwnAudioIfLeaking(localParticipant, canExclude);
        } else if (desktop && !portalAudioHintShown) {
          portalAudioHintShown = true;
          useToastStore.getState().addToast(PORTAL_AUDIO_HINT, 'info');
        }
      } catch (failure) {
        reportFailure(failure, { audioRequested: audio, ownPicker: false });
      }
    } finally {
      isToggling = false;
    }
  }, [canScreenShare, isSharing, localParticipant, fetchSources]);

  const confirmShare = useCallback(async () => {
    if (!selectedSourceId || isToggling) return;
    const sourceId = selectedSourceId;
    const screenShare = window.electronAPI?.screenShare;
    isToggling = true;
    // Never rejects: an unknown platform counts as "can't exclude".
    const { audio, canExclude } = await shareAudioPlan().catch(() => ({
      audio: false,
      canExclude: false,
    }));
    try {
      const result = await screenShare?.select(sourceId);
      if (!result?.success) {
        // Source disappeared — re-enumerate
        setPickerError('That source is no longer available.');
        setSelectedSourceId(null);
        const freshSources = await screenShare?.getSources();
        if (freshSources) setSources(freshSources);
        return;
      }

      setPickerOpen(false);
      setSources(null);
      setSelectedSourceId(null);
      setPickerError(null);

      try {
        await startScreenShare(localParticipant, audio);
        if (audio) await dropOwnAudioIfLeaking(localParticipant, canExclude);
        return;
      } catch (failure) {
        const canRetry =
          failure instanceof ScreenShareFailure &&
          shouldRetryWithoutAudio(failure.error, {
            phase: failure.phase,
            audioRequested: audio,
            ownPicker: true,
            canRetry: true,
          });
        if (!canRetry) {
          reportFailure(failure, { audioRequested: audio, ownPicker: true });
          return;
        }
        console.warn(
          SCREEN_SHARE_LOG_PREFIX,
          'system audio capture failed, retrying without audio:',
          failure.error,
        );
      }

      // The main process hands out the selected source once, so re-arm it
      // (this also restarts its 10 s expiry) before the video-only retry.
      const again = await screenShare?.select(sourceId);
      if (!again?.success) {
        reportFailure(
          Object.assign(new Error('source is no longer available'), {
            name: 'NotFoundError',
          }),
          { audioRequested: false, ownPicker: true },
        );
        return;
      }
      try {
        await startScreenShare(localParticipant, false);
        useToastStore
          .getState()
          .addToast(
            audioFallbackNotice(window.electronAPI?.app?.getPlatform?.()),
            'info',
          );
      } catch (failure) {
        reportFailure(failure, { audioRequested: false, ownPicker: true });
      }
    } catch (err) {
      // IPC to the main process failed.
      reportFailure(err, { audioRequested: audio, ownPicker: true });
    } finally {
      isToggling = false;
    }
  }, [selectedSourceId, localParticipant]);

  const cancelPicker = useCallback(() => {
    setPickerOpen(false);
    setSources(null);
    setSelectedSourceId(null);
    setPickerError(null);
  }, []);

  const retryGetSources = useCallback(async () => {
    setPickerError(null);
    setSources(null);
    try {
      const result = await window.electronAPI?.screenShare?.getSources();
      if (result) setSources(result);
    } catch (err) {
      console.error(SCREEN_SHARE_LOG_PREFIX, 'listing sources failed:', err);
      setPickerError('Unable to list screens. Please check permissions.');
    }
  }, []);

  return {
    toggle,
    isSharing,
    pickerOpen,
    sources,
    selectedSourceId,
    setSelectedSourceId,
    confirmShare,
    cancelPicker,
    pickerError,
    retryGetSources,
  };
}
