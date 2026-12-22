import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../store/auth.ts';
import { startPushRegistration, unsubscribePush } from './push-manager.ts';
import type { PushAdapter, PushSubscriptionDetails } from './types.ts';

// Readiness with the session module's semantics: listeners fire once on
// ready, and teardown drops the ones still pending.
const session = vi.hoisted(() => ({
  ready: false,
  listeners: [] as Array<() => void>,
}));
vi.mock('../crypto/session.ts', () => ({
  isSessionReady: () => session.ready,
  onSessionReady: (cb: () => void) => {
    if (session.ready) cb();
    else session.listeners.push(cb);
    return () => {};
  },
}));

const registerDevice = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('@connectrpc/connect', () => ({
  createClient: () => ({ registerDevice }),
}));
vi.mock('../api/client.ts', () => ({ transport: {} }));

const DETAILS: PushSubscriptionDetails = {
  pushEndpoint: 'https://push.example/1',
  pushP256dh: 'p256dh',
  pushAuth: 'auth',
  pushToken: '',
};

function signIn(owner: string) {
  useAuthStore.setState({ isAuthenticated: true, owner });
}
function becomeReady() {
  session.ready = true;
  for (const cb of session.listeners.splice(0)) cb();
}
/** Sign out as main.tsx does: auth drops, then the session is torn down. */
function signOut() {
  useAuthStore.setState({ isAuthenticated: false });
  session.ready = false;
  session.listeners.length = 0;
}

function adapter(subscribe = async () => DETAILS): PushAdapter {
  return { platform: 'web', subscribe: vi.fn(subscribe), unsubscribe: vi.fn() };
}
/** An adapter whose permission prompt stays open until the test answers it. */
function promptingAdapter() {
  const grants: Array<(d: PushSubscriptionDetails) => void> = [];
  const a = adapter(
    () => new Promise<PushSubscriptionDetails>((r) => grants.push(r)),
  );
  return { a, grants };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const stops: Array<() => void> = [];
function start(a: PushAdapter) {
  stops.push(startPushRegistration(a));
}

beforeEach(() => {
  useAuthStore.setState({ isAuthenticated: false, owner: null });
  session.ready = false;
  session.listeners.length = 0;
  registerDevice.mockClear();
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe('startPushRegistration', () => {
  it('does not register on the auth commit before the session is ready', async () => {
    const a = adapter();
    start(a);
    signIn('A');
    await flush();
    expect(a.subscribe).not.toHaveBeenCalled();
    expect(registerDevice).not.toHaveBeenCalled();
  });

  it('registers once after the session becomes ready', async () => {
    start(adapter());
    signIn('A');
    becomeReady();
    await flush();
    expect(registerDevice).toHaveBeenCalledTimes(1);
    expect(registerDevice).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: 'web',
        pushEndpoint: DETAILS.pushEndpoint,
      }),
    );
  });

  it('waits for readiness when already signed in at load', async () => {
    signIn('A');
    start(adapter());
    await flush();
    expect(registerDevice).not.toHaveBeenCalled();
    becomeReady();
    await flush();
    expect(registerDevice).toHaveBeenCalledTimes(1);
  });

  it('never registers when bootstrap fails and the tab is signed out', async () => {
    signIn('A');
    const a = adapter();
    start(a);
    signOut();
    becomeReady();
    await flush();
    expect(a.subscribe).not.toHaveBeenCalled();
    expect(registerDevice).not.toHaveBeenCalled();
  });

  it('drops the registration when the account changes during subscribe', async () => {
    const { a, grants } = promptingAdapter();
    start(a);
    signIn('A');
    becomeReady();
    await flush();

    // A's permission prompt is still open while A logs out and B logs in.
    signOut();
    signIn('B');
    becomeReady();
    await flush();
    expect(grants).toHaveLength(2);

    grants[0]?.(DETAILS); // A's prompt resolves while B is signed in.
    await flush();
    expect(registerDevice).not.toHaveBeenCalled();

    grants[1]?.(DETAILS); // B's own registration proceeds.
    await flush();
    expect(registerDevice).toHaveBeenCalledTimes(1);
  });

  it('drops the registration when signed out during subscribe', async () => {
    const { a, grants } = promptingAdapter();
    start(a);
    signIn('A');
    becomeReady();
    await flush();
    signOut();
    grants[0]?.(DETAILS);
    await flush();
    expect(registerDevice).not.toHaveBeenCalled();
  });
});

describe('unsubscribePush', () => {
  it('unsubscribes the registered adapter', async () => {
    const a = adapter();
    start(a);
    await unsubscribePush(1_000);
    expect(a.unsubscribe).toHaveBeenCalledOnce();
  });

  it('swallows adapter errors', async () => {
    const a = adapter();
    a.unsubscribe = vi.fn(async () => {
      throw new Error('push service down');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    start(a);
    await expect(unsubscribePush(1_000)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('gives up on a push service that does not answer', async () => {
    const a = adapter();
    a.unsubscribe = vi.fn(() => new Promise<void>(() => {}));
    start(a);
    await expect(unsubscribePush(10)).resolves.toBeUndefined();
  });
});
