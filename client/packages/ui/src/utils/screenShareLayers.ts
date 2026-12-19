/**
 * What a live screen share encodes: how far the picture is scaled down, and
 * whether the low-quality fallback layer is sent too. Pure, like
 * screenShareAuto.ts; screenShareController.ts applies the result with
 * sender.setParameters, which needs no renegotiation.
 *
 * libwebrtc adapts resolution by itself, but not in time for a game:
 *
 * - Its CPU check wants about 120 encoded frames of evidence. An encoder
 *   managing 8 fps needs 15 s for that, per step.
 * - Its quantizer check is off while more than one layer is active, so a
 *   1080p layer short of bitrate stays 1080p at the worst quantizer and
 *   drops most of its frames.
 *
 * Scaling only happens for smoothness. Sharpness always keeps every pixel.
 *
 * The fallback layer is for viewers whose download can't carry the main one:
 * the SFU can't re-encode, so without it they get nothing. It costs the
 * streamer CPU and upload, so it is sent only when both have room.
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
  targetKbps?: number;
  /** Bandwidth estimate for the whole connection. */
  availableKbps?: number;
}

export interface LayerContext {
  /** Whether the resolution may be lowered (smoothness). */
  mayScale: boolean;
  targetFps: number;
  /** Bitrate cap of the main layer. */
  topKbps: number;
  /** Bitrate cap of the fallback layer, or undefined if there is none. */
  fallbackKbps?: number;
}

export interface LayerState {
  /** scaleResolutionDownBy for the main layer. */
  scale: number;
  fallback: boolean;
  clockMs: number;
  /** How long the encoder has been too slow. */
  slowMs: number;
  /** How long the bitrate has been too low for this resolution. */
  starvedMs: number;
  /** How long a higher resolution would have fitted. */
  roomMs: number;
  /** How long the fallback layer has (not) fitted, while it is off (on). */
  fallbackMs: number;
  /**
   * After the encoder was too slow, when to try more pixels, or the fallback
   * layer, again; and how often that has happened (each wait is longer).
   */
  scaleHoldUntilMs: number;
  scaleFailures: number;
  fallbackHoldUntilMs: number;
  fallbackFailures: number;
}

export const LAYERS = {
  /** 1080p: 1080, 720, 540. The rest are for captures above 1080p. */
  scales: [1, 1.5, 2, 3, 4],
  /** Never scale a capture below this height. */
  minHeight: 540,
  /**
   * Encode time per frame, as a share of the frame interval, above which an
   * encoder that is also missing frames is out of CPU. (Hardware encoders
   * can take longer than a frame interval and still keep up.)
   */
  slowLoad: 0.85,
  slowRatio: 0.85,
  /** Load at which there is room for more pixels, or another layer. */
  roomForPixels: 0.35,
  roomForFallback: 0.6,
  /**
   * Target bits per pixel needed to hold a resolution. Measured with VP8 on
   * a game-like scene: at 0.037 the quantizer sits at its worst and frames
   * are dropped; at 0.053 neither happens.
   */
  minBpp: 0.045,
  /** Margin on minBpp before going up, so it doesn't come straight back. */
  upMargin: 1.35,
  downMs: 900,
  upMs: 6_000,
  fallbackOnMs: 1_500,
  fallbackOffMs: 900,
  /** Estimate needed to add the fallback layer, over the sum of the caps. */
  fallbackHeadroom: 1.05,
  cpuHoldMs: 60_000,
  cpuHoldCapMs: 600_000,
} as const;

export function initialLayerState(): LayerState {
  return {
    scale: 1,
    fallback: false,
    clockMs: 0,
    slowMs: 0,
    starvedMs: 0,
    roomMs: 0,
    fallbackMs: 0,
    scaleHoldUntilMs: 0,
    scaleFailures: 0,
    fallbackHoldUntilMs: 0,
    fallbackFailures: 0,
  };
}

