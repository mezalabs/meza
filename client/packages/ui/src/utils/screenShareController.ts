/**
 * Drives a live screen share: samples the sender's stats, feeds them to the
 * pure decisions in screenShareAuto.ts (sharp or smooth) and
 * screenShareLayers.ts (resolution), and has screenShareSender.ts apply the
 * result. Everything it changes applies to the live sender without an SDP
 * renegotiation.
 */
import type {
  ContentHint,
  ScreenSharePresetKey,
  TrackContentHint,
} from '@meza/core';
import type { LocalVideoTrack } from 'livekit-client';
import { useScreenShareModeStore } from '../stores/screenShareMode.ts';
import { initialProbeState, PROBE, stepProbe } from './bandwidthProbe.ts';
import { createFlatShareSampler } from './flatShare.ts';
import {
  type AutoPriority,
  initialAutoState,
  intervalFromSummary,
  motionFpsFor,
  stepAuto,
} from './screenShareAuto.ts';
import {
  initialLayerState,
  isEncoderSlow,
  type LayerInterval,
  stepLayers,
} from './screenShareLayers.ts';
import { syncSender } from './screenShareSender.ts';
import {
  adaptsScreenShare,
  getFallbackLayer,
  getScreenSharePreset,
  initialTrackHint,
} from './streamPresets.ts';
import {
  type OutboundSummary,
  type StatsEntry,
  summarizeOutbound,
  toEntries,
} from './streamStats.ts';

/** Short, so a game is recognised and fitted within about two seconds. */
const SAMPLE_MS = 500;
/** The share's log: every sample at first, then one in this often. */
const FULL_LOG_MS = 30_000;
const LOG_EVERY_MS = 5_000;
/** Counted up between two log entries, on the main layer. */
const NO_FRAMES = {
  framesEncoded: 0,
  keyFrames: 0,
  hugeFrames: 0,
  plis: 0,
  firs: 0,
};
const FRAME_COUNTS = Object.keys(NO_FRAMES) as (keyof typeof NO_FRAMES)[];
const LOG_PREFIX = '[meza:screen-share]';

export const hintForPriority = (p: AutoPriority): TrackContentHint =>
  p === 'smoothness' ? 'motion' : 'detail';

function layerInterval(
  summary: OutboundSummary,
  seconds: number,
): LayerInterval {
  const top = summary.layers[0];
  return {
    seconds,
    captureFps: summary.captureFps,
    captureWidth: summary.captureWidth,
    captureHeight: summary.captureHeight,
    encodedFps: top?.encodedFps,
    avgEncodeMs: top?.avgEncodeMs,
    hardware: top?.powerEfficientEncoder,
    targetKbps: top?.targetBitrateKbps,
  };
}

/** Share of an interval libwebrtc must call cpu-limited to count as that. */
const CPU_LIMITED_SHARE = 0.6;

/** Whether libwebrtc itself reports holding the main layer back for CPU. */
function isCpuLimited(summary: OutboundSummary, seconds: number): boolean {
  const cpu = summary.layers[0]?.qualityLimitationWindow?.cpu ?? 0;
  return cpu >= seconds * CPU_LIMITED_SHARE;
}

export interface ScreenShareControlOptions {
  /** "Optimize for". */
  mode: ContentHint;
  /** The settings the share was published with. */
  preset: ScreenSharePresetKey;
  simulcast: boolean;
}

