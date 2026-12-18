import type { NoiseCancellationMode } from '@meza/core';
import {
  canRunGiga,
  supportsAudioWorklet,
  updateProfile,
  useAudioSettingsStore,
  useVoiceStore,
} from '@meza/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RnnoiseTrackProcessor } from '../../audio/rnnoise-processor.ts';
import { useMediaDevices } from '../../hooks/useMediaDevices.ts';
import {
  buttonStyles,
  Callout,
  inputClass,
  SettingsGroup,
  SettingsPage,
  SwitchRow,
  useSettingsStatus,
} from './SettingsPrimitives.tsx';
import {
  microphoneErrorMessage,
  settingsErrorMessage,
} from './settingsErrors.ts';

const supportsOutputDeviceSelection =
  typeof HTMLMediaElement !== 'undefined' &&
  'setSinkId' in HTMLMediaElement.prototype;

const gigaCapable = supportsAudioWorklet() && canRunGiga();

export function VoiceAudioSection() {
  const {
    audioInputs,
    audioOutputs,
    error: deviceError,
    hasPermission,
    requestPermission,
  } = useMediaDevices();
  const status = useSettingsStatus();

  const inputDeviceId = useAudioSettingsStore((s) => s.inputDeviceId);
  const outputDeviceId = useAudioSettingsStore((s) => s.outputDeviceId);
  const inputGain = useAudioSettingsStore((s) => s.inputGain);
  const outputVolume = useAudioSettingsStore((s) => s.outputVolume);
  const soundboardVolume = useAudioSettingsStore((s) => s.soundboardVolume);
  const hearOwnSoundboard = useAudioSettingsStore((s) => s.hearOwnSoundboard);
  const noiseCancellationMode = useAudioSettingsStore(
    (s) => s.noiseCancellationMode,
  );
  const gigaThreshold = useAudioSettingsStore((s) => s.gigaThreshold);
  const echoCancellation = useAudioSettingsStore((s) => s.echoCancellation);
  const autoGainControl = useAudioSettingsStore((s) => s.autoGainControl);
  const voiceStatus = useVoiceStore((s) => s.status);
  const isInCall =
    voiceStatus === 'connected' || voiceStatus === 'reconnecting';

  // Ask for the microphone only when the user chooses to, so opening this
  // page never pops a browser permission prompt.
  const [micError, setMicError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  async function allowMicrophone() {
    setAsking(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
      setMicError(null);
      await requestPermission();
    } catch (err) {
      setMicError(micErrorText(err));
    } finally {
      setAsking(false);
    }
  }

  // Stale device check: if stored device is not in the list, clear it
  useEffect(() => {
    if (
      inputDeviceId &&
      audioInputs.length > 0 &&
      !audioInputs.some((d) => d.deviceId === inputDeviceId)
    ) {
      useAudioSettingsStore.getState().setInputDevice(null);
    }
  }, [inputDeviceId, audioInputs]);

  useEffect(() => {
    if (
      outputDeviceId &&
      audioOutputs.length > 0 &&
      !audioOutputs.some((d) => d.deviceId === outputDeviceId)
    ) {
      useAudioSettingsStore.getState().setOutputDevice(null);
    }
  }, [outputDeviceId, audioOutputs]);

  // Processing settings also sync to the profile, debounced. A change still
  // pending when the page closes is sent right away rather than dropped.
  const syncTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pendingRef = useRef<AudioPrefs | null>(null);
  const syncToServer = useCallback(
    (prefs: AudioPrefs) => {
      clearTimeout(syncTimerRef.current);
      pendingRef.current = prefs;
      status.saving();
      syncTimerRef.current = setTimeout(async () => {
        pendingRef.current = null;
        try {
          await updateProfile({ audioPreferences: prefs });
          status.saved();
        } catch (err) {
          status.failed(settingsErrorMessage(err, 'Couldn’t save. Try again.'));
        }
      }, 500);
    },
    [status],
  );

  useEffect(() => {
    return () => {
      clearTimeout(syncTimerRef.current);
      const pending = pendingRef.current;
      if (pending) {
        pendingRef.current = null;
        void updateProfile({ audioPreferences: pending }).catch(() => {});
      }
    };
  }, []);

  function handleNoiseCancellationChange(mode: NoiseCancellationMode) {
    const store = useAudioSettingsStore.getState();
    store.setNoiseCancellationMode(mode);
    syncToServer({
      // Keep noiseSuppression in sync for backward compat with old clients
      noiseSuppression: mode === 'standard',
      echoCancellation: store.echoCancellation,
      autoGainControl: store.autoGainControl,
      noiseCancellationMode: mode,
    });
  }

  function handleToggle(
    field: 'echoCancellation' | 'autoGainControl',
    newValue: boolean,
  ) {
    const store = useAudioSettingsStore.getState();
    const setter = {
      echoCancellation: store.setEchoCancellation,
      autoGainControl: store.setAutoGainControl,
    }[field];
    setter(newValue);
    syncToServer({
      noiseSuppression: store.noiseCancellationMode === 'standard',
      echoCancellation:
        field === 'echoCancellation' ? newValue : store.echoCancellation,
      autoGainControl:
        field === 'autoGainControl' ? newValue : store.autoGainControl,
      noiseCancellationMode: store.noiseCancellationMode,
    });
  }

  const micBlockedReason = isInCall
    ? 'Leave the voice channel to test your microphone.'
    : !hasPermission
      ? 'Allow microphone access to test it.'
      : undefined;

  return (
    <SettingsPage
      title="Voice & Audio"
      description="Your microphone, speakers and how your voice is cleaned up in calls."
    >
      {deviceError && <Callout tone="danger" title={deviceError} />}

      <SettingsGroup title="Microphone">
        {!hasPermission && (
          <Callout
            tone={micError ? 'danger' : 'info'}
            title={
              micError ? 'Microphone unavailable' : 'Microphone access needed'
            }
            action={
              <button
                type="button"
                className={`${buttonStyles.secondary} ${buttonStyles.small}`}
                onClick={allowMicrophone}
                disabled={asking}
              >
                {micError ? 'Try Again' : 'Allow Microphone'}
              </button>
            }
          >
            {micError ??
              'Allow access to choose your microphone and test it. Your browser will ask first.'}
          </Callout>
        )}

        <div className="space-y-1.5">
          <label
            htmlFor="audio-input-device"
            className="block text-sm text-text"
          >
            Input device
          </label>
          <select
            id="audio-input-device"
            className={inputClass}
            value={inputDeviceId ?? ''}
            onChange={(e) => {
              useAudioSettingsStore
                .getState()
                .setInputDevice(e.target.value || null);
              status.saved();
            }}
            disabled={!hasPermission}
          >
            <option value="">Default</option>
            {audioInputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `Microphone ${d.deviceId.slice(0, 8)}`}
              </option>
            ))}
          </select>
        </div>

        <VolumeSlider
          id="audio-input-gain"
          label="Input volume"
          max={200}
          value={inputGain}
          onChange={(v) => useAudioSettingsStore.getState().setInputGain(v)}
        />

        <MicTest
          inputDeviceId={inputDeviceId}
          disabledReason={micBlockedReason}
        />
      </SettingsGroup>

      {supportsOutputDeviceSelection && (
        <SettingsGroup title="Speakers">
          <div className="space-y-1.5">
            <label
              htmlFor="audio-output-device"
              className="block text-sm text-text"
            >
              Output device
            </label>
            <select
              id="audio-output-device"
              className={inputClass}
              value={outputDeviceId ?? ''}
              onChange={(e) => {
                useAudioSettingsStore
                  .getState()
                  .setOutputDevice(e.target.value || null);
                status.saved();
              }}
            >
              <option value="">Default</option>
              {audioOutputs.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `Speaker ${d.deviceId.slice(0, 8)}`}
                </option>
              ))}
            </select>
          </div>

          <VolumeSlider
            id="audio-output-volume"
            label="Output volume"
            max={100}
            value={outputVolume}
            onChange={(v) =>
              useAudioSettingsStore.getState().setOutputVolume(v)
            }
          />
        </SettingsGroup>
      )}

      <SettingsGroup
        title="Voice processing"
        description="Cleans up your voice before others hear it."
      >
        <div className="space-y-1.5">
          <span
            id="noise-suppression-label"
            className="block text-sm text-text"
          >
            Noise suppression
          </span>
          <NoiseCancellationSelector
            value={noiseCancellationMode}
            onChange={handleNoiseCancellationChange}
          />
          <p className="text-xs text-text-muted">
            {NOISE_DESCRIPTIONS[noiseCancellationMode]}
          </p>
          {noiseCancellationMode === 'giga' && !gigaCapable && (
            <p className="text-xs text-warning">
              This device may slow down with Enhanced (AI). Switch to Standard
              if your voice cuts out.
            </p>
          )}
        </div>

        {noiseCancellationMode === 'giga' && (
          <GigaThresholdControl
            threshold={gigaThreshold}
            inputDeviceId={inputDeviceId}
            disabledReason={micBlockedReason}
          />
        )}

        <SwitchRow
          id="audio-echo-cancellation"
          label="Echo cancellation"
          description="Stops others hearing themselves through your speakers."
          checked={echoCancellation}
          onChange={(next) => handleToggle('echoCancellation', next)}
        />
        <SwitchRow
          id="audio-agc"
          label="Automatic volume"
          description="Evens out your volume when you speak louder or softer."
          checked={autoGainControl}
          onChange={(next) => handleToggle('autoGainControl', next)}
        />
      </SettingsGroup>

      <SettingsGroup title="Soundboard">
        <VolumeSlider
          id="audio-soundboard-volume"
          label="Soundboard volume"
          hint="How loud other people’s soundboard sounds are for you."
          max={200}
          value={soundboardVolume}
          onChange={(v) =>
            useAudioSettingsStore.getState().setSoundboardVolume(v)
          }
        />
        <SwitchRow
          id="audio-hear-own-soundboard"
          label="Hear your own sounds"
          description="Play the sounds you trigger for you too."
          checked={hearOwnSoundboard}
          onChange={(next) => {
            useAudioSettingsStore.getState().setHearOwnSoundboard(next);
            status.saved();
          }}
        />
      </SettingsGroup>
    </SettingsPage>
  );
}

