import { create } from '@bufbuild/protobuf';
import { Code, createClient } from '@connectrpc/connect';
import { AuthService } from '@meza/gen/meza/v1/auth_pb.ts';
import { UserSchema } from '@meza/gen/meza/v1/models_pb.ts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initTestAuth } from '../auth/test-store.ts';
import { toStoredUser } from './auth.ts';

// The outage of 2026-12-20: Redis and Postgres went away under open sessions.
// Each tab() is its own module graph; only storage is shared.
async function tab() {
  vi.resetModules();
  const { useAuthStore, hydrateAuth, boundOwner, detachAuth } = await import(
    '../store/auth.ts'
  );
  const { confirmSessionEnded, transport } = await import('./client.ts');
  await hydrateAuth();
  close.push(() => detachAuth(boundOwner()));
  return {
    login: (id: string) =>
      useAuthStore
        .getState()
        .setAuth(`${id}-a`, `${id}-r`, user(id), boundOwner()),
    auth: useAuthStore.getState,
    socketEnded: () => {
      const { owner, pairRevision } = useAuthStore.getState();
      confirmSessionEnded({ owner: owner as string, pairRevision });
    },
    devices: () => createClient(AuthService, transport).listDevices({}),
  };
}
/** Ends each test's tabs, which would otherwise go on retrying into the next. */
const close: Array<() => void> = [];
const user = (id: string) => toStoredUser(create(UserSchema, { id }));
const storage = new Map<string, string>();
const reply = (status: number, code: string) =>
  Response.json({ code }, { status });

/** A server with one valid pair, whose refresh can be made to fail. */
const server = {
  live: 'first',
  next: 'second',
  refreshes: 0,
  broken: null as null | (() => Promise<Response>),
};
const rpc = vi.fn(async (url: unknown, init?: RequestInit) => {
  if (String(url).endsWith('/RefreshToken')) {
    server.refreshes++;
    if (server.broken) return server.broken();
    const { refreshToken: sent } = await new Response(init?.body).json();
    if (sent !== `${server.live}-r`) return reply(401, 'unauthenticated');
    server.live = server.next;
    return Response.json({
      accessToken: `${server.live}-a`,
      refreshToken: `${server.live}-r`,
    });
  }
  // first-a has expired.
  const bearer = new Headers(init?.headers).get('Authorization');
  return bearer === `Bearer ${server.live}-a` && bearer !== 'Bearer first-a'
    ? Response.json({})
    : reply(401, 'unauthenticated');
});

beforeEach(async () => {
  storage.clear();
  Object.assign(server, { live: 'first', refreshes: 0, broken: null });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  rpc.mockClear();
  vi.stubGlobal('fetch', rpc);
  await initTestAuth();
});
afterEach(() => {
  for (const end of close.splice(0)) end();
  vi.unstubAllGlobals();
});

const failures = {
  unavailable: async () => reply(503, 'unavailable'),
  internal: async () => reply(500, 'internal'),
  'rate limited': async () => reply(429, 'resource_exhausted'),
  'network error': async () => {
    throw new TypeError('Failed to fetch');
  },
  'proxy error page': async () =>
    new Response('<h1>Bad gateway</h1>', {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
    }),
  // A 401 the auth service didn't write, e.g. from a captive portal.
  'foreign 401': async () =>
    new Response('<h1>Sign in to WiFi</h1>', {
      status: 401,
      headers: { 'Content-Type': 'text/html' },
    }),
};

it.each(Object.entries(failures))(
  'keeps the session when the refresh fails: %s',
  async (_name, broken) => {
    const a = await tab();
    await a.login('first');
    storage.set('meza-mk', 'wrapped master key');
    server.broken = broken;
    await expect(a.devices()).rejects.toBeTruthy();
    expect(a.auth().isAuthenticated).toBe(true);
    expect(storage.get('meza-mk')).toBe('wrapped master key');
    // A reload during the outage restores the same login.
    expect((await tab()).auth().refreshToken === 'first-r').toBe(true);
  },
);

