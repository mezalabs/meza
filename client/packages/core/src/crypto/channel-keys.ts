/**
 * Channel key management for static channel key E2EE.
 *
 * Each encrypted channel has a versioned AES-256-GCM symmetric key.
 * Keys are wrapped to each member's X25519 public key via ECIES and
 * stored server-side as envelopes. This module handles the full lifecycle:
 * creation, wrapping, unwrapping, caching, distribution, and rotation.
 *
 * Cache layers: memory Map → IndexedDB (blob-encrypted) → server fetch.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import {
  getKeyEnvelopes,
  listMembersWithViewChannel,
  rotateChannelKeyRpc,
  storeKeyEnvelopes,
} from '../api/keys.ts';
import { repository } from '../store/auth.ts';
import { retryWithBackoff } from '../utils/retry.ts';
import { buildKeyWrapAAD } from './aad.ts';
import { aesGcmDecrypt, aesGcmEncrypt } from './keys.ts';
import type { IdentityKeypair } from './primitives.ts';
import {
  generateChannelKey,
  unwrapChannelKey,
  wrapChannelKey,
} from './primitives.ts';
import { loadChannelKeys } from './storage.ts';

// --- Module state ---

let identityKeypair: IdentityKeypair | null = null;
let cacheOwner: string | null = null;
type CacheMaterial = { key: Uint8Array; wrapped: string };
let cacheMaterial: (() => Promise<CacheMaterial>) | null = null;

/** channelId → (version → channelKey) */
const channelKeyCache = new Map<string, Map<number, Uint8Array>>();

/**
 * Older key versions fetched on demand, `${channelId}:${version}` → key.
 * The main cache keeps only the newest few versions per channel, but a file
 * kept in a Space can outlive many rotations. Memory only, bounded, LRU.
 */
const historicalKeyCache = new Map<string, Uint8Array>();
const MAX_HISTORICAL_KEYS = 64;

function rememberHistoricalKey(
  channelId: string,
  version: number,
  key: Uint8Array,
): void {
  const id = `${channelId}:${version}`;
  historicalKeyCache.delete(id);
  historicalKeyCache.set(id, key);
  while (historicalKeyCache.size > MAX_HISTORICAL_KEYS) {
    const oldest = historicalKeyCache.keys().next().value;
    if (oldest === undefined) break;
    historicalKeyCache.delete(oldest);
  }
}

function recallHistoricalKey(
  channelId: string,
  version: number,
): Uint8Array | undefined {
  const id = `${channelId}:${version}`;
  const key = historicalKeyCache.get(id);
  if (key) {
    historicalKeyCache.delete(id);
    historicalKeyCache.set(id, key);
  }
  return key;
}

/**
 * Thrown when this device is not entitled to a channel key version (the
 * server returned no envelope for it). Callers show "key unavailable";
 * there is no fallback.
 */
export class ChannelKeyUnavailableError extends Error {
  constructor(
    readonly channelId: string,
    readonly version: number,
  ) {
    super(`Channel key not available: ${channelId} v${version}`);
    this.name = 'ChannelKeyUnavailableError';
  }
}

let persistTimeout: ReturnType<typeof setTimeout> | null = null;
const PERSIST_DEBOUNCE_MS = 100;

/** In-flight fetch deduplication: channelId → pending promise */
const fetchInFlight = new Map<string, Promise<void>>();

/** In-flight lazy-init deduplication: channelId → pending promise */
const lazyInitInFlight = new Map<string, Promise<boolean>>();

/**
 * Bumped by forgetChannelKeys, so a fetch or key creation that was already
 * running when the channel was forgotten doesn't put its key back.
 */
const forgetEpoch = new Map<string, number>();

/**
 * Who this session has already stored an envelope for, per channel: the key
 * version and, per user, the signing key it was wrapped to. A reconnect's
 * redistribution skips them, so it re-wraps and re-stores only for members
 * who are new or whose key changed. Memory only, and never persisted: a
 * page load starts empty and distributes in full once.
 */