/** The scales a capture of this height may use, smallest first. */
export function scalesFor(captureHeight: number | undefined): number[] {
  if (!captureHeight) return [1];
  return LAYERS.scales.filter(
    (s) => s === 1 || captureHeight / s >= LAYERS.minHeight,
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
  const next: LayerState = { ...state, clockMs };

  const fps = Math.min(ctx.targetFps, i.captureFps ?? ctx.targetFps);
  const load =
    i.avgEncodeMs === undefined || fps <= 0
      ? undefined
      : (i.avgEncodeMs * fps) / 1000;
  const slow =
    load !== undefined &&
    load > LAYERS.slowLoad &&
    i.encodedFps !== undefined &&
    i.encodedFps < fps * LAYERS.slowRatio;
  next.slowMs = slow ? state.slowMs + ms : 0;
  const tooSlow = next.slowMs >= LAYERS.downMs;
  /** When CPU-heavier steps may be tried again after this failure. */
  const holdUntil = (failures: number) =>
    clockMs + Math.min(LAYERS.cpuHoldMs * 2 ** failures, LAYERS.cpuHoldCapMs);

  // The fallback layer, the first thing to go.
  if (ctx.fallbackKbps === undefined) {
    next.fallback = false;
  } else {
    const need = ctx.topKbps + ctx.fallbackKbps;
    const available = i.availableKbps ?? 0;
    if (state.fallback) {
      next.fallbackMs = available < need ? state.fallbackMs + ms : 0;
      if (tooSlow || next.fallbackMs >= LAYERS.fallbackOffMs) {
        if (tooSlow) {
          next.fallbackHoldUntilMs = holdUntil(state.fallbackFailures);
          next.fallbackFailures = state.fallbackFailures + 1;
          next.slowMs = 0;
        }
        return { ...next, fallback: false, fallbackMs: 0 };
      }
    } else {
      const fits =
        clockMs >= state.fallbackHoldUntilMs &&
        // The fallback is half size, so it is no use beside a share that is.
        state.scale < 2 &&
        load !== undefined &&
        load <= LAYERS.roomForFallback &&
        available >= need * LAYERS.fallbackHeadroom;
      next.fallbackMs = fits ? state.fallbackMs + ms : 0;
      if (next.fallbackMs >= LAYERS.fallbackOnMs) {
        return { ...next, fallback: true, fallbackMs: 0 };
      }
    }
  }

  // Resolution.
  const scales = scalesFor(i.captureHeight);
  const at = Math.max(0, scales.indexOf(state.scale));
  const pixelRate = (i.captureWidth ?? 0) * (i.captureHeight ?? 0) * fps;
  /** Target bits per pixel at a scale. */
  const bppAt = (scale: number) =>
    i.targetKbps === undefined || pixelRate <= 0
      ? undefined
      : (i.targetKbps * 1000 * scale ** 2) / pixelRate;
  const bpp = bppAt(state.scale);
  next.starvedMs =
    bpp !== undefined && bpp < LAYERS.minBpp ? state.starvedMs + ms : 0;

  // Counting goes on while sharp, so a switch to smooth acts on it at once.
  if (!ctx.mayScale) return { ...next, scale: 1, roomMs: 0 };

  const lower = scales.slice(at + 1);
  if (lower.length > 0) {
    // Out of CPU: one step, since contention makes the cost hard to predict.
    if (tooSlow) {
      return {
        ...next,
        scale: lower[0],
        slowMs: 0,
        starvedMs: 0,
        roomMs: 0,
        scaleHoldUntilMs: holdUntil(state.scaleFailures),
        scaleFailures: state.scaleFailures + 1,
      };
    }
    // Out of bits: straight to the first size they are enough for.
    if (next.starvedMs >= LAYERS.downMs) {
      const scale =
        lower.find((s) => (bppAt(s) ?? 0) >= LAYERS.minBpp) ??
        lower[lower.length - 1];
      return { ...next, scale, starvedMs: 0, roomMs: 0 };
    }
  }

  const above = at > 0 ? scales[at - 1] : undefined;
  const bppAbove = above === undefined ? undefined : bppAt(above);
  const fits =
    clockMs >= state.scaleHoldUntilMs &&
    load !== undefined &&
    load <= LAYERS.roomForPixels &&
    bppAbove !== undefined &&
    bppAbove >= LAYERS.minBpp * LAYERS.upMargin;
  next.roomMs = fits ? state.roomMs + ms : 0;
  if (above !== undefined && next.roomMs >= LAYERS.upMs) {
    return { ...next, scale: above, roomMs: 0 };
  }
  return next;
}
