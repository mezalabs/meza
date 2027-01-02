export type UpdateUrgency = 'patch' | 'minor' | 'major';

export type UpdateStatus =
  | { state: 'idle' }
  | { state: 'checking' }
  | {
      state: 'available';
      version: string;
      urgency: UpdateUrgency;
      releaseUrl: string;
      /**
       * The app can't install it (Linux): link to the release page. Absent
       * from desktop versions before this field, which only knew Linux.
       */
      manual?: boolean;
    }
  | {
      state: 'downloading';
      version: string;
      urgency: UpdateUrgency;
      percent: number;
    }
  | {
      state: 'ready';
      version: string;
      urgency: UpdateUrgency;
    }
  | {
      state: 'error';
      message: string;
      /** Set when looking for an update failed, not downloading or installing. */
      during?: 'check';
    };

/**
 * How a check ended. `available` covers an update that is already downloading
 * or waiting to be installed. Unlike the status, this reports network errors.
 */
export type UpdateCheckResult = 'current' | 'available' | 'failed';

export interface ScreenSource {
  id: string;
  name: string;
  thumbnail: string;
}

export interface VoiceHotkeyEvent {
  id: string;
  phase: 'press' | 'release';
}

/** The GIF behind an image copied in Chromium, and where it came from. */
export interface OriginalGif {
  url: string;
  bytes: Uint8Array;
}

export interface ElectronAPI {
  window: {
    minimize: () => void;
    maximize: () => void;
    close: () => void;
    isMaximized: () => Promise<boolean>;
    onMaximizedChange: (callback: (maximized: boolean) => void) => () => void;
  };
  notifications: {
    show: (title: string, body: string, data?: unknown) => void;
  };
  tray: {
    setBadgeCount: (count: number) => void;
    setOverlayIcon?: (count: number) => void;
  };
  updates: {
    /** Resolves to undefined in desktop versions that don't report a result. */
    check: () => Promise<UpdateCheckResult | undefined>;
    install: () => Promise<void>;
    /** Opens the GitHub release page for the update in the browser. */
    openRelease: () => Promise<void>;
    onStatus: (callback: (status: UpdateStatus) => void) => () => void;
  };
  deepLink: {
    onNavigate: (callback: (url: string) => void) => () => void;
  };
  app: {
    getVersion: () => Promise<string>;
    getPlatform: () => string;
    setAutoLaunch: (enabled: boolean) => Promise<void>;
    getAutoLaunch: () => Promise<boolean>;
  };
  screenShare?: {
    /**
     * Null where the system has its own picker (Wayland). Names alone
     * (`thumbnails: false`) come much sooner than thumbnails. Desktop apps up
     * to 0.4.17 ignore the options and return everything, or null while an
     * earlier call is still running.
     */
    getSources: (options?: {
      types?: Array<'screen' | 'window'>;
      thumbnails?: boolean;
    }) => Promise<ScreenSource[] | null>;
    select: (sourceId: string) => Promise<{ success: boolean }>;
    openSettings: () => void;
    /**
     * Linux only, and absent in desktop apps up to 0.4.22: share audio
     * without Meza's own, from a PipeWire virtual microphone that the
     * renderer records by its label.
     */
    linuxOwnAudio?: {
      available: () => Promise<{ available: boolean; wayland: boolean }>;
      start: () => Promise<{ label: string } | { error: string }>;
      stop: () => void;
      /** The microphone ended during a share; returns an unsubscribe. */
      onEnded: (callback: (why: string) => void) => () => void;
    };
  };
  /** Absent in desktop apps up to 0.4.17. */
  uiTiming?: {
    /** Resolves as soon as the main process is free to answer. */
    ping: () => Promise<void>;
    /** Adds a line to ui-timing.log. No window titles or file names. */
    log: (line: string) => void;
  };
  /** Absent where the desktop app can't read keys without focus. */
  voiceHotkeys?: {
    /** Replaces the global binds. An empty list stops reading keys. */
    set: (binds: Array<{ id: string; keys: string }>) => void;
    /** Which bind was pressed or released, also while Meza has focus. */
    onEvent: (callback: (event: VoiceHotkeyEvent) => void) => () => void;
  };
  /** Absent in desktop apps up to 0.4.28. */
  clipboard?: {
    /**
     * On a paste of an image copied in Chromium (a still PNG), the GIF its
     * <img> names, fetched once over https with no cookies; null when there
     * is none or it didn't load quickly.
     */
    originalGif: () => Promise<OriginalGif | null>;
  };
  settings: {
    getServerUrl: () => Promise<string>;
    setServerUrl: (url: string) => Promise<void>;
    getMinimizeToTray: () => Promise<boolean>;
    setMinimizeToTray: (enabled: boolean) => Promise<void>;
  };
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
    __MEZA_BASE_URL__?: string;
  }
}
