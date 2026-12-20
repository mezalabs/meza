import path from 'node:path';
import {
  app,
  type BrowserWindow,
  ipcMain,
  autoUpdater as nativeUpdater,
  powerMonitor,
  shell,
} from 'electron';
import pkg from 'electron-updater';
import { createFileLogger, describeError } from './fileLog.js';
import {
  canCheck,
  getUrgency,
  onFailed,
  onNotOffered,
  onOffered,
  releaseUrl,
  type UpdateCheckResult,
  type UpdateFlow,
  type UpdateStatus,
} from './updateFlow.js';

const { autoUpdater } = pkg;

// Background checks: hourly, looked at on a short tick that also retries
// failed ones.
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const TICK_MS = 5 * 60 * 1000;

// How long "Restart to update" waits to learn of a newer release.
const INSTALL_CHECK_TIMEOUT_MS = 5_000;

// ── Main ────────────────────────────────────────────────────────────────

export function initAutoUpdater(win: BrowserWindow): void {
  // electron-updater logs to the console by default, which a packaged app
  // throws away. The app name is the package name, so the file is at
  // Windows: %APPDATA%\@meza\desktop\logs\updater.log
  // macOS:   ~/Library/Logs/@meza/desktop/updater.log
  // Linux:   ~/.config/@meza/desktop/logs/updater.log
  const log = createFileLogger(path.join(app.getPath('logs'), 'updater.log'), {
    tag: 'updater',
  });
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

  let flow: UpdateFlow = { phase: 'none' };
  let offeredVersion = ''; // newest seen, for the "Download manually" link
  let lastStatus: UpdateStatus = { state: 'idle' };

  // ── Send status to renderer ─────────────────────────────────────────

  function sendStatus(status: UpdateStatus): void {
    lastStatus = status;
    if (!win.isDestroyed()) {
      win.webContents.send('update-status', status);
    }
  }

  function fail(err: Error, message: string, during?: 'check'): void {
    const wasInstalling = flow.phase === 'installing';
    flow = onFailed(flow);
    if (wasInstalling) {
      // The app is staying, so undo what update:install prepared for quitting.
      setQuitting(false);
      app.requestSingleInstanceLock();
    }
    // An update that is still on offer stays on screen.
    if (flow.phase !== 'none') return;
    // Don't alarm users for transient network issues; the next check retries.
    // A check the user asked for still reports them, through its result.
    sendStatus(
      isNetworkError(err)
        ? { state: 'idle' }
        : { state: 'error', message, during },
    );
  }

  // ── Serialized check guard ──────────────────────────────────────────

  let checkInFlight: Promise<UpdateCheckResult> | null = null;
  // When the next background check is due: an hour after a check that reached
  // the feed. One that failed (say, the network was still coming back after
  // sleep) stays due, so the next tick or event tries again.
  let nextCheckAt = Date.now() + CHECK_INTERVAL_MS; // first: see below

  async function serializedCheck(): Promise<UpdateCheckResult> {
    if (!canCheck(flow)) return 'available';
    // If a check is already in flight, share it instead of starting another
    if (checkInFlight) return checkInFlight;
    // Don't hide an update that is already on offer while looking again.
    if (flow.phase === 'none') sendStatus({ state: 'checking' });
    checkInFlight = runCheck().finally(() => {
      checkInFlight = null;
    });
    return checkInFlight;
  }

  async function runCheck(): Promise<UpdateCheckResult> {
    try {
      const result = await autoUpdater.checkForUpdates();
      nextCheckAt = result ? Date.now() + CHECK_INTERVAL_MS : 0;
      if (!result) {
        // The updater is off in this build (say, an AppImage run unpacked). It
        // sends no event, so "checking" has to be cleared here.
        if (flow.phase === 'none') sendStatus({ state: 'idle' });
        return 'failed';
      }
      return result.isUpdateAvailable || flow.phase !== 'none'
        ? 'available'
        : 'current';
    } catch (err) {
      nextCheckAt = 0;
      log.error(`Update check failed: ${describeError(err)}`);
      // update:install stopped waiting for this check; the install goes on.
      if (flow.phase !== 'installing') {
        fail(err as Error, 'Update check failed. Will retry later.', 'check');
      }
      return 'failed';
    }
  }

  // ── electron-updater events ─────────────────────────────────────────

  autoUpdater.on('update-available', (info) => {
    const { version } = info;
    const before = flow;
    // Linux can't install in-app, so it only tells the user.
    flow = onOffered(flow, version, process.platform !== 'linux');
    if (flow === before) return;
    if (before.phase === 'ready') {
      log.info(`Replacing pending ${before.version} with ${version}`);
    }
    offeredVersion = version;

    sendStatus({
      state: 'available',
      version,
      urgency: getUrgency(app.getVersion(), version),
      releaseUrl: releaseUrl(version),
    });

    if (flow.phase !== 'downloading') return;
    // The download deletes an earlier pending file, so quitting before it is
    // done must not try to install that file.
    autoUpdater.autoInstallOnAppQuit = false;
    // A failure here also reaches the 'error' handler, which updates the UI.
    autoUpdater.downloadUpdate().catch((err: Error) => {
      log.error(`Download of ${version} failed: ${describeError(err)}`);
    });
  });

  autoUpdater.on('update-not-available', () => {
    flow = onNotOffered(flow);
    if (flow.phase === 'none') sendStatus({ state: 'idle' });
  });

  // Throttle progress events to ~4/sec
  let lastProgressSent = 0;
  autoUpdater.on('download-progress', (progress) => {
    if (flow.phase !== 'downloading') return;
    const now = Date.now();
    if (now - lastProgressSent >= 250 || progress.percent >= 100) {
      lastProgressSent = now;
      sendStatus({
        state: 'downloading',
        version: flow.version,
        urgency: getUrgency(app.getVersion(), flow.version),
        percent: progress.percent,
      });
    }
  });

  function onInstallable(): void {
    if (flow.phase !== 'downloading') return;
    flow = { phase: 'ready', version: flow.version };
    sendStatus({
      state: 'ready',
      version: flow.version,
      urgency: getUrgency(app.getVersion(), flow.version),
    });
  }

  autoUpdater.on('update-downloaded', () => {
    // On macOS this also makes electron-updater hand the file to Squirrel.
    autoUpdater.autoInstallOnAppQuit = true;
    if (process.platform !== 'darwin') onInstallable();
  });

  // On macOS the event above fires before Squirrel has the file. Restarting
  // then would do nothing, or go for an earlier update Squirrel has deleted.
  if (process.platform === 'darwin') {
    nativeUpdater.on('update-downloaded', onInstallable);
  }

  autoUpdater.on('error', (err: Error) => {
    log.error(`Updater error: ${describeError(err)}`);
    // A failed check lands here too, but serializedCheck reports that.
    if (checkInFlight && flow.phase !== 'downloading') return;
    fail(err, 'Update failed. Will retry later.');
  });

  // ── IPC handlers ────────────────────────────────────────────────────

  ipcMain.handle('update:check', async (event) => {
    if (event.sender.id !== win.webContents.id) return;
    return serializedCheck();
  });

  // The current status, for a renderer that (re)loads after it was sent.
  ipcMain.handle('update:status', (event) =>
    event.sender.id === win.webContents.id ? lastStatus : { state: 'idle' },
  );

  let installRequested = false;
  ipcMain.handle('update:install', async (event) => {
    // Validate sender is the main window
    if (event.sender.id !== win.webContents.id) return;
    // Only install if downloaded and not already triggered
    if (flow.phase !== 'ready' || installRequested) return;
    installRequested = true;
    // A newer release may be out since the last check. If so it downloads now
    // and becomes ready in place of this one, instead of updating twice.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      serializedCheck(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, INSTALL_CHECK_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    installRequested = false;
    if (flow.phase !== 'ready') return;
    flow = { phase: 'installing', version: flow.version };
    // Mark as quitting BEFORE quitAndInstall. On macOS, Squirrel's native
    // quitAndInstall closes windows first, then fires before-quit — so the
    // close-to-tray handler must see this flag before the window close event.
    setQuitting(true);
    // Release the single-instance lock so the relaunched app can acquire it.
    // Without this, the new process sees the lock held by the dying old process
    // and immediately quits itself.
    app.releaseSingleInstanceLock();
    // Install silently, then reopen the app. macOS ignores these arguments.
    autoUpdater.quitAndInstall(true, true);
  });

  // Opens the release page in the browser, so a failed update is never a dead
  // end. Takes no URL from the renderer: main picks the page.
  ipcMain.handle('update:openRelease', async (event) => {
    if (event.sender.id !== win.webContents.id) return;
    await shell.openExternal(releaseUrl(offeredVersion));
  });

  // ── Background checks ───────────────────────────────────────────────
  // By the wall clock, not by one long timer: timers stall while the computer
  // sleeps, and a missed 'resume' must not stop checks for good. A short
  // tick, waking, unlocking and focusing the window each check once one is
  // due. A due time over an hour away means the clock was set back.

  const WAKE_DELAY_MS = 5_000; // lets the network come back first

  function checkIfDue(): void {
    const wait = nextCheckAt - Date.now();
    if (wait <= 0 || wait > CHECK_INTERVAL_MS) serializedCheck();
  }
  const checkSoonIfDue = () => setTimeout(checkIfDue, WAKE_DELAY_MS);

  setTimeout(() => serializedCheck(), 10_000); // not during startup
  setInterval(checkIfDue, TICK_MS);
  powerMonitor.on('resume', checkSoonIfDue);
  powerMonitor.on('unlock-screen', checkSoonIfDue);
  win.on('focus', checkIfDue);
}

// ── Utilities ─────────────────────────────────────────────────────────

function setQuitting(quitting: boolean): void {
  (globalThis as Record<string, unknown>).__mezaIsQuitting = quitting;
}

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