type AudioPrefs = {
  noiseSuppression: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  noiseCancellationMode: string;
};

const NOISE_DESCRIPTIONS: Record<NoiseCancellationMode, string> = {
  off: 'No noise filtering.',
  standard: 'Your browser’s built-in noise suppression.',
  giga: 'Removes background noise with an AI model that runs on your device (RNNoise). Uses more CPU.',
};

function micErrorText(err: unknown): string {
  return microphoneErrorMessage(
    err instanceof Error || err instanceof DOMException ? err.name : undefined,
  );
}

/** A percentage slider. Values are stored as fractions (1 = 100%). */
function VolumeSlider({
  id,
  label,
  hint,
  max,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  max: number;
  value: number;
  onChange: (value: number) => void;
}) {
  const percent = Math.round(value * 100);
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm text-text">
        {label}
      </label>
      {hint && <p className="text-xs text-text-muted">{hint}</p>}
      <div className="flex items-center gap-4">
        <input
          id={id}
          type="range"
          min={0}
          max={max}
          step={1}
          value={percent}
          onChange={(e) => onChange(Number(e.target.value) / 100)}
          className="flex-1 accent-accent"
          aria-valuetext={`${percent}%`}
        />
        <span className="w-12 text-right text-sm tabular-nums text-text-muted">
          {percent}%
        </span>
      </div>
    </div>
  );
}

