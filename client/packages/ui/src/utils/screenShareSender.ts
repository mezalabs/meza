/**
 * Keeps a live screen share's sender at the settings the controller wants.
 *
 * What is wanted and what the sender has are separate things: setParameters
 * rejects when another getParameters or setParameters came in between, the
 * sender can be missing for a while, and LiveKit writes its own encodings
 * over ours (whenever the captured window changes size, for one). So this
 * reads the sender back, and keeps correcting it until it matches.
 */
import type { TrackContentHint } from '@meza/core';
import type { LocalVideoTrack } from 'livekit-client';
import { degradationPreferenceFor } from './streamPresets.ts';

const LOG_PREFIX = '[meza:screen-share]';
const RETRY_MS = 25;
const RETRY_CAP_MS = 8_000;
/** Failures in a row before saying so: one or two are routine. */
const WARN_AFTER = 5;

/** What the sender should be doing. */
export interface SenderTarget {
  hint: TrackContentHint;
  /** scaleResolutionDownBy for the main layer; undefined leaves it alone. */
  scale?: number;
  /** Bitrate cap of the main layer, in bits; undefined leaves it alone. */
  maxBitrate?: number;
}

/** The part of LocalVideoTrack this uses. */
export type SyncedTrack = Pick<LocalVideoTrack, 'setDegradationPreference'> & {
  mediaStreamTrack: Pick<MediaStreamTrack, 'contentHint'>;
  sender?: Pick<RTCRtpSender, 'getParameters' | 'setParameters'>;
};

/**
 * The encodings for a target. LiveKit orders them lowest first, so the main
 * one is last. Edits copies: setParameters wants the rest unchanged.
 */
export function encodingsFor(
  encodings: RTCRtpEncodingParameters[],
  { scale, maxBitrate }: SenderTarget,
): RTCRtpEncodingParameters[] {
  return encodings.map((e, i) =>
    i === encodings.length - 1
      ? {
          ...e,
          ...(scale === undefined ? {} : { scaleResolutionDownBy: scale }),
          ...(maxBitrate === undefined ? {} : { maxBitrate }),
        }
      : e,
  );
}

/** Whether a sender with these parameters is doing what the target says. */
function matches(
  params: RTCRtpSendParameters,
  { hint, scale, maxBitrate }: SenderTarget,
): boolean {
  const main = params.encodings?.at(-1);
  if (!main) return false;
  // Not every browser reports it.
  const preference = params.degradationPreference;
  return (
    (scale === undefined ||
      Math.abs((main.scaleResolutionDownBy ?? 1) - scale) < 0.01) &&
    (maxBitrate === undefined || main.maxBitrate === maxBitrate) &&
    (preference === undefined || preference === degradationPreferenceFor(hint))
  );
}

export interface SenderSync {
  /** Change what the sender should be doing, starting now. */
  want(target: SenderTarget): void;
  /** Read the sender back and correct it if it differs. Call regularly. */
  check(): void;
  /** Whether the sender was last seen doing what is wanted. */
  confirmed(): boolean;
  stop(): void;
}

export function syncSender(track: SyncedTrack): SenderSync {
  let wanted: SenderTarget | undefined;
  let confirmed = false;
  let running = false;
  let stopped = false;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** What LiveKit was told, which it applies to senders it makes later. */
  let toldLiveKit: RTCDegradationPreference | undefined;

  /** One attempt. True once the sender matches; throws if it was refused. */
  const attempt = async (target: SenderTarget): Promise<boolean> => {
    if (track.mediaStreamTrack.contentHint !== target.hint) {
      track.mediaStreamTrack.contentHint = target.hint;
    }
    const sender = track.sender;
    if (!sender) return false;
    const preference = degradationPreferenceFor(target.hint);
    if (toldLiveKit !== preference) {
      await track.setDegradationPreference(preference);
      toldLiveKit = preference;
    }
    const params = sender.getParameters();
    if (matches(params, target)) return true;
    if (!params.encodings?.length) return false;
    params.encodings = encodingsFor(params.encodings, target);
    params.degradationPreference = preference;
    await sender.setParameters(params);
    return matches(sender.getParameters(), target);
  };

  const run = async () => {
    if (running || stopped || !wanted) return;
    running = true;
    clearTimeout(retry);
    retry = undefined;
    const target = wanted;
    let ok = false;
    let error: unknown;
    try {
      ok = await attempt(target);
    } catch (err) {
      error = err;
    }
    running = false;
    if (stopped) return;
    if (target !== wanted) {
      void run();
      return;
    }
    confirmed = ok;
    if (ok) {
      failures = 0;
      return;
    }
    failures++;
    if (failures === WARN_AFTER) {
      console.warn(LOG_PREFIX, 'still trying to adjust the encoder:', error);
    }
    const delay = Math.min(RETRY_MS * 2 ** (failures - 1), RETRY_CAP_MS);
    retry = setTimeout(run, delay);
  };

  return {
    want(target) {
      if (
        target.hint === wanted?.hint &&
        target.scale === wanted.scale &&
        target.maxBitrate === wanted.maxBitrate
      ) {
        return;
      }
      wanted = target;
      confirmed = false;
      failures = 0;
      void run();
    },
    check() {
      // A retry that is already due later keeps its backoff.
      if (retry === undefined) void run();
    },
    confirmed: () => confirmed,
    stop() {
      stopped = true;
      clearTimeout(retry);
    },
  };
}
