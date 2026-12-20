import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  _resetForTesting,
  clearCryptoStorage,
  getCryptoDB,
  storeKeyBundle,
} from '../crypto/storage.ts';
import { OriginOwnership } from './ownership.ts';

const api = 'https://origin.invalid';
const repo = new OriginOwnership(api);
const userJson = JSON.stringify({
  id: 'person',
  username: 'person',
  connections: [],
});
const source = {
  accessToken: 'first-access',
  refreshToken: 'first-refresh',
  userJson,
};
const rotated = { accessToken: 'new-access', refreshToken: 'new-refresh' };
const dbStorage = new Map<string, string>();
const write = vi.fn((key: string, value: string) => {
  dbStorage.set(key, value);
});
const rowId = 'origin-auth/v1';

beforeEach(() => {
  dbStorage.clear();
  write.mockClear();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => dbStorage.get(key) ?? null,
    setItem: write,
    removeItem: (key: string) => dbStorage.delete(key),
  });
});
afterEach(() => {
  _resetForTesting();
  vi.unstubAllGlobals();
});
const login = async () => repo.replace((await repo.restore()).owner, source);
async function row() {
  const db = await getCryptoDB();
  const tx = db.transaction('key-bundle');
  const req = tx.objectStore('key-bundle').get(rowId);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject();
  });
  return req.result;
}

it('only the committed claimant can finish; a late original 401 can select the same-owner winner', async () => {
  const original = await login();
  const claim = await repo.reserve(original, true);
  const other = await repo.reserve(original, true);
  if (claim.kind !== 'send' || other.kind !== 'wait')
    throw new Error('bad reservation');
  expect(await row()).toMatchObject({
    owner: original.owner,
    pairRevision: 1,
    claim: { attempt: claim.ticket.attempt },
  });
  const record = JSON.stringify(await row());
  expect(
    [source.accessToken, source.refreshToken, 'person'].some((s) =>
      record.includes(s),
    ),
  ).toBe(false);
  await repo.finish(claim.ticket, rotated);
  await expect(repo.finish(claim.ticket, null)).rejects.toThrow('superseded');
  const sameLogin = await repo.wait(other.ticket);
  expect(
    sameLogin.owner === original.owner &&
      sameLogin.tuple.refreshToken === rotated.refreshToken,
  ).toBe(true);
  expect((await repo.reserve(original, true)).kind).toBe('rotated');
});

it.each([false, true])(
  'direct claim failure, protected waiter = %s',
  async (join) => {
    const original = await login();
    const claim = await repo.reserve(original, false);
    if (claim.kind !== 'send') throw new Error('expected send');
    if (join) expect((await repo.reserve(original, true)).kind).toBe('wait');
    expect((await repo.finish(claim.ticket, null)).status).toBe(
      join ? 'signed-out' : 'active',
    );
    expect((await repo.restore()).owner === original.owner).toBe(!join);
    expect(localStorage.getItem('meza:user') === null).toBe(join);
    if (join) {
      dbStorage.set('meza:access_token', source.accessToken);
      dbStorage.set('meza:refresh_token', source.refreshToken);
      dbStorage.set('meza:user', userJson);
      expect((await repo.restore()).status).toBe('signed-out');
    }
  },
);

it('even identical replacements fence old intents, claim outcomes and waiters', async () => {
  const original = await login();
  const claim = await repo.reserve(original, true);
  if (claim.kind !== 'send') throw new Error('expected claim');
  const replacement = await repo.replace(original.owner, source);
  expect(replacement.owner === original.owner).toBe(false);
  await expect(repo.replace(original.owner, source)).rejects.toThrow(
    'superseded',
  );
  await expect(repo.finish(claim.ticket, rotated)).rejects.toThrow(
    'superseded',
  );
  await expect(repo.finish(claim.ticket, null)).rejects.toThrow('superseded');
  await expect(repo.wait(claim.ticket)).rejects.toThrow('superseded');
  await expect(repo.reserve(original, true)).rejects.toThrow('superseded');
  expect((await repo.restore()).owner === replacement.owner).toBe(true);
});

it('crypto cleanup deletes the current bundle but retains the committed fence', async () => {
  const session = await login();
  await storeKeyBundle(new Uint8Array([1]));
  await clearCryptoStorage();
  const restored = await repo.restore();
  expect(restored.status === 'active' && restored.owner === session.owner).toBe(
    true,
  );
  expect(
    (await new OriginOwnership('https://different.invalid').restore()).status,
  ).toBe('recovery');
});

