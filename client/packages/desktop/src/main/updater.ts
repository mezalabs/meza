import path from 'node:path';
import {
  app,
  type BrowserWindow,
  ipcMain,
  powerMonitor,
  shell,
} from 'electron';
import pkg from 'electron-updater';
import { createFileLogger, describeError, releaseUrl } from './updaterLog.js';

const { autoUpdater } = pkg;

// ── Types (shared with preload/renderer via IPC) ────────────────────────
// Canonical definition: client/packages/core/src/types/electron.d.ts

export type UpdateUrgency = 'patch' | 'minor' | 'major';

export type UpdateStatus =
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
  | { state: 'error'; message: string };

// ── Helpers ─────────────────────────────────────────────────────────────

function getUrgency(current: string, next: string): UpdateUrgency {
  const [cMaj = 0, cMin = 0] = current.split('.').map(Number);
  const [nMaj = 0, nMin = 0] = next.split('.').map(Number);
  if (nMaj > cMaj) return 'major';
  if (nMaj === cMaj && nMin > cMin) return 'minor';
  return 'patch';
}

// ── Main ────────────────────────────────────────────────────────────────

export function initAutoUpdater(win: BrowserWindow): void {
  // electron-updater logs to the console by default, which a packaged app
  // throws away. The app name is the package name, so the file is at
  // Windows: %APPDATA%\@meza\desktop\logs\updater.log
  // macOS:   ~/Library/Logs/@meza/desktop/updater.log
  // Linux:   ~/.config/@meza/desktop/logs/updater.log
  const log = createFileLogger(path.join(app.getPath('logs'), 'updater.log'));
  autoUpdater.logger = log;
  log.info(
    `Meza ${app.getVersion()} on ${process.platform} ${process.arch}, OS ${process.getSystemVersion()}`,
  );

  // Security configuration
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.disableWebInstaller = true;

  // State for current update cycle
  let currentVersion = '';
  let currentUrgency: UpdateUrgency = 'patch';
  let updateDownloaded = false;
  let installTriggered = false;

  // ── Serialized check guard ──────────────────────────────────────────

  let checkInFlight: Promise<unknown> | null = null;

  async function serializedCheck(): Promise<void> {
    if (updateDownloaded) return;
    if (checkInFlight) {
      // If a check is already in flight, wait for it instead of dropping
      await checkInFlight;
      return;
    }
    sendStatus(win, { state: 'checking' });
    checkInFlight = autoUpdater
      .checkForUpdates()
      .catch((err: Error) => {
        log.error(`Update check failed: ${describeError(err)}`);
        // Only forward non-network errors to renderer
        if (!isNetworkError(err)) {
          sendStatus(win, {
            state: 'error',
            message: 'Update check failed. Will retry later.',
          });
        } else {
          sendStatus(win, { state: 'idle' });
        }
      })
      .finally(() => {
        checkInFlight = null;
      });
    await checkInFlight;
  }

  // ── Send status to renderer ─────────────────────────────────────────

  function sendStatus(w: BrowserWindow, status: UpdateStatus): void {
    if (!w.isDestroyed()) {
      w.webContents.send('update-status', status);
    }
  }

  // ── electron-updater events ─────────────────────────────────────────

  autoUpdater.on('update-available', (info) => {
    currentVersion = info.version;
    currentUrgency = getUrgency(app.getVersion(), info.version);

    sendStatus(win, {
      state: 'available',
      version: info.version,
      urgency: currentUrgency,
      releaseUrl: releaseUrl(info.version),
    });

    // Trigger download on macOS/Windows (not Linux — can't install in-app).
    // A failure here also reaches the 'error' handler, which updates the UI.
    if (process.platform !== 'linux') {
      autoUpdater.downloadUpdate().catch((err: Error) => {
        log.error(`Download of ${info.version} failed: ${describeError(err)}`);
      });
    }
  });

  autoUpdater.on('update-not-available', () => {
    sendStatus(win, { state: 'idle' });
  });

  // Throttle progress events to ~4/sec
  let lastProgressSent = 0;
  autoUpdater.on('download-progress', (progress) => {
    const now = Date.now();
    if (now - lastProgressSent >= 250 || progress.percent >= 100) {
      lastProgressSent = now;
      sendStatus(win, {
        state: 'downloading',
        version: currentVersion,
        urgency: currentUrgency,
        percent: progress.percent,
      });
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    updateDownloaded = true;
    // Stop periodic checks — update is ready
    stopPeriodicChecks();
    sendStatus(win, {
      state: 'ready',
      version: info.version,
      urgency: currentUrgency,
    });
  });

  autoUpdater.on('error', (err: Error) => {
    log.error(`Updater error: ${describeError(err)}`);
    // Don't alarm users for transient network issues
    if (!isNetworkError(err)) {
      sendStatus(win, {
        state: 'error',
        message: 'Update failed. Will retry later.',
      });
    } else {
      // Silently reset — next periodic check will retry
      sendStatus(win, { state: 'idle' });
    }
  });

  // ── IPC handlers ────────────────────────────────────────────────────

  ipcMain.handle('update:check', async (event) => {
    if (event.sender.id !== win.webContents.id) return;
    await serializedCheck();
  });

  ipcMain.handle('update:install', (event) => {
    // Validate sender is the main window
    if (event.sender.id !== win.webContents.id) return;
    // Only install if downloaded and not already triggered
    if (!updateDownloaded || installTriggered) return;
    installTriggered = true;
    // Mark as quitting BEFORE quitAndInstall. On macOS, Squirrel's native
    // quitAndInstall closes windows first, then fires before-quit — so the
    // close-to-tray handler must see this flag before the window close event.
    (globalThis as Record<string, unknown>).__mezaIsQuitting = true;
    // Release the single-instance lock so the relaunched app can acquire it.
    // Without this, the new process sees the lock held by the dying old process
    // and immediately quits itself.
    app.releaseSingleInstanceLock();
    autoUpdater.quitAndInstall(false, true);
  });

  // Opens the release page in the browser, so a failed update is never a dead
  // end. Takes no URL from the renderer: main picks the page.
  ipcMain.handle('update:openRelease', async (event) => {
    if (event.sender.id !== win.webContents.id) return;
    await shell.openExternal(releaseUrl(currentVersion));
  });

  // ── Periodic checks with powerMonitor ───────────────────────────────

  const CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
  let checkInterval: ReturnType<typeof setInterval> | null = null;
  let pendingTimeout: ReturnType<typeof setTimeout> | null = null;

  function startPeriodicChecks(): void {
    // Delay initial check to avoid blocking startup
    pendingTimeout = setTimeout(() => {
      pendingTimeout = null;
      serializedCheck();
    }, 10_000);
    checkInterval = setInterval(() => serializedCheck(), CHECK_INTERVAL_MS);

    powerMonitor.on('suspend', stopPeriodicChecks);

    powerMonitor.on('resume', () => {
      if (checkInterval) return; // already running
      // Delay to let network reconnect after wake
      pendingTimeout = setTimeout(() => {
        pendingTimeout = null;
        serializedCheck();
      }, 5_000);
      checkInterval = setInterval(() => serializedCheck(), CHECK_INTERVAL_MS);
    });
  }

  function stopPeriodicChecks(): void {
    if (pendingTimeout) {
      clearTimeout(pendingTimeout);
      pendingTimeout = null;
    }
    if (checkInterval) {
      clearInterval(checkInterval);
      checkInterval = null;
    }
  }

  startPeriodicChecks();
}

// ── Utilities ─────────────────────────────────────────────────────────

function isNetworkError(err: Error): boolean {
  const msg = err.message ?? '';
  return (
    msg.includes('net::') ||
    msg.includes('ENOTFOUND') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('ECONNRESET') ||
    msg.includes('ERR_NETWORK')
  );
}