const distributedTo = new Map<
  string,
  { version: number; recipients: Map<string, string> }
>();

function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/**
 * Forget that this session gave a user a channel's key (in every channel when
 * none is named). Call when the server may have deleted their envelope: they
 * left or were removed, so if they come back the next redistribution wraps
 * for them again.
 */
export function forgetKeyRecipient(userId: string, channelId?: string): void {
  if (channelId !== undefined) {
    distributedTo.get(channelId)?.recipients.delete(userId);
    return;
  }
  for (const entry of distributedTo.values()) entry.recipients.delete(userId);
}

// --- Initialization ---

/**
 * Initialize the channel keys module with the user's identity and master key.
 * Called from session.ts during bootstrap.
 */
export function initChannelKeys(
  identity: IdentityKeypair,
  owner: string,
  material: () => Promise<CacheMaterial>,
): void {
  identityKeypair = identity;
  cacheOwner = owner;
  cacheMaterial = material;
}

/**
 * Clear all channel key state (on logout).
 */
export function clearChannelKeyCache(): void {
  if (persistTimeout) {
    clearTimeout(persistTimeout);
    persistTimeout = null;
  }
  channelKeyCache.clear();
  historicalKeyCache.clear();
  distributedTo.clear();
  fetchInFlight.clear();
  lazyInitInFlight.clear();
  identityKeypair = null;
  cacheOwner = null;
  cacheMaterial = null;
}

// --- Persistence (IndexedDB, blob-encrypted) ---

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function serializeCache(): Uint8Array {
  const obj: Record<string, Record<string, string>> = {};
  for (const [channelId, versionMap] of channelKeyCache) {
    const versions: Record<string, string> = {};
    for (const [version, key] of versionMap) {
      versions[String(version)] = bytesToBase64(key);
    }
    obj[channelId] = versions;
  }
  return new TextEncoder().encode(JSON.stringify(obj));
}

function deserializeCache(data: Uint8Array): void {
  const json = new TextDecoder().decode(data);
  const obj = JSON.parse(json) as Record<string, Record<string, string>>;
  for (const [channelId, versions] of Object.entries(obj)) {
    const versionMap = new Map<number, Uint8Array>();
    for (const [version, keyB64] of Object.entries(versions)) {
      versionMap.set(Number(version), base64ToBytes(keyB64));
    }
    channelKeyCache.set(channelId, versionMap);
  }
}

async function persistToStorage(): Promise<void> {
  const owner = cacheOwner,
    material = cacheMaterial;
  if (!owner || !material) return;
  const { key, wrapped } = await material();
  if (material !== cacheMaterial) return;
  const plaintext = serializeCache();
  try {
    const { ciphertext, iv } = await aesGcmEncrypt(key, plaintext);
    await repository().storeChannelCache(
      owner,
      { encryptedKeys: ciphertext, iv },
      wrapped,
    );
  } finally {
    plaintext.fill(0);
  }
}

function schedulePersist(): void {
  if (persistTimeout) clearTimeout(persistTimeout);
  persistTimeout = setTimeout(() => {
    persistTimeout = null;
    persistToStorage().catch((err) =>
      console.error('[E2EE] Failed to persist channel keys:', err),
    );
  }, PERSIST_DEBOUNCE_MS);
}

/**
 * Flush any pending debounced persist immediately.
 * Call before session teardown to avoid data loss.
 */
export async function flushChannelKeys(): Promise<void> {
  const pending = persistTimeout !== null;
  if (persistTimeout) {
    clearTimeout(persistTimeout);
    persistTimeout = null;
  }
  // An empty cache is written only when a change asked for it (the last
  // keys were forgotten); otherwise it may simply not be loaded yet.
  if (cacheMaterial && (pending || channelKeyCache.size > 0)) {
    await persistToStorage();
  }
}

/**
 * Load cached channel keys from IndexedDB into memory.
 * Called during session bootstrap.
 */
