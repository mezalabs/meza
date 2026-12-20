/**
 * Auto stream mode: the decision logic. Pure (stats intervals in, priority
 * out) so it can be tested without WebRTC; screenShareController.ts samples
 * the sender and applies the result.
 *
 * Auto starts like "Text & images" (maintain-resolution, contentHint
 * 'detail') and moves to "Games & video" (maintain-framerate, 'motion') as
 * soon as the screen has kept moving for a moment. It comes back when the
 * movement stops, not when the encoder recovers: a game that runs well is
 * still a game.
 *
 * - Moving means the capturer delivers frames steadily *and* encoding them
 *   all would use up the bitrate. Desktop capture only delivers a frame when
 *   something changed, so static text delivers almost none, typing a few,
 *   and moving the mouse many that cost next to nothing. A game so simple
 *   that it costs little needs no help either.
 * - The picture must not be mostly one colour (flatShare.ts). Scrolling text
 *   looks like a game in the stats, but it keeps its background.
 * - The run of movement must be unbroken for a moment.
 * - Some games are mostly one colour too: dark ones, space, flat 2D, loading
 *   screens. They only need help when the computer can't keep up, so a
 *   sustained lack of CPU is a second, slower way in. Until it ends, only a
 *   screen that really stops moving leads back.
 * - Each return makes the next one wait longer, so a game with menus and
 *   loading screens can't make it flap.
 */
import type { OutboundSummary } from './streamStats.ts';

/** What the sender gives up first when it can't keep up. */
export type AutoPriority = 'sharpness' | 'smoothness';

/** One sampling interval, reduced to what the decision needs. */
export interface AutoInterval {
  seconds: number;
  /** Frames per second the capturer delivered. */
  captureFps?: number;
  /**
   * Bitrate that encoding every captured frame like the ones encoded would
   * take, as a share of the encoder's target (top layer). Above 1 when
   * frames are being dropped.
   */
  demand?: number;
  /** Share of the picture in its most common colour, where it was sampled. */
  flatShare?: number;
  /**
   * Whether frames are being dropped for lack of CPU, or would be at full
   * size (the resolution is lowered because of it).
   */
  outOfCpu?: boolean;
}

export type AutoReason = 'motion' | 'cpu' | 'still';

export interface AutoSwitch {
  /** Milliseconds since Auto started for this share. */
  atMs: number;
  from: AutoPriority;
  to: AutoPriority;
  reason: AutoReason;
  detail: string;
}

export interface AutoState {
  priority: AutoPriority;
  /** Clock, in ms since Auto started (sum of interval lengths). */
  clockMs: number;
  /** When the priority last changed (0 = start). */
  sinceMs: number;
  /** How long the current unbroken run of movement has lasted. */
  movingMs: number;
  /** Time short of CPU while sharp, less the time that wasn't. */
  struggleMs: number;
  /** How long the current unbroken run of stillness has lasted. */
  stillMs: number;
  /** Returns to sharpness so far; each one lengthens the next. */
  returns: number;
}

export const AUTO = {
  /**
   * Capture rate that counts as movement: half the target, within these
   * bounds. The lower one is above fast typing; the upper one is below a
   * game that only manages a low frame rate.
   */
  motionShare: 0.5,
  motionMinFps: 10,
  motionMaxFps: 12,
  /** Demand: a game measured 0.9 and up, a mouse over text 0.1-0.2. */
  movingDemand: 0.5,
  stillDemand: 0.3,
  /**
   * Flat share from which the picture is a document. Text pages and editors
   * are well above it, and the black bars of a wide film well below.
   */
  documentFlatShare: 0.4,
  /** Unbroken movement before switching to smoothness. */
  enterMs: 1_900,
  /**
   * The same within `startMs` of the share starting. People start a share
   * with the game already running, and rarely while scrolling.
   */
  startEnterMs: 900,
  startMs: 3_000,
  /**
   * Lack of CPU, whatever the picture, before switching to smoothness.
   * Longer than people scroll without a pause.
   */
  struggleMs: 5_000,
  /** Stillness before coming back; doubles per return, up to the cap. */
  exitMs: 4_000,
  exitCapMs: 32_000,
  /** Time in sharpness after which earlier returns are forgotten. */
  forgetReturnsMs: 300_000,
} as const;

