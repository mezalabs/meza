import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildContextAAD, buildKeyWrapAAD, PURPOSE_MESSAGE } from './aad.ts';
import {
  decryptPayload,
  encryptPayload,
  generateChannelKey,
  generateIdentityKeypair,
  unwrapChannelKey,
  wrapChannelKey,
} from './primitives.ts';

/** Test ULID (26 chars) used as channelId in tests */
const TEST_CH = '01HZXK5M8E3J6Q9P2RVTYWN4AB';

// Mock the API module
vi.mock('../api/keys.ts', () => ({
  getKeyEnvelopes: vi.fn(),
  storeKeyEnvelopes: vi.fn(),
  rotateChannelKeyRpc: vi.fn(),
  listMembersWithViewChannel: vi.fn(),
}));

vi.mock('../store/auth.ts', () => ({
  repository: () => ({
    storeChannelCache: async (
      _owner: string,
      record: { encryptedKeys: Uint8Array; iv: Uint8Array } | null,
    ) => {
      const storage = await import('./storage.ts');
      if (record)
        await storage.storeChannelKeys(record.encryptedKeys, record.iv);
      else await storage.clearChannelKeysStorage();
    },
  }),
}));
// Mock storage module
vi.mock('./storage.ts', () => ({
  storeChannelKeys: vi.fn(),
  loadChannelKeys: vi.fn().mockResolvedValue(null),
  clearChannelKeysStorage: vi.fn().mockResolvedValue(undefined),
}));

// Must import AFTER mocks are set up
const {
  ChannelKeyUnavailableError,
  clearChannelKeyCache,
  createChannelKey,
  distributeKeyToMember,
  fetchAndCacheChannelKeys,
  flushChannelKeys,
  forgetChannelKeys,
  forgetKeyRecipient,
  getCachedChannelIds,
  getChannelKey,
  getLatestKeyVersion,
  hasChannelKey,
  initChannelKeys,
  lazyInitChannelKey,
  loadCachedChannelKeys,
  provisionChannelKey,
  provisionChannelKeyBatched,
  redistributeChannelKeys,
  rotateChannelKey,
  setKeyRecipientGuard,
  wrapKeyForMembers,
} = await import('./channel-keys.ts');

const {
  getKeyEnvelopes,
  storeKeyEnvelopes,
  rotateChannelKeyRpc,
  listMembersWithViewChannel,
} = await import('../api/keys.ts');

const { storeChannelKeys, loadChannelKeys } = await import('./storage.ts');

const alice = generateIdentityKeypair();
const bob = generateIdentityKeypair();
const charlie = generateIdentityKeypair();

/** A page of the server's member list. */
const page = (...ids: string[]) => {
  const keys: Record<string, Uint8Array> = {
    alice: alice.publicKey,
    bob: bob.publicKey,
    charlie: charlie.publicKey,
  };
  return {
    members: ids.map((userId) => ({
      userId,
      signingPublicKey: keys[userId],
    })),
    nextCursor: '',
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  clearChannelKeyCache();
  setKeyRecipientGuard(null);
  const masterKey = new Uint8Array(32);
  crypto.getRandomValues(masterKey);
  initChannelKeys(alice, 'unit', async () => ({
    key: masterKey,
    wrapped: 'fixture',
  }));
});

describe('createChannelKey', () => {
  it('generates a 32-byte key at version 1', () => {
    const { key, version } = createChannelKey('ch1');
    expect(key).toBeInstanceOf(Uint8Array);
    expect(key.length).toBe(32);
    expect(version).toBe(1);
  });

  it('caches the key for retrieval', async () => {
    const { key, version } = createChannelKey('ch1');
    const retrieved = await getChannelKey('ch1', version);
    expect(retrieved).toEqual(key);
  });

  it('marks channel as having a key', () => {
    expect(hasChannelKey('ch1')).toBe(false);
    createChannelKey('ch1');
    expect(hasChannelKey('ch1')).toBe(true);
  });
});

describe('getLatestKeyVersion', () => {
  it('returns null for unknown channel', () => {
    expect(getLatestKeyVersion('unknown')).toBeNull();
  });

  it('returns the latest version', () => {
    createChannelKey('ch1');
    expect(getLatestKeyVersion('ch1')).toBe(1);
  });
});

