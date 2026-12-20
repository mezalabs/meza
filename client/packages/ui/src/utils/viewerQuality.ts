/** Applies a viewer's stream quality to someone else's screen share. */
import type { ViewerQuality } from '@meza/core';
import type { RemoteTrackPublication } from 'livekit-client';
import { VideoQuality } from 'livekit-client';
import { viewerQualityToVideoQuality } from './streamPresets.ts';
import { num, toEntries } from './streamStats.ts';
import {
  initialViewerLayerState,
  stepViewerLayer,
  type ViewerInterval,
} from './viewerLayer.ts';

const SAMPLE_MS = 500;
/** Few enough for the SFU to count as satisfied, and more than any share. */
const NUDGE_FPS = 5;
const ALL_FPS = 60;

/** What ends the watch on a publication, while there is one. */
const watches = new WeakMap<RemoteTrackPublication, () => void>();

/**
 * Ask for a quality. On Auto, start with the best and move to a lower layer
 * for as long as this viewer's connection can't carry it.
 */
export function applyViewerQuality(
  publication: RemoteTrackPublication,
  quality: ViewerQuality,
): void {
  watches.get(publication)?.();
  watches.delete(publication);
  if (!publication.simulcasted) return;
  const fixed = viewerQualityToVideoQuality(quality);
  publication.setVideoQuality(fixed ?? VideoQuality.HIGH);
  if (fixed === null) watches.set(publication, watchLayer(publication));
}

/**
 * What to ask for, best first. Of two layers the main one counts as medium
 * (LiveKit goes by rid), so there medium is no step down.
 */
function qualitiesOf(publication: RemoteTrackPublication): VideoQuality[] {
  const layers = publication.trackInfo?.layers.length ?? 0;
  return layers >= 3
    ? [VideoQuality.HIGH, VideoQuality.MEDIUM, VideoQuality.LOW]
    : [VideoQuality.HIGH, VideoQuality.LOW];
}

interface Totals {
  at: number;
  received: number;
  lost: number;
  decoded: number;
}

function watchLayer(publication: RemoteTrackPublication): () => void {
  const track = publication.track;
  let state = initialViewerLayerState();
  let prev: Totals | undefined;
  let stopped = false;
  let busy = false;
  let nudged = false;

  /** The server keeps the last frame rate asked for, so always end a nudge. */
  const nudge = (on: boolean) => {
    if (on === nudged) return;
    nudged = on;
    publication.setVideoFPS(on ? NUDGE_FPS : ALL_FPS);
  };

  const stop = () => {
    stopped = true;
    clearInterval(timer);
    if (publication.track === track) nudge(false);
  };

  const tick = async () => {
    // Unsubscribed or replaced: a new subscription starts its own watch.
    if (!track || publication.track !== track) return stop();
    if (busy) return;
    busy = true;
    try {
      const entries = toEntries(await track.getRTCStatsReport());
      const e = entries.find(
        (s) => s.type === 'inbound-rtp' && s.kind === 'video',
      );
      if (stopped) return;
      if (!e) return nudge(false);
      const now: Totals = {
        at: performance.now(),
        received: num(e.packetsReceived) ?? 0,
        lost: num(e.packetsLost) ?? 0,
        decoded: num(e.framesDecoded) ?? 0,
      };
      if (prev) {
        const seconds = (now.at - prev.at) / 1000;
        const interval: ViewerInterval = {
          seconds,
          packetsReceived: Math.max(0, now.received - prev.received),
          packetsLost: Math.max(0, now.lost - prev.lost),
          decodedFps: Math.max(0, now.decoded - prev.decoded) / seconds,
        };
        const was = state;
        const qualities = qualitiesOf(publication);
        state = stepViewerLayer(state, interval, qualities.length - 1);
        nudge(state.nudging);
        if (state.down !== was.down) {
          const quality = qualities[state.down] ?? VideoQuality.LOW;
          publication.setVideoQuality(quality);
          console.info(
            `[meza:screen-share] watching the ${VideoQuality[quality].toLowerCase()} layer`,
          );
        }
      }
      prev = now;
    } catch {
      // The receiver can be torn down mid-sample.
      if (!stopped && publication.track === track) nudge(false);
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(tick, SAMPLE_MS);
  return stop;
}