export function initialAutoState(): AutoState {
  return {
    priority: 'sharpness',
    clockMs: 0,
    sinceMs: 0,
    movingMs: 0,
    struggleMs: 0,
    stillMs: 0,
    returns: 0,
  };
}

export type IntervalVerdict = 'moving' | 'still' | 'neutral';

/** Capture rate at which a share counts as moving. */
export function motionFpsFor(targetFps: number): number {
  return Math.min(
    AUTO.motionMaxFps,
    Math.max(AUTO.motionMinFps, targetFps * AUTO.motionShare),
  );
}

/** Classify one interval. Exported for tests and logs. */
export function classifyInterval(
  i: AutoInterval,
  targetFps: number,
): IntervalVerdict {
  if (!(i.seconds > 0) || i.captureFps === undefined) return 'neutral';
  if (i.captureFps < motionFpsFor(targetFps)) return 'still';
  // Frames keep coming and the computer can't keep up with them: a dark or
  // plain scene is no reason to go back to dropping them.
  const still = i.outOfCpu ? 'neutral' : 'still';
  if ((i.flatShare ?? 0) >= AUTO.documentFlatShare) return still;
  // Frames were captured but none encoded: nothing to judge them by.
  if (i.demand === undefined) return 'neutral';
  if (i.demand >= AUTO.movingDemand) return 'moving';
  return i.demand <= AUTO.stillDemand ? still : 'neutral';
}

function exitNeededMs(returns: number): number {
  return Math.min(AUTO.exitMs * 2 ** returns, AUTO.exitCapMs);
}

/** Advance Auto by one interval. */
export function stepAuto(
  state: AutoState,
  interval: AutoInterval,
  targetFps: number,
): { state: AutoState; switched?: AutoSwitch } {
  const ms = Math.max(0, interval.seconds * 1000);
  const verdict = classifyInterval(interval, targetFps);
  const clockMs = state.clockMs + ms;
  const struggling =
    interval.outOfCpu === true &&
    (interval.captureFps ?? 0) >= motionFpsFor(targetFps);
  const next: AutoState = {
    ...state,
    clockMs,
    movingMs: verdict === 'moving' ? state.movingMs + ms : 0,
    // Counts down as well: an encoder at its limit keeps up now and then.
    struggleMs: Math.max(0, state.struggleMs + (struggling ? ms : -ms)),
    stillMs: verdict === 'still' ? state.stillMs + ms : 0,
  };

  const toSmooth = state.priority === 'sharpness';
  if (toSmooth && clockMs - state.sinceMs >= AUTO.forgetReturnsMs) {
    next.returns = 0;
  }
  const moved =
    next.movingMs >=
    (clockMs <= AUTO.startMs ? AUTO.startEnterMs : AUTO.enterMs);
  const due = toSmooth
    ? moved || next.struggleMs >= AUTO.struggleMs
    : next.stillMs >= exitNeededMs(next.returns);
  if (!due) return { state: next };

  const to: AutoPriority = toSmooth ? 'smoothness' : 'sharpness';
  const fps = Math.round(interval.captureFps ?? 0);
  const s = (runMs: number) => `${(runMs / 1000).toFixed(1)} s`;
  const [reason, detail]: [AutoReason, string] = !toSmooth
    ? ['still', `screen still, or showing text, for ${s(next.stillMs)}`]
    : moved
      ? ['motion', `screen moving at ${fps} fps for ${s(next.movingMs)}`]
      : ['cpu', `out of CPU at ${fps} fps for ${s(next.struggleMs)}`];
  return {
    state: {
      ...next,
      priority: to,
      sinceMs: clockMs,
      movingMs: 0,
      struggleMs: 0,
      stillMs: 0,
      returns: toSmooth ? next.returns : next.returns + 1,
    },
    switched: {
      atMs: clockMs,
      from: state.priority,
      to,
      reason,
      detail,
    },
  };
}

/** Reduce an outbound stats summary to an Auto interval. */
export function intervalFromSummary(
  summary: OutboundSummary,
  seconds: number,
): AutoInterval {
  // Layers are sorted highest first; the top one is what viewers see.
  const top = summary.layers[0];
  const target = top?.targetBitrateKbps;
  return {
    seconds,
    captureFps: summary.captureFps,
    demand:
      top?.avgFrameBytes !== undefined &&
      summary.captureFps !== undefined &&
      target
        ? (top.avgFrameBytes * 8 * summary.captureFps) / (target * 1000)
        : undefined,
  };
}
