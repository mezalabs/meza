import type { Locator, Page } from '@playwright/test';

/**
 * Pasting into the app. A paste with only text, or what the async
 * clipboard API can hold (text, HTML, PNG), goes through the real clipboard
 * and Ctrl+V. Files of other types can't be put there from a page, so
 * pasteFiles dispatches the paste event Chromium fires for files copied in
 * a file manager: types ["Files"], one file item each (as captured from a
 * real macOS Finder copy, see the paste audit).
 */

export type PastedFile = { name: string; type: string; base64: string };

/** Paste `files` into `target`, as a file manager copy would. */
export async function pasteFiles(target: Locator, files: PastedFile[]) {
  await target.click();
  await target.evaluate((el, files) => {
    const dt = new DataTransfer();
    for (const f of files)
      dt.items.add(
        new File(
          [Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0))],
          f.name,
          { type: f.type },
        ),
      );
    el.dispatchEvent(
      new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, files);
}

/**
 * Put an image on the real clipboard the way Chromium's Copy Image does
 * (Chrome, Edge, and Electron apps such as Slack and Discord): an <img> as
 * HTML and the picture as a PNG, no plain text. `html` overrides the HTML.
 */
export async function copyImageLikeChromium(
  page: Page,
  html = `<meta charset='utf-8'><img src="https://example.com/cat.webp"/>`,
) {
  await page.evaluate(async (html) => {
    const canvas = document.createElement('canvas');
    canvas.width = 24;
    canvas.height = 16;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas context');
    ctx.fillStyle = 'purple';
    ctx.fillRect(0, 0, 24, 16);
    const png = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('no PNG'))),
        'image/png',
      ),
    );
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'image/png': png,
      }),
    ]);
  }, html);
}

/** Tiny images, one per format a paste can bring (cwebp, ImageMagick, ffmpeg for AVIF, sips for HEIC). */

export const STILL_WEBP =
  'UklGRpIAAABXRUJQVlA4IIYAAADwBQCdASpAADAAPpE6mUmloyIiKBVdULASCWYAzMQh+MfjNwrJgF/+gG8t9fpF9pnP4Lu9PWhZOAD+78LWv1dn9Nz2g9z//bM7qSPj/epB2FzRFed+h/eX2u1aRYV++jZPfSx/d2emRF8CuuzUctZKoiq/ltbfv+upM4bwKopClLxzne8QAA==';
export const ANIMATED_WEBP =
  'UklGRrQAAABXRUJQVlA4WAoAAAACAAAAHwAAHwAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAB8AAB8AAMgAAAJWUDhMDwAAAC8fwAcABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAB8AAB8AAMgAAABWUDhMDwAAAC8fwAcAB1DAiP4HIqL/AQBBTk1GKAAAAAAAAAAAAB8AAB8AAMgAAABWUDhMDwAAAC8fwAcABxDR//4HIqL/AQA=';
export const ANIMATED_GIF =
  'R0lGODlhIAAgAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAIAAgAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQAh+QQAFAAAACwAAAAAIAAgAIAAgAAAAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQAh+QQAFAAAACwAAAAAIAAgAIAAAP8AAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQA7';
export const AVIF =
  'AAAAIGZ0eXBhdmlmAAAAAE1pUHJhdmlmbWlhZm1pZjEAAAEhbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAAOcGl0bQAAAAAAAQAAACNpaW5mAAAAAAABAAAAFWluZmUCAAAAAAEAAGF2MDEAAAAAgWlwcnAAAABgaXBjbwAAABNjb2xybmNseAACAAIABoAAAAAMY2xsaQDLAEAAAAAUaXNwZQAAAAAAAABAAAAAMAAAAAlpcm90AAAAABBwaXhpAAAAAAMKCgoAAAAMYXYxQ4EATAAAAAAZaXBtYQAAAAAAAAABAAEGgQIDBYaEAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAAVEAAABrAAAAAW1kYXQAAAAAAAAAexIACg0AAAACr/ef/woEBA0IMlgQAZIAGGGGIN0rVJMMiwUGZR03pQiNaza8+sKToiJslXI592J5kKdfSlwmcyTFYSpqiEx5spA2NNJ7e23+jysSY94GBZ+OrSM+7h/QV+1u8oOAkbDGNZ7A';
export const HEIC =
  'AAAAJGZ0eXBoZWl4AAAAAG1pZjFNaVByTWlIQW1pYWZoZWl4AAABiG1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAOhpcHJwAAAAx2lwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAAAAAAQAAAADAAAAAJaXJvdAAAAAAQcGl4aQAAAAADCgoKAAAAc2h2Y0MBAiAAAACwAAAAAAAe8AD8/fr6AAALA6AAAQAYQAEMAf//AiAAAAMAsAAAAwAAAwAeFwJAoQABACRCAQECIAAAAwCwAAADAAADAB6gFCBBwYxLYgXuRZVNwICBgCCiAAEACUQBwGCcshAUyQAAABlpcG1hAAAAAAAAAAEAAQaBAgMFhoQAAAAeaWxvYwAAAABEAAABAAEAAAABAAABvAAAAKkAAAABbWRhdAAAAAAAAAC5AAAApSgBr6PkgHhLp8BfqNjvocrk2j241/Mi3VWPo4eL/MYptjrgNifrP1/+Jf6yigIj6Hknr+oN+sWd4A1BVtCtlbxMeH/VS4VoeV/a6TvLLLZeG7r008BVMbI628t//9gWf/+4xtfn15uacH/oJ2t3DTU/L1O2GyykLmL8ifqxICSYsB19jWF1cIwhfrzOf/2iiH/7jbbOqhgQGmPPlXq2DSB/MdIP8A==';
export const SVG =
  'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI0MCIgaGVpZ2h0PSI0MCI+PGNpcmNsZSBjeD0iMjAiIGN5PSIyMCIgcj0iMTgiIGZpbGw9Im9yYW5nZSIvPjwvc3ZnPg==';