export async function loadCachedChannelKeys(): Promise<void> {
  const owner = cacheOwner,
    material = cacheMaterial;
  if (!material || !owner) return;
  const { key, wrapped } = await material();
  const stored = await loadChannelKeys();
  if (!stored) return;
  try {
    const plaintext = await aesGcmDecrypt(key, stored.encryptedKeys, stored.iv);
    if (cacheOwner === owner && material === cacheMaterial)
      deserializeCache(plaintext);
  } catch (err) {
    console.error('[E2EE] Failed to decrypt cached channel keys:', err);
    // Clear the stale/corrupt cache so we don't retry on every startup.
    await repository()
      .storeChannelCache(owner, null, wrapped)
      .catch(() => {});
  }
}

// --- Cache helpers ---

const MAX_VERSIONS_PER_CHANNEL = 3;

/** The key service's limit (maxEnvelopeBatch). */
const MAX_ENVELOPES_PER_CALL = 1000;

function setCachedKey(
  channelId: string,
  version: number,
  key: Uint8Array,
): void {
  let versionMap = channelKeyCache.get(channelId);
  if (!versionMap) {
    versionMap = new Map();
    channelKeyCache.set(channelId, versionMap);
  }
  versionMap.set(version, key);

  // Prune old versions beyond retention limit
  if (versionMap.size > MAX_VERSIONS_PER_CHANNEL) {
    const versions = [...versionMap.keys()].sort((a, b) => a - b);
    const toRemove = versions.slice(
      0,
      versions.length - MAX_VERSIONS_PER_CHANNEL,
    );
    for (const v of toRemove) {
      // Keep evicted versions reachable in memory: a file kept in a Space
      // can be encrypted under a version many rotations old.
      const evicted = versionMap.get(v);
      if (evicted) rememberHistoricalKey(channelId, v, evicted);
      versionMap.delete(v);
    }
  }
}

// --- Public API ---

/**
 * Check if we have any key for a channel.
 */
export function hasChannelKey(channelId: string): boolean {
  const versionMap = channelKeyCache.get(channelId);
  return !!versionMap && versionMap.size > 0;
}

/**
 * Get the latest key version number for a channel, or null if none cached.
 */
export function getLatestKeyVersion(channelId: string): number | null {
  const versionMap = channelKeyCache.get(channelId);
  if (!versionMap || versionMap.size === 0) return null;
  let max = 0;
  for (const v of versionMap.keys()) {
    if (v > max) max = v;
  }
  return max;
}

/**
 * Get a channel key by version. Falls back to server fetch if not cached.
 */
export async function getChannelKey(
  channelId: string,
  version: number,
): Promise<Uint8Array> {
  const versionMap = channelKeyCache.get(channelId);
  if (versionMap) {
    const key = versionMap.get(version);
    if (key) return key;
  }
  const historical = recallHistoricalKey(channelId, version);
  if (historical) return historical;

  // Not in cache — fetch from server. The fetch also records every
  // version it unwraps in the historical cache, so a version older than
  // the main cache keeps is still found.
  await fetchAndCacheChannelKeys(channelId);

  const key =
    channelKeyCache.get(channelId)?.get(version) ??
    recallHistoricalKey(channelId, version);
  if (!key) {
    throw new ChannelKeyUnavailableError(channelId, version);
  }
  return key;
}

/**
 * Put a new version-1 key in the cache, as if the server had it. For test
 * setup only: a cached key the server doesn't have can overwrite another
 * member's on the next reconnect. New channels use provisionChannelKey.
 */
export function createChannelKey(channelId: string): {
  key: Uint8Array;
  version: number;
} {
  const key = generateChannelKey();
  const version = 1;
  setCachedKey(channelId, version, key);
  schedulePersist();
  return { key, version };
}

/**
 * Wrap a channel key for multiple members using ECIES.
 * Returns envelopes ready for upload via StoreKeyEnvelopes RPC.
 */
