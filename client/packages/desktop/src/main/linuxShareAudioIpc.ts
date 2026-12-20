import path from 'node:path';
import { app, type BrowserWindow, ipcMain } from 'electron';
import { ShareAudioHelper, type StartResult } from './linuxShareAudio.js';

/**
 * Linux: screen share audio without Meza's own (linuxShareAudio.ts). The
 * renderer asks whether it is available, starts the virtual microphone for
 * a share, records it, and stops it when the share ends. Elsewhere the
 * preload leaves the API out.
 */
export function registerLinuxShareAudio(
  win: BrowserWindow,
  isWayland: boolean,
): void {
  if (process.platform !== 'linux') return;

  // Unpackaged: built by `pnpm build:share-audio`.
  const dir = app.isPackaged
    ? process.resourcesPath
    : path.join(import.meta.dirname, '../../native/out');
  const helper = new ShareAudioHelper(path.join(dir, 'meza-share-audio'));
  const fromWindow = (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => !win.isDestroyed() && event.senderFrame === win.webContents.mainFrame;

  ipcMain.handle('screen-share:own-audio:available', async (event) => ({
    available: fromWindow(event) && (await helper.available()),
    wayland: isWayland,
  }));

  ipcMain.handle(
    'screen-share:own-audio:start',
    (event): Promise<StartResult> | StartResult => {
      if (!fromWindow(event)) return { error: 'not the main window' };
      return helper.start((why) => {
        if (!win.isDestroyed()) {
          win.webContents.send('screen-share:own-audio:ended', why);
        }
      });
    },
  );

  ipcMain.on('screen-share:own-audio:stop', (event) => {
    if (fromWindow(event)) helper.stop();
  });

  // The page that shared is gone. (A crash or SIGKILL of Meza ends the
  // helper through its stdin and PR_SET_PDEATHSIG instead.)
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) helper.stop();
  });
  win.webContents.on('render-process-gone', () => helper.stop());
  win.on('closed', () => helper.stop());
  app.on('will-quit', () => helper.stop());
}