it('signs out when the server rejects the refresh token', async () => {
  const a = await tab();
  await a.login('first');
  storage.set('meza-mk', 'wrapped master key');
  server.broken = async () => reply(401, 'unauthenticated');
  await expect(a.devices()).rejects.toMatchObject({
    code: Code.Unauthenticated,
  });
  expect(a.auth().isAuthenticated).toBe(false);
  expect(storage.has('meza-mk')).toBe(false);
  expect((await tab()).auth().isAuthenticated).toBe(false);
});

// The gateway closed the socket because the device was signed out elsewhere.
it('signs out every window when the auth service confirms the session ended', async () => {
  const a = await tab();
  await a.login('first');
  const b = await tab();
  storage.set('meza-mk', 'wrapped master key');
  server.broken = async () => reply(401, 'unauthenticated');
  a.socketEnded();
  b.socketEnded();
  await vi.waitFor(() => {
    expect(a.auth().isAuthenticated).toBe(false);
    expect(b.auth().isAuthenticated).toBe(false);
  });
  expect(storage.has('meza-mk')).toBe(false);
  expect(server.refreshes).toBe(1);
});

it('stays signed in when the auth service does not confirm it', async () => {
  const a = await tab();
  await a.login('first');
  server.broken = failures.unavailable;
  a.socketEnded();
  await vi.waitFor(() => expect(server.refreshes).toBe(1));
  expect(a.auth().isAuthenticated).toBe(true);
  server.broken = null;
  await vi.waitFor(
    () => expect(a.auth().accessToken === 'second-a').toBe(true),
    { timeout: 4000 },
  );
});

it('tells the caller the server is unavailable, not that the session ended', async () => {
  const a = await tab();
  await a.login('first');
  server.broken = failures['network error'];
  await expect(a.devices()).rejects.toMatchObject({ code: Code.Unavailable });
});

it('recovers on its own, in every window, without signing in again', async () => {
  const a = await tab();
  await a.login('first');
  const b = await tab();
  server.broken = failures.unavailable;
  await Promise.allSettled([a.devices(), b.devices()]);
  server.broken = null;
  // No request asks for it: the retry is the client's own.
  await vi.waitFor(
    () => {
      expect(a.auth().accessToken === 'second-a').toBe(true);
      expect(b.auth().accessToken === 'second-a').toBe(true);
    },
    { timeout: 4000 },
  );
  await Promise.all([a.devices(), b.devices()]);
  expect(server.refreshes).toBe(2); // one failed, one worked
});

it('sends one refresh per retry however many requests and windows fail', async () => {
  const a = await tab();
  await a.login('first');
  const b = await tab();
  server.broken = failures.unavailable;
  for (let round = 0; round < 3; round++) {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => [a.devices(), b.devices()]).flat(),
    );
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
  }
  expect(server.refreshes).toBe(1);
});

it('frees windows waiting on an exchange that fails', async () => {
  const a = await tab();
  await a.login('first');
  const b = await tab();
  let fail!: (r: Response) => void;
  server.broken = () =>
    new Promise((resolve) => {
      fail = resolve;
    });
  const sending = a.devices().catch((e) => e);
  await vi.waitFor(() => expect(server.refreshes).toBe(1));
  const started = performance.now();
  const waiting = b.devices().catch((e) => e);
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
  fail(reply(503, 'unavailable'));
  expect(await sending).toMatchObject({ code: Code.Unavailable });
  expect(await waiting).toMatchObject({ code: Code.Unavailable });
  expect(performance.now() - started).toBeLessThan(1000); // not its 5 s limit
  expect(b.auth().isAuthenticated).toBe(true);
});

it('gives up on a refresh that never answers, and keeps the session', async () => {
  const a = await tab();
  await a.login('first');
  server.broken = () => new Promise(() => {});
  const real = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', ((fn: () => void, ms?: number) =>
    real(fn, ms === 30_000 ? 20 : ms)) as typeof setTimeout);
  rpc.mockImplementationOnce(async () => reply(401, 'unauthenticated'));
  rpc.mockImplementationOnce(
    (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason),
        );
      }),
  );
  await expect(a.devices()).rejects.toMatchObject({ code: Code.Unavailable });
  expect(a.auth().isAuthenticated).toBe(true);
});
