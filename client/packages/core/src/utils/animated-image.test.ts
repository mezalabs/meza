import { describe, expect, it } from 'vitest';
import { base64ToUint8 as bytes } from '../crypto/messages.ts';
import { isAnimatedImageBytes } from './animated-image.ts';

// Made with ImageMagick (GIFs), cwebp and ImageMagick (WebP), ffmpeg (APNG).
const ANIMATED_GIF = bytes(
  'R0lGODlhIAAgAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAIAAgAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQAh+QQAFAAAACwAAAAAIAAgAIAAgAAAAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQAh+QQAFAAAACwAAAAAIAAgAIAAAP8AAAACHoSPqcvtD6OctNqLs968+w+G4kiW5omm6sq27gubBQA7',
);
const STILL_GIF = bytes(
  'R0lGODlhEAAQAPAAAP8AAAAAACH5BAAAAAAALAAAAAAQABAAAAIOhI+py+0Po5y02ouzPgUAOw==',
);
const ANIMATED_WEBP = bytes(
  'UklGRrQAAABXRUJQVlA4WAoAAAACAAAAHwAAHwAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAB8AAB8AAMgAAAJWUDhMDwAAAC8fwAcABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAB8AAB8AAMgAAABWUDhMDwAAAC8fwAcAB1DAiP4HIqL/AQBBTk1GKAAAAAAAAAAAAB8AAB8AAMgAAABWUDhMDwAAAC8fwAcABxDR//4HIqL/AQA=',
);
const STILL_WEBP = bytes(
  'UklGRpIAAABXRUJQVlA4IIYAAADwBQCdASpAADAAPpE6mUmloyIiKBVdULASCWYAzMQh+MfjNwrJgF/+gG8t9fpF9pnP4Lu9PWhZOAD+78LWv1dn9Nz2g9z//bM7qSPj/epB2FzRFed+h/eX2u1aRYV++jZPfSx/d2emRF8CuuzUctZKoiq/ltbfv+upM4bwKopClLxzne8QAA==',
);
const APNG = bytes(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAACXBIWXMAAAAAAAAAAQCEeRdzAAAACGFjVEwAAAADAAAAAM7tusAAAAAaZmNUTAAAAAAAAAAgAAAAIAAAAAAAAAAAAAEABQAAkXtk1wAAADFJREFUeJztzrkNAAAIAzGQ2H9lnilofEofZ0fs/qrPcwAAAAAAAAAAAAAAAAAAgGsAJOECfI0Y/1cAAAAaZmNUTAAAAAEAAAAgAAAAIAAAAAAAAAAAAAEABQAACgiOAwAAADVmZEFUAAAAAnic7c7BDQAwCMSwQ+rgbA7qFHycBeJKZ3LYu5wDAAAAAAAAAAAAAAAAAAD8FiSIAf0ghcM3AAAAGmZjVEwAAAADAAAAIAAAACAAAAAAAAAAAAABAAUAAOeeXeoAAAA0ZmRBVAAAAAR4nO3OQQ0AAAjEsCPBv2UIKvh0BtZKZvJYf84BAAAAAAAAAAAAAAAAAACuBSLjAnwZpxlvAAAAAElFTkSuQmCC',
);
const STILL_PNG = bytes(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwEAIAAAB+uTcLAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRP///////wlY99wAAAAHdElNRQfqDB4WIxsiWj6mAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTEyLTMwVDIyOjM1OjI3KzAwOjAwRV+/EQAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMi0zMFQyMjozNToyNyswMDowMDQCB60AAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTItMzBUMjI6MzU6MjcrMDA6MDBjFyZyAAABR0lEQVR42u3codYBURSG4XevNUegKFMoFJmikHVJdwn+6xh3oEu6TFHICoUyRaEcwX8ZX9j7uYJ3rVl79pkTxn4/glDxXUNaqTP8sk8Hmk91hl/22kJ7oc7wy+oxlCd1hl/2OEB3qs7wy+5z6O3UGX7Z9QaDvjrDrziGitk5wyipM/wqvhWkP3WGX3YsYVKrM/wq8hoasQNkbD+E2UWd4VdMgFgcQ8WKXEEjTkEyMQFitnnDsqXO8CsmQCwegFgsYbGYALH4EBOL21CxmACx2AFicQoSiwkQs2ULNm91hl/xChKLV5BYTIBYTICYzS6wH6oz/IqrCDGb1HAs1Rl+xQ4Qs1GCc1Zn+BW3oWI26MP1ps7wy3o7uM/VGX5ZdwqPgzrDLytPUI/VGX5ZewGvrTrDL2s+4dNRZ/hlaQW5Umf4ZQDxyxqdf+ogYE5lC4arAAAAAElFTkSuQmCC',
);

describe('isAnimatedImageBytes', () => {
  it('finds animation in a GIF, an APNG and a WebP', () => {
    expect(isAnimatedImageBytes(ANIMATED_GIF, 'image/gif')).toBe(true);
    expect(isAnimatedImageBytes(APNG, 'image/png')).toBe(true);
    expect(isAnimatedImageBytes(APNG, 'image/apng')).toBe(true);
    expect(isAnimatedImageBytes(ANIMATED_WEBP, 'image/webp')).toBe(true);
  });

  it('finds none in still images of the same formats', () => {
    expect(isAnimatedImageBytes(STILL_GIF, 'image/gif')).toBe(false);
    expect(isAnimatedImageBytes(STILL_PNG, 'image/png')).toBe(false);
    expect(isAnimatedImageBytes(STILL_WEBP, 'image/webp')).toBe(false);
  });

  it('goes by the declared type', () => {
    expect(isAnimatedImageBytes(ANIMATED_GIF, 'image/jpeg')).toBe(false);
    expect(isAnimatedImageBytes(ANIMATED_GIF, 'image/webp')).toBe(false);
    expect(isAnimatedImageBytes(ANIMATED_WEBP, 'image/gif')).toBe(false);
  });

  it('says no when the second frame is past the bytes it has', () => {
    // Part of the first frame: the second's start is out of reach.
    const cut = ANIMATED_GIF.subarray(0, 70);
    expect(isAnimatedImageBytes(cut, 'image/gif')).toBe(false);
  });

  it('survives empty, truncated and garbage input', () => {
    for (const type of ['image/gif', 'image/png', 'image/webp']) {
      expect(isAnimatedImageBytes(new Uint8Array(), type)).toBe(false);
      expect(isAnimatedImageBytes(new Uint8Array(64).fill(0xff), type)).toBe(
        false,
      );
    }
    expect(isAnimatedImageBytes(APNG.subarray(0, 20), 'image/png')).toBe(false);
  });
});
