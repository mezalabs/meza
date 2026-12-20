import { create } from '@bufbuild/protobuf';
import { Code, createClient } from '@connectrpc/connect';
import { AuthService } from '@meza/gen/meza/v1/auth_pb.ts';
import { FederationService } from '@meza/gen/meza/v1/federation_pb.ts';
import { UserSchema } from '@meza/gen/meza/v1/models_pb.ts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initTestAuth } from '../auth/test-store.ts';
import { boundOwner, repository, useAuthStore } from '../store/auth.ts';
import { useChannelStore } from '../store/channels.ts';
import { useFederationStore } from '../store/federation.ts';
import { useMemberStore } from '../store/members.ts';
import { useServerStore } from '../store/servers.ts';
import { logout, refreshAccessToken, toStoredUser } from './auth.ts';
import { transport } from './client.ts';
import { federationJoin } from './federation.ts';
import { getSpokeTransport } from './federation-transport.ts';

// Exercise the real Connect interceptor; control only the wire responses.
const devices = () => createClient(AuthService, transport).listDevices({});
const rpc = vi.fn<typeof fetch>();
const user = toStoredUser(create(UserSchema, { id: 'alice' }));
const login = (access: string) =>
  useAuthStore.getState().setAuth(access, 'refresh', user, boundOwner());
const rejected = () =>
  Response.json({ code: 'unauthenticated' }, { status: 401 });
const rotated = () =>
  Response.json({ accessToken: 'rotated', refreshToken: 'next' });

function hold() {
  let deliver!: (r: Response) => void;
  const response = new Promise<Response>((resolve) => {
    deliver = resolve;
  });
  return { response, deliver };
}

function expectCredentials(access: string | null, refresh: string | null) {
  expect(useAuthStore.getState()).toMatchObject({
    accessToken: access,
    refreshToken: refresh,
    isAuthenticated: access !== null,
  });
  expect(localStorage.getItem('meza:access_token')).toBe(access);
  expect(localStorage.getItem('meza:refresh_token')).toBe(refresh);
}

beforeEach(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal('fetch', rpc.mockReset());
  await initTestAuth();
  await login('original');
});
afterEach(() => vi.unstubAllGlobals());

for (const outcome of ['success', 'failure']) {
  for (const boundary of ['logout', 'replacement']) {
    it(`ignores late ${outcome} after ${boundary}`, async () => {
      const held = hold();
      rpc.mockResolvedValueOnce(rejected()).mockReturnValueOnce(held.response);
      const request = devices();
      await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
      if (boundary === 'logout') {
        rpc.mockResolvedValueOnce(Response.json({}));
        await logout();
        expectCredentials(null, null);
      } else {
        await login('replacement'); // Same user and refresh token, distinct login.
      }
      const callsBeforeDelivery = rpc.mock.calls.length;
      held.deliver(outcome === 'success' ? rotated() : rejected());
      await expect(request).rejects.toMatchObject({
        code: Code.Unauthenticated,
      });
      expect(rpc).toHaveBeenCalledTimes(callsBeforeDelivery);
      if (boundary === 'logout') expectCredentials(null, null);
      else expectCredentials('replacement', 'refresh');
    });
  }
}

it('rejects an old request whose 401 arrives after replacement without starting a refresh', async () => {
  const held = hold();
  rpc.mockReturnValueOnce(held.response);
  const request = devices();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  await login('replacement');
  held.deliver(rejected());
  await expect(request).rejects.toMatchObject({ code: Code.Unauthenticated });
  expect(rpc).toHaveBeenCalledTimes(1);
  expectCredentials('replacement', 'refresh');
});

it('lets the new login rotate independently and preserves its flight when the old flight settles', async () => {
  const old = hold();
  const fresh = hold();
  rpc.mockReturnValueOnce(old.response).mockReturnValueOnce(fresh.response);
  const first = refreshAccessToken('refresh');
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  await login('replacement');
  const second = refreshAccessToken('refresh');
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  old.deliver(rotated());
  await expect(first).rejects.toMatchObject({ code: Code.Canceled });
  const joined = refreshAccessToken('refresh');
  fresh.deliver(rotated());
  await Promise.all([second, joined]);
  expect(rpc).toHaveBeenCalledTimes(2);
  expectCredentials('rotated', 'next');
});

