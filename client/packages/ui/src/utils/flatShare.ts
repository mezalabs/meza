/**
 * How flat a picture is: the share of it that has exactly its most common
 * colour. A document, editor or web page is mostly one background colour;
 * a rendered scene or a film hardly repeats any. That tells scrolling text
 * from a game, which WebRTC stats can't: both deliver every frame and use
 * all the bitrate they get.
 */

/** Points sampled across the picture. Nearest pixel, so text can't blend. */
const COLS = 160;
const ROWS = 90;
/** grabFrame waits for the next frame, which a still screen never sends. */
const GRAB_TIMEOUT_MS = 400;

/** Share (0-1) of the most common colour in RGBA pixels. */
export function flatShareOf(rgba: Uint8ClampedArray): number {
  const total = rgba.length >> 2;
  if (total === 0) return 0;
  const counts = new Map<number, number>();
  let most = 0;
  for (let i = 0; i < total * 4; i += 4) {
    const colour = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
    const n = (counts.get(colour) ?? 0) + 1;
    counts.set(colour, n);
    if (n > most) most = n;
  }
  return most / total;
}

/** Not in TypeScript's DOM library. Chromium only. */
interface ImageCaptureLike {
  grabFrame(): Promise<ImageBitmap>;
}

/**
 * Returns a function that samples the track's next frame, or gives undefined
 * where the browser can't or no frame comes.
 */
export function createFlatShareSampler(
  track: MediaStreamTrack,
): () => Promise<number | undefined> {
  const Capture = (
    globalThis as {
      ImageCapture?: new (track: MediaStreamTrack) => ImageCaptureLike;
    }
  ).ImageCapture;
  if (!Capture || typeof OffscreenCanvas === 'undefined') {
    return async () => undefined;
  }
  const context = new OffscreenCanvas(COLS, ROWS).getContext('2d', {
    willReadFrequently: true,
  });
  let capture: ImageCaptureLike | undefined;
  return async () => {
    if (!context) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      capture ??= new Capture(track);
      const grabbed = capture.grabFrame();
      const frame = await Promise.race([
        grabbed,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(resolve, GRAB_TIMEOUT_MS, undefined);
        }),
      ]);
      if (!frame) {
        grabbed.then((late) => late.close()).catch(() => {});
        return undefined;
      }
      context.imageSmoothingEnabled = false;
      context.drawImage(frame, 0, 0, COLS, ROWS);
      frame.close();
      return flatShareOf(context.getImageData(0, 0, COLS, ROWS).data);
    } catch {
      return undefined; // the track ended, or the frame couldn't be read
    } finally {
      clearTimeout(timer);
    }
  };
}
