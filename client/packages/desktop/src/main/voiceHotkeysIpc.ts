import path from 'node:path';
import { app, type BrowserWindow, ipcMain, powerMonitor } from 'electron';
import { parseBinds, VoiceHotkeys } from './voiceHotkeys.js';
import { VoiceKeysHelper } from './voiceKeysHelper.js';

/**
 * Voice binds while another app has focus, on Windows. Elsewhere the preload
 * leaves the API out, and they work only with focus like every other bind.
 */
export function registerVoiceHotkeys(win: BrowserWindow): void {
  if (process.platform !== 'win32') return;

  // Unpackaged: built by `pnpm build:voice-keys`.
  const dir = app.isPackaged
    ? process.resourcesPath
    : path.join(import.meta.dirname, '../../native/out');
  const hotkeys = new VoiceHotkeys(
    new VoiceKeysHelper(path.join(dir, 'meza-voice-keys.exe')),
    (event) => {
      if (!win.isDestroyed()) {
        win.webContents.send('voice-hotkeys:event', event);
      }
    },
  );

  ipcMain.on('voice-hotkeys:set', (event, input: unknown) => {
    if (event.senderFrame !== win.webContents.mainFrame) return;
    const binds = parseBinds(input);
    if (!binds) return;
    hotkeys.setBinds(binds).catch((err: unknown) => {
      console.error('[voice-hotkeys] could not watch the voice binds:', err);
    });
  });

  // The page that asked for the binds is gone; a new one asks again.
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) hotkeys.stop();
  });
  win.webContents.on('render-process-gone', () => hotkeys.stop());
  win.on('closed', () => hotkeys.stop());

  // Key-ups don't arrive from the lock screen or during sleep.
  powerMonitor.on('lock-screen', () => hotkeys.releaseAll());
  powerMonitor.on('suspend', () => hotkeys.releaseAll());
}
