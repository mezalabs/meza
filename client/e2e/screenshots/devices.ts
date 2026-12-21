/**
 * The screenshot sizes the stores take. Each renders the web app at the
 * device's CSS viewport and pixel ratio, which is what the Capacitor
 * WebView shows: viewport × scale = the store's pixel size.
 *
 * App Store: https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/
 * Google Play: https://support.google.com/googleplay/android-developer/answer/9866151
 */
export interface StoreDevice {
  /** Folder name under output/. */
  id: string;
  viewport: { width: number; height: number };
  scale: number;
  /**
   * The viewport for the captioned shot. Narrower than the device, so the
   * app's text reads larger once the phone is set into the caption layout.
   */
  storeViewport: { width: number; height: number };
  /** Safe-area insets in CSS px (the notch or Dynamic Island, the home bar). */
  insets: { top: number; bottom: number };
  /** Status bar drawn into the top inset, as on the device. */
  statusBar: 'ios' | 'android' | null;
}

export const DEVICES: StoreDevice[] = [
  {
    // iPhone 6.9" (16 Pro Max class): 1320×2868. App Store Connect scales it
    // down for smaller iPhones.
    id: 'iphone-6.9',
    viewport: { width: 440, height: 956 },
    scale: 3,
    storeViewport: { width: 375, height: 800 },
    insets: { top: 62, bottom: 34 },
    statusBar: 'ios',
  },
];
