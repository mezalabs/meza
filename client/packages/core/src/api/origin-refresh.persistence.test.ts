import { create } from '@bufbuild/protobuf';
import { createClient } from '@connectrpc/connect';
import { AuthService } from '@meza/gen/meza/v1/auth_pb.ts';
import { UserSchema } from '@meza/gen/meza/v1/models_pb.ts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initTestAuth } from '../auth/test-store.ts';
import { toStoredUser } from './auth.ts';

// Separate module graphs give each tab its own Zustand store and refresh flight.
// Only persistence is shared. No delivery of a storage event is assumed.
async function tab() {
  vi.resetModules();
  const { useAuthStore, hydrateAuth, boundOwner } = await import(
    '../store/auth.ts'
  );
  const { transport } = await import('./client.ts');
  await hydrateAuth();
  return {
    login: (id: string) =>
      useAuthStore
        .getState()
        .setAuth(`${id}-a`, `${id}-r`, user(id), boundOwner()),
    auth: useAuthStore.getState,
    devices: () => createClient(AuthService, transport).listDevices({}),
  };
}

const rpc = vi.fn<typeof fetch>();
const user = (id: string) => toStoredUser(create(UserSchema, { id }));
const denied = () =>
  Response.json({ code: 'unauthenticated' }, { status: 401 });
const rotation = (id: string) =>
  Response.json({ accessToken: `${id}-a`, refreshToken: `${id}-r` });

beforeEach(async () => {
  const entries = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
  vi.stubGlobal('fetch', rpc.mockReset());
  await initTestAuth();
});
afterEach(() => vi.unstubAllGlobals());

it.each(['late success', 'late failure'] as const)(
  'preserves the other tab’s committed credentials: %s',
  async (which) => {
    const first = await tab();
    await first.login('first');
    const other = await tab();
    expect(other.auth).not.toBe(first.auth);

    let finish!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    rpc.mockResolvedValueOnce(denied()).mockReturnValueOnce(held);
    const pending = first.devices();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));

    await other.login('other');
    finish(which === 'late success' ? rotation('late') : denied());
    await expect(pending).rejects.toThrow();

    // A fresh document must restore exactly the winner, with no retry by the loser.
    const restored = (await tab()).auth();
    expect
      .soft(restored.accessToken === 'other-a', 'winner access slot')
      .toBe(true);
    expect
      .soft(restored.refreshToken === 'other-r', 'winner refresh slot')
      .toBe(true);
    expect.soft(restored.user?.id).toBe('other');
    expect(rpc.mock.calls.length).toBe(2);
  },
);

it.each(['rotate', 'reject'] as const)(
  'persists a current session’s %s outcome',
  async (which) => {
    const active = await tab();
    await active.login('first');
    rpc.mockResolvedValueOnce(denied());
    if (which === 'rotate') {
      rpc
        .mockResolvedValueOnce(rotation('next'))
        .mockResolvedValueOnce(Response.json({}));
      await active.devices();
    } else {
      rpc.mockResolvedValueOnce(denied());
      await expect(active.devices()).rejects.toThrow();
    }
    const restored = (await tab()).auth();
    expect(
      restored.accessToken === (which === 'rotate' ? 'next-a' : null),
    ).toBe(true);
    expect(
      restored.refreshToken === (which === 'rotate' ? 'next-r' : null),
    ).toBe(true);
    expect(restored.user?.id).toBe(which === 'rotate' ? 'first' : undefined);
    expect(rpc.mock.calls.length).toBe(which === 'rotate' ? 3 : 2);
  },
);

it('a second tab cannot consume the pending single-use token or clear the winner', async () => {
  const a = await tab();
  await a.login('first');
  const b = await tab();
  let deliver!: (r: Response) => void;
  const hold = new Promise<Response>((r) => {
    deliver = r;
  });
  let exchanges = 0;
  let retries = 0;
  rpc.mockImplementation(async (url, opts) => {
    if (String(url).endsWith('/RefreshToken')) {
      return ++exchanges === 1 ? hold : denied();
    }
    if (new Headers(opts?.headers).get('Authorization') === 'Bearer other-a') {
      retries++;
      return Response.json({});
    }
    return denied();
  });
  const first = a.devices();
  await vi.waitFor(() => expect(exchanges).toBe(1));
  const second = b.devices();
  await vi.waitFor(() => expect(rpc.mock.calls.length).toBe(3));
  deliver(rotation('other'));
  await Promise.all([first, second]);
  expect(exchanges).toBe(1);
  expect(retries).toBe(2);
  const restored = (await tab()).auth();
  expect(restored.user?.id).toBe('first');
  expect(
    restored.accessToken === 'other-a' && restored.refreshToken === 'other-r',
  ).toBe(true);
});
