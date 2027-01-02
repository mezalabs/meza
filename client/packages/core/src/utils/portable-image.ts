/**
 * HEIC/HEIF and TIFF images turned into JPEG or PNG before they are sent.
 *
 * Only Safari and the iOS app can show HEIC and TIFF, so everyone else got
 * them as a file card. A sender whose browser can decode one sends a copy
 * every browser shows instead: a JPEG for an opaque HEIC photo, a PNG for a
 * TIFF or anything with transparency. Drawing on a canvas applies the
 * image's orientation and keeps none of its metadata (EXIF location, camera,
 * XMP). Whatever goes wrong, the original is sent, as before.
 *
 * Chat attachments only: a Space is a file store, where the file uploaded
 * is the file kept.
 */

import {
  decodeBitmap,
  drawBitmap,
  encodeCanvas,
  fitDimensions,
} from '../crypto/thumbnails.ts';
import { isMemoryConstrained } from './os-detection.ts';

type Kind = 'heif' | 'tiff';

const KIND_BY_TYPE: Record<string, Kind> = {
  'image/heic': 'heif',
  'image/heif': 'heif',
  'image/heic-sequence': 'heif',
  'image/heif-sequence': 'heif',
  'image/tiff': 'tiff',
  'image/tif': 'tiff',
  'image/x-tiff': 'tiff',
};

const KIND_BY_EXT: Record<string, Kind> = {
  heic: 'heif',
  heif: 'heif',
  hif: 'heif',
  tif: 'tiff',
  tiff: 'tiff',
};

/** High enough that a photo keeps its detail; 1.0 only makes it bigger. */
const JPEG_QUALITY = 0.92;

/**
 * Canvas area limits: iOS Safari refuses a canvas over 16.7 MP, so a 48 MP
 * iPhone photo is scaled to fit there. Elsewhere the cap only guards memory.
 */
const MAX_PIXELS_CONSTRAINED = 16_777_216;
const MAX_PIXELS = 100_000_000;

/** Side of the small copy checked for transparency. */
const ALPHA_PROBE_DIM = 256;

/**
 * Which of the formats this converts a file is, by its type or, when the
 * system gave it none (Chrome on Windows and Linux for .heic), its name.
 */
function kindOf(file: Pick<File, 'type' | 'name'>): Kind | null {
  const byType = KIND_BY_TYPE[file.type.toLowerCase()];
  if (byType) return byType;
  if (file.type && file.type !== 'application/octet-stream') return null;
  const ext = /\.([a-z]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? '';
  return KIND_BY_EXT[ext] ?? null;
}

/** Whether a file is one toPortableImage would try to convert. */
export function needsPortableImage(file: Pick<File, 'type' | 'name'>): boolean {
  return kindOf(file) !== null;
}

/** `name` with its extension swapped for `ext`. */
export function renameExtension(name: string, ext: string): string {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name || 'image';
  return `${base}.${ext}`;
}

/** Whether any pixel of a (scaled-down) copy of the image is see-through. */
function hasTransparency(bitmap: ImageBitmap): boolean {
  const { width, height } = fitDimensions(
    bitmap.width,
    bitmap.height,
    ALPHA_PROBE_DIM,
  );
  const { ctx } = drawBitmap(bitmap, width, height, {
    willReadFrequently: true,
  });
  const { data } = ctx.getImageData(0, 0, width, height);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

/**
 * A JPEG or PNG copy of a HEIC/HEIF or TIFF file, or the file itself when
 * it is neither, this browser can't decode it, or the copy would be over
 * `maxBytes`.
 */
export async function toPortableImage(
  file: File,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<File> {
  const kind = kindOf(file);
  if (!kind) return file;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await decodeBitmap(file);
    const maxPixels = isMemoryConstrained()
      ? MAX_PIXELS_CONSTRAINED
      : MAX_PIXELS;
    const scale = Math.min(
      1,
      Math.sqrt(maxPixels / (bitmap.width * bitmap.height)),
    );
    const width = Math.max(1, Math.floor(bitmap.width * scale));
    const height = Math.max(1, Math.floor(bitmap.height * scale));
    const png = kind === 'tiff' || hasTransparency(bitmap);
    const type = png ? 'image/png' : 'image/jpeg';
    const { canvas } = drawBitmap(bitmap, width, height);
    // The decoded pixels can go before the (slow, for PNG) encode.
    bitmap.close();
    const blob = await encodeCanvas(canvas, type, JPEG_QUALITY);
    // A browser that can't write the type hands back a PNG.
    if (blob.type !== type || blob.size > maxBytes) return file;
    return new File([blob], renameExtension(file.name, png ? 'png' : 'jpg'), {
      type,
      lastModified: file.lastModified,
    });
  } catch (err) {
    console.warn('[media] sending', file.name, 'as it is:', err);
    return file;
  } finally {
    bitmap?.close();
  }
}