describe('wrapKeyForMembers', () => {
  it('wraps a channel key for multiple recipients', async () => {
    const channelKey = generateChannelKey();
    const members = new Map<string, Uint8Array>([
      ['alice', alice.publicKey],
      ['bob', bob.publicKey],
    ]);

    const envelopes = await wrapKeyForMembers(TEST_CH, channelKey, members);
    expect(envelopes).toHaveLength(2);

    // Each envelope should be 93 bytes (version byte + 92)
    for (const { envelope } of envelopes) {
      expect(envelope.length).toBe(93);
      expect(envelope[0]).toBe(0x02);
    }

    // Alice can unwrap her envelope
    // biome-ignore lint/style/noNonNullAssertion: test assertion — value is guaranteed by test setup
    const aliceEnvelope = envelopes.find((e) => e.userId === 'alice')!;
    const aliceAad = buildKeyWrapAAD(TEST_CH, alice.publicKey);
    const unwrapped = await unwrapChannelKey(
      aliceEnvelope.envelope,
      alice.secretKey,
      aliceAad,
    );
    expect(unwrapped).toEqual(channelKey);

    // Bob can unwrap his envelope
    // biome-ignore lint/style/noNonNullAssertion: test assertion — value is guaranteed by test setup
    const bobEnvelope = envelopes.find((e) => e.userId === 'bob')!;
    const bobAad = buildKeyWrapAAD(TEST_CH, bob.publicKey);
    const unwrappedBob = await unwrapChannelKey(
      bobEnvelope.envelope,
      bob.secretKey,
      bobAad,
    );
    expect(unwrappedBob).toEqual(channelKey);
  });
});

describe('fetchAndCacheChannelKeys', () => {
  it('fetches envelopes from server and caches them', async () => {
    const channelKey = generateChannelKey();
    const aad = buildKeyWrapAAD(TEST_CH, alice.publicKey);
    const envelope = await wrapChannelKey(channelKey, alice.publicKey, aad);

    vi.mocked(getKeyEnvelopes).mockResolvedValue([{ keyVersion: 1, envelope }]);

    await fetchAndCacheChannelKeys(TEST_CH);

    expect(getKeyEnvelopes).toHaveBeenCalledWith(TEST_CH);
    expect(hasChannelKey(TEST_CH)).toBe(true);

    const retrieved = await getChannelKey(TEST_CH, 1);
    expect(retrieved).toEqual(channelKey);
  });

  it('handles empty envelope list', async () => {
    vi.mocked(getKeyEnvelopes).mockResolvedValue([]);

    await fetchAndCacheChannelKeys(TEST_CH);
    expect(hasChannelKey(TEST_CH)).toBe(false);
  });

  it('caches multiple key versions', async () => {
    const key1 = generateChannelKey();
    const key2 = generateChannelKey();
    const aad = buildKeyWrapAAD(TEST_CH, alice.publicKey);
    const env1 = await wrapChannelKey(key1, alice.publicKey, aad);
    const env2 = await wrapChannelKey(key2, alice.publicKey, aad);

    vi.mocked(getKeyEnvelopes).mockResolvedValue([
      { keyVersion: 1, envelope: env1 },
      { keyVersion: 2, envelope: env2 },
    ]);

    await fetchAndCacheChannelKeys(TEST_CH);

    expect(await getChannelKey(TEST_CH, 1)).toEqual(key1);
    expect(await getChannelKey(TEST_CH, 2)).toEqual(key2);
    expect(getLatestKeyVersion(TEST_CH)).toBe(2);
  });
});

describe('distributeKeyToMember', () => {
  it('wraps the current key and uploads via API', async () => {
    createChannelKey(TEST_CH);

    vi.mocked(storeKeyEnvelopes).mockResolvedValue();

    await distributeKeyToMember(TEST_CH, 'bob', bob.publicKey);

    expect(storeKeyEnvelopes).toHaveBeenCalledWith(
      TEST_CH,
      1,
      expect.arrayContaining([
        expect.objectContaining({
          userId: 'bob',
          envelope: expect.any(Uint8Array),
        }),
      ]),
    );

    // Verify Bob can unwrap the envelope
    const call = vi.mocked(storeKeyEnvelopes).mock.calls[0];
    const envelope = call[2][0].envelope;
    const bobAad = buildKeyWrapAAD(TEST_CH, bob.publicKey);
    const unwrapped = await unwrapChannelKey(envelope, bob.secretKey, bobAad);
    const originalKey = await getChannelKey(TEST_CH, 1);
    expect(unwrapped).toEqual(originalKey);
  });

  it('does nothing if no key exists for channel (even after server fetch)', async () => {
    // Server returns no envelopes for this channel
    vi.mocked(getKeyEnvelopes).mockResolvedValue([]);
    await distributeKeyToMember(TEST_CH, 'bob', bob.publicKey);
    expect(storeKeyEnvelopes).not.toHaveBeenCalled();
  });
});

