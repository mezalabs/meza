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
import { setQuitting } from './quitting.js';
import {
  type RelaunchMarker,
  relaunchOutcome,
  type UpdateBox,
} from './updateBox.js';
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

// macOS: how long the app may still be running after handing the update to
// Squirrel before it gives up waiting (see installNow). Windows and Linux have
// started the installer by then, which closes the app itself.
const MAC_INSTALL_TIMEOUT_MS = 30_000;

// How long "Starting…" may stay up if the main window never shows.
const STARTING_TIMEOUT_MS = 30_000;

// ── Main ────────────────────────────────────────────────────────────────

/**
 * `box` shows an update the user started, from "Restart to update" until the
 * app has reopened (see updateBox.ts); `relaunch` keeps that across the
 * restart. Returns `focusUpdate`, which brings the box forward while an
 * update runs (for the dock and a second launch) and is false otherwise.
 */
export function initAutoUpdater(
  win: BrowserWindow,
  box: UpdateBox,
  relaunch: RelaunchMarker,
): () => boolean {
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
  // Linux can't install in-app, so it only tells the user, who downloads the
  // update from the release page.
  const canInstall = process.platform !== 'linux';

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
    const before = flow.phase;
    if (before === 'installing' && win.isDestroyed()) {
      // The windows are closed (Squirrel closes them before it installs), so
      // there is no app to go back to. Exit, and never relaunch: Squirrel's
      // ShipIt waits for this process to exit, then swaps the bundle and
      // reopens the app itself, and starting the old bundle now would race
      // that swap. If ShipIt isn't waiting, the app is simply closed, and the
      // next launch says the install failed: the relaunch marker installNow
      // saved stays set, as only cancelInstall clears it.
      log.error('The windows are closed: exiting');
      app.exit(0);
      return;
    }
    flow = onFailed(flow);
    if (before === 'installing') cancelInstall();
    // An update that is still on offer stays on screen. An update the user
    // started then goes on: a failed check doesn't stop it.
    if (flow.phase !== 'none') return;
    if (updating) {
      const step = { installing: 'install', downloading: 'download' } as const;
      boxFailed(step[before as keyof typeof step] ?? 'check');
    }
    // Don't alarm users for transient network issues; the next check retries.
    // A check the user asked for still reports them, through its result.
    sendStatus(
      isNetworkError(err)
        ? { state: 'idle' }
        : { state: 'error', message, during },
    );
  }

  // ── The box: an update the user started ─────────────────────────────
  // From "Restart to update" (or "Try again") until the app quits, it fails,
  // or the user carries on with this version. The main window is hidden
  // meanwhile, as the app is about to close, and comes back if it fails.

  /** The user is waiting on an update: install it as soon as it is ready. */
  let updating = false;
  let installTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPercent: number | null = null;

  function showMain(): void {
    if (win.isDestroyed()) return;
    win.show();
  }

  /**
   * Shows where an update the user started is, from the flow. "Checking" is
   * shown by beginUpdating.
   */
  function syncBox(): void {
    if (!updating) return;
    if (flow.phase === 'downloading') {
      box.show({
        step: 'downloading',
        version: flow.version,
        percent: lastPercent,
      });
    } else if (flow.phase === 'installing') {
      box.show({ step: 'installing', version: flow.version });
    }
  }

  /**
   * Ends the update the user started. The box says why until they try again
   * or carry on; meanwhile updates download in the background as usual, and
   * nothing installs without the user.
   */
  function boxFailed(during: 'check' | 'download' | 'install'): void {
    updating = false;
    box.show({ step: 'failed', during, currentVersion: app.getVersion() });
    showMain();
    // The box stays on top of the window it just brought back.
    box.focus();
  }

  /** The user carries on with this version. Downloads go on in the background. */
  function stopUpdating(): void {
    updating = false;
    box.close();
    showMain();
  }

  /** Where an update the user started goes once a check has settled. */
  function advance(result: UpdateCheckResult | undefined): void {
    if (!updating) return;
    switch (flow.phase) {
      case 'ready':
        installNow();
        return;
      case 'downloading':
      case 'installing':
        syncBox();
        return;
      default:
        // Nothing to install after all, say a release that was pulled.
        if (result === 'current') stopUpdating();
        else boxFailed('check');
    }
  }

  function beginUpdating(): void {
    updating = true;
    box.show({ step: 'checking' });
    if (!win.isDestroyed()) win.hide();
  }

  function installNow(): void {
    if (flow.phase !== 'ready') return;
    const { version } = flow;
    flow = { phase: 'installing', version };
    log.info(`Installing ${version}`);
    syncBox();
    // So the next launch shows "Starting…", or says the install failed.
    relaunch.save({ version, at: Date.now() });
    // Mark as quitting BEFORE quitAndInstall. On macOS, Squirrel's native
    // quitAndInstall closes windows first, then fires before-quit — so the
    // close-to-tray handler must see this flag before the window close event.
    setQuitting(true);
    // Release the single-instance lock so the relaunched app can acquire it.
    // Without this, the new process sees the lock held by the dying old process
    // and immediately quits itself.
    app.releaseSingleInstanceLock();
    if (process.platform === 'darwin') {
      installTimer = setTimeout(() => {
        log.error(
          `Still running ${MAC_INSTALL_TIMEOUT_MS / 1000}s after Squirrel was asked to install ${version}`,
        );
        fail(new Error('The app did not quit to install'), 'Update failed.');
      }, MAC_INSTALL_TIMEOUT_MS);
    }
    try {
      // Install silently, then reopen the app: Windows' installer shows no
      // window of its own. macOS ignores both arguments.
      autoUpdater.quitAndInstall(true, true);
    } catch (err) {
      log.error(`quitAndInstall threw: ${describeError(err)}`);
      fail(err as Error, 'Update failed.');
    }
  }

  /** The app is staying after all: undo what installNow prepared. */
  function cancelInstall(): void {
    clearTimeout(installTimer);
    setQuitting(false);
    app.requestSingleInstanceLock();
    relaunch.save(null);
  }

  /** The release page in the browser, so a failed update is never a dead end. */
  function openRelease(): Promise<void> {
    return shell.openExternal(releaseUrl(offeredVersion));
  }

  // A page with unsaved changes (Settings) refuses to unload, which silently
  // stops the app quitting. The update closes it anyway.
  win.webContents.on('will-prevent-unload', (event) => {
    if (flow.phase === 'installing') event.preventDefault();
  });

  box.onAction((action) => {
    const step = box.state?.step;
    if (action === 'openRelease') {
      void openRelease();
    } else if (action === 'close' && step === 'starting') {
      box.close();
    } else if (action === 'continue' || action === 'close') {
      // Nothing stops an install that is under way.
      if (step !== 'installing') stopUpdating();
    } else if (step === 'failed') {
      // Try again: look again, download if needed, then install.
      beginUpdating();
      void serializedCheck().then(advance);
    }
  });

  // ── Serialized check guard ──────────────────────────────────────────

  let checkInFlight: Promise<UpdateCheckResult> | null = null;
  // What the last failed check threw, which electron-updater also emits.
  let checkError: unknown;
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
      checkError = err;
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
    flow = onOffered(flow, version, canInstall);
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
      manual: !canInstall,
    });

    if (flow.phase !== 'downloading') return;
    lastPercent = null;
    syncBox();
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
      lastPercent = Number.isFinite(progress.percent) ? progress.percent : null;
      syncBox();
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
    // The user is waiting on this download to install it.
    if (updating) installNow();
  }

  autoUpdater.on('update-downloaded', () => {
    // On macOS this also makes electron-updater hand the file to Squirrel.
    autoUpdater.autoInstallOnAppQuit = true;
    if (process.platform !== 'darwin') onInstallable();
    else {
      // Squirrel now takes the file, which can't be measured.
      lastPercent = null;
      syncBox();
    }
  });

  // On macOS the event above fires before Squirrel has the file. Restarting
  // then would do nothing, or go for an earlier update Squirrel has deleted.
  if (process.platform === 'darwin') {
    nativeUpdater.on('update-downloaded', onInstallable);
  }

  autoUpdater.on('error', (err: Error) => {
    log.error(`Updater error: ${describeError(err)}`);
    const message = 'Update failed. Will retry later.';
    if (!checkInFlight || flow.phase === 'downloading')
      return fail(err, message);
    // A failed check lands here too, but serializedCheck reports that.
    if (flow.phase !== 'installing') return;
    // update:install stops waiting for its check, so this may be the check's
    // error or the install's. electron-updater emits a failed check's error,
    // then rejects with that object, which reaches runCheck's catch through
    // promises only: by the next task, checkError says which. An install
    // that failed must not stay on "Installing".
    setTimeout(() => {
      if (err !== checkError && flow.phase === 'installing') fail(err, message);
    }, 0);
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

  ipcMain.handle('update:install', async (event) => {
    // Validate sender is the main window
    if (event.sender.id !== win.webContents.id) return;
    // Only install if downloaded and not already triggered
    if (flow.phase !== 'ready' || updating) return;
    beginUpdating();
    // A newer release may be out since the last check. If so it downloads now
    // and is installed in place of this one, instead of updating twice. A
    // failed or slow check doesn't hold up the update that is ready.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      serializedCheck(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), INSTALL_CHECK_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    advance(result);
  });

  // Opens the release page in the browser, so a failed update is never a dead
  // end. Takes no URL from the renderer: main picks the page.
  ipcMain.handle('update:openRelease', async (event) => {
    if (event.sender.id !== win.webContents.id) return;
    await openRelease();
  });

  // ── After an update relaunched the app ───────────────────────────────

  const pending = relaunch.take();
  if (pending) {
    const outcome = relaunchOutcome(pending, app.getVersion(), Date.now());
    if (outcome === 'started') {
      log.info(`Started after updating to ${pending.version}`);
      box.show({ step: 'starting' });
      const done = () => {
        clearTimeout(timer);
        if (box.state?.step === 'starting') box.close();
      };
      const timer = setTimeout(done, STARTING_TIMEOUT_MS);
      win.once('show', done);
    } else if (outcome === 'failed') {
      // The installer reopened this version (Windows does when it fails), or
      // the user did after an update that never happened.
      log.error(`Update to ${pending.version} did not install`);
      offeredVersion = pending.version;
      // The main window shows itself once loaded, as on any launch.
      box.show({
        step: 'failed',
        during: 'install',
        currentVersion: app.getVersion(),
      });
      win.once('show', () => box.focus());
    }
  }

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

  return () => box.state?.step !== 'failed' && box.focus();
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