function legacyClaims(issuer = api, device = 'device') {
  const jwt = (refresh: boolean, sub: string) =>
    `e30.${btoa(
      JSON.stringify({
        sub,
        device_id: device,
        typ: refresh ? 'refresh' : undefined,
        iss: issuer,
        jti: refresh ? 'refresh-id' : 'access-id',
        iat: Math.floor(Date.now() / 1000) - 3600,
        exp: Math.floor(Date.now() / 1000) + (refresh ? 1000 : -1000),
      }),
    )
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')}.eA`;
  return {
    accessToken: jwt(false, 'person'),
    refreshToken: jwt(true, 'person'),
    userJson,
  };
}
function seedLegacy(tuple: typeof source) {
  dbStorage.set('meza:user', tuple.userJson);
  dbStorage.set('meza:access_token', tuple.accessToken);
  dbStorage.set('meza:refresh_token', tuple.refreshToken);
}
it('migrates the default Go producer’s explicit equal empty issuers, not a mixed pair', async () => {
  const tuple = legacyClaims('');
  seedLegacy(tuple);
  expect((await repo.restore()).status).toBe('active');
});
it('rejects an explicit wrong issuer paired with the default issuer', async () => {
  seedLegacy({
    ...legacyClaims(''),
    refreshToken: legacyClaims('https://elsewhere.invalid').refreshToken,
  });
  expect((await repo.restore()).status).toBe('signed-out');
});
it('rejects mixed devices even for matching empty issuers', async () => {
  seedLegacy({
    ...legacyClaims(''),
    refreshToken: legacyClaims('', 'other-device').refreshToken,
  });
  expect((await repo.restore()).status).toBe('signed-out');
});
it('accepts a coherent legacy tuple with expired access only on first migration', async () => {
  seedLegacy(legacyClaims());
  const original = await repo.restore();
  expect(original.status).toBe('active');
  expect((await repo.restore()).owner === original.owner).toBe(true);
  _resetForTesting();
  vi.stubGlobal('indexedDB', new IDBFactory()); // storage eviction, marker survived
  expect((await repo.restore()).status).toBe('signed-out');
});
it.each([
  'partial',
  'wrong user',
  'wrong token kind',
  'different service',
] as const)('does not import %s legacy data', async (problem) => {
  const tuple = legacyClaims();
  seedLegacy(tuple);
  if (problem === 'partial') dbStorage.delete('meza:user');
  if (problem === 'wrong user')
    dbStorage.set(
      'meza:user',
      JSON.stringify({ id: 'other', username: 'other', connections: [] }),
    );
  if (problem === 'wrong token kind')
    dbStorage.set('meza:access_token', tuple.refreshToken);
  const service =
    problem === 'different service'
      ? new OriginOwnership('https://other.invalid')
      : repo;
  expect((await service.restore()).status).toBe('signed-out');
});
it('unknown marker or unavailable IDB does not fall back to legacy slots', async () => {
  seedLegacy(legacyClaims());
  dbStorage.set('meza:origin_auth_format', '2');
  await expect(repo.restore()).rejects.toThrow();
  expect(dbStorage.get('meza:origin_auth_format')).toBe('2');
  _resetForTesting();
  vi.stubGlobal('indexedDB', undefined);
  dbStorage.delete('meza:origin_auth_format');
  await expect(repo.restore()).rejects.toThrow();
  expect(dbStorage.has('meza:origin_auth_format')).toBe(false);
});

it.each(['meza:refresh_token', 'meza:user'])(
  'does not publish partial replacement after %s write fails',
  async (key) => {
    const session = await login();
    const fn = write.getMockImplementation();
    write.mockImplementation((k, v) => {
      if (k === key) throw new Error('fault');
      dbStorage.set(k, v);
    });
    try {
      await expect(
        repo.replace(session.owner, { ...rotated, userJson }),
      ).rejects.toThrow();
    } finally {
      if (fn) write.mockImplementation(fn);
    }
    expect((await repo.restore()).status).toBe('recovery');
    await expect(repo.reserve(session, true)).rejects.toThrow();
  },
);

it('completed owned close fences a pending claim and a later stale cleanup cannot remove a new login', async () => {
  const original = await login();
  const claim = await repo.reserve(original, true);
  if (claim.kind !== 'send') throw new Error('expected send');
  const boundary = await repo.closeOwned(original.owner);
  await expect(repo.finish(claim.ticket, rotated)).rejects.toThrow(
    'superseded',
  );
  expect((await repo.restore()).status).toBe('signed-out');
  const replacement = await repo.replace(boundary.owner, source);
  await expect(repo.current(original.owner)).rejects.toThrow('superseded');
  await expect(repo.closeOwned(original.owner)).rejects.toThrow('superseded');
  expect((await repo.current(replacement.owner)).status).toBe('active');
});