export async function wrapKeyForMembers(
  channelId: string,
  channelKey: Uint8Array,
  memberPublicKeys: Map<string, Uint8Array>,
): Promise<Array<{ userId: string; envelope: Uint8Array }>> {
  return Promise.all(
    [...memberPublicKeys.entries()].map(async ([userId, edPub]) => ({
      userId,
      envelope: await wrapChannelKey(
        channelKey,
        edPub,
        buildKeyWrapAAD(channelId, edPub),
      ),
    })),
  );
}

/**
 * Fetch channel key envelopes from the server, unwrap, and cache.
 * Concurrent calls for the same channel are coalesced into a single fetch.
 */
export function fetchAndCacheChannelKeys(channelId: string): Promise<void> {
  const existing = fetchInFlight.get(channelId);
  if (existing) return existing;

  const promise = doFetchAndCache(channelId).finally(() => {
    if (fetchInFlight.get(channelId) === promise)
      fetchInFlight.delete(channelId);
  });
  fetchInFlight.set(channelId, promise);
  return promise;
}

function guardCache() {
  const owner = cacheOwner;
  return () => {
    if (!owner || cacheOwner !== owner)
      throw new Error('Channel key session superseded');
  };
}

/** Rate limited (HTTP 429) or briefly away: Connect reports both the same. */
export function isBusy(err: unknown): boolean {
  return err instanceof ConnectError && err.code === Code.Unavailable;
}

/**
 * Make a key distribution call, waiting and trying again while the server is
 * busy: calls for every channel in a row can run past the rate limit, and
 * giving up would leave members without a key until a later reconnect.
 *
 * Only for a key version the server already has. Storing a new channel's
 * first key late could replace one another member made in the meantime.
 */
function retryWhileBusy<T>(
  check: () => void,
  call: () => Promise<T>,
): Promise<T> {
  return retryWithBackoff(
    () => {
      check();
      return call();
    },
    {
      maxAttempts: 8,
      initialDelayMs: 500,
      maxDelayMs: 8_000,
      shouldRetry: isBusy,
    },
  );
}

async function doFetchAndCache(channelId: string): Promise<void> {
  if (!identityKeypair) {
    throw new Error('Channel keys not initialized');
  }

  const check = guardCache();
  const epoch = forgetEpoch.get(channelId);
  const envelopes = await getKeyEnvelopes(channelId);
  check();
  if (envelopes.length === 0 || forgetEpoch.get(channelId) !== epoch) return;

  for (const { keyVersion, envelope } of envelopes) {
    const aad = buildKeyWrapAAD(channelId, identityKeypair.publicKey);
    const key = await unwrapChannelKey(
      envelope,
      identityKeypair.secretKey,
      aad,
    );
    check();
    setCachedKey(channelId, keyVersion, key);
  }
  schedulePersist();
}

/**
 * Limits who this client wraps a channel's key for, on top of the server's
 * own check: resolves to null when it adds no limit, or to a predicate over
 * user IDs. api/chat.ts registers one that applies the private channel rule
 * (see private-channel-recipients.ts).
 */
export type KeyRecipientGuard = (
  channelId: string,
) => Promise<((userId: string) => boolean) | null>;

let keyRecipientGuard: KeyRecipientGuard | null = null;

export function setKeyRecipientGuard(guard: KeyRecipientGuard | null): void {
  keyRecipientGuard = guard;
}

/** The registered guard's predicate for a channel; fails closed on error. */
async function keyRecipientFilter(
  channelId: string,
): Promise<((userId: string) => boolean) | null> {
  if (!keyRecipientGuard) return null;
  try {
    return await keyRecipientGuard(channelId);
  } catch (err) {
    console.warn(
      `[E2EE] key recipient check failed for ${channelId}; not distributing:`,
      err,
    );
    return () => false;
  }
}

/**
 * Distribute the current channel key to a new member.
 * Wraps the latest key version and uploads the envelope.
 */
