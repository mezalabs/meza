import { afterEach, expect, it, vi } from 'vitest';
import { clearAllDeliveredNotifications } from './notifications-cleanup.ts';

vi.mock('@meza/core', () => ({ isCapacitor: () => false }));
afterEach(() => vi.unstubAllGlobals());
it.each([false, true])(
  'delayed device cleanup checks its boundary before closing: %s',
  async (owned) => {
    const close = vi.fn();
    let release!: () => void;
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const getNotifications = vi.fn(async () => {
      await pending;
      return [{ close }];
    });
    vi.stubGlobal('navigator', {
      serviceWorker: { ready: Promise.resolve({ getNotifications }) },
    });
    let current = true;
    const cleanup = clearAllDeliveredNotifications(async () => current);
    await vi.waitFor(() => expect(getNotifications).toHaveBeenCalledOnce());
    current = owned;
    release();
    await cleanup;
    expect(close).toHaveBeenCalledTimes(owned ? 1 : 0);
  },
);