/**
 * GIGA threshold slider with live VAD probability meter.
 *
 * Runs its own mic stream + RNNoise processor to show real-time VAD
 * probability. The threshold slider controls the noise gate cutoff.
 */
function GigaThresholdControl({
  threshold,
  inputDeviceId,
  disabledReason,
}: {
  threshold: number;
  inputDeviceId: string | null;
  /** Why the preview can't run right now; shown under the button. */
  disabledReason?: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const [vadProbability, setVadProbability] = useState(0);
  const [isListening, setIsListening] = useState(false);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<RnnoiseTrackProcessor | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const busyRef = useRef(false);

  const stopListening = useCallback(() => {
    busyRef.current = false;
    processorRef.current?.onVad(undefined);
    processorRef.current?.destroy();
    processorRef.current = null;
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close();
      audioCtxRef.current = null;
    }
    setIsListening(false);
    setVadProbability(0);
  }, []);

  const startListening = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: inputDeviceId ? { deviceId: { ideal: inputDeviceId } } : true,
      });
      // If stopListening was called while we were awaiting, clean up and bail.
      if (!busyRef.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;

      const ctx = new AudioContext();
      audioCtxRef.current = ctx;

      const processor = new RnnoiseTrackProcessor();
      processorRef.current = processor;

      processor.onVad((prob) => setVadProbability(prob));

      const track = stream.getAudioTracks()[0];
      await processor.init({
        kind: 'audio',
        track,
        audioContext: ctx,
      } as Parameters<typeof processor.init>[0]);

      if (!busyRef.current) {
        // stopListening was called during init — clean up
        processor.destroy();
        for (const t of stream.getTracks()) t.stop();
        ctx.close();
        return;
      }

      // Send current threshold
      processor.setThreshold(threshold / 100);

      setIsListening(true);
      setError(null);
    } catch (err) {
      stopListening();
      setError(micErrorText(err));
    }
  }, [inputDeviceId, threshold, stopListening]);

  // Update threshold on the processor when slider changes
  useEffect(() => {
    processorRef.current?.setThreshold(threshold / 100);
  }, [threshold]);

  // Cleanup on unmount
  useEffect(() => {
    return () => stopListening();
  }, [stopListening]);

  const vadPercent = Math.round(vadProbability * 100);
  const isAboveThreshold = vadPercent >= threshold;

  return (
    <div className="space-y-2 rounded-md border border-border bg-bg-surface p-3">
      <div className="flex items-center justify-between">
        <label htmlFor="giga-threshold" className="text-sm text-text-muted">
          Voice sensitivity
        </label>
        <span className="text-xs tabular-nums text-text-subtle">
          {threshold}%
        </span>
      </div>

      {/* VAD meter + threshold slider overlay */}
      <div className="relative">
        {/* VAD probability bar (background) */}
        <div className="absolute inset-0 flex items-center pointer-events-none">
          <div className="relative h-2 w-full rounded-full bg-bg-elevated overflow-hidden">
            <div
              className={`absolute inset-y-0 left-0 rounded-full transition-all duration-100 ${
                isAboveThreshold ? 'bg-success/60' : 'bg-warning/40'
              }`}
              style={{ width: `${vadPercent}%` }}
            />
            {/* Threshold line */}
            <div
              className="absolute inset-y-0 w-0.5 bg-text-muted/50"
              style={{ left: `${threshold}%` }}
            />
          </div>
        </div>

        {/* Slider (interactive, overlays the meter) */}
        <input
          id="giga-threshold"
          type="range"
          min={0}
          max={95}
          step={1}
          value={threshold}
          onChange={(e) =>
            useAudioSettingsStore
              .getState()
              .setGigaThreshold(Number(e.target.value))
          }
          className="relative z-10 w-full opacity-0 cursor-pointer h-6"
          aria-valuetext={`${threshold}%`}
        />
      </div>

      <p className="text-xs text-text-subtle">
        Sound the model is less sure is a voice than this is muted. Lower it if
        your voice cuts out; raise it if background noise gets through.
      </p>

      {/* Live preview toggle */}
      <button
        type="button"
        disabled={!!disabledReason && !isListening}
        onClick={isListening ? stopListening : startListening}
        className={`${buttonStyles.secondary} ${buttonStyles.small}`}
      >
        {isListening ? 'Stop Preview' : 'Preview'}
      </button>
      {disabledReason && !isListening && (
        <p className="text-xs text-text-muted">{disabledReason}</p>
      )}
      {error && (
        <p className="text-xs text-error" role="alert">
          {error}
        </p>
      )}

      {isListening && (
        <div className="flex items-center gap-2">
          <div
            className={`h-2 w-2 rounded-full ${
              isAboveThreshold ? 'bg-success animate-pulse' : 'bg-text-subtle'
            }`}
          />
          <span className="text-xs tabular-nums text-text-muted">
            Voice: {vadPercent}%{isAboveThreshold ? ' — passing' : ' — gated'}
          </span>
        </div>
      )}
    </div>
  );
}