export async function distributeKeyToMember(
  channelId: string,
  userId: string,
  memberEdPub: Uint8Array,
): Promise<void> {
  const check = guardCache();
  const allow = await keyRecipientFilter(channelId);
  if (allow && !allow(userId)) {
    console.warn(
      `[E2EE] not distributing ${channelId}'s key to ${userId}: no access`,
    );
    return;
  }
  let version = getLatestKeyVersion(channelId);

  // Cache miss — attempt server fetch before giving up
  if (version === null) {
    try {
      check();
      await fetchAndCacheChannelKeys(channelId);
    } catch (err) {
      console.warn(
        `[E2EE] distributeKeyToMember fetch failed for ${channelId}:`,
        err,
      );
      return;
    }
    check();
    version = getLatestKeyVersion(channelId);
    if (version === null) return;
  }

  const key = channelKeyCache.get(channelId)?.get(version);
  if (!key) return;
  const aad = buildKeyWrapAAD(channelId, memberEdPub);
  const envelope = await wrapChannelKey(key, memberEdPub, aad);
  await retryWhileBusy(check, () =>
    storeKeyEnvelopes(channelId, version, [{ userId, envelope }]),
  );
}

/**
 * Lazily initialize a channel key for a channel that has none.
 * Fetch-first: tries to retrieve existing keys from the server before
 * creating a new one with RotateChannelKey(expectedVersion=0).
 * After creation, distributes to all members with ViewChannel.
 *
 * @param channelId - Channel to create a key for
 * @param userId - Current user's ID (for the self-envelope)
 * @returns true if key is now available (created or fetched)
 */
export function lazyInitChannelKey(
  channelId: string,
  userId: string,
): Promise<boolean> {
  const existing = lazyInitInFlight.get(channelId);
  if (existing) return existing;

  const promise = doLazyInit(channelId, userId).finally(() => {
    if (lazyInitInFlight.get(channelId) === promise)
      lazyInitInFlight.delete(channelId);
  });
  lazyInitInFlight.set(channelId, promise);
  return promise;
}

async function doLazyInit(channelId: string, userId: string): Promise<boolean> {
  const check = guardCache();
  if (!identityKeypair) return false;

  // Fetch-first: try to get existing keys from the server
  try {
    check();
    await fetchAndCacheChannelKeys(channelId);
    check();
    if (hasChannelKey(channelId)) return true;
  } catch (err) {
    console.warn(
      `[E2EE] lazyInit fetch failed for ${channelId}, will attempt creation:`,
      err,
    );
  }

  try {
    check();
    const created = await provisionChannelKey(
      channelId,
      new Map([[userId, identityKeypair.publicKey]]),
    );
    if (created) {
      // Distribute to remaining members in background (non-blocking)
      distributeKeyToAllMembers(channelId, created.key, created.version, {
        onlyNewRecipients: true,
        call: (fn) => retryWhileBusy(check, fn),
      }).catch((err) =>
        console.error(
          `[E2EE] lazy init distribution failed for ${channelId}:`,
          err,
        ),
      );
    }
    return true;
  } catch {
    // Logged there. Usually another member made the key and has yet to wrap
    // it for us.
    return false;
  }
}

/**
 * Create the key version after expectedVersion (0: the channel's first),
 * wrapped for the given members. The server refuses it if the channel is at
 * another version, and it is cached only once taken: redistribution hands out
 * whatever is cached, so a key the server never took would overwrite the one
 * another member made meanwhile.
 */
async function createKeyVersion(
  channelId: string,
  expectedVersion: number,
  members: Map<string, Uint8Array>,
  key = generateChannelKey(),
): Promise<{ key: Uint8Array; version: number }> {
  const check = guardCache();
  const epoch = forgetEpoch.get(channelId);
  const envelopes = await wrapKeyForMembers(channelId, key, members);
  check();
  const version = await rotateChannelKeyRpc(
    channelId,
    expectedVersion,
    envelopes,
  );
  check();
  if (forgetEpoch.get(channelId) !== epoch)
    throw new Error(`Channel forgotten while creating its key: ${channelId}`);
  setCachedKey(channelId, version, key);
  schedulePersist();
  distributedTo.set(channelId, {
    version,
    recipients: new Map(
      [...members].map(([userId, pub]) => [userId, toHex(pub)]),
    ),
  });
  return { key, version };
}

