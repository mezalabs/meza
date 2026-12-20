import {
  useLocalParticipant,
  useMaybeRoomContext,
} from '@livekit/components-react';
import type {
  ContentHint,
  ScreenSharePresetKey,
  ViewerQuality,
} from '@meza/core';
import { useStreamSettingsStore, useVoiceStore } from '@meza/core';
import type { Room } from 'livekit-client';
import { useId, useState } from 'react';
import { useShareAudioSetting } from '../../hooks/useShareAudioSetting.ts';
import {
  describeEffectiveMode,
  useScreenShareModeStore,
} from '../../stores/screenShareMode.ts';
import type { AutoReason } from '../../utils/screenShareAuto.ts';
import { SHARE_AUDIO_WITH_CALL_HINT } from '../../utils/screenShareOwnAudio.ts';
import { collectStreamStats } from '../../utils/streamStats.ts';
import { getVoiceRoom } from '../../utils/voiceControls.ts';
import {
  buttonStyles,
  Callout,
  inputClass,
  SettingsGroup,
  SettingsPage,
  SwitchRow,
  useSettingsStatus,
} from './SettingsPrimitives.tsx';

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

/** A labelled select with an optional hint under it. */
function SelectField({
  label,
  hint,
  value,
  onChange,
  children,
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm text-text">
        {label}
      </label>
      <select
        id={id}
        className={inputClass}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby={hint ? `${id}-hint` : undefined}
      >
        {children}
      </select>
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

export function StreamingSection() {
  const preset = useStreamSettingsStore((s) => s.preset);
  const contentHint = useStreamSettingsStore((s) => s.contentHint);
  const simulcast = useStreamSettingsStore((s) => s.simulcast);
  const defaultQuality = useStreamSettingsStore((s) => s.defaultQuality);
  const status = useSettingsStatus();
  // Settings can open without a voice connection (always on mobile), where
  // there's no LiveKit room to read; useLocalParticipant would throw there.
  const room = useMaybeRoomContext();

  const store = useStreamSettingsStore.getState;

  return (
    <SettingsPage
      title="Screen Share"
      description="How your screen looks when you share it, and how others’ shares look to you."
    >
      <SettingsGroup title="When you share">
        {room && <SharingNotice room={room} />}
        <SelectField
          label="Quality"
          hint="Higher quality needs a faster upload connection."
          value={preset}
          onChange={(v) => {
            store().setPreset(v as ScreenSharePresetKey);
            status.saved();
          }}
        >
          {PRESET_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="Optimize for"
          hint="When your computer can’t keep up, sharper drops frames to keep text crisp, and smoother lowers the resolution to keep the frame rate. Auto starts sharp and switches to smooth while what you share keeps moving, such as a game or a video, or your computer can’t keep up. Changes here apply right away, even while you share."
          value={contentHint}
          onChange={(v) => {
            store().setContentHint(v as ContentHint);
            status.saved();
          }}
        >
          <option value="auto">Auto (Recommended)</option>
          <option value="detail">Text & images (sharper)</option>
          <option value="motion">Games & video (smoother)</option>
        </SelectField>
        <EffectiveModeNote />
        <SwitchRow
          id="simulcast-toggle"
          label="Multi-quality broadcasting"
          description="Send more and better lower quality levels for viewers to pick from. When off, there is one small version (360p) for viewers on slow connections. Uses more CPU or GPU and more upload bandwidth."
          checked={simulcast}
          onChange={(next) => {
            store().setSimulcast(next);
            status.saved();
          }}
        />
        {window.electronAPI && <ShareAudioRow />}
      </SettingsGroup>

      <SettingsGroup title="When you watch">
        <SelectField
          label="Default quality"
          hint="Used for others’ screen shares when they have multi-quality broadcasting on."
          value={defaultQuality}
          onChange={(v) => {
            store().setDefaultQuality(v as ViewerQuality);
            status.saved();
          }}
        >
          {QUALITY_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </SelectField>
      </SettingsGroup>

      <StreamDiagnostics />
    </SettingsPage>
  );
}

/**
 * Desktop only: the browser's own picker asks about audio on the web. The
 * same switch is in Meza's screen picker; on Wayland, where the OS portal
 * picks, this is the only place to change it.
 */
function ShareAudioRow() {
  const { checked, toggle, canExclude, note } = useShareAudioSetting();
  const echoes = canExclude === false;
  const description = echoes
    ? SHARE_AUDIO_WITH_CALL_HINT
    : 'Shares what your computer plays, such as a game, with your screen. Meza’s own sound (the call and streams you watch) is left out.';
  return (
    <SwitchRow
      id="share-audio-toggle"
      label={echoes ? 'Share audio, including the call' : 'Share audio'}
      description={note ? `${description} ${note}` : description}
      checked={checked}
      onChange={toggle}
      disabled={canExclude === null}
    />
  );
}

const REASON_TEXT: Record<AutoReason, string> = {
  motion: 'your screen was moving',
  cpu: 'your computer was too busy to keep up',
  still: 'your screen stopped moving or shows text',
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
      const { effective, auto, switches, samples, inCallSeconds } =
        useScreenShareModeStore.getState();
      setReport(
        JSON.stringify(
          {
            ...result,
            screenShareMode: {
              effective,
              auto,
              inCallSeconds,
              switches,
              samples,
            },
          },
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

  const buttonClass = buttonStyles.secondary;

  return (
    <SettingsGroup
      title="Diagnostics"
      description="Measures your screen share and any you’re watching for 30 seconds (encoder, frame rate, what’s limiting it). Start it, switch back to your game, then come back and copy the numbers into a report about a choppy stream."
    >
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
        {!connected && (
          <p className="text-xs text-text-muted">
            Join a voice channel to measure.
          </p>
        )}
        {status === 'failed' && (
          <p className="text-xs text-warning">
            Couldn’t collect or copy the stats. Try again.
          </p>
        )}
      </div>
    </SettingsGroup>
  );
}

/** Shown while you're sharing: most changes only apply to your next share. */
function SharingNotice({ room }: { room: Room }) {
  const { localParticipant } = useLocalParticipant({ room });
  if (!localParticipant.isScreenShareEnabled) return null;
  return (
    <Callout tone="warning" title="You’re sharing your screen">
      Quality and multi-quality changes apply the next time you start sharing.
    </Callout>
  );
}
