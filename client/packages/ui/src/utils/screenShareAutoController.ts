/**
 * Runs Auto stream mode on a live screen share: samples the sender's stats
 * every couple of seconds, feeds them to stepAuto, and applies its choice to
 * the track. Changing contentHint and degradationPreference on a live sender
 * reconfigures the encoder without an SDP renegotiation.
 */
import type { TrackContentHint } from '@meza/core';
import type { LocalVideoTrack } from 'livekit-client';
import { useScreenShareModeStore } from '../stores/screenShareMode.ts';
import {
  type AutoPriority,
  initialAutoState,
  intervalFromSummary,
  stepAuto,
} from './screenShareAuto.ts';
import { degradationPreferenceFor } from './streamPresets.ts';
import {
  type StatsEntry,
  summarizeOutbound,
  toEntries,
} from './streamStats.ts';

const SAMPLE_MS = 2_000;
const LOG_PREFIX = '[meza:screen-share]';

export const hintForPriority = (p: AutoPriority): TrackContentHint =>
  p === 'smoothness' ? 'motion' : 'detail';

/** Set a track hint and the degradation preference that goes with it. */
export function applyTrackHint(
  track: LocalVideoTrack,
  hint: TrackContentHint,
): void {
  track.mediaStreamTrack.contentHint = hint;
  track
    .setDegradationPreference(degradationPreferenceFor(hint))
    .catch(() => {});
}

/**
 * Start Auto on `track`, beginning at sharpness. Returns a stop function.
 * `targetFps` is the frame rate the share was published at.
 */
export function startAutoMode(
  track: LocalVideoTrack,
  targetFps: number,
): () => void {
  const store = useScreenShareModeStore.getState();
  let state = initialAutoState();
  let prev: { entries: StatsEntry[]; at: number } | null = null;
  let busy = false;
  let stopped = false;

  applyTrackHint(track, hintForPriority(state.priority));
  store.setEffective(hintForPriority(state.priority), true);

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
        const result = stepAuto(
          state,
          intervalFromSummary(summary, seconds),
          targetFps,
        );
        state = result.state;
        const s = result.switched;
        if (s) {
          const hint = hintForPriority(s.to);
          applyTrackHint(track, hint);
          useScreenShareModeStore.getState().setEffective(hint, true);
          useScreenShareModeStore
            .getState()
            .logSwitch({ ...s, at: new Date().toISOString() });
          console.info(
            `${LOG_PREFIX} auto: ${s.from} -> ${s.to} (${s.reason}: ${s.detail}) at ${Math.round(s.atMs / 1000)} s`,
          );
        }
      }
      prev = { entries, at };
    } catch {
      // Stats can fail while the sender is being torn down; try next tick.
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(tick, SAMPLE_MS);
  console.info(
    `${LOG_PREFIX} auto: started at sharpness, target ${targetFps} fps`,
  );

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
