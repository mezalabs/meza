import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BrowserWindow, ipcMain } from 'electron';
import { isQuitting } from './quitting.js';
import { resourcePath } from './resources.js';
import {
  type BoxAction,
  type BoxState,
  boxPageHtml,
  boxView,
  isBoxAction,
  type UpdateBox,
} from './updateBox.js';

let pageUrl: string | undefined;

/** The box's page as a data: URL, built the first time the box opens. */
function boxPageUrl(): string {
  if (pageUrl) return pageUrl;
  let icon: string | null = null;
  try {
    icon = `data:image/png;base64,${readFileSync(resourcePath('icon.png')).toString('base64')}`;
  } catch {
    // Drawn as a blank tile instead.
  }
  pageUrl = `data:text/html;base64,${Buffer.from(boxPageHtml(icon)).toString('base64')}`;
  return pageUrl;
}

/**
 * The small window that shows an update from the moment the user starts it
 * until the app has reopened. One per app; the window itself comes and goes.
 * What its buttons and closing mean is the updater's to decide.
 */
export function createUpdateBox(): UpdateBox {
  let win: BrowserWindow | null = null;
  let state: BoxState | null = null;
  let onAction: (action: BoxAction | 'close') => void = () => {};

  const isBox = (sender: Electron.WebContents) =>
    win !== null && !win.isDestroyed() && sender.id === win.webContents.id;

  ipcMain.handle('update-box:view', (event) =>
    isBox(event.sender) && state ? boxView(state) : null,
  );
  ipcMain.on('update-box:act', (event, action: unknown) => {
    if (isBox(event.sender) && isBoxAction(action)) onAction(action);
  });

  function open(): BrowserWindow {
    const box = new BrowserWindow({
      width: 300,
      height: 320,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      center: true,
      show: false,
      title: 'Updating Meza',
      backgroundColor: '#121212',
      icon: resourcePath('icon.png'), // macOS uses the bundle's
      webPreferences: {
        preload: path.join(import.meta.dirname, '../preload/updateBox.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        navigateOnDragDrop: false,
      },
    });
    box.once('ready-to-show', () => {
      box.show();
      box.focus();
    });
    // Closed by the user (Alt+F4, Cmd+W): ask the updater. The app quitting
    // (macOS' installer closes every window) always closes it.
    box.on('close', (event) => {
      if (isQuitting()) return;
      event.preventDefault();
      onAction('close');
    });
    box.on('closed', () => {
      if (win === box) {
        win = null;
        state = null;
      }
    });
    box.loadURL(boxPageUrl());
    return box;
  }

  return {
    get state() {
      return state;
    },
    show(next) {
      state = next;
      if (!win || win.isDestroyed()) {
        win = open();
        return; // the page asks for the view once it loads
      }
      win.webContents.send('update-box:view', boxView(next));
    },
    close() {
      state = null;
      if (!win || win.isDestroyed()) return;
      // destroy, not close: no 'close' event to tell apart from the user's.
      win.destroy();
      win = null;
    },
    focus() {
      if (!win || win.isDestroyed()) return false;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return true;
    },
    onAction(handler) {
      onAction = handler;
    },
  };
}