it('shares one rotation across protected requests and retries each with the rotated bearer', async () => {
  const held = hold();
  rpc
    .mockResolvedValueOnce(rejected())
    .mockResolvedValueOnce(rejected())
    .mockReturnValueOnce(held.response)
    .mockImplementation(async () => Response.json({}));
  const requests = Promise.all([devices(), devices()]);
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
  held.deliver(rotated());
  await requests;
  expect(rpc.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual([
    'ListDevices',
    'ListDevices',
    'RefreshToken',
    'ListDevices',
    'ListDevices',
  ]);
  for (const [, options] of rpc.mock.calls.slice(-2))
    expect(new Headers(options?.headers).get('Authorization')).toBe(
      'Bearer rotated',
    );
  expectCredentials('rotated', 'next');
});

it('does not retry if login changes after token installation but before retry', async () => {
  let switching: Promise<string> | undefined;
  const stop = useAuthStore.subscribe(({ accessToken }) => {
    if (accessToken === 'rotated') switching = login('replacement');
  });
  try {
    rpc.mockResolvedValueOnce(rejected()).mockResolvedValueOnce(rotated());
    await expect(devices()).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
    expect(rpc).toHaveBeenCalledTimes(2);
    await switching;
    expectCredentials('replacement', 'refresh');
  } finally {
    stop();
  }
});

it('propagates a direct refresh error and clears auth for a current-session interceptor failure', async () => {
  rpc.mockImplementation(async () => rejected());
  await expect(refreshAccessToken('refresh')).rejects.toMatchObject({
    code: Code.Unauthenticated,
  });
  expectCredentials('original', 'refresh');
  await expect(devices()).rejects.toMatchObject({ code: Code.Unauthenticated });
  expect(rpc).toHaveBeenCalledTimes(3);
  expectCredentials(null, null);
});

const instanceUrl = 'https://spoke.invalid';
const addSpoke = (accessToken: string, refreshToken = 'spoke-refresh') =>
  useFederationStore.getState().addSpoke(boundOwner(), {
    instanceUrl,
    accessToken,
    refreshToken,
    serverId: 'server',
    shadowUserId: 'shadow',
  });
const leaveSpoke = () =>
  createClient(
    FederationService,
    getSpokeTransport(instanceUrl),
  ).federationLeave({ serverId: 'server' });

it('does not install a held spoke exchange into the same spoke of a replacement login', async () => {
  await addSpoke('original');
  const held = hold();
  rpc
    .mockResolvedValueOnce(rejected())
    .mockResolvedValueOnce(Response.json({ assertionToken: 'assertion' }))
    .mockReturnValueOnce(held.response);
  const request = leaveSpoke();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
  await login('replacement');
  await addSpoke('replacement');
  held.deliver(rotated());
  await expect(request).rejects.toMatchObject({ code: Code.Unauthenticated });
  expect(rpc).toHaveBeenCalledTimes(3);
  expect(useFederationStore.getState().spokes[instanceUrl]).toMatchObject({
    accessToken: 'replacement',
    refreshToken: 'spoke-refresh',
    lastError: null,
  });
});

it.each(['replace', 'remove and rejoin', 'reset and rejoin'] as const)(
  'does not retry a delayed spoke 401 after %s at the same URL',
  async (boundary) => {
    await addSpoke('original');
    const held = hold();
    rpc
      .mockReturnValueOnce(held.response)
      .mockResolvedValueOnce(Response.json({}));
    const pending = leaveSpoke();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
    const store = useFederationStore.getState();
    if (boundary === 'remove and rejoin') await store.removeSpoke(instanceUrl);
    if (boundary === 'reset and rejoin') store.reset();
    await addSpoke('replacement', 'other-refresh');
    held.deliver(rejected());
    await expect(pending).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(rpc).toHaveBeenCalledTimes(1);
    // New protected requests do use the replacement connection.
    await leaveSpoke();
    expect(
      new Headers(rpc.mock.calls[1][1]?.headers).get('Authorization') ===
        'Bearer replacement',
    ).toBe(true);
  },
);

it.each(['success', 'failure'])(
  'ignores held spoke refresh %s after a same-login rejoin',
  async (outcome) => {
    await addSpoke('original');
    const held = hold();
    rpc
      .mockResolvedValueOnce(rejected())
      .mockResolvedValueOnce(Response.json({ assertionToken: 'assertion' }))
      .mockReturnValueOnce(held.response);
    const pending = leaveSpoke();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
    await addSpoke('replacement'); // Even matching refresh tokens are not proof of ownership.
    held.deliver(outcome === 'success' ? rotated() : rejected());
    await expect(pending).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(rpc).toHaveBeenCalledTimes(3);
    const spoke = useFederationStore.getState().spokes[instanceUrl];
    expect(
      spoke.accessToken === 'replacement' &&
        spoke.refreshToken === 'spoke-refresh',
    ).toBe(true);
    expect(spoke.status).toBe('disconnected');
    expect(spoke.lastError).toBeNull();
    expectCredentials('original', 'refresh');
  },
);

it('retries a delayed spoke 401 once after a sibling rotates the same connection', async () => {
  await addSpoke('original');
  const held = hold();
  rpc
    .mockReturnValueOnce(held.response)
    .mockResolvedValueOnce(rejected())
    .mockResolvedValueOnce(Response.json({ assertionToken: 'assertion' }))
    .mockResolvedValueOnce(rotated())
    .mockImplementation(async () => Response.json({}));
  const pending = leaveSpoke();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  await leaveSpoke();
  useFederationStore.getState().updateSpokeStatus(instanceUrl, 'connected');
  held.deliver(rejected());
  await pending;
  expect(rpc.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual([
    'FederationLeave',
    'FederationLeave',
    'CreateFederationAssertion',
    'FederationRefresh',
    'FederationLeave',
    'FederationLeave',
  ]);
  for (const [, options] of rpc.mock.calls.slice(-2)) {
    expect(
      new Headers(options?.headers).get('Authorization') === 'Bearer rotated',
    ).toBe(true);
  }
  const restored = await repository().restore();
  expect(
    restored.status === 'active' &&
      restored.directory?.[instanceUrl]?.refreshToken === 'next',
  ).toBe(true);
  expectCredentials('original', 'refresh');
});

const joined = () =>
  Response.json({
    server: { id: 'new-server' },
    channels: [{ id: 'new-channel', serverId: 'new-server' }],
    members: [{ userId: 'shadow', serverId: 'new-server' }],
    userId: 'shadow',
    accessToken: 'joined-a',
    refreshToken: 'joined-r',
  });
it.each([
  ['assertion', 'alice'],
  ['join', 'alice'],
  ['assertion', 'bob'],
  ['join', 'bob'],
])('old %s cannot install after a fresh login as %s', async (stage, id) => {
  const parked = hold();
  const assertion = () => Response.json({ assertionToken: 'scoped' });
  if (stage === 'join') rpc.mockResolvedValueOnce(assertion());
  rpc.mockReturnValueOnce(parked.response);
  const task = federationJoin(boundOwner(), instanceUrl, 'invite');
  const count = stage === 'assertion' ? 1 : 2;
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(count));
  await useAuthStore
    .getState()
    .setAuth('replacement', 'refresh', { ...user, id }, boundOwner());
  const before = [
    useServerStore.getState(),
    useChannelStore.getState(),
    useMemberStore.getState(),
    useFederationStore.getState(),
  ];
  parked.deliver(stage === 'assertion' ? assertion() : joined());
  await expect(task).rejects.toThrow();
  expect(
    before.every(
      (s, i) =>
        s ===
        [
          useServerStore.getState(),
          useChannelStore.getState(),
          useMemberStore.getState(),
          useFederationStore.getState(),
        ][i],
    ),
  ).toBe(true);
  expect(localStorage.getItem('meza:federation') === null).toBe(true);
  expect(rpc).toHaveBeenCalledTimes(count);
});
it('does not report join success or install in-memory membership on a failed durable write', async () => {
  const original = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
    if (k === 'meza:federation') throw new Error('quota');
    original(k, v);
  });
  rpc
    .mockResolvedValueOnce(Response.json({ assertionToken: 'scoped' }))
    .mockResolvedValueOnce(joined());
  await expect(
    federationJoin(boundOwner(), instanceUrl, 'invite'),
  ).rejects.toThrow();
  expect(!!useFederationStore.getState().spokes[instanceUrl]).toBe(false);
  expect(!!useServerStore.getState().servers['new-server']).toBe(false);
});
it('a bounded waiter ends only its request; a slow local claimant still commits and retries', async () => {
  const parked = hold();
  rpc
    .mockResolvedValueOnce(rejected())
    .mockReturnValueOnce(parked.response)
    .mockResolvedValueOnce(rejected())
    .mockResolvedValueOnce(Response.json({}));
  const claimant = devices();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  try {
    await expect(devices()).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(3);
  } finally {
    parked.deliver(rotated());
  }
  await claimant;
  expectCredentials('rotated', 'next');
  expect(rpc).toHaveBeenCalledTimes(4);
}, 12000);