/**
 * Create a channel's first key, wrapped for the given members (all of them,
 * for a DM or a channel only its creator can see yet).
 *
 * @returns the key created, or null when the channel already had another,
 *   which is now cached instead. Throws when there is neither.
 */
export async function provisionChannelKey(
  channelId: string,
  members: Map<string, Uint8Array>,
): Promise<{ key: Uint8Array; version: number } | null> {
  const check = guardCache();
  const key = generateChannelKey();
  try {
    return await createKeyVersion(channelId, 0, members, key);
  } catch (err) {
    check();
    // Another client created the key first, or ours was taken but the answer
    // was lost: either way the server has the key to use.
    console.warn(
      `[E2EE] first key not created for ${channelId}, re-fetching:`,
      err,
    );
    await fetchAndCacheChannelKeys(channelId).catch((fetchErr) =>
      console.warn(`[E2EE] re-fetch failed for ${channelId}:`, fetchErr),
    );
    check();
    // Ours after all: say so, as the caller has yet to hand it out.
    const first = channelKeyCache.get(channelId)?.get(1);
    if (first && toHex(first) === toHex(key)) return { key, version: 1 };
    if (hasChannelKey(channelId)) return null;
    throw err;
  }
}

/** The listed members to wrap a key for: allowed, with a public key. */
function eligibleRecipients(
  channelId: string,
  listed: Array<{ userId: string; signingPublicKey: Uint8Array }>,
  allow: ((userId: string) => boolean) | null,
): Map<string, Uint8Array> {
  const eligible = new Map<string, Uint8Array>();
  for (const { userId, signingPublicKey } of listed) {
    if (allow && !allow(userId)) {
      console.warn(
        `[E2EE] server listed ${userId} for ${channelId}, which they can't access; skipping`,
      );
    } else if (signingPublicKey.length > 0) {
      eligible.set(userId, signingPublicKey);
    }
  }
  return eligible;
}

/**
 * Distribute a known key+version to everyone with access to the channel, as
 * the server lists them (ListMembersWithViewChannel, which lists channel
 * access) and the key recipient guard allows.
 * Streams page-by-page to avoid accumulating the full member list in memory.
 * Used by provisionChannelKeyBatched, doLazyInit and redistributeChannelKeys.
 */
async function distributeKeyToAllMembers(
  channelId: string,
  key: Uint8Array,
  version: number,
  {
    onlyNewRecipients = false,
    call = (fn) => fn(),
  }: {
    onlyNewRecipients?: boolean;
    /** Makes each server call, such as with retries. */
    call?: <T>(fn: () => Promise<T>) => Promise<T>;
  } = {},
): Promise<void> {
  const check = guardCache();
  const allow = await keyRecipientFilter(channelId);
  let known = distributedTo.get(channelId);
  if (!known || known.version !== version) {
    known = { version, recipients: new Map() };
    distributedTo.set(channelId, known);
  }
  const recipients = known.recipients;
  const listed = new Set<string>();
  let cursor = '';
  do {
    check();
    const page = await call(() =>
      listMembersWithViewChannel(channelId, cursor),
    );
    const memberPubKeys = eligibleRecipients(channelId, page.members, allow);
    for (const [userId, pub] of memberPubKeys) {
      listed.add(userId);
      if (onlyNewRecipients && recipients.get(userId) === toHex(pub))
        memberPubKeys.delete(userId);
    }
    if (memberPubKeys.size > 0) {
      const envelopes = await wrapKeyForMembers(channelId, key, memberPubKeys);
      check();
      await call(() => storeKeyEnvelopes(channelId, version, envelopes));
      // The entry may have been replaced (a newer version, or forgotten)
      // while the call ran; record only into the one still current.
      if (distributedTo.get(channelId) === known) {
        for (const [userId, pub] of memberPubKeys) {
          recipients.set(userId, toHex(pub));
        }
      }
    }
    cursor = page.nextCursor;
    if (cursor) await new Promise((r) => setTimeout(r, 0));
  } while (cursor);
  // Anyone no longer listed has lost access, and the server may delete their
  // envelope: forget them so that a return gets the key again.
  for (const userId of [...recipients.keys()]) {
    if (!listed.has(userId)) recipients.delete(userId);
  }
}

