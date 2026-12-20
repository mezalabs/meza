/**
 * Which layer of someone else's screen share to ask for when the viewer's
 * quality is on Auto. Pure; viewerQuality.ts applies it.
 *
 * The SFU starts every viewer on the big layer and is slow to notice that a
 * line can't carry it. Measured with 2.5 Mbps for a 5 Mbps share, on LiveKit
 * 1.9.11 and 1.14.1 alike: it needs 4 s to learn what the layers cost and 7 s
 * to call the line congested, with no picture for most of that; then it
 * probes with a short burst, takes the big layer again and repeats it. It
 * moves to the small layer within 50 ms of deciding. The viewer sees the
 * packets go missing in the first second, so it decides instead.
 */

/** What the viewer received over one sampling interval. */
export interface ViewerInterval {
  seconds: number;
  packetsReceived: number;
  packetsLost: number;
  decodedFps: number;
}

export interface ViewerLayerState {
  low: boolean;
  /** Time on the present layer. */
  layerMs: number;
  lossyMs: number;
  /** Frame rate seen on the small layer, to compare the big one with. */
  lowFps: number;
  /** Whether the big layer is still being tried after the small one. */
  trying: boolean;
  /** Whether to ask for a low frame rate for a moment (see nudgeAtMs). */
  nudging: boolean;
  /** Failures so far: each wait on the small layer is longer. */
  failures: number;
}

export const VIEWER = {
  /** A good line loses none; 2.5 Mbps for 5 Mbps lost 26 to 60%. */
  lossShare: 0.1,
  /** Too few packets to judge by. */
  minPackets: 20,
  lossyMs: 900,
  /** Wait before trying the big layer again, doubling per failure. */
  holdMs: 30_000,
  holdCapMs: 600_000,
  /**
   * A try has failed on the first lossy interval, or if by the end the SFU
   * still only passes on some of the frames.
   */
  tryMs: 6_000,
  tryFps: 0.6,
  forgetFailuresMs: 300_000,
  /**
   * The SFU still counts the loss from before the move, and can call the line
   * congested again some 2.5 s after it. Then it passes on only a quarter or
   * half of the small layer's frames, and its probes are too small to get out
   * of that soon (over 15 s, measured). It stops once a viewer has all they
   * asked for, so ask for a few frames, then for all of them again. At these
   * times on the small layer, if the frame rate is below nudgeFps; on a
   * stream that is that slow itself, it changes nothing to speak of.
   */
  nudgeAtMs: [4_000, 8_000, 16_000],
  nudgeFps: 22,
} as const;

export function initialViewerLayerState(): ViewerLayerState {
  return {
    low: false,
    layerMs: 0,
    lossyMs: 0,
    lowFps: 0,
    trying: false,
    nudging: false,
    failures: 0,
  };
}

/** Advance by one interval. */
export function stepViewerLayer(
  state: ViewerLayerState,
  i: ViewerInterval,
): ViewerLayerState {
  const ms = Math.max(0, i.seconds * 1000);
  const layerMs = state.layerMs + ms;

  if (state.low) {
    // Smoothed, since it is compared with much later.
    const lowFps =
      layerMs <= 2_000 ? i.decodedFps : state.lowFps * 0.8 + i.decodedFps * 0.2;
    const hold = Math.min(
      VIEWER.holdMs * 2 ** (state.failures - 1),
      VIEWER.holdCapMs,
    );
    if (layerMs >= hold) {
      return {
        ...state,
        low: false,
        trying: true,
        nudging: false,
        layerMs: 0,
        lossyMs: 0,
        lowFps,
      };
    }
    const nudging =
      i.decodedFps < VIEWER.nudgeFps &&
      VIEWER.nudgeAtMs.some((at) => state.layerMs < at && layerMs >= at);
    return { ...state, layerMs, lowFps, nudging };
  }

  const packets = i.packetsReceived + i.packetsLost;
  const lossy =
    packets >= VIEWER.minPackets && i.packetsLost / packets >= VIEWER.lossShare;
  const lossyMs = lossy ? state.lossyMs + ms : 0;
  const tryEnds = state.trying && layerMs >= VIEWER.tryMs;
  const failed =
    lossyMs >= VIEWER.lossyMs ||
    (state.trying && lossy) ||
    (tryEnds && i.decodedFps < state.lowFps * VIEWER.tryFps);
  if (failed) {
    return {
      ...state,
      low: true,
      trying: false,
      layerMs: 0,
      lossyMs: 0,
      lowFps: 0,
      failures: state.failures + 1,
    };
  }
  return {
    ...state,
    layerMs,
    lossyMs,
    trying: state.trying && !tryEnds,
    failures: layerMs >= VIEWER.forgetFailuresMs ? 0 : state.failures,
  };
}
