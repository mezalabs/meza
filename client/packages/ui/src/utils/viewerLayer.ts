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
 *
 * It goes one layer at a time, both ways. With three layers the smallest can
 * be 3 fps, which is only for a line that can't carry the middle one either.
 */

/** What the viewer received over one sampling interval. */
export interface ViewerInterval {
  seconds: number;
  packetsReceived: number;
  packetsLost: number;
  decodedFps: number;
}

export interface ViewerLayerState {
  /** Layers below the best one. */
  down: number;
  /** Time on the present layer. */
  layerMs: number;
  lossyMs: number;
  /** Frame rate seen on a lower layer, to compare the one above with. */
  lowFps: number;
  /** Whether this layer is still being tried after the one below. */
  trying: boolean;
  /** Whether to ask for a low frame rate for a moment (see nudgeAtMs). */
  nudging: boolean;
  /**
   * Failures so far of each layer, best first: each makes the wait below it
   * longer. Apart, so that a line too slow for the best layer doesn't keep a
   * viewer off the middle one.
   */
  failures: number[];
}

export const VIEWER = {
  /** A good line loses none; 2.5 Mbps for 5 Mbps lost 26 to 60%. */
  lossShare: 0.1,
  /** Too few packets to judge by. */
  minPackets: 20,
  lossyMs: 900,
  /** Loss this soon after moving down is still the layer above's. */
  settleMs: 1_000,
  /** Wait before trying the layer above again, doubling per failure. */
  holdMs: 30_000,
  holdCapMs: 600_000,
  /**
   * A try has failed on the first lossy interval, or if by the end the SFU
   * still only passes on some of the frames: fewer than the layer below had.
   */
  tryMs: 6_000,
  tryFps: 0.6,
  forgetFailuresMs: 300_000,
  /**
   * The SFU still counts the loss from before the move, and can call the line
   * congested again some 2.5 s after it. Then it passes on only a quarter or
   * half of the lower layer's frames, and its probes are too small to get out
   * of that soon (over 15 s, measured). It stops once a viewer has all they
   * asked for, so ask for a few frames, then for all of them again. At these
   * times on a lower layer, if the frame rate is below nudgeFps; on a
   * stream that is that slow itself, it changes nothing to speak of.
   */
  nudgeAtMs: [4_000, 8_000, 16_000],
  nudgeFps: 22,
} as const;

export function initialViewerLayerState(): ViewerLayerState {
  return {
    down: 0,
    layerMs: 0,
    lossyMs: 0,
    lowFps: 0,
    trying: false,
    nudging: false,
    failures: [],
  };
}

/** Advance by one interval. `lowest` is how many layers are below the best. */
export function stepViewerLayer(
  state: ViewerLayerState,
  i: ViewerInterval,
  lowest = 1,
): ViewerLayerState {
  const ms = Math.max(0, i.seconds * 1000);
  const layerMs = state.layerMs + ms;
  const { down, trying } = state;

  const packets = i.packetsReceived + i.packetsLost;
  const lossy =
    packets >= VIEWER.minPackets &&
    i.packetsLost / packets >= VIEWER.lossShare &&
    (down === 0 || trying || layerMs > VIEWER.settleMs);
  const lossyMs = lossy ? state.lossyMs + ms : 0;
  const tryEnds = trying && layerMs >= VIEWER.tryMs;
  const failed =
    lossyMs >= VIEWER.lossyMs ||
    (trying && lossy) ||
    (tryEnds && i.decodedFps < state.lowFps * VIEWER.tryFps);
  if (failed && down < lowest) {
    const failures = [...state.failures];
    failures[down] = (failures[down] ?? 0) + 1;
    return {
      ...initialViewerLayerState(),
      down: down + 1,
      failures,
    };
  }

  const failures =
    layerMs >= VIEWER.forgetFailuresMs && state.failures[down]
      ? state.failures.map((n, layer) => (layer === down ? 0 : n))
      : state.failures;
  const next: ViewerLayerState = {
    ...state,
    layerMs,
    lossyMs,
    trying: trying && !tryEnds,
    nudging: false,
    failures,
  };
  // A try is compared with the layer below, so keep that one's frame rate.
  if (down === 0 || trying) return next;

  // Smoothed, since it is compared with much later.
  next.lowFps =
    layerMs <= 2_000 ? i.decodedFps : state.lowFps * 0.8 + i.decodedFps * 0.2;
  const hold = Math.min(
    VIEWER.holdMs * 2 ** ((failures[down - 1] ?? 1) - 1),
    VIEWER.holdCapMs,
  );
  if (layerMs >= hold) {
    return {
      ...next,
      down: down - 1,
      trying: true,
      layerMs: 0,
      lossyMs: 0,
    };
  }
  next.nudging =
    i.decodedFps < VIEWER.nudgeFps &&
    VIEWER.nudgeAtMs.some((at) => state.layerMs < at && layerMs >= at);
  return next;
}
