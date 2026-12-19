import path from 'node:path';
import { app, type BrowserWindow, ipcMain } from 'electron';
import { createFileLogger } from './fileLog.js';

/**
 * How long slow-to-open dialogs took, one line each, in ui-timing.log beside
 * updater.log (see updater.ts for the folder). Lines hold durations and counts,
 * never window titles or file names. Returns the function that adds a line.
 */
export function registerUiTiming(
  getWindow: () => BrowserWindow | null,
): (line: string) => void {
  const log = createFileLogger(
    path.join(app.getPath('logs'), 'ui-timing.log'),
    { tag: 'ui-timing' },
  );
  // Which build and system the lines are from, once there are any.
  let headed = false;
  const add = (line: string) => {
    if (!headed) {
      headed = true;
      log.info(
        `Meza ${app.getVersion()} on ${process.platform} ${process.arch}, OS ${process.getSystemVersion()}`,
      );
    }
    log.info(line);
  };

  // The page times the answer: a late one means the main process was busy.
  ipcMain.handle('ui-timing:ping', () => {});
  ipcMain.on('ui-timing:log', (event, line: unknown) => {
    if (event.sender.id !== getWindow()?.webContents.id) return;
    if (typeof line !== 'string') return;
    add(line.slice(0, 300).replace(/[\r\n]+/g, ' '));
  });

  return add;
}
