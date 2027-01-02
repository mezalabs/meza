import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isQuitting, setQuitting } from './quitting.js';
import type { BoxAction, BoxState, PendingRelaunch } from './updateBox.js';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown) => unknown>(),
  updater: null as unknown,
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: {
      getPath: () => tmpdir(),
      getVersion: () => '0.4.17',
      requestSingleInstanceLock: vi.fn(),
      relaunch: vi.fn(),
      exit: vi.fn(),
      releaseSingleInstanceLock: vi.fn(),
    },
    autoUpdater: new EventEmitter(),
    ipcMain: {
      handle: (channel: string, handler: (event: unknown) => unknown) =>
        mocks.handlers.set(channel, handler),
    },
    powerMonitor: new EventEmitter(),
    shell: { openExternal: vi.fn() },
  };
});
vi.mock('electron-updater', () => ({
  default: {
    get autoUpdater() {
      return mocks.updater;
    },
  },
}));
vi.mock('./fileLog.js', async (original) => ({
  ...(await original<typeof import('./fileLog.js')>()),
  createFileLogger: () => ({
    info() {},
    warn() {},
    error() {},
    debug() {},
  }),
}));

class FakeBox {
  state: BoxState | null = null;
  shown: BoxState[] = [];
  act: (action: BoxAction | 'close') => void = () => {};
  show(state: BoxState) {
    this.state = state;
    this.shown.push(state);
  }
  close() {
    this.state = null;
  }
  focus() {
    return this.state !== null;
  }
  onAction(handler: (action: BoxAction | 'close') => void) {
    this.act = handler;
  }
  steps() {
    return this.shown.map((s) => s.step);
  }
}

class FakeUpdater extends EventEmitter {
  checkForUpdates = vi.fn<() => Promise<unknown>>();
  downloadUpdate = vi.fn(async () => []);
  quitAndInstall = vi.fn();
}

const platform = process.platform;
const setPlatform = (value: string) =>
  Object.defineProperty(process, 'platform', { value });

let updater: FakeUpdater;
let box: FakeBox;
let focusUpdate: () => boolean;
const relaunch = {
  pending: null as PendingRelaunch | null,
  save(pending: PendingRelaunch | null) {
    relaunch.pending = pending;
  },
  take() {
    const { pending } = relaunch;
    relaunch.pending = null;
    return pending;
  },
};
let win: EventEmitter & {
  visible: boolean;
  destroyed: boolean;
  webContents: EventEmitter;
};
let sent: Array<{ state: string }>;
const invoke = (channel: string, senderId = 1) =>
  mocks.handlers.get(channel)?.({ sender: { id: senderId } });
const userCheck = () => invoke('update:check');
const install = () => invoke('update:install');
const states = () => sent.map((s) => s.state);

function finds(version: string) {
  updater.checkForUpdates.mockImplementation(async () => {
    updater.emit('update-available', { version });
    return { isUpdateAvailable: true };
  });
}

// Electron adds this to process.
Object.assign(process, { getSystemVersion: () => 'test' });

async function start(os: string, pending: PendingRelaunch | null = null) {
  vi.resetModules();
  setPlatform(os);
  updater = new FakeUpdater();
  mocks.updater = updater;
  sent = [];
  // The electron mock outlives resetModules; drop earlier tests' listeners.
  const electron = await import('electron');
  electron.powerMonitor.removeAllListeners();
  electron.autoUpdater.removeAllListeners();
  const { initAutoUpdater } = await import('./updater.js');
  win = Object.assign(new EventEmitter(), {
    visible: true,
    destroyed: false,
    isDestroyed: () => win.destroyed,
    show() {
      win.visible = true;
    },
    hide() {
      win.visible = false;
    },
    webContents: Object.assign(new EventEmitter(), {
      id: 1,
      send: (_channel: string, status: { state: string }) => sent.push(status),
    }),
  });
  box = new FakeBox();
  relaunch.pending = pending;
  focusUpdate = initAutoUpdater(win as never, box as never, relaunch);
}

async function ready(version: string) {
  finds(version);
  await userCheck();
  updater.emit('update-downloaded');
}

beforeEach(async () => {
  vi.useFakeTimers();
  await start('win32');
  setQuitting(false);
});
afterEach(() => {
  delete process.env.APPIMAGE;
  setPlatform(platform);
  vi.useRealTimers();
});

