import { useLocalParticipant } from '@livekit/components-react';
import type {
  ContentHint,
  ScreenSharePresetKey,
  ViewerQuality,
} from '@meza/core';
import { useStreamSettingsStore, useVoiceStore } from '@meza/core';
import { useState } from 'react';
import { useShareAudioSetting } from '../../hooks/useShareAudioSetting.ts';
import {
  describeEffectiveMode,
  useScreenShareModeStore,
} from '../../stores/screenShareMode.ts';
import type { AutoReason } from '../../utils/screenShareAuto.ts';
import { SHARE_AUDIO_WITH_CALL_HINT } from '../../utils/screenShareOwnAudio.ts';
import { collectStreamStats } from '../../utils/streamStats.ts';
import { getVoiceRoom } from '../../utils/voiceControls.ts';

const PRESET_OPTIONS: { value: ScreenSharePresetKey; label: string }[] = [
  { value: 'h360fps3', label: '360p \u00B7 3 fps (Low bandwidth)' },
  { value: 'h360fps15', label: '360p \u00B7 15 fps' },
  { value: 'h720fps5', label: '720p \u00B7 5 fps' },
  { value: 'h720fps15', label: '720p \u00B7 15 fps' },
  { value: 'h720fps30', label: '720p \u00B7 30 fps' },
  { value: 'h720fps60', label: '720p \u00B7 60 fps (Games)' },
  { value: 'h1080fps15', label: '1080p \u00B7 15 fps' },
  { value: 'h1080fps30', label: '1080p \u00B7 30 fps (Recommended)' },
  { value: 'h1080fps60', label: '1080p \u00B7 60 fps (Games, fast upload)' },
  { value: 'original', label: 'Original (Native resolution)' },
];

