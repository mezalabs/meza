/**
 * Client-side thumbnail generation for E2EE attachments.
 *
 * Images: createImageBitmap + OffscreenCanvas for resize.
 * Videos: hidden <video> element + seek + canvas capture.
 *
 * Produces two outputs per file:
 *   - thumb: ≤800px max dimension, WebP quality 0.7 (encrypted, uploaded to S3)
 *   - micro: ~20px max dimension, WebP quality 0.6 (embedded in message JSON as base64)
 */

import {
  CHAT_IMAGE_MAX_HEIGHT,
  CHAT_IMAGE_MAX_WIDTH,
} from '../utils/chat-image-box.ts';

/**
 * Longest side of the display thumbnail: twice the longer side of the chat
 * image box, so the thumbnail stays sharp on a 2× screen for every aspect
 * ratio. (It was 500, which a 2× screen upscaled by up to 1.6.) Older
 * attachments keep their 500 px thumbnails.
 */
export const THUMB_MAX_DIM =
  2 * Math.max(CHAT_IMAGE_MAX_WIDTH, CHAT_IMAGE_MAX_HEIGHT);
const MICRO_MAX_DIM = 20;
const THUMB_QUALITY = 0.7;
const MICRO_QUALITY = 0.6;
const VIDEO_SEEK_TIMEOUT_MS = 5000;

interface ThumbnailResult {
  thumb: Blob;
  micro: Blob;
  width: number;
  height: number;
}

/**
 * Compute scaled dimensions that fit within maxDim while preserving aspect ratio.
 */
export function fitDimensions(
  srcWidth: number,
  srcHeight: number,
  maxDim: number,
): { width: number; height: number } {
  if (srcWidth <= maxDim && srcHeight <= maxDim) {
    return { width: srcWidth, height: srcHeight };
  }
  const scale = maxDim / Math.max(srcWidth, srcHeight);
  return {
    width: Math.round(srcWidth * scale),
    height: Math.round(srcHeight * scale),
  };
}

type Canvas = OffscreenCanvas | HTMLCanvasElement;

/**
 * A canvas with `bitmap` drawn on it at `width`×`height`. OffscreenCanvas
 * where there is one, else an HTMLCanvasElement (iOS < 16.4, WKWebView).
 */
export function drawBitmap(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  settings?: CanvasRenderingContext2DSettings,
): { canvas: Canvas; ctx: CanvasDrawImage & CanvasImageData } {
  const canvas: Canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
  const ctx = canvas.getContext('2d', settings) as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('Failed to get a 2d canvas context');
  ctx.drawImage(bitmap, 0, 0, width, height);
  return { canvas, ctx };
}

/** Encode a canvas, then free its pixels rather than wait for GC. */
export async function encodeCanvas(
  canvas: Canvas,
  type: string,
  quality: number,
): Promise<Blob> {
  try {
    if (!('toBlob' in canvas))
      return await canvas.convertToBlob({ type, quality });
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('toBlob failed'))),
        type,
        quality,
      ),
    );
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** Render an ImageBitmap to a WebP blob at the given size and quality. */
async function renderToBlob(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  quality: number,
): Promise<Blob> {
  const { canvas } = drawBitmap(bitmap, width, height);
  return encodeCanvas(canvas, 'image/webp', quality);
}

/**
 * Decode an image blob. createImageBitmap can't decode SVG from a blob, and
 * some engines decode a format only in an <img>, so on failure the blob is
 * loaded as an <img> and drawn from that: in image mode an SVG runs no
 * script and loads nothing from the network.
 */
export async function decodeBitmap(blob: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(blob);
  } catch (err) {
    if (typeof Image === 'undefined') throw err;
    const url = URL.createObjectURL(blob);
    const img = new Image();
    try {
      img.src = url;
      await img.decode();
      // An SVG with no size of its own has none: give it one.
      return await createImageBitmap(
        img,
        img.naturalWidth ? undefined : { resizeWidth: 512, resizeHeight: 512 },
      );
    } finally {
      // Let the <img> drop its own decoded copy now, not at GC.
      img.src = '';
      URL.revokeObjectURL(url);
    }
  }
}

/**
 * Generate display and micro thumbnails from an image blob.
 * Returns original dimensions (before any resize).
 */
export async function generateImageThumbnail(
  blob: Blob,
): Promise<ThumbnailResult> {
  const bitmap = await decodeBitmap(blob);
  const { width: srcW, height: srcH } = bitmap;

  const thumbDims = fitDimensions(srcW, srcH, THUMB_MAX_DIM);
  const microDims = fitDimensions(srcW, srcH, MICRO_MAX_DIM);

  const [thumb, micro] = await Promise.all([
    renderToBlob(bitmap, thumbDims.width, thumbDims.height, THUMB_QUALITY),
    renderToBlob(bitmap, microDims.width, microDims.height, MICRO_QUALITY),
  ]);

  bitmap.close();

  return { thumb, micro, width: srcW, height: srcH };
}

/**
 * Generate display and micro thumbnails from a video file.
 * Seeks to min(1s, 10% of duration) and captures a poster frame.
 * Returns null on timeout or error (video still uploads, just without preview).
 */
export async function generateVideoThumbnail(
  file: File,
): Promise<ThumbnailResult | null> {
  const url = URL.createObjectURL(file);
  try {
    return await extractVideoFrame(url);
  } catch (err) {
    console.warn('[E2EE] Video thumbnail generation failed:', err);
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function extractVideoFrame(url: string): Promise<ThumbnailResult> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Video thumbnail timed out'));
    }, VIDEO_SEEK_TIMEOUT_MS);

    function cleanup() {
      clearTimeout(timeout);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      video.src = '';
      video.load();
    }

    function onError() {
      cleanup();
      reject(new Error('Video load error'));
    }

    async function onSeeked() {
      try {
        const srcW = video.videoWidth;
        const srcH = video.videoHeight;
        const bitmap = await createImageBitmap(video);

        const thumbDims = fitDimensions(srcW, srcH, THUMB_MAX_DIM);
        const microDims = fitDimensions(srcW, srcH, MICRO_MAX_DIM);

        const [thumb, micro] = await Promise.all([
          renderToBlob(
            bitmap,
            thumbDims.width,
            thumbDims.height,
            THUMB_QUALITY,
          ),
          renderToBlob(
            bitmap,
            microDims.width,
            microDims.height,
            MICRO_QUALITY,
          ),
        ]);

        bitmap.close();
        cleanup();
        resolve({ thumb, micro, width: srcW, height: srcH });
      } catch (err) {
        cleanup();
        reject(err);
      }
    }

    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });

    video.addEventListener(
      'loadedmetadata',
      () => {
        const seekTime = Math.min(1, video.duration * 0.1);
        video.currentTime = seekTime;
      },
      { once: true },
    );

    video.src = url;
  });
}