describe('a check the user starts', () => {
  it('reports that there is nothing new', async () => {
    updater.checkForUpdates.mockImplementation(async () => {
      updater.emit('update-not-available');
      return { isUpdateAvailable: false };
    });
    expect(await userCheck()).toBe('current');
    expect(states()).toEqual(['checking', 'idle']);
  });

  it('reports a network error, while the status stays quiet', async () => {
    updater.checkForUpdates.mockRejectedValue(
      new Error('net::ERR_INTERNET_DISCONNECTED'),
    );
    expect(await userCheck()).toBe('failed');
    expect(states()).toEqual(['checking', 'idle']);
  });

  it('marks any other failure as a failed check', async () => {
    updater.checkForUpdates.mockRejectedValue(new Error('bad feed'));
    expect(await userCheck()).toBe('failed');
    expect(sent.at(-1)).toMatchObject({ state: 'error', during: 'check' });
  });

  it('does not stay "checking" when the updater is off', async () => {
    updater.checkForUpdates.mockResolvedValue(null);
    expect(await userCheck()).toBe('failed');
    expect(states()).toEqual(['checking', 'idle']);
  });

  it('shares a background check that is already running', async () => {
    let fail: (err: Error) => void = () => {};
    updater.checkForUpdates.mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const result = userCheck();
    fail(new Error('net::ERR_FAILED'));
    expect(await result).toBe('failed');
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('is skipped while an update downloads', async () => {
    finds('0.4.18');
    expect(await userCheck()).toBe('available');
    expect(await userCheck()).toBe('available');
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('leaves a ready update on offer when the check fails', async () => {
    finds('0.4.18');
    await userCheck();
    updater.emit('update-downloaded');
    expect(sent.at(-1)).toMatchObject({ state: 'ready', version: '0.4.18' });
    updater.checkForUpdates.mockRejectedValue(new Error('net::ERR_FAILED'));
    expect(await userCheck()).toBe('failed');
    expect(sent.at(-1)).toMatchObject({ state: 'ready' });
  });

  it('only announces the update on Linux', async () => {
    await start('linux');
    finds('0.4.18');
    expect(await userCheck()).toBe('available');
    expect(sent.at(-1)).toMatchObject({
      state: 'available',
      releaseUrl:
        'https://github.com/mezalabs/meza/releases/tag/desktop-v0.4.18',
      manual: true,
    });
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('never replaces a running AppImage', async () => {
    process.env.APPIMAGE = '/home/u/Meza-0.4.17-linux-x86_64.AppImage';
    await start('linux');
    finds('0.4.18');
    await userCheck();
    await install();
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(box.state).toBeNull();
  });

  it('says it installs in-app on macOS and Windows', async () => {
    finds('0.4.18');
    await userCheck();
    expect(sent).toContainEqual(
      expect.objectContaining({ state: 'available', manual: false }),
    );
  });
});

describe('the updater configuration', () => {
  it('never downloads unasked, downgrades or takes prereleases', () => {
    expect(updater).toMatchObject({
      autoDownload: false,
      allowDowngrade: false,
      allowPrerelease: false,
      autoInstallOnAppQuit: true,
    });
  });
});

describe('background checks', () => {
  const hour = 60 * 60 * 1000;
  const tick = 5 * 60 * 1000; // an hourly check lands on the next tick
  const calls = () => updater.checkForUpdates.mock.calls.length;
  beforeEach(() => {
    updater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: false });
  });

  it('start 10s after launch, then run hourly', async () => {
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(3 * (hour + tick));
    expect(calls()).toBe(4);
  });

  it('retry a failed check on the next tick, then go back to hourly', async () => {
    updater.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_FAILED'));
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(tick);
    expect(calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(hour - tick);
    expect(calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(2 * tick);
    expect(calls()).toBe(3);
  });

  it('keep checking when the clock is set back', async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    vi.setSystemTime(Date.now() - 24 * hour);
    await vi.advanceTimersByTimeAsync(tick);
    expect(calls()).toBe(2);
  });

  it('retry soon when a check on focus finds the network still down', async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    vi.setSystemTime(Date.now() + 3 * hour); // woke from sleep
    updater.checkForUpdates.mockRejectedValueOnce(
      new Error('net::ERR_NETWORK_CHANGED'),
    );
    win.emit('focus');
    await vi.advanceTimersByTimeAsync(tick);
    expect(calls()).toBe(3);
  });

  it('keep running when the computer sleeps and never says it woke', async () => {
    const { powerMonitor } = await import('electron');
    await vi.advanceTimersByTimeAsync(10_000);
    powerMonitor.emit('suspend');
    await vi.advanceTimersByTimeAsync(2 * (hour + tick));
    expect(calls()).toBe(3);
  });

  it('catch up by the wall clock when timers stalled in sleep', async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    // Asleep for 3 hours: the clock moves, no timer fires.
    vi.setSystemTime(Date.now() + 3 * hour);
    await vi.advanceTimersByTimeAsync(tick);
    expect(calls()).toBe(2);
  });

  it.each([
    ['waking', 'resume'],
    ['unlocking', 'unlock-screen'],
  ])(
    'check 5s after %s once the last check is an hour old',
    async (_, event) => {
      const { powerMonitor } = await import('electron');
      await vi.advanceTimersByTimeAsync(10_000);
      powerMonitor.emit(event);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls()).toBe(1); // checked 5s ago
      vi.setSystemTime(Date.now() + hour);
      powerMonitor.emit(event);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls()).toBe(2);
    },
  );

  it('check when the window gains focus and the last check is an hour old', async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    win.emit('focus');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
    vi.setSystemTime(Date.now() + hour);
    win.emit('focus');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(2);
  });

  it('count a check the user asked for', async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(hour - 60_000);
    await userCheck();
    expect(calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(calls()).toBe(2);
  });
});

