import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initTestAuth } from '../auth/test-store.ts';
import { boundOwner, repository, useAuthStore } from '../store/auth.ts';
import { useFederationStore } from '../store/federation.ts';
import { federationJoin, recoverLegacySpoke } from './federation.ts';

const a = 'https://first.invalid',
  b = 'https://second.invalid',
  fresh = 'https://new.invalid';
const rpc = vi.fn<typeof fetch>();
function token(sub: string, iss: string, refresh: boolean) {
  const claims = {
    sub,
    iss,
    device_id: iss ? 'federation_device' : 'home-device',
    exp: Math.floor(Date.now() / 1000) + 3600,
    typ: refresh ? 'refresh' : undefined,
    is_federated: iss ? true : undefined,
  };
  return `e30.${btoa(JSON.stringify(claims)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}.eA`;
}
// Exact v1 partialize at base: keyed by instanceUrl, no home principal,
// joinId, volatile connection state or reverse index, version outside state.
function baseEntry(instanceUrl: string, id: string) {
  return {
    instanceUrl,
    accessToken: token(id, instanceUrl, false),
    refreshToken: token(id, instanceUrl, true),
    serverId: `server-${id}`,
    shadowUserId: id,
  };
}
const first = baseEntry(a, 'one'),
  second = baseEntry(b, 'two');
const base = JSON.stringify({
  state: { spokes: { [a]: first, [b]: second } },
  version: 1,
});
const legacy = () => localStorage.getItem('meza:federation');
const active = () => useFederationStore.getState().spokes;
async function reauth(id: string) {
  const user = useAuthStore.getState().user;
  if (!user) throw new Error('Missing upgraded login');
  return useAuthStore
    .getState()
    .setAuth(`${id}-a`, `${id}-r`, { ...user, id }, boundOwner());
}
beforeEach(async () => {
  const slots = new Map([
    ['meza:access_token', token('alice', '', false)],
    ['meza:refresh_token', token('alice', '', true)],
    [
      'meza:user',
      JSON.stringify({ id: 'alice', username: 'alice', connections: [] }),
    ],
    ['meza:federation', base],
  ]);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => slots.get(k) ?? null,
    setItem: (k: string, v: string) => slots.set(k, v),
    removeItem: (k: string) => slots.delete(k),
  });
  vi.stubGlobal('fetch', rpc.mockReset());
  await initTestAuth();
  expect(useAuthStore.getState().isAuthenticated).toBe(true);
  expect(Object.keys(active())).toEqual([]);
  expect(legacy() === base).toBe(true);
  expect(rpc).not.toHaveBeenCalled();
});
afterEach(() => vi.unstubAllGlobals());
const supported = () =>
  Response.json(
    { code: 'unauthenticated', message: 'invalid token' },
    {
      status: 401,
      headers: {
        'access-control-allow-origin': window.location.origin,
        'meza-recovery-read': '/meza.v1.ChatService/GetServer',
      },
    },
  );
const assertion = () => Response.json({ assertionToken: 'home-assertion' });
const rotated = () =>
  Response.json({ accessToken: 'fresh-access', refreshToken: 'fresh-refresh' });
