/**
 * What size a live screen share's main layer is encoded at. Pure, like
 * screenShareAuto.ts; screenShareController.ts applies the result with
 * sender.setParameters, which needs no renegotiation.
 *
 * libwebrtc adapts resolution by itself, but not in time for a game. With
 * the software VP8 encoder Meza uses outside Windows:
 *
 * - Its CPU check wants about 120 encoded frames of evidence. An encoder
 *   managing 8 fps needs 15 s for that, per step.
 * - Its quantizer check is off while more than one layer is active, so a
 *   1080p layer short of bitrate stays 1080p at the worst quantizer and
 *   drops most of its frames.
 *
 * Scaling only happens for smoothness. Sharpness always keeps every pixel.
 */

/** One sampling interval, reduced to what the decision needs. */
export interface LayerInterval {
  seconds: number;
  captureFps?: number;
  captureHeight?: number;
  captureWidth?: number;
  /** Top layer. */
  encodedFps?: number;
  avgEncodeMs?: number;
  /** Whether the encoder is hardware (powerEfficientEncoder). */
  hardware?: boolean;
  targetKbps?: number;
}

export interface LayerContext {
  /** Whether the resolution may be lowered (smoothness). */
  mayScale: boolean;
  targetFps: number;
}

export interface LayerState {
  /** scaleResolutionDownBy for the main layer. */
  scale: number;
  /** Whether lack of CPU is (part of) why it is scaled down. */
  scaledForCpu: boolean;
  clockMs: number;
  /** Time since the share started or last changed size. */
  settledMs: number;
  /** How long the encoder has been too slow. */
  slowMs: number;
  /** How long the bitrate has been too low for this resolution. */
  starvedMs: number;
  /** How long a higher resolution would have fitted. */
  roomMs: number;
  /**
   * After the encoder was too slow, when to try more pixels again; and how
   * often that has happened (each wait is longer).
   */
  scaleHoldUntilMs: number;
  scaleFailures: number;
}

export const LAYERS = {
  /** 1080p: 1080, 720, 540. The rest are for captures above 1080p. */
  scales: [1, 1.5, 2, 3, 4],
  /** Never scale a capture below this height. */
  minHeight: 540,
  /**
   * Nor to this or less on its short side, which is what the small layer has
   * (getFallbackLayer). In a tall, narrow window that is the width.
   */
  smallLayerSide: 360,
  /**
   * Encode time per frame, as a share of the frame interval, above which an
   * encoder that is also missing frames is out of CPU. (Hardware encoders
   * work on several frames at once: they can take longer than a frame
   * interval and still keep up.)
   */
  slowLoad: 0.85,
  /** Encoded share of the captured frames that counts as keeping up. */
  slowRatio: 0.85,
  /**
   * An encoder is slow for a while after starting or changing size, and
   * recovers by itself if there is CPU: with four cores 1080p30 began at 16
   * to 22 fps and was at 28 within 5 to 9 s. Without, it stays at 6 to 8. So
   * the first moments count for nothing, being a little slow counts only
   * later, and encoding under half the frames counts double.
   */
  settleMs: 1_500,
  settleMildMs: 5_000,
  severeRatio: 0.5,
  slowDownMs: 2_500,
  /**
   * Target bits per pixel needed to hold a resolution. Measured with VP8 on
   * a game-like scene: at 0.037 the quantizer sits at its worst and frames
   * are dropped; at 0.053 neither happens.
   */
  minBpp: 0.045,
  /**
   * The bandwidth estimate starts low and climbs, so early on a bitrate this
   * high is enough for any resolution. On an unlimited line it began at
   * 3.8-4.6 Mbps and passed 5.6, what 1080p60 needs, after about four
   * seconds. A line that starts lower is a slow one.
   */
  rampKbps: 3_500,
  rampMs: 5_000,
  /** Margin on minBpp before going up, so it doesn't come straight back. */
  upMargin: 1.35,
  starvedDownMs: 1_500,
  upMs: 6_000,
  /** When only the bitrate was short: the estimate says when that is over. */
  upFromStarvedMs: 2_500,
  /**
   * What a bigger picture will cost can't be told from a smaller one, so an
   * encoder that keeps up gets to try. After a try that proves too much, the
   * next waits this long, doubling each time; a long good spell resets that.
   */
  cpuHoldMs: 15_000,
  cpuHoldCapMs: 600_000,
  forgetFailuresMs: 300_000,
} as const;

export function initialLayerState(): LayerState {
  return {
    scale: 1,
    scaledForCpu: false,
    clockMs: 0,
    settledMs: 0,
    slowMs: 0,
    starvedMs: 0,
    roomMs: 0,
    scaleHoldUntilMs: 0,
    scaleFailures: 0,
  };
}

/** The scales a capture of this size may use, smallest first. */
export function scalesFor(
  captureHeight: number | undefined,
  captureWidth: number | undefined,
): number[] {
  if (!captureHeight) return [1];
  const shortSide = Math.min(captureHeight, captureWidth ?? captureHeight);
  return LAYERS.scales.filter(
    (s) =>
      s === 1 ||
      (captureHeight / s >= LAYERS.minHeight &&
        shortSide / s > LAYERS.smallLayerSide),
  );
}