/** Counts reconnects' redistributions: only the latest goes on. */
let reconnectPass = 0;

/**
 * Re-distribute existing cached keys to everyone with channel access.
 * Called after permission changes (role updates, override changes) that
 * may have granted ViewChannel to new users. UPSERT semantics make
 * duplicate distributions safe.
 *
 * @param channelIds - Channels to redistribute keys for
 * @param onlyNewRecipients - Skip members this session already stored the
 *   same key version for, under the same signing key. For a reconnect, which
 *   only has to catch up on members who joined meanwhile; a permission change
 *   distributes to everyone.
 */
export async function redistributeChannelKeys(
  channelIds: string[],
  { onlyNewRecipients = false }: { onlyNewRecipients?: boolean } = {},
): Promise<void> {
  const checkSession = guardCache();
  // A pass can wait long while the server is busy. The next reconnect's takes
  // over, rather than both using up the same rate limit.
  const pass = onlyNewRecipients ? ++reconnectPass : undefined;
  const superseded = () => pass !== undefined && pass !== reconnectPass;
  const check = () => {
    checkSession();
    if (superseded()) throw new Error('Newer redistribution running');
  };
  for (const [i, channelId] of channelIds.entries()) {
    checkSession();
    const version = getLatestKeyVersion(channelId);
    if (version === null) continue;
    const key = channelKeyCache.get(channelId)?.get(version);
    if (!key) continue;
    try {
      await distributeKeyToAllMembers(channelId, key, version, {
        onlyNewRecipients,
        call: (fn) => retryWhileBusy(check, fn),
      });
    } catch (err) {
      if (superseded()) return;
      console.error(
        `[E2EE] redistributeChannelKeys failed for ${channelId}:`,
        err,
      );
      // Still busy after its retries: the rest would wait as long for
      // nothing, so leave them to the next reconnect.
      const busy = isBusy(err);
      if (!onlyNewRecipients) {
        // Everyone was to get the key again, so that reconnect must not skip
        // those who had it before.
        const missed = busy ? channelIds.slice(i) : [channelId];
        for (const id of missed) distributedTo.delete(id);
      }
      if (busy) return;
    }
  }
}

/**
 * Create a new channel's key for everyone with channel access. The first page
 * of members gets it in the call that creates it, so a failure can't leave a
 * key that only the creator holds and that stops the others making one. Any
 * further pages follow one by one, to avoid accumulating the full member list
 * in memory; if that fails the key is kept, as the server has it: the next
 * reconnect redistributes it.
 *
 * @param channelId - Channel to provision
 * @param userId - Current user's ID, whose envelope creates the key
 */
export async function provisionChannelKeyBatched(
  channelId: string,
  userId: string,
): Promise<void> {
  if (!identityKeypair) return;

  const check = guardCache();
  const self = identityKeypair.publicKey;
  const allow = await keyRecipientFilter(channelId);
  const page = await listMembersWithViewChannel(
    channelId,
    '',
    MAX_ENVELOPES_PER_CALL - 1, // and the creator, who may be on a later page
  );
  check();
  const members = eligibleRecipients(channelId, page.members, allow);
  members.set(userId, self);

  const created = await provisionChannelKey(channelId, members);
  if (created && page.nextCursor)
    await distributeKeyToAllMembers(channelId, created.key, created.version, {
      onlyNewRecipients: true,
      call: (fn) => retryWhileBusy(check, fn),
    });
}

/**
 * Rotate the channel key: generate a new version, wrap for remaining members,
 * and upload atomically via RotateChannelKey RPC.
 *
 * Uses optimistic concurrency — retries once on version conflict by
 * re-fetching the latest version from the server.
 */
