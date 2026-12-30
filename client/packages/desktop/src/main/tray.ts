import { app, type BrowserWindow, Menu, nativeImage, Tray } from 'electron';
import { setQuitting } from './quitting.js';
import { resourcePath } from './resources.js';

let tray: Tray | null = null;

export function createTray(win: BrowserWindow): Tray {
  let icon: Electron.NativeImage;

  if (process.platform === 'darwin') {
    // macOS: use dedicated small monochrome template icon for the menu bar
    const trayIconPath = resourcePath('trayTemplate.png');
    icon = nativeImage.createFromPath(trayIconPath);
    if (!icon.isEmpty()) {
      icon.setTemplateImage(true);
    }
  } else {
    // Windows/Linux: use the full app icon
    icon = nativeImage.createFromPath(resourcePath('icon.png'));
  }

  if (icon.isEmpty()) {
    console.warn('Tray icon not found; tray may be invisible.');
  }

  tray = new Tray(icon);
  tray.setToolTip('Meza');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show Meza',
      click: () => {
        win.show();
        win.focus();
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        setQuitting(true);
        win.destroy();
        // Also closes any other window, such as the update box, which would
        // otherwise keep the app running.
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);

  if (process.platform !== 'darwin') {
    tray.on('click', () => {
      if (win.isVisible()) {
        win.hide();
      } else {
        win.show();
        win.focus();
      }
    });
  }

  return tray;
}

export function destroyTray(): void {
  if (tray) {
    tray.destroy();
    tray = null;
  }
}
