/**
 * Auto stream mode: the decision logic. Pure (stats intervals in, priority
 * out) so it can be tested without WebRTC; screenShareAutoController.ts
 * samples the sender and applies the result.
 *
 * Auto starts like "Text & images" (maintain-resolution, contentHint
 * 'detail'). It moves the live sender to "Games & video"
 * (maintain-framerate, 'motion') only when the *encoder* is struggling, and
 * comes back after a sustained recovery.
 *
 * - Struggling means CPU-limited for most of a few seconds, or encoding far
 *   fewer frames than the capturer delivers while the screen is moving. A
 *   static text screen delivers few frames and encodes all of them, so it
 *   never counts.
 * - Bandwidth limits never switch it: with too little bandwidth, keeping
 *   resolution and dropping frames is still the right call for text, and
 *   Auto can't tell a game from text by bandwidth alone.
 * - Entry and exit use different thresholds (cpu >= 60% vs <= 10%), entry
 *   needs a few seconds of struggle, and exit needs a minimum dwell plus a
 *   recovery window that doubles each time it comes back, so it can't flap.
 */
import type { OutboundSummary } from './streamStats.ts';

/** What the sender gives up first when it can't keep up. */
export type AutoPriority = 'sharpness' | 'smoothness';

/** One sampling interval, reduced to what the decision needs. */
export interface AutoInterval {
  seconds: number;
  /** Frames per second the capturer delivered. */
  captureFps?: number;
  /** Frames per second the encoder produced (top layer). */
  encodedFps?: number;
  /** Seconds of this interval the encoder reported as cpu-limited. */
  cpuSeconds: number;
  /** Seconds of this interval the encoder reported as bandwidth-limited. */
  bandwidthSeconds: number;
}

export type AutoReason = 'cpu' | 'frame-shortfall' | 'recovered';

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
  /** How long the current run of struggling intervals has lasted. */
  struggleMs: number;
  /** How long the current run of healthy intervals has lasted. */
  healthyMs: number;
  /** Returns to sharpness so far; each one lengthens the next recovery. */
  returns: number;
}

export const AUTO = {
  /** cpu-limited share of an interval that counts as struggling. */
  cpuStruggle: 0.6,
  /** cpu-limited share at or below which an interval can count as healthy. */
  cpuHealthy: 0.1,
  /** Encoded/captured ratio below which frames are being dropped. */
  shortfallRatio: 0.6,
  /** Encoded/captured ratio at or above which nothing is being dropped. */
  healthyRatio: 0.85,
  /** Capture rate (share of target, with a floor) that means real motion. */
  motionShare: 0.5,
  motionFloorFps: 8,
  /** Bandwidth-limited share above which a frame shortfall is the network's. */
  bandwidthShare: 0.5,
  /** Sustained struggle before switching to smoothness. */
  enterMs: 4_000,
  /** No switch to smoothness this soon after a start or a switch. */
  cooldownMs: 10_000,
  /** Minimum time in smoothness before coming back. */
  minDwellMs: 20_000,
  /** Healthy time needed to come back; doubles per return, up to the cap. */
  recoveryMs: 15_000,
  recoveryCapMs: 120_000,
  /** Time in sharpness after which earlier returns are forgotten. */
  forgetReturnsMs: 300_000,
} as const;

export function initialAutoState(): AutoState {
  return {
    priority: 'sharpness',
    clockMs: 0,
    sinceMs: 0,
    struggleMs: 0,
    healthyMs: 0,
    returns: 0,
  };
}

export type IntervalVerdict =
  | { kind: 'struggling'; reason: 'cpu' | 'frame-shortfall'; detail: string }
  | { kind: 'healthy' }
  | { kind: 'neutral' };

const pct = (v: number) => `${Math.round(v * 100)}%`;

