import * as fs from 'node:fs';
import { expect, test } from '@playwright/test';

// HEIC and TIFF become JPEG or PNG where the browser can decode them (Safari,
// the iOS app), and stay as they are where it can't (Chrome). The files are
// real: a 64×32 JPEG, red left and blue right, with EXIF orientation 6
// (shown turned a quarter clockwise, so 32×64, red on top), a camera make
// and a GPS position, turned into HEIC and TIFF with macOS's sips; and a
// 64×32 picture with a transparent background.

declare global {
  interface Window {
    /** Set by packages/core/src/utils/portable-image.fixture.ts. */
    toPortableImage: (file: File) => Promise<File>;
  }
}

const image = (name: string) =>
  fs.readFileSync(new URL(`./images/${name}`, import.meta.url));

interface Converted {
  converted: boolean;
  name: string;
  type: string;
  bytes: number[];
  width: number;
  height: number;
  /** RGBA at each probe point in the converted image, in order. */
  at: number[][];
}

async function convert(
  page: import('@playwright/test').Page,
  name: string,
  type: string,
  probes: [number, number][] = [],
): Promise<Converted> {
  await page.goto('/');
  await page.waitForFunction(() => 'toPortableImage' in window);
  const out = await page.evaluate(
    async ({ b64, name, type, probes }) => {
      const src = new File(
        [Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))],
        name,
        { type },
      );
      const out = await window.toPortableImage(src);
      const result = {
        converted: out !== src,
        name: out.name,
        type: out.type,
        bytes: Array.from(new Uint8Array(await out.arrayBuffer())),
        width: 0,
        height: 0,
        at: [] as number[][],
      };
      if (out === src) return result;
      const bmp = await createImageBitmap(out);
      const canvas = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D;
      ctx.drawImage(bmp, 0, 0);
      result.width = bmp.width;
      result.height = bmp.height;
      for (const [x, y] of probes)
        result.at.push(Array.from(ctx.getImageData(x, y, 1, 1).data));
      return result;
    },
    { b64: image(name).toString('base64'), name, type, probes },
  );
  // macOS WebKit decodes both formats, so converts; Chromium neither.
  const project = test.info().project.name;
  if (project === 'webkit' && process.platform === 'darwin')
    expect(out.converted, 'WebKit converts it').toBe(true);
  if (project === 'chromium')
    expect(out.converted, 'Chromium converts it').toBe(false);
  return out;
}

const near = (rgba: number[] | undefined, want: number[]) =>
  !!rgba && rgba.every((v, i) => Math.abs(v - want[i]) <= 40);

/**
 * The EXIF tags in a JPEG or PNG, IFD0 and the IFDs it points to, with
 * their first value. WebKit writes a few of its own (the pixel size).
 */
function exifTags(bytes: number[]): Map<number, number> {
  const b = Buffer.from(bytes);
  const tags = new Map<number, number>();
  let tiff = -1;
  for (const marker of ['Exif\0\0', 'eXIf']) {
    const at = b.indexOf(marker, 0, 'latin1');
    if (at >= 0) tiff = at + (marker === 'eXIf' ? 4 : 6);
  }
  if (tiff < 0) return tags;
  const le = b.toString('latin1', tiff, tiff + 2) === 'II';
  const u16 = (o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  const walk = (ifd: number, depth: number) => {
    if (depth > 3 || tiff + ifd + 2 > b.length) return;
    const n = u16(tiff + ifd);
    for (let i = 0; i < n; i++) {
      const e = tiff + ifd + 2 + i * 12;
      const tag = u16(e);
      const type = u16(e + 2);
      const value = type === 3 ? u16(e + 8) : u32(e + 8);
      tags.set(tag, value);
      if (tag === 0x8769 || tag === 0x8825) walk(value, depth + 1);
    }
  };
  walk(u32(tiff + 4), 0);
  return tags;
}

/**
 * Nothing of the original's metadata is left: no camera make, no GPS, and
 * no orientation to turn the upright pixels again. Only the pixel size and
 * colour space a browser's encoder may add.
 */
function expectNoMetadata(bytes: number[]) {
  expect(Buffer.from(bytes).toString('latin1')).not.toContain('TestCam');
  const allowed = new Set([0x8769, 0xa001, 0xa002, 0xa003]);
  const extra = [...exifTags(bytes).keys()].filter((t) => !allowed.has(t));
  expect(extra.map((t) => t.toString(16))).toEqual([]);
}

const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

test('a HEIC photo becomes an upright JPEG with no metadata, where it can be decoded', async ({
  page,
}) => {
  const out = await convert(page, 'photo.heic', 'image/heic', [
    [16, 8],
    [16, 56],
  ]);
  if (!out.converted) {
    expect(out.name).toBe('photo.heic');
    expect(Buffer.from(out.bytes).equals(image('photo.heic'))).toBe(true);
    return;
  }
  expect(out.name).toBe('photo.jpg');
  expect(out.type).toBe('image/jpeg');
  expect([out.width, out.height]).toEqual([32, 64]);
  const [top, bottom] = out.at;
  expect(near(top, RED), `top ${top}`).toBe(true);
  expect(near(bottom, BLUE), `bottom ${bottom}`).toBe(true);
  expectNoMetadata(out.bytes);
});

test('a HEIC with no type (as Chrome on Windows names one) is found by its name', async ({
  page,
}) => {
  const out = await convert(page, 'photo.heic', '');
  expect(out.name).toBe(out.converted ? 'photo.jpg' : 'photo.heic');
});

test('a HEIC with transparency becomes a PNG that keeps it', async ({
  page,
}) => {
  const out = await convert(page, 'alpha.heic', 'image/heic', [
    [8, 8],
    [48, 2],
  ]);
  if (!out.converted) return expect(out.name).toBe('alpha.heic');
  expect(out.name).toBe('alpha.png');
  expect(out.type).toBe('image/png');
  const [opaque, clear] = out.at;
  expect(near(opaque, RED)).toBe(true);
  expect(clear?.[3]).toBe(0);
});

test('a TIFF becomes an upright PNG with no metadata', async ({ page }) => {
  const out = await convert(page, 'scan.tiff', 'image/tiff', [
    [16, 8],
    [16, 56],
  ]);
  if (!out.converted) return expect(out.name).toBe('scan.tiff');
  expect(out.name).toBe('scan.png');
  expect(out.type).toBe('image/png');
  expect([out.width, out.height]).toEqual([32, 64]);
  const [top, bottom] = out.at;
  expect(near(top, RED)).toBe(true);
  expect(near(bottom, BLUE)).toBe(true);
  expectNoMetadata(out.bytes);
});

test('a TIFF with transparency keeps it', async ({ page }) => {
  const out = await convert(page, 'alpha.tiff', 'image/tiff', [[48, 2]]);
  if (!out.converted) return expect(out.name).toBe('alpha.tiff');
  expect(out.type).toBe('image/png');
  expect(out.at[0]?.[3]).toBe(0);
});