export async function rotateChannelKey(
  channelId: string,
  remainingMembers: Map<string, Uint8Array>,
  currentVersion: number,
): Promise<number> {
  const check = guardCache();
  for (let attempt = 0; attempt < 2; attempt++) {
    check();
    try {
      const { version } = await createKeyVersion(
        channelId,
        currentVersion,
        remainingMembers,
      );
      return version;
    } catch (err) {
      if (attempt === 0) {
        // Version conflict — re-fetch keys and retry with updated version
        check();
        await fetchAndCacheChannelKeys(channelId);
        const latestVersion = getLatestKeyVersion(channelId);
        if (latestVersion && latestVersion > currentVersion) {
          currentVersion = latestVersion;
          continue;
        }
      }
      throw err;
    }
  }
  throw new Error(`Key rotation failed after retries for ${channelId}`);
}

/**
 * Get all cached channel IDs (for session bootstrap prefetch).
 */
export function getCachedChannelIds(): string[] {
  return [...channelKeyCache.keys()];
}

/**
 * Drop every cached key for channels this user no longer belongs to (removed
 * from a group DM or private channel, or from the server). The persisted
 * cache is rewritten, so the next connect neither redistributes nor reuses
 * them.
 */
export function forgetChannelKeys(channelIds: Iterable<string>): void {
  let changed = false;
  for (const channelId of channelIds) {
    forgetEpoch.set(channelId, (forgetEpoch.get(channelId) ?? 0) + 1);
    if (channelKeyCache.delete(channelId)) changed = true;
    distributedTo.delete(channelId);
    fetchInFlight.delete(channelId);
    lazyInitInFlight.delete(channelId);
    const prefix = `${channelId}:`;
    for (const id of [...historicalKeyCache.keys()]) {
      if (id.startsWith(prefix)) historicalKeyCache.delete(id);
    }
  }
  if (changed) schedulePersist();
}

/**
 * Prefetch channel keys for a list of channels in parallel.
 * Skips channels that already have cached keys. Errors are logged
 * but don't fail the batch — channels will lazy-fetch when opened.
 *
 * @param channelIds - Channel IDs to prefetch keys for
 * @param concurrency - Max parallel fetch operations (default 5)
 */
export async function prefetchChannelKeys(
  channelIds: string[],
  concurrency = 5,
): Promise<void> {
  const queue = channelIds.filter((id) => !hasChannelKey(id));
  if (queue.length === 0) return;

  async function worker() {
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id) break;
      try {
        await fetchAndCacheChannelKeys(id);
      } catch (err) {
        console.warn(`[E2EE] prefetch key failed for ${id}:`, err);
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()),
  );
}

/**
 * Get cached channel keys for a set of channel IDs.
 * Returns a map of channelId → (version → base64-encoded key).
 * Used by invite key bundles to pre-share keys with joining members.
 */
export function getChannelKeysForServer(
  channelIds: string[],
): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  for (const channelId of channelIds) {
    const versionMap = channelKeyCache.get(channelId);
    if (!versionMap || versionMap.size === 0) continue;
    const versions: Record<string, string> = {};
    for (const [version, key] of versionMap) {
      versions[String(version)] = bytesToBase64(key);
    }
    result[channelId] = versions;
  }
  return result;
}

/**
 * Import channel keys from an external source (e.g., invite key bundle).
 * Sets keys in cache and triggers persist to IndexedDB.
 */
export function importChannelKeys(
  keys: Record<string, Record<string, string>>,
): void {
  for (const [channelId, versions] of Object.entries(keys)) {
    for (const [version, keyB64] of Object.entries(versions)) {
      setCachedKey(channelId, Number(version), base64ToBytes(keyB64));
    }
  }
  schedulePersist();
}

// Flush pending persist when tab becomes hidden or page unloads to prevent data loss.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushChannelKeys();
    }
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    flushChannelKeys();
  });
}