it('retains both inactive locations across same-account reauth and another join, then verifies only the requested host', async () => {
  const owner = await reauth('alice');
  rpc.mockResolvedValueOnce(assertion()).mockResolvedValueOnce(
    Response.json({
      server: { id: 'new' },
      userId: 'new-shadow',
      accessToken: 'joined-a',
      refreshToken: 'joined-r',
    }),
  );
  await federationJoin(owner, fresh, 'invite');
  expect(Object.keys(active())).toEqual([fresh]);
  expect(legacy() === base).toBe(true);
  expect(
    (localStorage.getItem('meza:federation:verified') ?? '').includes(
      first.refreshToken,
    ),
  ).toBe(false);
  rpc
    .mockReset()
    .mockResolvedValueOnce(supported())
    .mockResolvedValueOnce(assertion())
    .mockResolvedValueOnce(rotated())
    .mockResolvedValueOnce(Response.json({ server: { id: first.serverId } }));
  await recoverLegacySpoke(owner, a);
  expect(rpc).toHaveBeenCalledTimes(4);
  expect(
    new Headers(rpc.mock.calls[3][1]?.headers).get('authorization') ===
      'Bearer fresh-access',
  ).toBe(true);
  const [url, init] = rpc.mock.calls[2];
  expect(String(url)).toBe(`${a}/meza.v1.FederationService/FederationRefresh`);
  expect(
    init?.credentials === 'omit' &&
      init.redirect === 'error' &&
      !new Headers(init.headers).has('authorization'),
  ).toBe(true);
  const body = await new Response(init?.body).json();
  expect(
    body.assertionToken === 'home-assertion' &&
      body.refreshToken === first.refreshToken,
  ).toBe(true);
  const state = await repository().restore();
  expect(
    state.status === 'active' &&
      state.directory?.[a]?.accessToken === 'fresh-access' &&
      !!state.directory?.[fresh] &&
      !state.directory?.[b],
  ).toBe(true);
  expect(!!active()[b]).toBe(false);
  const leftovers = JSON.parse(legacy() ?? '{}').state.spokes;
  expect(Object.keys(leftovers)).toEqual([b]);
  expect(leftovers[b].refreshToken === second.refreshToken).toBe(true);
});
it('a different home user sees no locations; host rejection cannot activate or discard one', async () => {
  const owner = await reauth('bob');
  expect(Object.keys(active())).toEqual([]);
  expect(rpc).not.toHaveBeenCalled();
  rpc
    .mockResolvedValueOnce(supported())
    .mockResolvedValueOnce(assertion())
    .mockResolvedValueOnce(
      Response.json({ code: 'unauthenticated' }, { status: 401 }),
    );
  await expect(recoverLegacySpoke(owner, b)).rejects.toThrow();
  expect(
    new Headers(rpc.mock.calls[1][1]?.headers).get('authorization') ===
      'Bearer bob-a',
  ).toBe(true);
  expect(legacy() === base && Object.keys(active()).length === 0).toBe(true);
  await useAuthStore.getState().clearAuth(owner);
  expect(legacy() === base).toBe(true);
});
it('an accepted recovery response after replacement cannot commit or prune a candidate', async () => {
  let deliver!: () => void;
  rpc
    .mockResolvedValueOnce(supported())
    .mockResolvedValueOnce(assertion())
    .mockReturnValueOnce(
      new Promise((r) => {
        deliver = () => r(rotated());
      }),
    );
  const held = recoverLegacySpoke(boundOwner(), a);
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
  await reauth('bob');
  deliver();
  await expect(held).rejects.toThrow();
  expect(legacy() === base && Object.keys(active()).length === 0).toBe(true);
});
it('declines mismatched token destination and URL-with-path without sending an assertion or credential', async () => {
  const doc = JSON.parse(base);
  doc.state.spokes[a].refreshToken = second.refreshToken;
  localStorage.setItem('meza:federation', JSON.stringify(doc));
  for (const url of [a, `${b}/invite/somecode`])
    await expect(recoverLegacySpoke(boundOwner(), url)).rejects.toThrow();
  expect(rpc).not.toHaveBeenCalled();
});

it('a valid shadow account without this server membership stays inactive', async () => {
  rpc
    .mockResolvedValueOnce(supported())
    .mockResolvedValueOnce(assertion())
    .mockResolvedValueOnce(rotated())
    .mockResolvedValueOnce(
      Response.json({ code: 'permission_denied' }, { status: 403 }),
    );
  await expect(recoverLegacySpoke(boundOwner(), a)).rejects.toThrow();
  expect(legacy() === base && Object.keys(active()).length === 0).toBe(true);
});

it.each([
  () => new Response('', { status: 401 }),
  () =>
    new Response('proxy denial', {
      status: 401,
      headers: { 'access-control-allow-origin': window.location.origin },
    }),
  () =>
    Response.json(
      { error: 'unauthenticated' },
      {
        status: 401,
        headers: { 'access-control-allow-origin': window.location.origin },
      },
    ),
  () =>
    Response.json(
      { code: 'unauthenticated' },
      {
        status: 401,
        headers: { 'access-control-allow-origin': window.location.origin },
      },
    ), // Legacy host behind a generic CORS proxy.
  () => Response.json({ server: { id: 'probe' } }),
  () =>
    Response.json(
      { code: 'unauthenticated' },
      {
        status: 401,
        headers: { 'access-control-allow-origin': 'https://other.invalid' },
      },
    ),
])('does not spend on an inconclusive chat probe', async (reply) => {
  rpc.mockResolvedValueOnce(reply());
  await expect(recoverLegacySpoke(boundOwner(), a)).rejects.toThrow();
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(String(rpc.mock.calls[0][0]).endsWith('/GetServer')).toBe(true);
  expect(legacy() === base).toBe(true);
});

it('a retired probe never requests a home assertion or spends the legacy token', async () => {
  let release!: () => void;
  rpc.mockReturnValueOnce(
    new Promise((r) => {
      release = () => r(supported());
    }),
  );
  const pending = recoverLegacySpoke(boundOwner(), a);
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  await reauth('alice');
  release();
  await expect(pending).rejects.toThrow();
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(legacy() === base).toBe(true);
});
