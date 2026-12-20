/**
 * Gets a share's bandwidth estimate moving again when it is stuck low.
 *
 * libwebrtc lets the estimate grow to about 1.5 times what is being sent, and
 * probes for more only while under 65% of it is used. An encoder that leaves
 * part of a low target unused sits right between the two, so the estimate can
 * stay at 300 kbps on a fast line for as long as the share lasts (seen on
 * Windows, with no loss). Any change to the total bitrate allowed makes
 * libwebrtc probe at about twice the estimate, for some 15 ms, which a line
 * that really is slow hardly notices. This decides when to make one. Pure.
 */

export interface ProbeInterval {
  seconds: number;
  /** The estimate for the whole connection. */
  availableKbps?: number;
  /** Share of packets the server says were lost, 0 to 1. */
  lost?: number;
}

export interface ProbeState {
  /** Flips with every probe: the cap alternates between two values. */
  flipped: boolean;
  sinceMs: number;
  /** Probes in a row that got nowhere; each wait is longer. */
  misses: number;
  /** The estimate at the last probe. */
  atKbps: number;
}

export const PROBE = {
  /** Enough of what the layers could use not to bother. */
  enough: 0.8,
  waitMs: 1_000,
  waitCapMs: 30_000,
  /** Growth that counts as having got somewhere. */
  growth: 1.25,
  maxLoss: 0.02,
  /** The cap while flipped: changed enough to probe, too little to see. */
  flippedCap: 0.95,
} as const;

export function initialProbeState(): ProbeState {
  return { flipped: false, sinceMs: 0, misses: 0, atKbps: 0 };
}

/** Advance by one interval. `wantKbps` is the sum of the layers' caps. */
export function stepProbe(
  state: ProbeState,
  i: ProbeInterval,
  wantKbps: number,
): ProbeState {
  const sinceMs = state.sinceMs + Math.max(0, i.seconds * 1000);
  const available = i.availableKbps ?? 0;
  if (available <= 0) return { ...state, sinceMs };
  if (available >= wantKbps * PROBE.enough) {
    return { ...state, sinceMs, misses: 0, atKbps: available };
  }
  const grew = available >= state.atKbps * PROBE.growth;
  const misses = grew ? 0 : state.misses;
  const wait = Math.min(PROBE.waitMs * 2 ** misses, PROBE.waitCapMs);
  if (sinceMs < wait || (i.lost ?? 0) > PROBE.maxLoss) {
    return { ...state, sinceMs };
  }
  return {
    flipped: !state.flipped,
    sinceMs: 0,
    misses: misses + 1,
    atKbps: available,
  };
}