describe('key recipient guard', () => {
  const listed = {
    members: [
      { userId: 'alice', signingPublicKey: alice.publicKey },
      { userId: 'bob', signingPublicKey: bob.publicKey },
      { userId: 'charlie', signingPublicKey: charlie.publicKey },
    ],
    nextCursor: '',
  };
  const recipients = () =>
    vi
      .mocked(storeKeyEnvelopes)
      .mock.calls.flatMap((c) => c[2].map((e) => e.userId))
      .sort();

  it('keeps a private channel key from someone the server wrongly lists', async () => {
    createChannelKey(TEST_CH);
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(listed);
    setKeyRecipientGuard(async () => (u) => u !== 'charlie');

    await redistributeChannelKeys([TEST_CH]);
    expect(recipients()).toEqual(['alice', 'bob']);
  });

  it('wraps for everyone listed when the guard adds no limit', async () => {
    createChannelKey(TEST_CH);
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(listed);
    setKeyRecipientGuard(async () => null);

    await redistributeChannelKeys([TEST_CH]);
    expect(recipients()).toEqual(['alice', 'bob', 'charlie']);
  });

  it('refuses a key request or member add from someone without access', async () => {
    createChannelKey(TEST_CH);
    setKeyRecipientGuard(async () => (u) => u === 'bob');

    await distributeKeyToMember(TEST_CH, 'charlie', charlie.publicKey);
    expect(storeKeyEnvelopes).not.toHaveBeenCalled();
    await distributeKeyToMember(TEST_CH, 'bob', bob.publicKey);
    expect(recipients()).toEqual(['bob']);
  });

  it('distributes nothing when the check itself fails', async () => {
    createChannelKey(TEST_CH);
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(listed);
    setKeyRecipientGuard(async () => {
      throw new Error('offline');
    });

    await redistributeChannelKeys([TEST_CH]);
    await distributeKeyToMember(TEST_CH, 'bob', bob.publicKey);
    expect(storeKeyEnvelopes).not.toHaveBeenCalled();
  });
});

