/**
 * Drives a live screen share: samples the sender's stats, feeds them to the
 * pure decisions in screenShareAuto.ts (sharp or smooth) and
 * screenShareLayers.ts (resolution and fallback layer), and applies the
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
  type LayerContext,
  type LayerInterval,
  stepLayers,
} from './screenShareLayers.ts';
import {
  degradationPreferenceFor,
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
/** How much of the start to keep for the Measure-stream report. */
const START_LOG_MS = 30_000;
const LOG_PREFIX = '[meza:screen-share]';

export const hintForPriority = (p: AutoPriority): TrackContentHint =>
  p === 'smoothness' ? 'motion' : 'detail';

/** What the sender should be doing. */
export interface SenderTarget {
  hint: TrackContentHint;
  /** scaleResolutionDownBy for the main layer. */
  scale: number;
  /**
   * Whether to send the fallback layer; undefined leaves the layers alone
   * ("Multi-quality broadcasting", or a browser that publishes only one).
   */
  fallback?: boolean;
}

/**
 * The encodings for a target. LiveKit orders them lowest first, so the main
 * one is last. Edits copies: setParameters wants the rest unchanged.
 */
export function encodingsFor(
  encodings: RTCRtpEncodingParameters[],
  target: SenderTarget,
): RTCRtpEncodingParameters[] {
  return encodings.map((e, i) => {
    if (i === encodings.length - 1) {
      return { ...e, scaleResolutionDownBy: target.scale };
    }
    return target.fallback === undefined
      ? e
      : { ...e, active: target.fallback };
  });
}

/**
 * Apply a target. setParameters rejects when another getParameters or
 * setParameters came in between, and LiveKit makes its own calls (right
 * after publishing, for one), so this retries.
 */
async function applyTarget(
  track: LocalVideoTrack,
  target: SenderTarget,
  isCurrent: () => boolean,
): Promise<void> {
  if (track.mediaStreamTrack.contentHint !== target.hint) {
    track.mediaStreamTrack.contentHint = target.hint;
  }
  await track.setDegradationPreference(degradationPreferenceFor(target.hint));
  for (let attempt = 0; attempt < 5 && isCurrent(); attempt++) {
    const sender = track.sender;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) return;
      params.encodings = encodingsFor(params.encodings, target);
      await sender.setParameters(params);
      return;
    } catch (err) {
      if (attempt === 4) {
        console.warn(LOG_PREFIX, 'could not adjust the encoder:', err);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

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
    targetKbps: top?.targetBitrateKbps,
    availableKbps: summary.availableOutgoingKbps,
  };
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
  const published = track.sender?.getParameters().encodings ?? [];
  // With "Multi-quality broadcasting" the layers are the user's choice, and
  // scaling the main one could take it below the next.
  const fallbackLayer =
    !simulcast && published.length === 2 ? published[0] : undefined;
  const mayAdapt = published.length === 1 || fallbackLayer !== undefined;

  let hint = initialTrackHint(mode);
  let autoState = initialAutoState();
  let layers = initialLayerState();
  let prev: { entries: StatsEntry[]; at: number } | null = null;
  let busy = false;
  let stopped = false;
  let applied = '';
  let queue: Promise<void> = Promise.resolve();

  const apply = () => {
    const target: SenderTarget = {
      hint,
      scale: layers.scale,
      fallback: fallbackLayer ? layers.fallback : undefined,
    };
    const key = JSON.stringify(target);
    if (key === applied) return;
    applied = key;
    const isCurrent = () => !stopped && applied === key;
    queue = queue
      .then(() =>
        isCurrent() ? applyTarget(track, target, isCurrent) : undefined,
      )
      .catch(() => {}); // the sender went away
  };

  const sampleFlatShare = createFlatShareSampler(track.mediaStreamTrack);

  const decide = (
    summary: OutboundSummary,
    seconds: number,
    flatShare: number | undefined,
  ) => {
    const store = useScreenShareModeStore.getState();
    if (auto) {
      const result = stepAuto(
        autoState,
        { ...intervalFromSummary(summary, seconds), flatShare },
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
    const ctx: LayerContext = {
      mayScale: mayAdapt && hint === 'motion',
      targetFps,
      topKbps: encoding.maxBitrate / 1000,
      fallbackKbps: fallbackLayer
        ? (fallbackLayer.maxBitrate ?? 0) / 1000
        : undefined,
    };
    const was = layers;
    layers = stepLayers(layers, layerInterval(summary, seconds), ctx);
    if (was.scale !== layers.scale || was.fallback !== layers.fallback) {
      console.info(
        `${LOG_PREFIX} layers: scale ${layers.scale}, fallback ${layers.fallback ? 'on' : 'off'} at ${(layers.clockMs / 1000).toFixed(1)} s`,
      );
    }
    apply();
    if (layers.clockMs <= START_LOG_MS) {
      const top = summary.layers[0];
      store.logStart({
        t: Number((layers.clockMs / 1000).toFixed(1)),
        hint,
        captureFps: summary.captureFps,
        encodedFps: top?.encodedFps,
        height: top?.frameHeight,
        kbps: top?.bitrateKbps,
        targetKbps: top?.targetBitrateKbps,
        availableKbps: summary.availableOutgoingKbps,
        qp: top?.avgQp,
        encodeMs: top?.avgEncodeMs,
        scale: layers.scale,
        fallback: layers.fallback,
        flatShare:
          flatShare === undefined ? undefined : Number(flatShare.toFixed(2)),
        limit: top?.qualityLimitationReason,
      });
    }
  };

  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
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
  };
}