/** Control `track` until the returned function is called. */
export function controlScreenShare(
  track: LocalVideoTrack,
  { mode, preset, simulcast }: ScreenShareControlOptions,
): () => void {
  const auto = mode === 'auto';
  const encoding = getScreenSharePreset(preset).encoding;
  const targetFps = Math.round(
    track.mediaStreamTrack.getSettings().frameRate ??
      encoding.maxFramerate ??
      30,
  );
  // With "Multi-quality broadcasting" the layers are the user's choice, and
  // scaling the main one could take it below the next.
  const adapts = !simulcast && adaptsScreenShare();

  let hint = initialTrackHint(mode);
  let autoState = initialAutoState();
  let layers = initialLayerState();
  let probe = initialProbeState();
  let prev: { entries: StatsEntry[]; at: number } | null = null;
  let busy = false;
  let stopped = false;
  let clockMs = 0;
  let loggedMs = 0;
  let counts = { ...NO_FRAMES };

  const sender = syncSender(track);
  const apply = () =>
    sender.want({
      hint,
      ...(adapts && {
        scale: layers.scale,
        maxBitrate: probe.flipped
          ? Math.round(encoding.maxBitrate * PROBE.flippedCap)
          : encoding.maxBitrate,
      }),
    });

  const sampleFlatShare = createFlatShareSampler(track.mediaStreamTrack);

  const decide = (
    summary: OutboundSummary,
    seconds: number,
    flatShare: number | undefined,
  ) => {
    clockMs += seconds * 1000;
    const store = useScreenShareModeStore.getState();
    const interval = layerInterval(summary, seconds);
    if (auto) {
      const result = stepAuto(
        autoState,
        {
          ...intervalFromSummary(summary, seconds),
          flatShare,
          outOfCpu:
            layers.scaledForCpu ||
            isEncoderSlow(interval, targetFps) ||
            isCpuLimited(summary, seconds),
        },
        targetFps,
      );
      autoState = result.state;
      const s = result.switched;
      if (s) {
        hint = hintForPriority(s.to);
        store.setEffective(hint, true);
        store.logSwitch({ ...s, at: new Date().toISOString() });
        console.info(
          `${LOG_PREFIX} auto: ${s.from} -> ${s.to} (${s.reason}: ${s.detail}) at ${(s.atMs / 1000).toFixed(1)} s`,
        );
      }
    }
    // Until the sender runs at the size last chosen, its numbers say nothing
    // about that size.
    if (adapts && sender.confirmed()) {
      const was = layers.scale;
      layers = stepLayers(layers, interval, {
        mayScale: hint === 'motion',
        targetFps,
      });
      if (was !== layers.scale) {
        console.info(
          `${LOG_PREFIX} resolution: 1/${layers.scale} at ${(clockMs / 1000).toFixed(1)} s`,
        );
      }
    }
    if (adapts) {
      probe = stepProbe(
        probe,
        {
          seconds,
          availableKbps: summary.availableOutgoingKbps,
          lost: summary.remoteFractionLost,
        },
        (encoding.maxBitrate +
          (getFallbackLayer(preset)?.encoding.maxBitrate ?? 0)) /
          1000,
      );
    }
    apply();
    const main = summary.layers[0];
    for (const key of FRAME_COUNTS) counts[key] += main?.[key] ?? 0;
    if (clockMs <= FULL_LOG_MS || clockMs - loggedMs >= LOG_EVERY_MS) {
      loggedMs = clockMs;
      store.logSample({
        t: Number((clockMs / 1000).toFixed(1)),
        hint,
        captureFps: summary.captureFps,
        encodedFps: main?.encodedFps,
        height: main?.frameHeight,
        kbps: main?.bitrateKbps,
        targetKbps: main?.targetBitrateKbps,
        availableKbps: summary.availableOutgoingKbps,
        qp: main?.avgQp,
        encodeMs: main?.avgEncodeMs,
        hardware: main?.powerEfficientEncoder,
        scale: layers.scale,
        scaleConfirmed: sender.confirmed(),
        flatShare:
          flatShare === undefined ? undefined : Number(flatShare.toFixed(2)),
        limit: main?.qualityLimitationReason,
        ...counts,
        lowKbps: summary.layers[1]?.bitrateKbps,
        lowFps: summary.layers[1]?.encodedFps,
        rttMs: summary.roundTripMs,
        lost: summary.remoteFractionLost,
        transport: summary.transport,
        candidateType: summary.candidateType,
      });
      counts = { ...NO_FRAMES };
    }
  };

  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    sender.check();
    try {
      const entries = toEntries(await track.getRTCStatsReport());
      const at = performance.now();
      if (stopped || entries.length === 0) return;
      if (prev) {
        const seconds = (at - prev.at) / 1000;
        const summary = summarizeOutbound(prev.entries, entries, seconds);
        // Only needed while frames keep coming.
        const flatShare =
          auto && (summary.captureFps ?? 0) >= motionFpsFor(targetFps)
            ? await sampleFlatShare()
            : undefined;
        if (stopped) return;
        decide(summary, seconds, flatShare);
      }
      prev = { entries, at };
    } catch {
      // Stats can fail while the sender is being torn down; try next tick.
    } finally {
      busy = false;
    }
  };

  useScreenShareModeStore.getState().setEffective(hint, auto);
  apply();
  void tick(); // the baseline the first interval is measured from
  const timer = setInterval(tick, SAMPLE_MS);

  return () => {
    stopped = true;
    clearInterval(timer);
    sender.stop();
  };
}
