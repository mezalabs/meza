import { describe, expect, it } from 'vitest';
import {
  needsPortableImage,
  renameExtension,
  toPortableImage,
} from './portable-image.ts';

describe('needsPortableImage', () => {
  it('finds HEIC, HEIF and TIFF by type', () => {
    for (const type of [
      'image/heic',
      'image/heif',
      'image/heic-sequence',
      'image/tiff',
      'IMAGE/TIFF',
    ])
      expect(needsPortableImage({ type, name: 'x' }), type).toBe(true);
  });

  it('finds them by name when the system gave no type', () => {
    expect(needsPortableImage({ type: '', name: 'IMG_0001.HEIC' })).toBe(true);
    expect(
      needsPortableImage({ type: 'application/octet-stream', name: 'a.tif' }),
    ).toBe(true);
  });

  it('leaves everything else, and trusts a type over a name', () => {
    for (const f of [
      { type: 'image/jpeg', name: 'a.jpg' },
      { type: 'image/png', name: 'a.heic' },
      { type: 'application/pdf', name: 'a.tiff' },
      { type: '', name: 'notes.txt' },
      { type: '', name: 'heic' },
    ])
      expect(needsPortableImage(f), f.name).toBe(false);
  });
});

describe('renameExtension', () => {
  it('swaps the extension', () => {
    expect(renameExtension('IMG_0001.HEIC', 'jpg')).toBe('IMG_0001.jpg');
    expect(renameExtension('scan.final.tiff', 'png')).toBe('scan.final.png');
  });

  it('adds one where there is none', () => {
    expect(renameExtension('photo', 'jpg')).toBe('photo.jpg');
    expect(renameExtension('.heic', 'jpg')).toBe('.heic.jpg');
    expect(renameExtension('', 'png')).toBe('image.png');
  });
});

describe('toPortableImage', () => {
  it('returns other files as they are', async () => {
    const f = new File(['x'], 'a.png', { type: 'image/png' });
    expect(await toPortableImage(f)).toBe(f);
  });

  it('returns the original when it can’t be decoded', async () => {
    // No image decoding in node: the same path as Chrome with a HEIC.
    const f = new File(['not really'], 'a.heic', { type: 'image/heic' });
    expect(await toPortableImage(f)).toBe(f);
  });
});