it('does not retry with an uncommitted spoke rotation', async () => {
  await addSpoke('original');
  const original = localStorage.setItem.bind(localStorage);
  vi.spyOn(localStorage, 'setItem').mockImplementation((k, v) => {
    if (k === 'meza:federation') throw new Error('quota');
    original(k, v);
  });
  rpc
    .mockResolvedValueOnce(rejected())
    .mockResolvedValueOnce(Response.json({ assertionToken: 'fixture' }))
    .mockResolvedValueOnce(rotated());
  await expect(leaveSpoke()).rejects.toThrow();
  expect(rpc).toHaveBeenCalledTimes(3);
  expect(
    useFederationStore.getState().spokes[instanceUrl].accessToken ===
      'original',
  ).toBe(true);
});

it('a spoke outage leaves its membership alone, spaces out refreshes, then recovers', async () => {
  await addSpoke('original');
  useFederationStore.getState().updateSpokeStatus(instanceUrl, 'connected');
  const now = vi.spyOn(Date, 'now');
  rpc
    .mockResolvedValueOnce(rejected())
    .mockResolvedValueOnce(Response.json({ assertionToken: 'fixture' }))
    .mockResolvedValueOnce(
      Response.json({ code: 'unavailable' }, { status: 503 }),
    )
    .mockResolvedValueOnce(rejected());
  await expect(leaveSpoke()).rejects.toMatchObject({ code: Code.Unavailable });
  await expect(leaveSpoke()).rejects.toMatchObject({ code: Code.Unavailable });
  expect(rpc).toHaveBeenCalledTimes(4); // no second exchange yet
  expect(useFederationStore.getState().spokes[instanceUrl]).toMatchObject({
    refreshToken: 'spoke-refresh',
    status: 'connected',
    lastError: null,
  });

  const later = Date.now() + 1001;
  now.mockImplementation(() => later);
  rpc
    .mockResolvedValueOnce(rejected())
    .mockResolvedValueOnce(Response.json({ assertionToken: 'fixture' }))
    .mockResolvedValueOnce(rotated())
    .mockResolvedValueOnce(Response.json({}));
  await leaveSpoke();
  now.mockRestore();
  expect(
    useFederationStore.getState().spokes[instanceUrl].refreshToken === 'next',
  ).toBe(true);
});

it('a spoke that rejects the refresh token is marked as failed', async () => {
  await addSpoke('original');
  rpc
    .mockResolvedValueOnce(rejected())
    .mockResolvedValueOnce(Response.json({ assertionToken: 'fixture' }))
    .mockResolvedValueOnce(rejected());
  await expect(leaveSpoke()).rejects.toMatchObject({
    code: Code.Unauthenticated,
  });
  expect(useFederationStore.getState().spokes[instanceUrl].status).toBe(
    'error',
  );
});