it('a failed IDB commit after both slot writes never publishes an uncommitted rotation', async () => {
  const original = await login();
  const claim = await repo.reserve(original, true);
  if (claim.kind !== 'send') throw new Error('expected send');
  const db = await getCryptoDB();
  const proto = Object.getPrototypeOf(
    db.transaction('key-bundle').objectStore('key-bundle'),
  ) as IDBObjectStore;
  const put = proto.put;
  const inject = vi.spyOn(proto, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    const req = put.call(this, value, key);
    req.onsuccess = () => this.transaction.abort(); // request succeeded, transaction did not
    return req;
  });
  try {
    await expect(repo.finish(claim.ticket, rotated)).rejects.toThrow();
  } finally {
    inject.mockRestore();
  }
  expect((await repo.restore()).status).toBe('recovery');
});

it('blocked v5 open denies migration; an explicit retry after the blocker closes can restore', async () => {
  const req = indexedDB.open('meza-crypto', 4);
  const blocker = await new Promise<IDBDatabase>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  seedLegacy(legacyClaims());
  try {
    await expect(repo.restore()).rejects.toThrow('blocked');
  } finally {
    blocker.close();
  }
  expect(dbStorage.has('meza:origin_auth_format')).toBe(false);
  expect((await repo.restore()).status).toBe('active');
});

it('rejects deferred setup, profile, cached writes and destructive cleanup from the retired owner', async () => {
  const a = await login();
  const b = await repo.replace(a.owner, source); // identical tuple, distinct session
  dbStorage.set('meza-mk', 'wrapped');
  await repo.storeChannelCache(
    b.owner,
    {
      encryptedKeys: Uint8Array.of(2),
      iv: Uint8Array.of(3),
    },
    'wrapped',
  );
  await repo.storePreference(b.owner, 'meza:emoji-cache', 'winner');
  for (const old of [
    () => repo.replace(a.owner, source),
    () => repo.patchProfile(a.owner, 'person', { bio: 'old' }),
    () => repo.storeChannelCache(a.owner, null, 'wrapped'),
    () => repo.storePreference(a.owner, 'meza:emoji-cache', null),
    () => repo.closeOwned(a.owner),
  ])
    await expect(old()).rejects.toThrow('superseded');
  expect(dbStorage.get('meza:emoji-cache') === 'winner').toBe(true);
  const { loadChannelKeys } = await import('../crypto/storage.ts');
  expect((await loadChannelKeys())?.encryptedKeys[0]).toBe(2);
  expect((await repo.restore()).owner === b.owner).toBe(true);
});
it('rotating the pair preserves a concurrent committed profile patch', async () => {
  const a = await login();
  const claim = await repo.reserve(a, true);
  if (claim.kind !== 'send') throw new Error('expected send');
  await repo.patchProfile(a.owner, 'person', { displayName: 'updated' });
  await repo.finish(claim.ticket, rotated);
  const b = await repo.current(a.owner);
  expect(JSON.parse(b.tuple.userJson).displayName).toBe('updated');
  expect(b.tuple.refreshToken === rotated.refreshToken).toBe(true);
});

const member = {
  instanceUrl: 'https://spoke.invalid',
  serverId: 'server',
  shadowUserId: 'shadow',
  accessToken: 'a',
  refreshToken: 'r',
};
it.each([
  'same account',
  'implicit retirement',
  'different account',
  'other API',
  'unbound',
  'mismatch',
  'explicit logout',
] as const)(
  'only carries a proven membership through reauth: %s',
  async (mode) => {
    const a = await login();
    await repo.mutateSpoke(a.owner, { kind: 'join', spoke: member });
    let boundary = a.owner;
    if (mode === 'implicit retirement') {
      const c = await repo.reserve(a, true);
      if (c.kind !== 'send') throw new Error('expected claimant');
      boundary = (await repo.finish(c.ticket, null)).owner;
    }
    if (mode === 'explicit logout')
      boundary = (await repo.closeOwned(a.owner)).owner;
    if (mode === 'unbound') {
      const r = await row();
      delete r.directorySeal;
      const db = await getCryptoDB();
      const tx = db.transaction('key-bundle', 'readwrite');
      tx.objectStore('key-bundle').put(r);
      await new Promise<void>((resolve) => {
        tx.oncomplete = () => resolve();
      });
    }
    if (mode === 'mismatch')
      dbStorage.set('meza:federation', `${dbStorage.get('meza:federation')} `);
    const next =
      mode === 'other API'
        ? new OriginOwnership('https://other.invalid')
        : repo;
    const b = await next.replace(
      boundary,
      mode === 'different account'
        ? {
            ...source,
            userJson: JSON.stringify({
              id: 'other',
              username: 'person',
              connections: [],
            }),
          }
        : source,
    );
    const keep = mode === 'same account' || mode === 'implicit retirement';
    expect(b.owner !== a.owner).toBe(true);
    expect(!!b.directory?.[member.instanceUrl]).toBe(keep);
    expect(dbStorage.has('meza:federation')).toBe(keep);
  },
);