/** Frame rate the encoder is asked for, and how it copes with it. */
function encoderLoad(i: LayerInterval, targetFps: number) {
  const fps = Math.min(targetFps, i.captureFps ?? targetFps);
  const load =
    i.avgEncodeMs === undefined || fps <= 0
      ? undefined
      : (i.avgEncodeMs * fps) / 1000;
  const keepsUp =
    i.encodedFps !== undefined && i.encodedFps >= fps * LAYERS.slowRatio;
  return { fps, load, keepsUp };
}

/** Whether frames are being missed for lack of encoder speed. */
export function isEncoderSlow(i: LayerInterval, targetFps: number): boolean {
  const { load, keepsUp } = encoderLoad(i, targetFps);
  return (
    load !== undefined &&
    load > LAYERS.slowLoad &&
    i.encodedFps !== undefined &&
    !keepsUp
  );
}

/** Advance by one interval. */
export function stepLayers(
  state: LayerState,
  i: LayerInterval,
  ctx: LayerContext,
): LayerState {
  const ms = Math.max(0, i.seconds * 1000);
  const clockMs = state.clockMs + ms;
  const settledMs = state.settledMs + ms;
  const next: LayerState = { ...state, clockMs, settledMs };
  const resize = (scale: number, scaledForCpu: boolean): LayerState => ({
    ...next,
    scale,
    scaledForCpu: scaledForCpu && scale > 1,
    settledMs: 0,
    slowMs: 0,
    starvedMs: 0,
    roomMs: 0,
  });

  // Encoder speed. Counts down as it counts up, so one good half second in a
  // bad spell doesn't start it over, nor a bad one in a good spell decide it.
  const { fps, load, keepsUp } = encoderLoad(i, ctx.targetFps);
  const slow = isEncoderSlow(i, ctx.targetFps);
  const severe = slow && (i.encodedFps ?? 0) < fps * LAYERS.severeRatio;
  const counts =
    settledMs > (severe ? LAYERS.settleMs : LAYERS.settleMildMs) && slow;
  next.slowMs = counts
    ? state.slowMs + (severe ? 2 * ms : ms)
    : Math.max(0, state.slowMs - ms);
  if (state.scale === 1 && settledMs >= LAYERS.forgetFailuresMs) {
    next.scaleFailures = 0;
  }

  // Bitrate.
  const scales = scalesFor(i.captureHeight, i.captureWidth);
  const at = scales.indexOf(state.scale);
  const pixelRate = (i.captureWidth ?? 0) * (i.captureHeight ?? 0) * fps;
  /** Target bits per pixel at a scale. */
  const bppAt = (scale: number) =>
    i.targetKbps === undefined || pixelRate <= 0
      ? undefined
      : (i.targetKbps * 1000 * scale ** 2) / pixelRate;
  const bpp = bppAt(state.scale);
  const climbing =
    clockMs <= LAYERS.rampMs && (i.targetKbps ?? 0) >= LAYERS.rampKbps;
  next.starvedMs =
    bpp !== undefined && bpp < LAYERS.minBpp && !climbing
      ? state.starvedMs + ms
      : 0;

  // Counting goes on while sharp, so a switch to smooth acts on it at once.
  if (!ctx.mayScale) {
    return { ...next, scale: 1, scaledForCpu: false, roomMs: 0 };
  }

  // A captured window that got smaller can rule the present size out.
  if (at < 0) {
    if (!i.captureHeight) return next;
    const allowed = scales.filter((s) => s <= state.scale);
    return resize(allowed[allowed.length - 1], state.scaledForCpu);
  }

  const lower = scales.slice(at + 1);
  if (lower.length > 0) {
    // Out of CPU: one step, since contention makes the cost hard to predict.
    if (next.slowMs >= LAYERS.slowDownMs) {
      const hold = LAYERS.cpuHoldMs * 2 ** next.scaleFailures;
      return {
        ...resize(lower[0], true),
        scaleHoldUntilMs: clockMs + Math.min(hold, LAYERS.cpuHoldCapMs),
        scaleFailures: next.scaleFailures + 1,
      };
    }
    // Out of bits: straight to the first size they are enough for.
    if (next.starvedMs >= LAYERS.starvedDownMs) {
      const scale =
        lower.find((s) => (bppAt(s) ?? 0) >= LAYERS.minBpp) ??
        lower[lower.length - 1];
      return resize(scale, state.scaledForCpu);
    }
  }

  const above = at > 0 ? scales[at - 1] : undefined;
  const bppAbove = above === undefined ? undefined : bppAt(above);
  // A hardware encoder's time per frame is mostly latency: no limit on it.
  const hasRoom =
    keepsUp &&
    (i.hardware || (load !== undefined && load <= LAYERS.slowLoad)) &&
    bppAbove !== undefined &&
    bppAbove >= LAYERS.minBpp * LAYERS.upMargin;
  next.roomMs = hasRoom ? state.roomMs + ms : 0;
  if (
    above !== undefined &&
    next.roomMs >=
      (state.scaledForCpu ? LAYERS.upMs : LAYERS.upFromStarvedMs) &&
    clockMs >= state.scaleHoldUntilMs
  ) {
    return resize(above, state.scaledForCpu);
  }
  return next;
}