/** Classify one interval. Exported for tests and logs. */
export function classifyInterval(
  i: AutoInterval,
  targetFps: number,
): IntervalVerdict {
  if (!(i.seconds > 0)) return { kind: 'neutral' };
  const cpu = Math.min(1, i.cpuSeconds / i.seconds);
  const bandwidth = Math.min(1, i.bandwidthSeconds / i.seconds);

  if (cpu >= AUTO.cpuStruggle) {
    return {
      kind: 'struggling',
      reason: 'cpu',
      detail: `encoder cpu-limited ${pct(cpu)} of the time`,
    };
  }

  const motionFps = Math.max(AUTO.motionFloorFps, targetFps * AUTO.motionShare);
  const hasFrames = i.captureFps !== undefined && i.encodedFps !== undefined;
  const moving = hasFrames && (i.captureFps as number) >= motionFps;
  const ratio =
    hasFrames && (i.captureFps as number) > 0
      ? (i.encodedFps as number) / (i.captureFps as number)
      : 1;

  if (
    moving &&
    ratio < AUTO.shortfallRatio &&
    (i.encodedFps as number) < targetFps * AUTO.shortfallRatio &&
    bandwidth < AUTO.bandwidthShare
  ) {
    return {
      kind: 'struggling',
      reason: 'frame-shortfall',
      detail: `encoded ${Math.round(i.encodedFps as number)} of ${Math.round(
        i.captureFps as number,
      )} captured fps (target ${targetFps})`,
    };
  }

  if (cpu <= AUTO.cpuHealthy && (!moving || ratio >= AUTO.healthyRatio)) {
    return { kind: 'healthy' };
  }
  return { kind: 'neutral' };
}

function recoveryNeededMs(returns: number): number {
  return Math.min(AUTO.recoveryMs * 2 ** returns, AUTO.recoveryCapMs);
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
  const next: AutoState = {
    ...state,
    clockMs,
    struggleMs: verdict.kind === 'struggling' ? state.struggleMs + ms : 0,
    healthyMs: verdict.kind === 'healthy' ? state.healthyMs + ms : 0,
  };
  const inMode = clockMs - state.sinceMs;

  if (state.priority === 'sharpness') {
    if (inMode >= AUTO.forgetReturnsMs) next.returns = 0;
    if (
      verdict.kind === 'struggling' &&
      next.struggleMs >= AUTO.enterMs &&
      inMode >= AUTO.cooldownMs
    ) {
      return {
        state: {
          ...next,
          priority: 'smoothness',
          sinceMs: clockMs,
          struggleMs: 0,
          healthyMs: 0,
        },
        switched: {
          atMs: clockMs,
          from: 'sharpness',
          to: 'smoothness',
          reason: verdict.reason,
          detail: `${verdict.detail} for ${Math.round(next.struggleMs / 1000)} s`,
        },
      };
    }
    return { state: next };
  }

  const needed = recoveryNeededMs(state.returns);
  if (next.healthyMs >= needed && inMode >= AUTO.minDwellMs) {
    return {
      state: {
        ...next,
        priority: 'sharpness',
        sinceMs: clockMs,
        struggleMs: 0,
        healthyMs: 0,
        returns: state.returns + 1,
      },
      switched: {
        atMs: clockMs,
        from: 'smoothness',
        to: 'sharpness',
        reason: 'recovered',
        detail: `encoder healthy for ${Math.round(next.healthyMs / 1000)} s`,
      },
    };
  }
  return { state: next };
}

/** Reduce an outbound stats summary to an Auto interval. */
export function intervalFromSummary(
  summary: OutboundSummary,
  seconds: number,
): AutoInterval {
  // Layers are sorted highest first; the top one is what viewers see.
  const top = summary.layers[0];
  const window = top?.qualityLimitationWindow ?? {};
  return {
    seconds,
    captureFps: summary.captureFps,
    encodedFps: top?.encodedFps,
    cpuSeconds: window.cpu ?? 0,
    bandwidthSeconds: window.bandwidth ?? 0,
  };
}