it('rekey cannot overwrite a newer cache, and pending old-key writes cannot overwrite the rekey', async () => {
  const a = await login();
  vi.stubGlobal('sessionStorage', { setItem: vi.fn() });
  dbStorage.set('meza-mk', 'old');
  const cache = { iv: Uint8Array.of(1), encryptedKeys: Uint8Array.of(2) };
  const rev = await repo.cacheRevision(a.owner, 'old');
  await repo.storeChannelCache(a.owner, cache, 'old');
  const material = {
    bundle: Uint8Array.of(3),
    wrapped: 'new',
    wrapping: 'tab',
  };
  expect(await repo.rekey(a.owner, 'old', rev, material, null)).toBe(false);
  expect(dbStorage.get('meza-mk') === 'old').toBe(true);
  expect(
    await repo.rekey(
      a.owner,
      'old',
      await repo.cacheRevision(a.owner, 'old'),
      material,
      { ...cache, encryptedKeys: Uint8Array.of(4) },
    ),
  ).toBe(true);
  for (const pending of [cache, null])
    await expect(
      repo.storeChannelCache(a.owner, pending, 'old'),
    ).rejects.toThrow('superseded');
  const { loadChannelKeys } = await import('../crypto/storage.ts');
  expect((await loadChannelKeys())?.encryptedKeys[0]).toBe(4);
});

// ---- Exchanges that fail without an answer about the token

async function send(session: { owner: string; pairRevision: number }) {
  const claim = await repo.reserve(session, true);
  if (claim.kind !== 'send') throw new Error(`expected send: ${claim.kind}`);
  return claim.ticket;
}

it('release keeps the session and its keys, and holds every caller off with growing delays', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const session = await login();
    await storeKeyBundle(new Uint8Array([1]));
    let longest = 0;
    for (let i = 0; i < 12; i++) {
      const at = await repo.release(await send(session));
      const delay = at - Date.now();
      const full = Math.min(1000 * 2 ** i, 60_000);
      expect(delay).toBeGreaterThanOrEqual(full / 2);
      expect(delay).toBeLessThanOrEqual(full);
      expect(await repo.reserve(session, true)).toEqual({ kind: 'later', at });
      longest = Math.max(longest, delay);
      vi.setSystemTime(at);
    }
    expect(longest).toBeGreaterThanOrEqual(30_000);
    expect((await repo.restore()).status).toBe('active');
    // A success starts the delays over.
    const next = await repo.finish(await send(session), rotated);
    const at = await repo.release(await send(next));
    expect(at - Date.now()).toBeLessThanOrEqual(1000);
    // A clock set back doesn't hold the session off for longer.
    vi.setSystemTime(Date.now() - 3_600_000);
    expect((await repo.reserve(next, true)).kind).toBe('send');
  } finally {
    vi.useRealTimers();
  }
});

it('a waiter learns when to retry once the claimant releases', async () => {
  const session = await login();
  const ticket = await send(session);
  const other = await repo.reserve(session, true);
  if (other.kind !== 'wait') throw new Error('expected wait');
  const at = await repo.release(ticket);
  await expect(repo.wait(other.ticket)).rejects.toMatchObject({ at });
  await expect(repo.release(ticket)).rejects.toThrow('superseded');
});

it('a claim left by a closed window expires; a late pair from it still counts', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const session = await login();
    const left = await send(session);
    vi.setSystemTime(Date.now() + 59_000);
    expect((await repo.reserve(session, true)).kind).toBe('wait');
    vi.setSystemTime(Date.now() + 2_000);
    const taken = await send(session);
    // The first window was only asleep, and its exchange had succeeded.
    await expect(repo.finish(left, null)).rejects.toThrow('superseded');
    await repo.finish(left, rotated);
    await expect(repo.finish(taken, null)).rejects.toThrow('superseded');
    const now = await repo.restore();
    expect(
      now.status === 'active' &&
        now.tuple.refreshToken === rotated.refreshToken,
    ).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('a claim written by an older version, without a time, also expires', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const session = await login();
    await send(session);
    const db = await getCryptoDB();
    const old = await row();
    delete old.claim.since;
    const tx = db.transaction('key-bundle', 'readwrite');
    tx.objectStore('key-bundle').put(old);
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => resolve();
    });
    expect((await repo.reserve(session, true)).kind).toBe('wait');
    vi.setSystemTime(Date.now() + 61_000);
    expect((await repo.reserve(session, true)).kind).toBe('send');
  } finally {
    vi.useRealTimers();
  }
});
