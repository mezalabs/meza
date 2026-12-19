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
vi.mock('./updaterLog.js', async (original) => ({
  ...(await original<typeof import('./updaterLog.js')>()),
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
let sent: Array<{ state: string }>;
const userCheck = () =>
  mocks.handlers.get('update:check')?.({ sender: { id: 1 } });
const states = () => sent.map((s) => s.state);

function finds(version: string) {
  updater.checkForUpdates.mockImplementation(async () => {
    updater.emit('update-available', { version });
    return { isUpdateAvailable: true };
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  setPlatform('win32');
  updater = new FakeUpdater();
  mocks.updater = updater;
  sent = [];
  // Electron adds this to process.
  Object.assign(process, { getSystemVersion: () => 'test' });
  const { initAutoUpdater } = await import('./updater.js');
  initAutoUpdater({
    isDestroyed: () => false,
    webContents: {
      id: 1,
      send: (_channel: string, status: { state: string }) => sent.push(status),
    },
  } as never);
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
