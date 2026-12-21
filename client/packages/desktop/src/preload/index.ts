import { contextBridge, ipcRenderer } from 'electron';

// Update status discriminated union.
// @see canonical definition: client/packages/core/src/types/electron.d.ts
type UpdateUrgency = 'patch' | 'minor' | 'major';
type UpdateStatus =
  | { state: 'idle' }
  | { state: 'checking' }
  | {
      state: 'available';
      version: string;
      urgency: UpdateUrgency;
      releaseUrl: string;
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
  | { state: 'error'; message: string; during?: 'check' };

// Inject the API base URL so Connect-RPC requests target the server.
// In dev mode (empty serverUrl), leave it empty so the web app uses same-origin
// (the Vite dev server). In prod, the packaged app sets it via the store or
// MEZA_SERVER_URL env var; if still empty, the main process loads meza://app
// which needs an explicit base URL to reach the server.
const serverUrl: string = ipcRenderer.sendSync('settings:getServerUrlSync');
contextBridge.exposeInMainWorld('__MEZA_BASE_URL__', serverUrl);

// @see canonical definition: client/packages/core/src/types/electron.d.ts
interface VoiceHotkeyEvent {
  id: string;
  phase: 'press' | 'release';
}

contextBridge.exposeInMainWorld('electronAPI', {
  // --- Window controls ---
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close'),
    isMaximized: () =>
      ipcRenderer.invoke('window:isMaximized') as Promise<boolean>,
    onMaximizedChange: (callback: (maximized: boolean) => void) => {
      const handler = (_event: unknown, maximized: boolean) =>
        callback(maximized);
      ipcRenderer.on('window:maximized-change', handler);
      return () => {
        ipcRenderer.removeListener('window:maximized-change', handler);
      };
    },
  },

  // --- Native notifications ---
  notifications: {
    show: (title: string, body: string, data?: unknown) =>
      ipcRenderer.send('notification:show', title, body, data),
  },

  // --- System tray ---
  tray: {
    setBadgeCount: (count: number) =>
      ipcRenderer.send('tray:setBadgeCount', count),
    setOverlayIcon: (count: number) =>
      ipcRenderer.send('tray:setOverlayIcon', count),
  },

  // --- Auto-update ---
  updates: {
    check: () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
    openRelease: () => ipcRenderer.invoke('update:openRelease'),
    onStatus: (callback: (status: UpdateStatus) => void) => {
      const handler = (_event: unknown, status: UpdateStatus) =>
        callback(status);
      ipcRenderer.on('update-status', handler);
      // Statuses sent before this page loaded (or reloaded) were missed. The
      // handler is absent in unpackaged builds, which have no updater.
      ipcRenderer
        .invoke('update:status')
        .then(callback)
        .catch(() => {});
      return () => {
        ipcRenderer.removeListener('update-status', handler);
      };
    },
  },

  // --- Deep links ---
  deepLink: {
    onNavigate: (callback: (url: string) => void) => {
      const handler = (_event: unknown, url: string) => callback(url);
      ipcRenderer.on('deep-link:navigate', handler);
      return () => {
        ipcRenderer.removeListener('deep-link:navigate', handler);
      };
    },
  },

  // --- Screen sharing (all platforms) ---
  screenShare: {
    getSources: (options?: {
      types?: Array<'screen' | 'window'>;
      thumbnails?: boolean;
    }) =>
      ipcRenderer.invoke('screen-share:getSources', options) as Promise<Array<{
        id: string;
        name: string;
        thumbnail: string;
      }> | null>,
    select: (sourceId: string) =>
      ipcRenderer.invoke('screen-share:select', sourceId) as Promise<{
        success: boolean;
      }>,
    openSettings: () => ipcRenderer.send('screen-share:openSettings'),
    // Linux: system audio without Meza's own (main/linuxShareAudioIpc.ts).
    linuxOwnAudio:
      process.platform === 'linux'
        ? {
            available: () =>
              ipcRenderer.invoke(
                'screen-share:own-audio:available',
              ) as Promise<{
                available: boolean;
                wayland: boolean;
              }>,
            start: () =>
              ipcRenderer.invoke('screen-share:own-audio:start') as Promise<
                { label: string } | { error: string }
              >,
            stop: () => ipcRenderer.send('screen-share:own-audio:stop'),
            onEnded: (callback: (why: string) => void) => {
              const handler = (_event: unknown, why: string) => callback(why);
              ipcRenderer.on('screen-share:own-audio:ended', handler);
              return () => {
                ipcRenderer.removeListener(
                  'screen-share:own-audio:ended',
                  handler,
                );
              };
            },
          }
        : undefined,
  },

  // --- How long dialogs take to open (ui-timing.log) ---
  uiTiming: {
    ping: () => ipcRenderer.invoke('ui-timing:ping') as Promise<void>,
    log: (line: string) => ipcRenderer.send('ui-timing:log', line),
  },

  // --- Voice keybinds while another app has focus (Windows) ---
  voiceHotkeys:
    process.platform === 'win32'
      ? {
          set: (binds: Array<{ id: string; keys: string }>) =>
            ipcRenderer.send('voice-hotkeys:set', binds),
          onEvent: (callback: (event: VoiceHotkeyEvent) => void) => {
            const handler = (_event: unknown, event: VoiceHotkeyEvent) =>
              callback(event);
            ipcRenderer.on('voice-hotkeys:event', handler);
            return () => {
              ipcRenderer.removeListener('voice-hotkeys:event', handler);
            };
          },
        }
      : undefined,

  // --- App info ---
  app: {
    getVersion: () => ipcRenderer.invoke('app:getVersion') as Promise<string>,
    getPlatform: () => process.platform,
    setAutoLaunch: (enabled: boolean) =>
      ipcRenderer.invoke('app:setAutoLaunch', enabled) as Promise<void>,
    getAutoLaunch: () =>
      ipcRenderer.invoke('app:getAutoLaunch') as Promise<boolean>,
  },

  // --- Settings ---
  settings: {
    getServerUrl: () =>
      ipcRenderer.invoke('settings:getServerUrl') as Promise<string>,
    setServerUrl: (url: string) =>
      ipcRenderer.invoke('settings:setServerUrl', url) as Promise<void>,
    getMinimizeToTray: () =>
      ipcRenderer.invoke('settings:getMinimizeToTray') as Promise<boolean>,
    setMinimizeToTray: (enabled: boolean) =>
      ipcRenderer.invoke(
        'settings:setMinimizeToTray',
        enabled,
      ) as Promise<void>,
  },
});