const QUALITY_OPTIONS: { value: ViewerQuality; label: string }[] = [
  { value: 'auto', label: 'Auto (Recommended)' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

export function StreamingSection() {
  const preset = useStreamSettingsStore((s) => s.preset);
  const contentHint = useStreamSettingsStore((s) => s.contentHint);
  const simulcast = useStreamSettingsStore((s) => s.simulcast);
  const defaultQuality = useStreamSettingsStore((s) => s.defaultQuality);

  const isSharing = useIsScreenSharing();

  return (
    <div className="max-w-md space-y-6">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-text-subtle">
        Streaming
      </h2>

      {/* Publisher settings */}
      <div className="space-y-4">
        <h3 className="text-sm font-medium text-text">Screen Share Quality</h3>

        {isSharing && (
          <p className="text-xs text-warning">
            Changes apply next time you share your screen.
          </p>
        )}

        {/* Quality preset */}
        <div className="space-y-1.5">
          <label
            htmlFor="stream-preset"
            className="block text-sm text-text-muted"
          >
            Quality preset
          </label>
          <select
            id="stream-preset"
            className="w-full rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text focus:border-accent focus:outline-none"
            value={preset}
            onChange={(e) =>
              useStreamSettingsStore
                .getState()
                .setPreset(e.target.value as ScreenSharePresetKey)
            }
          >
            {PRESET_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* Content optimization */}
        <div className="space-y-1.5">
          <label
            htmlFor="content-hint"
            className="block text-sm text-text-muted"
          >
            Optimize for
          </label>
          <select
            id="content-hint"
            className="w-full rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text focus:border-accent focus:outline-none"
            value={contentHint}
            onChange={(e) =>
              useStreamSettingsStore
                .getState()
                .setContentHint(e.target.value as ContentHint)
            }
          >
            <option value="auto">Auto (Recommended)</option>
            <option value="detail">Text & images (sharper)</option>
            <option value="motion">Games & video (smoother)</option>
          </select>
          <p className="text-xs text-text-subtle">
            When your computer can&apos;t keep up, sharper drops frames to keep
            text crisp; smoother lowers resolution to keep the frame rate. Auto
            starts sharp and switches to smooth while your computer is
            struggling, such as when a game is running. Applies immediately.
          </p>
          <EffectiveModeNote />
        </div>

        {/* Simulcast toggle */}
        <div className="space-y-1.5">
          <div className="flex items-center gap-3">
            <button
              id="simulcast-toggle"
              type="button"
              role="switch"
              aria-checked={simulcast}
              onClick={() =>
                useStreamSettingsStore.getState().setSimulcast(!simulcast)
              }
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full transition-colors ${
                simulcast ? 'bg-accent' : 'bg-bg-surface'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${
                  simulcast ? 'translate-x-5' : 'translate-x-0.5'
                } mt-0.5`}
              />
            </button>
            <label
              htmlFor="simulcast-toggle"
              className="text-sm text-text-muted cursor-pointer"
            >
              Multi-quality broadcasting
            </label>
          </div>
          <p className="text-xs text-text-subtle pl-14">
            Publish multiple quality layers so viewers can choose their
            preferred quality. Encodes the stream several times, so it uses more
            CPU or GPU and more upload bandwidth.
          </p>
        </div>

        {window.electronAPI && <ShareAudioRow />}
      </div>

      {/* Viewer settings */}
      <div className="space-y-4">
        <h3 className="text-sm font-medium text-text">Viewing</h3>

        <div className="space-y-1.5">
          <label
            htmlFor="viewer-quality"
            className="block text-sm text-text-muted"
          >
            Default quality
          </label>
          <select
            id="viewer-quality"
            className="w-full rounded-md border border-border bg-bg-surface px-3 py-2 text-sm text-text focus:border-accent focus:outline-none"
            value={defaultQuality}
            onChange={(e) =>
              useStreamSettingsStore
                .getState()
                .setDefaultQuality(e.target.value as ViewerQuality)
            }
          >
            {QUALITY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <p className="text-xs text-text-subtle">
            Quality preference for incoming screen shares. Only applies when the
            sharer has multi-quality broadcasting enabled.
          </p>
        </div>
      </div>

      <StreamDiagnostics />
    </div>
  );
}

/**
 * Desktop only: the browser's own picker asks about audio on the web. The
 * same switch is in Meza's screen picker; on Wayland, where the OS portal
 * picks, this is the only place to change it.
 */
function ShareAudioRow() {
  const { checked, toggle, canExclude } = useShareAudioSetting();
  const echoes = canExclude === false;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-3">
        <button
          id="share-audio-toggle"
          type="button"
          role="switch"
          aria-checked={checked}
          disabled={canExclude === null}
          onClick={toggle}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full transition-colors disabled:cursor-default disabled:opacity-50 ${
            checked ? 'bg-accent' : 'bg-bg-surface'
          }`}
        >
          <span
            className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${
              checked ? 'translate-x-5' : 'translate-x-0.5'
            } mt-0.5`}
          />
        </button>
        <label
          htmlFor="share-audio-toggle"
          className="text-sm text-text-muted cursor-pointer"
        >
          {echoes ? 'Share audio, including the call' : 'Share audio'}
        </label>
      </div>
      <p className="text-xs text-text-subtle pl-14">
        {echoes
          ? SHARE_AUDIO_WITH_CALL_HINT
          : "Shares what your computer plays, such as a game, with your screen. Meza's own sound (the call and streams you watch) is left out."}
      </p>
    </div>
  );
}

const REASON_TEXT: Record<AutoReason, string> = {
  cpu: 'your computer was too busy to keep up',
  'frame-shortfall': 'frames were being dropped',
  recovered: 'your computer caught up',
};

/** What the live share is doing now, and Auto's last switch. */
function EffectiveModeNote() {
  const effective = useScreenShareModeStore((s) => s.effective);
  const auto = useScreenShareModeStore((s) => s.auto);
  const last = useScreenShareModeStore((s) => s.switches.at(-1));
  const mode = describeEffectiveMode(effective, auto);
  if (!mode) return null;

  return (
    <p className="text-xs text-text-muted" aria-live="polite">
      {auto ? mode : `Sharing: ${mode}`}
      {auto && last && (
        <span className="text-text-subtle" title={last.detail}>
          {` \u00B7 since ${new Date(last.at).toLocaleTimeString()}, ${REASON_TEXT[last.reason]}`}
        </span>
      )}
    </p>
  );
}

/** Long enough to cover a stretch of gameplay after switching back to the game. */
const MEASURE_MS = 30_000;

type MeasureStatus = 'idle' | 'measuring' | 'ready' | 'copied' | 'failed';

/**
 * Samples WebRTC stats for your screen share and any you're watching, then
 * copies them as JSON for a bug report. Measuring and copying are separate
 * clicks: the clipboard needs this window focused, and the measurement should
 * cover time spent in the game.
 */
function StreamDiagnostics() {
  const connected = useVoiceStore((s) => s.status === 'connected');
  const [status, setStatus] = useState<MeasureStatus>('idle');
  const [report, setReport] = useState<string | null>(null);

  const measure = async () => {
    const room = getVoiceRoom();
    if (!room) return;
    setStatus('measuring');
    setReport(null);
    try {
      const { preset, contentHint, simulcast, defaultQuality } =
        useStreamSettingsStore.getState();
      const result = await collectStreamStats(
        room,
        { preset, contentHint, simulcast, defaultQuality },
        MEASURE_MS,
      );
      const { effective, auto, switches } = useScreenShareModeStore.getState();
      setReport(
        JSON.stringify(
          { ...result, screenShareMode: { effective, auto, switches } },
          null,
          2,
        ),
      );
      setStatus('ready');
    } catch {
      setStatus('failed');
    }
  };

  const copy = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(report);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  };

  const buttonClass =
    'rounded-md bg-bg-surface px-3 py-1.5 text-sm text-text hover:bg-bg-elevated transition-colors disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <div className="space-y-4">
      <h3 className="text-sm font-medium text-text">Diagnostics</h3>
      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!connected || status === 'measuring'}
            onClick={measure}
            className={buttonClass}
          >
            {status === 'measuring'
              ? 'Measuring for 30 seconds\u2026'
              : 'Measure stream'}
          </button>
          {report && (
            <button type="button" onClick={copy} className={buttonClass}>
              {status === 'copied' ? 'Copied' : 'Copy stream stats'}
            </button>
          )}
        </div>
        {status === 'failed' && (
          <p className="text-xs text-warning">
            Couldn&apos;t collect or copy the stats. Try again.
          </p>
        )}
        <p className="text-xs text-text-subtle">
          Measures your screen share and any you&apos;re watching for 30 seconds
          (encoder, frame rate, what&apos;s limiting it). Start it, switch back
          to your game, then come back and copy the numbers into a report about
          a choppy stream.
        </p>
      </div>
    </div>
  );
}

/** Check if the local user is currently sharing their screen. */
function useIsScreenSharing(): boolean {
  const voiceStatus = useVoiceStore((s) => s.status);
  const { localParticipant } = useLocalParticipant();
  return voiceStatus === 'connected' && localParticipant.isScreenShareEnabled;
}
