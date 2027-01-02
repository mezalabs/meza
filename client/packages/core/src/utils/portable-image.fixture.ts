import { toPortableImage } from './portable-image.ts';

// For e2e/browser/portable-image.spec.ts: the converter in a real browser,
// where decoding HEIC and TIFF is up to the engine. Not part of the app.

declare global {
  interface Window {
    toPortableImage: typeof toPortableImage;
  }
}

window.toPortableImage = toPortableImage;
