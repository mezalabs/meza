import type { UpdateStatus } from '@meza/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useUpdateStore } from './updates.ts';

const store = () => useUpdateStore.getState();
const downloading: UpdateStatus = {
  state: 'downloading',
  version: '0.4.18',
  urgency: 'patch',
  percent: 1,
};

function stubCheck(check: () => Promise<unknown>) {
  vi.stubGlobal('window', { electronAPI: { updates: { check } } });
}

beforeEach(() => {
  useUpdateStore.setState(useUpdateStore.getInitialState(), true);
});
afterEach(() => vi.unstubAllGlobals());

describe('checkForUpdates', () => {
  it('is pending until the desktop app answers, and runs once', async () => {
    let answer: (result: string) => void = () => {};
    const check = vi.fn(() => new Promise((r) => (answer = r)));
    stubCheck(check);
    const done = store().checkForUpdates();
    void store().checkForUpdates();
    expect(store().userCheck).toBe('pending');
    expect(check).toHaveBeenCalledTimes(1);
    // Its own "checking" status must not reset it.
    store().setStatus({ state: 'checking' });
    expect(store().userCheck).toBe('pending');
    answer('failed');
    await done;
    expect(store().userCheck).toBe('failed');
  });

  it('does not claim "up to date" for a desktop app that reports nothing', async () => {
    stubCheck(async () => undefined);
    await store().checkForUpdates();
    expect(store().userCheck).toBe('unknown');
  });

  it('goes by the status when such an app found an update', async () => {
    stubCheck(async () => store().setStatus(downloading));
    await store().checkForUpdates();
    expect(store().userCheck).toBe('available');
  });

  it('goes by the status when the check of such an app failed', async () => {
    stubCheck(async () => store().setStatus({ state: 'error', message: 'x' }));
    await store().checkForUpdates();
    expect(store().userCheck).toBe('failed');
  });

  it('fails when the app has no updater', async () => {
    stubCheck(() => Promise.reject(new Error('No handler registered')));
    await store().checkForUpdates();
    expect(store().userCheck).toBe('failed');
    vi.stubGlobal('window', { electronAPI: {} });
    await store().checkForUpdates();
    expect(store().userCheck).toBe('failed');
  });
});

describe('how long a result lasts', () => {
  it('ends when a background check starts', () => {
    useUpdateStore.setState({ userCheck: 'current' });
    store().setStatus({ state: 'checking' });
    expect(store().userCheck).toBe('none');
  });

  it('ends when the About page closes, unless the check is still running', () => {
    store().setAboutOpen(true);
    useUpdateStore.setState({ userCheck: 'pending' });
    store().setAboutOpen(false);
    expect(store().userCheck).toBe('pending');
    useUpdateStore.setState({ userCheck: 'current' });
    store().setAboutOpen(true);
    expect(store().userCheck).toBe('current');
    store().setAboutOpen(false);
    expect(store().userCheck).toBe('none');
  });
});

describe('installsInApp', () => {
  const available = (manual?: boolean): UpdateStatus => ({
    state: 'available',
    version: '0.4.18',
    urgency: 'major',
    releaseUrl: 'https://github.com/mezalabs/meza/releases',
    ...(manual === undefined ? {} : { manual }),
  });

  it('follows what the desktop app says it can install', () => {
    expect(store().installsInApp).toBe(true); // tests run without Linux
    store().setStatus(available(true));
    expect(store().installsInApp).toBe(false);
    store().setStatus({ state: 'idle' });
    expect(store().installsInApp).toBe(false);
    store().setStatus(available(false));
    expect(store().installsInApp).toBe(true);
  });

  it('counts a download as installing in-app, such as a Linux AppImage', () => {
    store().setStatus(available(true));
    store().setStatus(downloading);
    expect(store().installsInApp).toBe(true);
  });

  it('assumes an older desktop app installs everywhere but Linux', () => {
    store().setStatus(available());
    expect(store().installsInApp).toBe(true);
  });
});
