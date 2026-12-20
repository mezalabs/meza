import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

class FakeUpdater extends EventEmitter {
  checkForUpdates = vi.fn<() => Promise<unknown>>();
  downloadUpdate = vi.fn(async () => []);
  quitAndInstall = vi.fn();
}

const platform = process.platform;
const setPlatform = (value: string) =>
  Object.defineProperty(process, 'platform', { value });

let updater: FakeUpdater;
let win: EventEmitter;
let sent: Array<{ state: string }>;
const invoke = (channel: string, senderId = 1) =>
  mocks.handlers.get(channel)?.({ sender: { id: senderId } });
const userCheck = () => invoke('update:check');
const install = () => invoke('update:install');
const isQuitting = () =>
  (globalThis as Record<string, unknown>).__mezaIsQuitting;
const states = () => sent.map((s) => s.state);

function finds(version: string) {
  updater.checkForUpdates.mockImplementation(async () => {
    updater.emit('update-available', { version });
    return { isUpdateAvailable: true };
  });
}

// Electron adds this to process.
Object.assign(process, { getSystemVersion: () => 'test' });

async function start(os: string) {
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
    isDestroyed: () => false,
    webContents: {
      id: 1,
      send: (_channel: string, status: { state: string }) => sent.push(status),
    },
  });
  initAutoUpdater(win as never);
}

async function ready(version: string) {
  finds(version);
  await userCheck();
  updater.emit('update-downloaded');
}

beforeEach(async () => {
  vi.useFakeTimers();
  await start('win32');
});
afterEach(() => {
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
    setPlatform('linux');
    finds('0.4.18');
    expect(await userCheck()).toBe('available');
    expect(sent.at(-1)).toMatchObject({
      state: 'available',
      releaseUrl:
        'https://github.com/mezalabs/meza/releases/tag/desktop-v0.4.18',
    });
    expect(updater.downloadUpdate).not.toHaveBeenCalled();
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
    updater.emit('update-downloaded');
    expect(sent.at(-1)).toMatchObject({ state: 'ready', version: '0.4.19' });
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