describe('installing', () => {
  it('downloads, then installs silently and reopens on "Restart to update"', async () => {
    const { app } = await import('electron');
    await ready('0.4.18');
    expect(states()).toEqual(['checking', 'available', 'ready']);
    await install();
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true);
    expect(app.releaseSingleInstanceLock).toHaveBeenCalled();
    expect(isQuitting()).toBe(true);
  });

  it('installs a newer release found when the user restarts', async () => {
    await ready('0.4.18');
    finds('0.4.19');
    const installing = install();
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2);
    await installing;
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    updater.emit('download-progress', { percent: 40 });
    expect(box.state).toEqual({
      step: 'downloading',
      version: '0.4.19',
      percent: 40,
    });
    updater.emit('update-downloaded');
    expect(sent.at(-1)).toMatchObject({ state: 'ready', version: '0.4.19' });
    // The user already asked: no second click.
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(box.state).toEqual({ step: 'installing', version: '0.4.19' });
  });

  it('installs when the check before it fails', async () => {
    await ready('0.4.18');
    updater.checkForUpdates.mockRejectedValue(new Error('bad feed'));
    await install();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('waits at most 5s for a hanging check before installing', async () => {
    await ready('0.4.18');
    updater.checkForUpdates.mockReturnValue(new Promise(() => {}));
    const installing = install();
    await vi.advanceTimersByTimeAsync(5_000);
    await installing;
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true);
  });

  it('ignores a request from another page', async () => {
    await ready('0.4.18');
    await invoke('update:install', 2);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('offers the update again after a failed download', async () => {
    finds('0.4.18');
    await userCheck();
    updater.emit('error', new Error('sha512 checksum mismatch'));
    expect(sent.at(-1)).toMatchObject({ state: 'error' });
    expect(await userCheck()).toBe('available');
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('keeps the app open and the update on offer when the install fails', async () => {
    const { app } = await import('electron');
    await ready('0.4.18');
    await install();
    updater.emit('error', new Error('installer exited with 1'));
    expect(app.requestSingleInstanceLock).toHaveBeenCalled();
    expect(isQuitting()).toBe(false);
    expect(await userCheck()).toBe('available');
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('says a failed install failed while the check before it still runs', async () => {
    await ready('0.4.18');
    let failCheck: (err: Error) => void = () => {};
    updater.checkForUpdates.mockReturnValue(
      new Promise((_, reject) => {
        failCheck = reject;
      }),
    );
    const installing = install();
    await vi.advanceTimersByTimeAsync(5_000);
    await installing;
    expect(box.state).toMatchObject({ step: 'installing' });
    updater.emit('error', new Error('installer exited with 1'));
    // The check's own failure comes later, and is not the install's.
    const checkErr = new Error('bad feed');
    updater.emit('error', checkErr);
    failCheck(checkErr);
    await vi.advanceTimersByTimeAsync(0);
    expect(box.state).toMatchObject({ step: 'failed', during: 'install' });
    expect(isQuitting()).toBe(false);
    expect(win.visible).toBe(true);
  });

  it('says a failed install failed while the check before it hangs', async () => {
    await ready('0.4.18');
    updater.checkForUpdates.mockReturnValue(new Promise(() => {}));
    const installing = install();
    await vi.advanceTimersByTimeAsync(5_000);
    await installing;
    updater.emit('error', new Error('installer exited with 1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(box.state).toMatchObject({ step: 'failed', during: 'install' });
    expect(isQuitting()).toBe(false);
  });

  it('goes on installing when only the check before it fails', async () => {
    await ready('0.4.18');
    let failCheck: (err: Error) => void = () => {};
    updater.checkForUpdates.mockReturnValue(
      new Promise((_, reject) => {
        failCheck = reject;
      }),
    );
    const installing = install();
    await vi.advanceTimersByTimeAsync(5_000);
    await installing;
    // electron-updater emits a failed check's error, then rejects with it.
    const checkErr = new Error('bad feed');
    updater.emit('error', checkErr);
    failCheck(checkErr);
    await vi.advanceTimersByTimeAsync(0);
    expect(box.state).toMatchObject({ step: 'installing' });
    expect(isQuitting()).toBe(true);
  });

  it('on macOS, is ready only once Squirrel has the file', async () => {
    await start('darwin');
    const { autoUpdater: squirrel } = await import('electron');
    finds('0.4.18');
    await userCheck();
    updater.emit('update-downloaded');
    expect(sent.at(-1)).toMatchObject({ state: 'available' });
    squirrel.emit('update-downloaded');
    expect(sent.at(-1)).toMatchObject({ state: 'ready', version: '0.4.18' });
  });
});

describe('the updating box', () => {
  it('shows each step from "Restart to update" to quitting, over a hidden window', async () => {
    await ready('0.4.18');
    expect(box.state).toBeNull();
    await install();
    expect(box.steps()).toEqual(['checking', 'installing']);
    expect(win.visible).toBe(false);
    expect(relaunch.pending).toMatchObject({ version: '0.4.18' });
    expect(isQuitting()).toBe(true);
  });

  it('says a failed install failed, and brings the app back', async () => {
    const { app } = await import('electron');
    await ready('0.4.18');
    await install();
    updater.emit('error', new Error('installer exited with 1'));
    expect(box.state).toEqual({
      step: 'failed',
      during: 'install',
      currentVersion: '0.4.17',
    });
    expect(win.visible).toBe(true);
    expect(relaunch.pending).toBeNull();
    expect(isQuitting()).toBe(false);
    expect(app.requestSingleInstanceLock).toHaveBeenCalled();
  });

  it('says a failed download failed, even one the network broke', async () => {
    await ready('0.4.18');
    finds('0.4.19');
    await install();
    updater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
    expect(box.state).toMatchObject({ step: 'failed', during: 'download' });
    // The banner stays quiet about network errors, as before.
    expect(sent.at(-1)).toEqual({ state: 'idle' });
  });

  it('installs nothing the user did not ask for after a failure', async () => {
    await ready('0.4.18');
    finds('0.4.19');
    await install();
    updater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
    // A background check downloads the update again while the box says why.
    await userCheck();
    updater.emit('update-downloaded');
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(box.state).toMatchObject({ step: 'failed', during: 'download' });
    expect(focusUpdate()).toBe(false);
    // "Restart to update" in the banner still works.
    await install();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('tries again from a failure: checks, downloads, installs', async () => {
    await ready('0.4.18');
    finds('0.4.19');
    await install();
    updater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
    box.act('retry');
    await vi.advanceTimersByTimeAsync(0);
    expect(win.visible).toBe(false);
    expect(box.state).toMatchObject({ step: 'downloading', version: '0.4.19' });
    updater.emit('update-downloaded');
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(box.state).toEqual({ step: 'installing', version: '0.4.19' });
  });

  it('says a failed check failed when trying again', async () => {
    await ready('0.4.18');
    finds('0.4.19');
    await install();
    updater.emit('error', new Error('sha512 checksum mismatch'));
    updater.checkForUpdates.mockRejectedValue(
      new Error('net::ERR_INTERNET_DISCONNECTED'),
    );
    box.act('retry');
    await vi.advanceTimersByTimeAsync(0);
    expect(box.state).toMatchObject({ step: 'failed', during: 'check' });
  });

  it('closes when the user carries on with this version', async () => {
    await ready('0.4.18');
    finds('0.4.19');
    await install();
    updater.emit('error', new Error('sha512 checksum mismatch'));
    box.act('continue');
    expect(box.state).toBeNull();
    expect(win.visible).toBe(true);
    // A later download is the banner's again, not a restart.
    await userCheck();
    updater.emit('update-downloaded');
    expect(sent.at(-1)).toMatchObject({ state: 'ready', version: '0.4.19' });
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('treats closing the window as carrying on, except while installing', async () => {
    await ready('0.4.18');
    finds('0.4.19');
    await install();
    box.act('close');
    expect(box.state).toBeNull();
    expect(win.visible).toBe(true);
    await start('win32');
    await ready('0.4.18');
    await install();
    box.act('close');
    expect(box.state).toMatchObject({ step: 'installing' });
  });

  it('is brought forward in place of the window while an update runs', async () => {
    expect(focusUpdate()).toBe(false);
    await ready('0.4.18');
    await install();
    expect(focusUpdate()).toBe(true);
  });

  it('opens the release page', async () => {
    const { shell } = await import('electron');
    await ready('0.4.18');
    box.act('openRelease');
    expect(shell.openExternal).toHaveBeenCalledWith(
      'https://github.com/mezalabs/meza/releases/tag/desktop-v0.4.18',
    );
  });

  it('overrides a page that refuses to unload, only while installing', async () => {
    const event = { preventDefault: vi.fn() };
    win.webContents.emit('will-prevent-unload', event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    await ready('0.4.18');
    await install();
    win.webContents.emit('will-prevent-unload', event);
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it('on macOS, says the install failed when the app does not quit', async () => {
    const { app } = await import('electron');
    vi.mocked(app.relaunch).mockClear();
    vi.mocked(app.exit).mockClear();
    await start('darwin');
    const { autoUpdater: squirrel } = await import('electron');
    finds('0.4.18');
    await userCheck();
    updater.emit('update-downloaded');
    squirrel.emit('update-downloaded');
    await install();
    expect(box.state).toMatchObject({ step: 'installing' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(box.state).toMatchObject({ step: 'failed', during: 'install' });
    expect(isQuitting()).toBe(false);
    expect(win.visible).toBe(true);
    expect(relaunch.pending).toBeNull();
    expect(app.exit).not.toHaveBeenCalled();
    expect(app.relaunch).not.toHaveBeenCalled();
  });

  it('on macOS, exits without relaunching when the install stalls after closing the windows', async () => {
    const { app } = await import('electron');
    vi.mocked(app.relaunch).mockClear();
    vi.mocked(app.exit).mockClear();
    await start('darwin');
    const { autoUpdater: squirrel } = await import('electron');
    finds('0.4.18');
    await userCheck();
    updater.emit('update-downloaded');
    squirrel.emit('update-downloaded');
    await install();
    win.destroyed = true; // Squirrel closed it
    await vi.advanceTimersByTimeAsync(29_999);
    expect(app.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // Exiting lets ShipIt swap the bundle and reopen it; starting the old
    // bundle ourselves would race that.
    expect(app.exit).toHaveBeenCalledWith(0);
    expect(app.relaunch).not.toHaveBeenCalled();
    // Still set, so a launch of the old version says the install failed.
    expect(relaunch.pending).toMatchObject({ version: '0.4.18' });
    expect(box.state).toMatchObject({ step: 'installing' });
  });

  it('on macOS, exits when Squirrel fails after closing the windows', async () => {
    const { app } = await import('electron');
    vi.mocked(app.relaunch).mockClear();
    vi.mocked(app.exit).mockClear();
    await start('darwin');
    const { autoUpdater: squirrel } = await import('electron');
    finds('0.4.18');
    await userCheck();
    updater.emit('update-downloaded');
    squirrel.emit('update-downloaded');
    await install();
    win.destroyed = true; // Squirrel closed it
    updater.emit('error', new Error('Squirrel could not install'));
    // No window to go back to: a "failed" box over nothing would leave the
    // app running with no window once the user carries on.
    expect(app.exit).toHaveBeenCalledWith(0);
    expect(app.relaunch).not.toHaveBeenCalled();
    expect(relaunch.pending).toMatchObject({ version: '0.4.18' });
    expect(box.state).toMatchObject({ step: 'installing' });
  });

  it('shows "Starting…" after an update until the window shows', async () => {
    await start('win32', { version: '0.4.17', at: Date.now() - 20_000 });
    expect(box.state).toEqual({ step: 'starting' });
    expect(relaunch.pending).toBeNull();
    win.emit('show');
    expect(box.state).toBeNull();
  });

  it('closes "Starting…" after 30s if the window never shows', async () => {
    await start('win32', { version: '0.4.17', at: Date.now() });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(box.state).toBeNull();
  });

  it('says the update failed when the old version opens again', async () => {
    await start('win32', { version: '0.4.18', at: Date.now() - 20_000 });
    expect(box.state).toEqual({
      step: 'failed',
      during: 'install',
      currentVersion: '0.4.17',
    });
    finds('0.4.18');
    box.act('retry');
    await vi.advanceTimersByTimeAsync(0);
    updater.emit('update-downloaded');
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('ignores an update the app quit for long ago', async () => {
    await start('win32', { version: '0.4.18', at: Date.now() - 86_400_000 });
    expect(box.state).toBeNull();
  });
});
