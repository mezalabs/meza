/**
 * The screenshot sizes the stores take. Each renders the web app at a CSS
 * viewport and pixel ratio, which is what the Capacitor WebView shows:
 * viewport × scale = the store's pixel size.
 *
 * App Store: https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/
 * Google Play: https://support.google.com/googleplay/android-developer/answer/9866151
 */
export interface StoreDevice {
  /** Folder name under output/. */
  id: string;
  /**
   * phone: the mobile layout (under 768 CSS px wide), touch.
   * tablet: the desktop layout, with the sidebar and panes.
   */
  form: 'phone' | 'tablet';
  viewport: { width: number; height: number };
  scale: number;
  /**
   * The viewport for the captioned shot. Smaller than the device, so the
   * app's text reads larger once set into the caption layout.
   */
  storeViewport: { width: number; height: number };
  /** Safe-area insets in CSS px (the notch or Dynamic Island, the home bar). */
  insets: { top: number; bottom: number };
  /**
   * Status bar drawn into the top inset, as on the device. Tablets have none:
   * the desktop layout doesn't keep room for one.
   */
  statusBar: 'ios' | 'android' | null;
  /**
   * The hardware drawn around the screen. Google Play asks for no device
   * imagery, so its images show the screen alone.
   */
  frame: 'phone' | 'tablet' | null;
}

export const DEVICES: StoreDevice[] = [
  {
    // iPhone 6.9" (16 Pro Max class): 1320×2868. Required; App Store Connect
    // scales it down for smaller iPhones.
    id: 'iphone-6.9',
    form: 'phone',
    viewport: { width: 440, height: 956 },
    scale: 3,
    storeViewport: { width: 375, height: 800 },
    insets: { top: 62, bottom: 34 },
    statusBar: 'ios',
    frame: 'phone',
  },
  {
    // iPad 13": 2752×2064 landscape. Required, as the app runs on iPad;
    // scaled down for smaller iPads. Landscape, as the desktop layout's
    // sidebar and panes are made for it: in portrait the chat is half empty.
    id: 'ipad-13',
    form: 'tablet',
    viewport: { width: 1376, height: 1032 },
    scale: 2,
    storeViewport: { width: 1024, height: 768 },
    insets: { top: 0, bottom: 0 },
    statusBar: null,
    frame: 'tablet',
  },
  {
    // Google Play phone: 9:16 at 1080×1920, the minimum for featuring.
    // (Play takes up to 2.3:1, but features only 9:16.)
    id: 'play-phone',
    form: 'phone',
    viewport: { width: 360, height: 640 },
    scale: 3,
    // Taller than the device, so #general has room above its first message
    // for the card, as on the iPhone.
    storeViewport: { width: 405, height: 720 },
    insets: { top: 28, bottom: 16 },
    statusBar: 'android',
    frame: null,
  },
  {
    // Google Play tablet (7" and 10"): 16:9 landscape, 2560×1440.
    id: 'play-tablet',
    form: 'tablet',
    viewport: { width: 1280, height: 720 },
    scale: 2,
    storeViewport: { width: 1024, height: 576 },
    insets: { top: 0, bottom: 0 },
    statusBar: null,
    frame: null,
  },
];