/** Segmented control for Off / Standard / Enhanced (AI) noise suppression. */
function NoiseCancellationSelector({
  value,
  onChange,
}: {
  value: NoiseCancellationMode;
  onChange: (mode: NoiseCancellationMode) => void;
}) {
  // 'giga' is the stored value for the RNNoise mode; users see "Enhanced (AI)".
  const options: { mode: NoiseCancellationMode; label: string }[] = [
    { mode: 'off', label: 'Off' },
    { mode: 'standard', label: 'Standard' },
    { mode: 'giga', label: 'Enhanced (AI)' },
  ];

  return (
    <div
      className="inline-flex flex-wrap rounded-md border border-border bg-bg-surface"
      role="radiogroup"
      aria-labelledby="noise-suppression-label"
    >
      {options.map(({ mode, label }) => {
        const isSelected = value === mode;
        return (
          // biome-ignore lint/a11y/useSemanticElements: segmented control requires custom radio buttons
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={isSelected}
            onClick={() => onChange(mode)}
            className={`px-4 py-1.5 text-sm font-medium transition-colors first:rounded-l-md last:rounded-r-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
              isSelected
                ? 'bg-accent text-black'
                : 'text-text-muted hover:bg-bg-elevated hover:text-text'
            }`}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

function MicTest({
  inputDeviceId,
  disabledReason,
}: {
  inputDeviceId: string | null;
  /** Why the test can't run right now; shown under the button. */
  disabledReason?: string;
}) {
  const [isTesting, setIsTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const stop = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close();
      audioCtxRef.current = null;
    }
    setIsTesting(false);
  }, []);

  const start = useCallback(async () => {
    setError(null);
    try {
      const constraints: MediaStreamConstraints = {
        audio: inputDeviceId ? { deviceId: { ideal: inputDeviceId } } : true,
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      streamRef.current = stream;

      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      source.connect(ctx.destination);
      setIsTesting(true);
    } catch (err) {
      stop();
      setError(micErrorText(err));
    }
  }, [inputDeviceId, stop]);

  // Cleanup on unmount
  useEffect(() => {
    return () => stop();
  }, [stop]);

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        disabled={!!disabledReason && !isTesting}
        onClick={isTesting ? stop : start}
        className={buttonStyles.secondary}
      >
        {isTesting ? 'Stop Test' : 'Test Microphone'}
      </button>
      <p className="text-xs text-text-muted">
        {isTesting
          ? 'You should hear yourself. Use headphones to avoid feedback.'
          : (disabledReason ??
            'Plays your microphone back to you so you can check how you sound.')}
      </p>
      {error && (
        <p className="text-xs text-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
