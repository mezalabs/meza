/**
 * Whether image bytes hold an animation: a GIF with more than one frame, an
 * APNG, or an animated WebP. Each format is read by its structure, not by
 * searching for marker bytes, which can turn up inside compressed data.
 *
 * Bytes cut short (a prefix of the file) give false where the answer lies
 * past the end: a GIF's second frame starts after all of the first frame's
 * data.
 */
export function isAnimatedImageBytes(
  bytes: Uint8Array,
  contentType: string,
): boolean {
  switch (contentType) {
    case 'image/gif':
      return gifHasSecondFrame(bytes);
    case 'image/png':
    case 'image/apng':
      return pngHasAnimation(bytes);
    case 'image/webp':
      return webpHasAnimation(bytes);
    default:
      return false;
  }
}

/** Whether a GIF has a second frame. */
function gifHasSecondFrame(b: Uint8Array): boolean {
  let frames = 0;
  for (const _ of gifFrames(b)) if (++frames === 2) return true;
  return false;
}

/**
 * The offset of each of a GIF's image descriptors, in order, as far as the
 * bytes are well formed. Each comes before its frame's data is checked.
 */
function* gifFrames(b: Uint8Array): Generator<number> {
  if (b.length < 13 || ascii(b, 0, 3) !== 'GIF') return;
  let i = 13;
  // Global colour table: 3 × 2^(size + 1) bytes, when flagged.
  if (b[10] & 0x80) i += 3 * (1 << ((b[10] & 0x07) + 1));
  while (i < b.length) {
    const block = b[i];
    if (block === 0x3b) return; // trailer
    if (block === 0x21) {
      // Extension: introducer, label, then data sub-blocks.
      i = skipSubBlocks(b, i + 2);
    } else if (block === 0x2c) {
      // Image descriptor (10 bytes), local colour table, LZW minimum code
      // size, then the image data's sub-blocks.
      if (i + 10 > b.length) return;
      yield i;
      const packed = b[i + 9];
      i += 10;
      if (packed & 0x80) i += 3 * (1 << ((packed & 0x07) + 1));
      i = skipSubBlocks(b, i + 1);
    } else {
      return; // not a GIF block: malformed
    }
  }
}

/** The index past a run of GIF sub-blocks starting at `i`. */
function skipSubBlocks(b: Uint8Array, i: number): number {
  while (i < b.length) {
    const size = b[i];
    i += 1 + size;
    if (size === 0) return i;
  }
  return b.length + 1; // ran out before the terminator
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** An APNG has an acTL chunk, and it comes before the first IDAT. */
function pngHasAnimation(b: Uint8Array): boolean {
  if (b.length < 8 || PNG_SIGNATURE.some((v, k) => b[k] !== v)) return false;
  let i = 8;
  while (i + 8 <= b.length) {
    const length = u32(b, i);
    const type = ascii(b, i + 4, 4);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    i += 12 + length; // length, type, data, CRC
  }
  return false;
}

/** An animated WebP is an extended one (VP8X) with its animation flag set. */
function webpHasAnimation(b: Uint8Array): boolean {
  return (
    b.length >= 21 &&
    ascii(b, 0, 4) === 'RIFF' &&
    ascii(b, 8, 4) === 'WEBP' &&
    ascii(b, 12, 4) === 'VP8X' &&
    (b[20] & 0x02) !== 0
  );
}

/**
 * The canvas a GIF, PNG (APNG included) or extended WebP (as an animated one
 * is) says it is, from the bytes whatever type the sender gave; null for
 * anything else. A GIF frame may reach past its logical screen, which some
 * decoders grow the canvas to fit, so a GIF counts every frame.
 */
export function imageDimensions(
  b: Uint8Array,
): { width: number; height: number } | null {
  if (b.length >= 13 && ascii(b, 0, 3) === 'GIF') {
    let width = u16le(b, 6);
    let height = u16le(b, 8);
    for (const i of gifFrames(b)) {
      width = Math.max(width, u16le(b, i + 1) + u16le(b, i + 5));
      height = Math.max(height, u16le(b, i + 3) + u16le(b, i + 7));
    }
    return { width, height };
  }
  if (
    b.length >= 24 &&
    PNG_SIGNATURE.every((v, k) => b[k] === v) &&
    ascii(b, 12, 4) === 'IHDR'
  ) {
    return { width: u32(b, 16), height: u32(b, 20) };
  }
  if (
    b.length >= 30 &&
    ascii(b, 0, 4) === 'RIFF' &&
    ascii(b, 8, 4) === 'WEBP' &&
    ascii(b, 12, 4) === 'VP8X'
  ) {
    // Canvas width and height minus one, 24 bits each.
    return { width: 1 + u24le(b, 24), height: 1 + u24le(b, 27) };
  }
  return null;
}

const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u24le = (b: Uint8Array, i: number) => u16le(b, i) | (b[i + 2] << 16);
const u32 = (b: Uint8Array, i: number) =>
  ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

function ascii(b: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...b.subarray(start, start + length));
}
