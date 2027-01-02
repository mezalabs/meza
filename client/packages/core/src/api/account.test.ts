import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as string[]);
const deleteAccountRpc = vi.hoisted(() => vi.fn());
const federationLeave = vi.hoisted(() => vi.fn());
const clearAuth = vi.hoisted(() => vi.fn());

vi.mock('@connectrpc/connect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@connectrpc/connect')>()),
  createClient: () => ({ deleteAccount: deleteAccountRpc }),
}));
vi.mock('./client.ts', () => ({ transport: {} }));
vi.mock('./auth.ts', () => ({ LOGOUT_NOTIFY_TIMEOUT_MS: 1000 }));
vi.mock('./chat.ts', () => ({
  withPasswordKey: (
    _password: string,
    call: (authKey: Uint8Array) => Promise<unknown>,
  ) => call(new Uint8Array([1])),
}));
vi.mock('./federation.ts', () => ({ federationLeave }));
vi.mock('../push/push-manager.ts', () => ({
  unsubscribePush: () => Promise.resolve(),
}));
vi.mock('../store/auth.ts', () => ({
  useAuthStore: { getState: () => ({ owner: 'me', clearAuth }) },
}));
vi.mock('../store/federation.ts', () => ({
  useFederationStore: {
    getState: () => ({ serverIndex: { s1: 'https://spoke.example' } }),
  },
}));

import { deleteAccount } from './account.ts';

describe('deleteAccount', () => {
  beforeEach(() => {
    calls.length = 0;
    deleteAccountRpc.mockReset();
    federationLeave.mockReset();
    clearAuth.mockReset();
    deleteAccountRpc.mockImplementation(async ({ checkOnly }) => {
      calls.push(checkOnly ? 'check' : 'delete');
      return { checkedOnly: !!checkOnly };
    });
    federationLeave.mockImplementation(async (url: string, id: string) => {
      calls.push(`leave ${url} ${id}`);
    });
  });

  // A remote token is renewed with an assertion from the home server,
  // which a deleted account can't get: leave while it still can.
  it('checks, leaves remote servers, then deletes', async () => {
    await deleteAccount('pw');
    expect(calls).toEqual([
      'check',
      'leave https://spoke.example s1',
      'delete',
    ]);
    expect(clearAuth).toHaveBeenCalledWith('me');
  });

  it('leaves nothing when the check refuses', async () => {
    deleteAccountRpc.mockRejectedValueOnce(new Error('incorrect password'));
    await expect(deleteAccount('typo')).rejects.toThrow('incorrect password');
    expect(federationLeave).not.toHaveBeenCalled();
    expect(deleteAccountRpc).toHaveBeenCalledTimes(1);
    expect(clearAuth).not.toHaveBeenCalled();
  });

  it('signs out after a server too old to only check deleted it', async () => {
    deleteAccountRpc.mockResolvedValueOnce({ checkedOnly: false });
    await deleteAccount('pw');
    expect(deleteAccountRpc).toHaveBeenCalledTimes(1);
    expect(federationLeave).not.toHaveBeenCalled();
    expect(clearAuth).toHaveBeenCalledWith('me');
  });
});