describe('distribution while the server is busy', () => {
  const OTHER_CH = '01HZXK5M8E3J6Q9P2RVTYWN4AC';
  const busy = () => new ConnectError('HTTP 429', Code.Unavailable);
  const members = {
    members: [{ userId: 'bob', signingPublicKey: bob.publicKey }],
    nextCursor: '',
  };
  const list = vi.mocked(listMembersWithViewChannel);
  const store = vi.mocked(storeKeyEnvelopes);

  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // Wait 1 ms, not seconds.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    store.mockReset().mockResolvedValue();
    list.mockReset().mockResolvedValue(members);
    createChannelKey(TEST_CH);
  });
  afterEach(() => {
    vi.mocked(Math.random).mockRestore();
    vi.mocked(console.error).mockRestore();
    list.mockReset();
    store.mockReset();
  });

  it('tries again until the key is stored', async () => {
    list.mockRejectedValueOnce(busy());
    store.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy());
    await redistributeChannelKeys([TEST_CH]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(store).toHaveBeenCalledTimes(3);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('does not repeat a refused call', async () => {
    store.mockRejectedValue(new ConnectError('no', Code.PermissionDenied));
    await redistributeChannelKeys([TEST_CH]);
    expect(store).toHaveBeenCalledTimes(1);
  });

  it("does not repeat storing a new channel's first key", async () => {
    const create = vi.mocked(rotateChannelKeyRpc).mockRejectedValue(busy());
    vi.mocked(getKeyEnvelopes).mockResolvedValue([]);
    await expect(provisionChannelKeyBatched(OTHER_CH, 'alice')).rejects.toThrow(
      '429',
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('stops when the session ends during the wait', async () => {
    store.mockImplementation(async () => {
      clearChannelKeyCache();
      throw busy();
    });
    await redistributeChannelKeys([TEST_CH]);
    expect(store).toHaveBeenCalledTimes(1);
  });

  it('gives up on the rest, which the next reconnect does in full', async () => {
    createChannelKey(OTHER_CH);
    await redistributeChannelKeys([TEST_CH, OTHER_CH]);
    store.mockClear();
    list.mockClear().mockRejectedValue(busy());
    await redistributeChannelKeys([TEST_CH, OTHER_CH]);
    expect(list.mock.calls.every(([id]) => id === TEST_CH)).toBe(true);

    list.mockResolvedValue(members);
    await redistributeChannelKeys([TEST_CH, OTHER_CH], {
      onlyNewRecipients: true,
    });
    expect(store.mock.calls.map(([id]) => id)).toEqual([TEST_CH, OTHER_CH]);
  });

  it("a newer reconnect's pass takes over from a waiting one", async () => {
    let second: Promise<void> | undefined;
    list.mockImplementationOnce(async () => {
      second = redistributeChannelKeys([TEST_CH], { onlyNewRecipients: true });
      throw busy();
    });
    await redistributeChannelKeys([TEST_CH], { onlyNewRecipients: true });
    await second;
    expect(list).toHaveBeenCalledTimes(2);
    expect(store).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe('redistribution on reconnect', () => {
  const stored = () =>
    vi
      .mocked(storeKeyEnvelopes)
      .mock.calls.map((c) => c[2].map((e) => e.userId).sort());
  const reconnect = () =>
    redistributeChannelKeys([TEST_CH], { onlyNewRecipients: true });

  beforeEach(() => {
    vi.mocked(storeKeyEnvelopes).mockResolvedValue();
    createChannelKey(TEST_CH);
  });

  it('wraps only for members who joined since the last distribution', async () => {
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(
      page('alice', 'bob'),
    );
    await reconnect();
    await reconnect();
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(
      page('alice', 'bob', 'charlie'),
    );
    await reconnect();

    expect(stored()).toEqual([['alice', 'bob'], ['charlie']]);
  });

  it('wraps again for a member whose signing key changed', async () => {
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(page('bob'));
    await reconnect();
    vi.mocked(listMembersWithViewChannel).mockResolvedValue({
      members: [{ userId: 'bob', signingPublicKey: charlie.publicKey }],
      nextCursor: '',
    });
    await reconnect();

    expect(stored()).toEqual([['bob'], ['bob']]);
  });

  it('wraps for everyone after a new key version', async () => {
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(
      page('alice', 'bob'),
    );
    await reconnect();
    vi.mocked(rotateChannelKeyRpc).mockResolvedValue(2);
    await rotateChannelKey(TEST_CH, new Map(), 1);
    expect(getLatestKeyVersion(TEST_CH)).toBe(2);
    await reconnect();

    expect(stored()).toEqual([
      ['alice', 'bob'],
      ['alice', 'bob'],
    ]);
  });

  it('wraps again for a member who left and came back', async () => {
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(
      page('alice', 'bob'),
    );
    await reconnect();
    // Left while we were offline: not listed on the next reconnect.
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(page('alice'));
    await reconnect();
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(
      page('alice', 'bob'),
    );
    await reconnect();

    expect(stored()).toEqual([['alice', 'bob'], ['bob']]);
  });

  it('wraps again for a member the gateway reported removed', async () => {
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(
      page('alice', 'bob'),
    );
    await reconnect();
    forgetKeyRecipient('bob', TEST_CH);
    await reconnect();
    forgetKeyRecipient('alice');
    await reconnect();

    expect(stored()).toEqual([['alice', 'bob'], ['bob'], ['alice']]);
  });

  it('does not record a member whose envelope failed to store', async () => {
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(
      page('alice', 'bob'),
    );
    vi.mocked(storeKeyEnvelopes).mockRejectedValueOnce(new Error('503'));
    await reconnect();
    await reconnect();

    expect(stored()).toEqual([
      ['alice', 'bob'],
      ['alice', 'bob'],
    ]);
  });

  it('a permission-change redistribution still wraps for everyone', async () => {
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(
      page('alice', 'bob'),
    );
    await reconnect();
    await redistributeChannelKeys([TEST_CH]);

    expect(stored()).toEqual([
      ['alice', 'bob'],
      ['alice', 'bob'],
    ]);
  });
});

describe('rotateChannelKey', () => {
  it('generates new key, wraps for members, and calls rotate RPC', async () => {
    createChannelKey(TEST_CH);

    const remaining = new Map<string, Uint8Array>([['alice', alice.publicKey]]);

    vi.mocked(rotateChannelKeyRpc).mockResolvedValue(2);

    const newVersion = await rotateChannelKey(TEST_CH, remaining, 1);
    expect(newVersion).toBe(2);

    expect(rotateChannelKeyRpc).toHaveBeenCalledWith(
      TEST_CH,
      1,
      expect.arrayContaining([
        expect.objectContaining({
          userId: 'alice',
          envelope: expect.any(Uint8Array),
        }),
      ]),
    );

    // New key should be cached
    expect(getLatestKeyVersion(TEST_CH)).toBe(2);
    const newKey = await getChannelKey(TEST_CH, 2);
    expect(newKey.length).toBe(32);
  });
});

describe('getCachedChannelIds', () => {
  it('returns all cached channel IDs', () => {
    createChannelKey('ch1');
    createChannelKey('ch2');
    createChannelKey('ch3');

    const ids = getCachedChannelIds();
    expect(ids).toHaveLength(3);
    expect(ids).toContain('ch1');
    expect(ids).toContain('ch2');
    expect(ids).toContain('ch3');
  });

  it('returns empty array when no keys cached', () => {
    expect(getCachedChannelIds()).toEqual([]);
  });
});

describe('forgetChannelKeys', () => {
  it('drops only the named channels and persists the change', async () => {
    createChannelKey('left');
    createChannelKey('kept');
    await flushChannelKeys();
    vi.mocked(storeChannelKeys).mockClear();

    forgetChannelKeys(['left']);
    expect(hasChannelKey('left')).toBe(false);
    expect(getLatestKeyVersion('left')).toBeNull();
    expect(getCachedChannelIds()).toEqual(['kept']);

    await flushChannelKeys();
    expect(storeChannelKeys).toHaveBeenCalledTimes(1);
  });

  it('persists an empty cache when the last key is forgotten', async () => {
    createChannelKey('only');
    await flushChannelKeys();
    vi.mocked(storeChannelKeys).mockClear();

    forgetChannelKeys(['only']);
    await flushChannelKeys();
    // Without this write the stored cache would bring the key back on the
    // next start.
    expect(storeChannelKeys).toHaveBeenCalledTimes(1);
  });

  it('keeps a fetch already in flight from restoring the key', async () => {
    const key = generateChannelKey();
    const envelope = await wrapChannelKey(
      key,
      alice.publicKey,
      buildKeyWrapAAD(TEST_CH, alice.publicKey),
    );
    let respond!: (v: { keyVersion: number; envelope: Uint8Array }[]) => void;
    vi.mocked(getKeyEnvelopes).mockReturnValue(
      new Promise((resolve) => {
        respond = resolve;
      }),
    );

    const fetching = fetchAndCacheChannelKeys(TEST_CH);
    forgetChannelKeys([TEST_CH]);
    respond([{ keyVersion: 1, envelope }]);
    await fetching;

    expect(hasChannelKey(TEST_CH)).toBe(false);
  });

  it('is a no-op for channels with no cached key', () => {
    createChannelKey('kept');
    forgetChannelKeys(['unknown']);
    expect(getCachedChannelIds()).toEqual(['kept']);
  });

  it('does not write an empty, never-loaded cache on flush', async () => {
    await flushChannelKeys();
    expect(storeChannelKeys).not.toHaveBeenCalled();
  });
});

describe('persistence', () => {
  it('schedules persist after createChannelKey', async () => {
    createChannelKey('ch1');

    // Flush to trigger persist
    await flushChannelKeys();

    expect(storeChannelKeys).toHaveBeenCalled();
  });

  it('loads cached keys from storage on bootstrap', async () => {
    // Create some keys and persist them
    createChannelKey('ch1');
    await flushChannelKeys();

    // Get the stored encrypted blob
    const storedCall = vi.mocked(storeChannelKeys).mock.calls[0];
    const encryptedKeys = storedCall[0];
    const iv = storedCall[1];

    // Clear cache and set up loadChannelKeys to return stored data
    clearChannelKeyCache();
    const masterKey = new Uint8Array(32);
    crypto.getRandomValues(masterKey);
    initChannelKeys(alice, 'unit', async () => ({
      key: masterKey,
      wrapped: 'fixture',
    }));

    vi.mocked(loadChannelKeys).mockResolvedValue({ encryptedKeys, iv });

    // The keys won't decrypt since we used a different master key,
    // but the function should not throw
    await expect(loadCachedChannelKeys()).resolves.not.toThrow();
  });
});

describe('clearChannelKeyCache', () => {
  it('clears all cached keys', () => {
    createChannelKey('ch1');
    createChannelKey('ch2');
    expect(getCachedChannelIds()).toHaveLength(2);

    clearChannelKeyCache();
    expect(getCachedChannelIds()).toEqual([]);
    expect(hasChannelKey('ch1')).toBe(false);
  });
});

describe('key version isolation', () => {
  it('v1 key cannot decrypt v2 message', async () => {
    // Create a channel key (v1)
    const { key: keyV1 } = createChannelKey('ch-iso');
    const aad = buildContextAAD(PURPOSE_MESSAGE, TEST_CH, 1);

    // Encrypt with v1
    const plaintext = new TextEncoder().encode('version-1-message');
    const encrypted = await encryptPayload(keyV1, plaintext, aad);

    // Generate a different key to simulate v2
    const keyV2 = generateChannelKey();

    // v2 key should not decrypt v1 message
    await expect(decryptPayload(keyV2, encrypted, aad)).rejects.toThrow();
  });
});

describe('historical key versions', () => {
  it('fetches a version older than the cache keeps (kept Space file after many rotations)', async () => {
    const aad = buildKeyWrapAAD(TEST_CH, alice.publicKey);
    const keys = Array.from({ length: 6 }, () => generateChannelKey());
    const envelopes = await Promise.all(
      keys.map(async (k, i) => ({
        keyVersion: i + 1,
        envelope: await wrapChannelKey(k, alice.publicKey, aad),
      })),
    );
    vi.mocked(getKeyEnvelopes).mockResolvedValue(envelopes);

    // The latest versions populate the main cache…
    expect(await getChannelKey(TEST_CH, 6)).toEqual(keys[5]);
    expect(getLatestKeyVersion(TEST_CH)).toBe(6);
    // …and v1, evicted from it, is still served.
    expect(await getChannelKey(TEST_CH, 1)).toEqual(keys[0]);
    expect(await getChannelKey(TEST_CH, 2)).toEqual(keys[1]);
    // Served from memory the second time.
    expect(getKeyEnvelopes).toHaveBeenCalledTimes(1);
  });

  it('throws ChannelKeyUnavailableError when the device has no envelope for the version', async () => {
    const aad = buildKeyWrapAAD(TEST_CH, alice.publicKey);
    vi.mocked(getKeyEnvelopes).mockResolvedValue([
      {
        keyVersion: 4,
        envelope: await wrapChannelKey(
          generateChannelKey(),
          alice.publicKey,
          aad,
        ),
      },
    ]);
    await expect(getChannelKey(TEST_CH, 1)).rejects.toBeInstanceOf(
      ChannelKeyUnavailableError,
    );
  });

  it('forgets historical keys on logout', async () => {
    const aad = buildKeyWrapAAD(TEST_CH, alice.publicKey);
    const keys = Array.from({ length: 5 }, () => generateChannelKey());
    vi.mocked(getKeyEnvelopes).mockResolvedValue(
      await Promise.all(
        keys.map(async (k, i) => ({
          keyVersion: i + 1,
          envelope: await wrapChannelKey(k, alice.publicKey, aad),
        })),
      ),
    );
    await getChannelKey(TEST_CH, 1);
    clearChannelKeyCache();
    initChannelKeys(alice, 'unit', async () => ({
      key: new Uint8Array(32),
      wrapped: 'fixture',
    }));
    vi.mocked(getKeyEnvelopes).mockResolvedValue([]);
    await expect(getChannelKey(TEST_CH, 1)).rejects.toBeInstanceOf(
      ChannelKeyUnavailableError,
    );
  });
});

describe('rapid sequential rotations', () => {
  it('handles 5 rotations in succession', async () => {
    const rapidCh = '01HZXK5M8E3J6Q9P2RVTYWN4AE';
    createChannelKey(rapidCh);

    // Mock 5 sequential rotations
    for (let i = 0; i < 5; i++) {
      const newVersion = i + 2;
      vi.mocked(rotateChannelKeyRpc).mockResolvedValueOnce(newVersion);

      const members = new Map<string, Uint8Array>();
      members.set('user-a', alice.publicKey);

      await rotateChannelKey(rapidCh, members, i + 1);
    }

    // Should have called rotateChannelKeyRpc 5 times
    expect(rotateChannelKeyRpc).toHaveBeenCalledTimes(5);

    // Latest version should be 6
    expect(getLatestKeyVersion(rapidCh)).toBe(6);
  });
});

describe('pre-initialization error paths', () => {
  // This nested describe does NOT call initChannelKeys in its beforeEach
  beforeEach(() => {
    vi.clearAllMocks();
    clearChannelKeyCache();
    // Intentionally NO initChannelKeys call — identity is null
  });

  it('fetchAndCacheChannelKeys throws "Channel keys not initialized" when identity is null', async () => {
    await expect(fetchAndCacheChannelKeys('ch1')).rejects.toThrow(
      'Channel keys not initialized',
    );
  });

  it('getChannelKey throws when identity is null and key not cached', async () => {
    await expect(getChannelKey('ch1', 1)).rejects.toThrow(
      'Channel keys not initialized',
    );
  });

  it('lazyInitChannelKey returns false when identity is null', async () => {
    const result = await lazyInitChannelKey('ch1', 'user-1');
    expect(result).toBe(false);
  });
});

describe('fetch deduplication', () => {
  it('coalesces concurrent fetches for same channel into single API call', async () => {
    const channelKey = generateChannelKey();
    const aad = buildKeyWrapAAD(TEST_CH, alice.publicKey);
    const envelope = await wrapChannelKey(channelKey, alice.publicKey, aad);

    vi.mocked(getKeyEnvelopes).mockResolvedValue([{ keyVersion: 1, envelope }]);

    // Fire two concurrent fetches for the same channel
    const [r1, r2] = await Promise.all([
      fetchAndCacheChannelKeys(TEST_CH),
      fetchAndCacheChannelKeys(TEST_CH),
    ]);

    // Both resolve but only one API call was made
    expect(r1).toBeUndefined();
    expect(r2).toBeUndefined();
    expect(getKeyEnvelopes).toHaveBeenCalledTimes(1);
  });

  it('allows new fetch after previous completes', async () => {
    const channelKey = generateChannelKey();
    const aad = buildKeyWrapAAD(TEST_CH, alice.publicKey);
    const envelope = await wrapChannelKey(channelKey, alice.publicKey, aad);

    vi.mocked(getKeyEnvelopes).mockResolvedValue([{ keyVersion: 1, envelope }]);

    await fetchAndCacheChannelKeys(TEST_CH);
    expect(getKeyEnvelopes).toHaveBeenCalledTimes(1);

    await fetchAndCacheChannelKeys(TEST_CH);
    expect(getKeyEnvelopes).toHaveBeenCalledTimes(2);
  });
});

describe('lazyInitChannelKey', () => {
  it('creates new key and stores self-envelope when no key exists', async () => {
    // Fetch-first returns nothing — no existing keys
    vi.mocked(getKeyEnvelopes).mockResolvedValue([]);
    vi.mocked(rotateChannelKeyRpc).mockResolvedValue(1);
    vi.mocked(listMembersWithViewChannel).mockResolvedValue({
      members: [],
      nextCursor: '',
    });

    const result = await lazyInitChannelKey(TEST_CH, 'alice');

    expect(result).toBe(true);
    expect(rotateChannelKeyRpc).toHaveBeenCalledWith(
      TEST_CH,
      0,
      expect.arrayContaining([
        expect.objectContaining({
          userId: 'alice',
          envelope: expect.any(Uint8Array),
        }),
      ]),
    );
    expect(hasChannelKey(TEST_CH)).toBe(true);
  });

  it('on version conflict, re-fetches the winner key', async () => {
    // rotateChannelKeyRpc throws (version conflict)
    vi.mocked(rotateChannelKeyRpc).mockRejectedValue(
      new Error('version conflict'),
    );

    // First fetch-first returns nothing, then re-fetch after conflict returns winner
    const winnerKey = generateChannelKey();
    const winnerAad = buildKeyWrapAAD(TEST_CH, alice.publicKey);
    const winnerEnvelope = await wrapChannelKey(
      winnerKey,
      alice.publicKey,
      winnerAad,
    );
    vi.mocked(getKeyEnvelopes)
      .mockResolvedValueOnce([]) // fetch-first: no keys yet
      .mockResolvedValueOnce([{ keyVersion: 1, envelope: winnerEnvelope }]); // re-fetch after conflict

    const result = await lazyInitChannelKey(TEST_CH, 'alice');

    expect(result).toBe(true);
    expect(getKeyEnvelopes).toHaveBeenCalledTimes(2);
    expect(hasChannelKey(TEST_CH)).toBe(true);
  });

  it('deduplicates concurrent lazy init calls', async () => {
    const dedupCh = '01HZXK5M8E3J6Q9P2RVTYWN4AD';
    // Fetch-first returns nothing — no existing keys
    vi.mocked(getKeyEnvelopes).mockResolvedValue([]);
    vi.mocked(rotateChannelKeyRpc).mockResolvedValue(1);
    vi.mocked(listMembersWithViewChannel).mockResolvedValue({
      members: [],
      nextCursor: '',
    });

    const [r1, r2] = await Promise.all([
      lazyInitChannelKey(dedupCh, 'alice'),
      lazyInitChannelKey(dedupCh, 'alice'),
    ]);

    // Both get the same result but RPC called only once
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(rotateChannelKeyRpc).toHaveBeenCalledTimes(1);
  });
});

describe('provisioning a new channel', () => {
  const provisioners: [string, () => Promise<unknown>][] = [
    [
      'provisionChannelKeyBatched',
      () => provisionChannelKeyBatched(TEST_CH, 'alice'),
    ],
    [
      'provisionChannelKey',
      () =>
        provisionChannelKey(
          TEST_CH,
          new Map([
            ['alice', alice.publicKey],
            ['bob', bob.publicKey],
          ]),
        ),
    ],
  ];

  beforeEach(() => {
    vi.mocked(getKeyEnvelopes).mockReset().mockResolvedValue([]);
    vi.mocked(rotateChannelKeyRpc).mockReset().mockResolvedValue(1);
    vi.mocked(storeKeyEnvelopes).mockReset().mockResolvedValue();
    vi.mocked(listMembersWithViewChannel)
      .mockReset()
      .mockResolvedValue(page('alice', 'bob'));
  });

  describe.each(provisioners)('%s', (_name, provision) => {
    it('keeps no key the server never took, so a reconnect stores none', async () => {
      const limited = new Error('rate limited');
      vi.mocked(rotateChannelKeyRpc).mockRejectedValue(limited);
      vi.mocked(storeKeyEnvelopes).mockRejectedValue(limited);

      await expect(provision()).rejects.toThrow('rate limited');
      expect(hasChannelKey(TEST_CH)).toBe(false);

      // Bob makes the key meanwhile; our reconnect must not replace it.
      vi.mocked(storeKeyEnvelopes).mockReset().mockResolvedValue();
      await redistributeChannelKeys(getCachedChannelIds(), {
        onlyNewRecipients: true,
      });
      expect(storeKeyEnvelopes).not.toHaveBeenCalled();
    });

    it('has no key to hand out while the server has yet to take it', async () => {
      let accept!: (version: number) => void;
      vi.mocked(rotateChannelKeyRpc).mockReturnValue(
        new Promise((resolve) => {
          accept = resolve;
        }),
      );
      const provisioning = provision();
      await vi.waitFor(() => expect(rotateChannelKeyRpc).toHaveBeenCalled());
      expect(hasChannelKey(TEST_CH)).toBe(false);

      accept(1);
      await provisioning;
      expect(getLatestKeyVersion(TEST_CH)).toBe(1);
    });

    it("takes another member's key when they made it first", async () => {
      const theirs = generateChannelKey();
      vi.mocked(rotateChannelKeyRpc).mockRejectedValue(
        new Error('version mismatch'),
      );
      vi.mocked(getKeyEnvelopes).mockResolvedValue([
        {
          keyVersion: 1,
          envelope: await wrapChannelKey(
            theirs,
            alice.publicKey,
            buildKeyWrapAAD(TEST_CH, alice.publicKey),
          ),
        },
      ]);

      await provision();
      expect(await getChannelKey(TEST_CH, 1)).toEqual(theirs);
      expect(storeKeyEnvelopes).not.toHaveBeenCalled();
    });

    it('keeps no key for a channel forgotten while it was being made', async () => {
      vi.mocked(rotateChannelKeyRpc).mockImplementation(async () => {
        forgetChannelKeys([TEST_CH]);
        return 1;
      });

      await expect(provision()).rejects.toThrow('forgotten');
      expect(hasChannelKey(TEST_CH)).toBe(false);
      expect(storeKeyEnvelopes).not.toHaveBeenCalled();
    });
  });

  it('hands out its key when the server took it but the answer was lost', async () => {
    vi.mocked(rotateChannelKeyRpc).mockImplementation(
      async (_channelId, _expected, envelopes) => {
        vi.mocked(getKeyEnvelopes).mockResolvedValue([
          { keyVersion: 1, envelope: envelopes[0].envelope },
        ]);
        throw new Error('network');
      },
    );

    expect(await lazyInitChannelKey(TEST_CH, 'alice')).toBe(true);
    await vi.waitFor(() => expect(storeKeyEnvelopes).toHaveBeenCalled());
    const recipients = vi
      .mocked(storeKeyEnvelopes)
      .mock.calls.flatMap(([, , envelopes]) => envelopes.map((e) => e.userId));
    expect(recipients).toContain('bob');
  });

  it('creates the key for the members too, not for the creator alone', async () => {
    setKeyRecipientGuard(async () => (userId) => userId !== 'charlie');
    vi.mocked(listMembersWithViewChannel).mockResolvedValue(
      page('alice', 'bob', 'charlie'),
    );

    await provisionChannelKeyBatched(TEST_CH, 'alice');
    const envelopes = vi.mocked(rotateChannelKeyRpc).mock.lastCall?.[2];
    expect(envelopes?.map((e) => e.userId)).toEqual(['alice', 'bob']);
    expect(storeKeyEnvelopes).not.toHaveBeenCalled();
  });

  it('creates no key when the members cannot be listed', async () => {
    vi.mocked(listMembersWithViewChannel).mockRejectedValue(new Error('429'));
    await expect(provisionChannelKeyBatched(TEST_CH, 'alice')).rejects.toThrow(
      '429',
    );
    expect(rotateChannelKeyRpc).not.toHaveBeenCalled();
    expect(hasChannelKey(TEST_CH)).toBe(false);
  });

  it('keeps the created key when handing it to a later page fails, for a reconnect to finish', async () => {
    vi.mocked(listMembersWithViewChannel).mockImplementation(
      async (_channelId, cursor) =>
        cursor ? page('bob') : { ...page('alice'), nextCursor: 'alice' },
    );
    vi.mocked(storeKeyEnvelopes).mockRejectedValueOnce(new Error('503'));
    await expect(provisionChannelKeyBatched(TEST_CH, 'alice')).rejects.toThrow(
      '503',
    );
    const key = await getChannelKey(TEST_CH, 1);

    await redistributeChannelKeys([TEST_CH], { onlyNewRecipients: true });
    const envelope = vi
      .mocked(storeKeyEnvelopes)
      .mock.lastCall?.[2].find((e) => e.userId === 'bob')?.envelope;
    if (!envelope) throw new Error('bob got no envelope');
    expect(
      await unwrapChannelKey(
        envelope,
        bob.secretKey,
        buildKeyWrapAAD(TEST_CH, bob.publicKey),
      ),
    ).toEqual(key);
  });
});
