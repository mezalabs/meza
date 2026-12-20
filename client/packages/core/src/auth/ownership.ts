import { bytesToHex } from '@noble/hashes/utils.js';
import {
  type CachedKeyRecord,
  getCryptoDB,
  STORE_KEY_BUNDLE,
  type VerificationRecord,
} from '../crypto/storage.ts';
import {
  clearBoundaryStorage,
  cryptoStores,
  installMaterial,
  installWrapping,
  type LoginMaterial,
} from './boundary-storage.ts';
import {
  canMigrate,
  commitment,
  discardSlots,
  installPair,
  installTuple,
  readSlots,
  type Tuple,
} from './credential-slots.ts';
import {
  baseCandidate,
  type Directory,
  forgetRecovered,
  recoveryOrigin,
  type SpokeMutation,
  verifiedDirectory,
  writeDirectory,
} from './spoke-directory.ts';

const ROW = 'origin-auth/v1'; // not the crypto bundle's 'current' key
const MARKER = 'meza:origin_auth_format';
const FORMAT = 1;
const TIMEOUT = 5000;
/** How long an exchange may take; its claimant gives up after this. */
export const EXCHANGE_TIMEOUT = 30_000;
// A claim older than this has no claimant left: its window was closed or
// reloaded mid-exchange. The next caller may send the token again. If the lost
// exchange had spent it, the server refuses and the session ends, which is no
// worse than waiting for a claimant that will never come back.
const CLAIM_LIFETIME = 2 * EXCHANGE_TIMEOUT;
const RETRY_FIRST = 1000;
const RETRY_MAX = 60_000;
const id = () => bytesToHex(crypto.getRandomValues(new Uint8Array(16)));

interface Boundary {
  owner: string;
  revision: number;
  pairRevision: number;
}
interface Row extends Boundary {
  id: typeof ROW;
  format: typeof FORMAT;
  api: string;
  digest: string | null;
  directorySeal?: string;
  cacheRevision?: number;
  // `since` is absent on claims written by older versions.
  claim: { attempt: string; protected: boolean; since?: number } | null;
  /** Set while exchanges fail without an answer about the token. */
  retry?: { failures: number; at: number };
}
export type Active = Boundary & {
  status: 'active';
  tuple: Tuple;
  directory?: Directory;
};
export type Snapshot =
  | Active
  | (Boundary & { status: 'signed-out' | 'recovery' });
type Ticket = Pick<Boundary, 'owner' | 'pairRevision'> & { attempt: string };
// A waiter can observe an attempt, but doesn't receive a local finish handle.
const claimant = Symbol('refresh claimant');
type Claim = Ticket & { readonly [claimant]: true };
type Reservation =
  | { kind: 'send'; ticket: Claim; token: string }
  | { kind: 'wait'; ticket: Ticket }
  | { kind: 'later'; at: number }
  | { kind: 'rotated'; session: Active };

export class StalledRefresh extends Error {
  constructor() {
    super('Refresh stalled; sign in again');
  }
}
/** The exchange this caller waited for failed; nobody may retry before `at`. */
export class RefreshDelayed extends Error {
  readonly at: number;
  constructor(at: number) {
    super('Refresh delayed');
    this.at = at;
  }
}
class Superseded extends Error {
  constructor() {
    super('Session superseded');
  }
}
/** When to retry, in every window, or null if that time has come. */
function retryAt(row: Row) {
  const now = Date.now();
  // A time further off than the longest delay means the clock was set back.
  return row.retry && row.retry.at > now && row.retry.at <= now + RETRY_MAX
    ? row.retry.at
    : null;
}
const unavailable = () => new Error('Auth storage unavailable');
function signedOut(api: string, revision: number): Row {
  return {
    id: ROW,
    format: FORMAT,
    owner: id(),
    api,
    revision,
    pairRevision: 0,
    digest: null,
    claim: null,
  };
}
function validRow(row: Row) {
  return (
    row?.id === ROW &&
    row.format === FORMAT &&
    typeof row.owner === 'string' &&
    /^[a-f0-9]{32}$/.test(row.owner) &&
    Number.isSafeInteger(row.revision) &&
    row.revision > 0 &&
    Number.isSafeInteger(row.pairRevision) &&
    row.pairRevision >= 0 &&
    (row.directorySeal === undefined ||
      (typeof row.directorySeal === 'string' &&
        /^[a-f0-9]{64}$/.test(row.directorySeal))) &&
    (row.cacheRevision === undefined ||
      (Number.isSafeInteger(row.cacheRevision) && row.cacheRevision >= 0)) &&
    typeof row.api === 'string' &&
    (row.digest === null
      ? row.pairRevision === 0 && row.claim === null
      : typeof row.digest === 'string' &&
        /^[a-f0-9]{64}$/.test(row.digest) &&
        row.pairRevision > 0 &&
        (row.claim === null ||
          (typeof row.claim?.protected === 'boolean' &&
            typeof row.claim.attempt === 'string' &&
            /^[a-f0-9]{32}$/.test(row.claim.attempt))))
  );
}

function initialize(store: IDBObjectStore, api: string): Row {
  const marker = localStorage.getItem(MARKER);
  if (marker !== null && marker !== String(FORMAT)) throw unavailable();
  const row = signedOut(api, 1);
  if (marker === null) {
    const tuple = readSlots();
    if (tuple && canMigrate(tuple, api)) {
      row.pairRevision = 1;
      row.digest = commitment(api, row.owner, tuple);
    }
  }
  // Set before IDB commit. If we lose the DB/abort, never import legacy bytes again.
  localStorage.setItem(MARKER, String(FORMAT));
  store.put(row);
  return row;
}

function snapshot(row: Row, api: string): Snapshot {
  const { owner, revision, pairRevision } = row;
  const boundary = { owner, revision, pairRevision };
  const marker = localStorage.getItem(MARKER);
  if (marker !== null && marker !== String(FORMAT)) throw unavailable();
  if (row.digest === null) return { ...boundary, status: 'signed-out' };
  const tuple = readSlots();
  if (
    marker === null ||
    row.api !== api ||
    !tuple ||
    commitment(api, owner, tuple) !== row.digest
  )
    return { ...boundary, status: 'recovery' };
  return { ...boundary, status: 'active', tuple };
}

function close(
  row: Row,
  store: IDBObjectStore,
  retainDirectory = false,
): Snapshot {
  discardSlots();
  clearBoundaryStorage(store.transaction, retainDirectory);
  const tombstone = signedOut(row.api, row.revision + 1);
  if (retainDirectory) tombstone.directorySeal = row.directorySeal;
  store.put(tombstone);
  return snapshot(tombstone, row.api);
}

// Every decision runs synchronously in a request callback under the SAME v5
// readwrite scope across all documents. No exchange or arbitrary subscribers here.
async function transact<T>(
  api: string,
  work: (row: Row, store: IDBObjectStore) => T,
  scope: string[] = [STORE_KEY_BUNDLE],
): Promise<T> {
  const db = await getCryptoDB();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(scope, 'readwrite');
    const store = tx.objectStore(STORE_KEY_BUNDLE);
    const req = store.get(ROW);
    let value: T;
    let error: Error | undefined;
    const timer = setTimeout(() => {
      error = unavailable();
      try {
        tx.abort();
      } catch {
        /* already completing */
      }
      reject(error);
    }, TIMEOUT);
    req.onsuccess = () => {
      if (error) return;
      try {
        const row =
          req.result === undefined
            ? initialize(store, api)
            : (req.result as Row);
        if (!validRow(row)) throw unavailable();
        value = work(row, store);
      } catch (err) {
        // Don't expose DOM/parse errors containing stored input.
        error =
          err instanceof Superseded || err instanceof RefreshDelayed
            ? err
            : unavailable();
        tx.abort();
      }
    };
    tx.onabort = () => {
      clearTimeout(timer);
      reject(error ?? unavailable());
    };
    tx.oncomplete = () => {
      clearTimeout(timer);
      resolve(value);
    };
  });
}

/** Repository boundary only. Never publish a snapshot as some other tab's live login. */
export class OriginOwnership {
  private readonly api: string;
  constructor(api: string) {
    this.api = new URL(api).origin;
    if (!/^https?:\/\//.test(this.api)) throw unavailable();
  }
  restore(): Promise<Snapshot> {
    return transact(this.api, (row) => {
      const state = snapshot(row, this.api);
      if (state.status === 'active')
        state.directory =
          verifiedDirectory(
            this.api,
            JSON.parse(state.tuple.userJson).id,
            row.directorySeal,
          ) ?? {};
      return state;
    });
  }

  // Explicit new login/recovery consumes a boundary, even for identical credentials.
  replace(
    expectedOwner: string,
    tuple: Tuple,
    material?: LoginMaterial,
  ): Promise<Active> {
    const copy = { ...tuple };
    return transact(
      this.api,
      (previous, store) => {
        if (previous.owner !== expectedOwner) throw new Superseded();
        const old = snapshot(previous, this.api); // reject unknown formats, but allow explicit recovery
        const user = JSON.parse(copy.userJson);
        if (
          !copy.accessToken ||
          !copy.refreshToken ||
          typeof user?.id !== 'string' ||
          !user.id ||
          typeof user.username !== 'string' ||
          !Array.isArray(user.connections)
        ) {
          throw unavailable();
        }
        const row = signedOut(this.api, previous.revision + 1);
        row.pairRevision = 1;
        row.digest = commitment(this.api, row.owner, copy);
        localStorage.setItem(MARKER, String(FORMAT));
        installTuple(copy);
        const directory =
          previous.api === this.api &&
          (old.status === 'signed-out' ||
            (old.status === 'active' &&
              JSON.parse(old.tuple.userJson).id === user.id))
            ? verifiedDirectory(this.api, user.id, previous.directorySeal)
            : null;
        if (directory) row.directorySeal = previous.directorySeal;
        clearBoundaryStorage(store.transaction, !!directory);
        if (material) installMaterial(store.transaction, material);
        store.put(row);
        return {
          owner: row.owner,
          revision: row.revision,
          pairRevision: 1,
          status: 'active',
          tuple: copy,
          directory: directory ?? {},
        };
      },
      cryptoStores,
    );
  }
  private active(row: Row, owner: string): Active {
    if (row.owner !== owner) throw new Superseded();
    const session = snapshot(row, this.api);
    if (session.status !== 'active') throw unavailable();
    return session;
  }
  recoveryCandidate(owner: string, origin: string) {
    return transact(this.api, (row) => {
      this.active(row, owner);
      return baseCandidate(recoveryOrigin(origin));
    });
  }
  forgetRecovered(
    owner: string,
    origin: string,
    previous: string,
    installed: string,
  ) {
    return transact(this.api, (row) => {
      const active = this.active(row, owner);
      const directory = verifiedDirectory(
        this.api,
        JSON.parse(active.tuple.userJson).id,
        row.directorySeal,
      );
      if (directory?.[origin]?.refreshToken !== installed)
        throw new Superseded();
      forgetRecovered(recoveryOrigin(origin), previous);
    });
  }
  mutateSpoke(owner: string, mutation: SpokeMutation) {
    return transact(this.api, (row, store) => {
      const active = this.active(row, owner),
        account = JSON.parse(active.tuple.userJson).id;
      const spokes =
        verifiedDirectory(this.api, account, row.directorySeal) ?? {};
      if (mutation.kind === 'join') {
        const s = mutation.spoke;
        if (
          new URL(s.instanceUrl).protocol !== 'https:' ||
          !s.accessToken ||
          !s.refreshToken ||
          !s.serverId ||
          !s.shadowUserId
        )
          throw unavailable();
        if (mutation.recovering !== undefined) {
          const old = baseCandidate(recoveryOrigin(s.instanceUrl));
          if (
            spokes[s.instanceUrl] ||
            old?.refreshToken !== mutation.recovering ||
            old.serverId !== s.serverId ||
            old.shadowUserId !== s.shadowUserId
          )
            throw new Superseded();
        }
        spokes[s.instanceUrl] = { ...s, joinId: id() };
      } else {
        const entry = spokes[mutation.instanceUrl];
        if (!entry || entry.joinId !== mutation.joinId) throw new Superseded();
        if (mutation.kind === 'remove') delete spokes[mutation.instanceUrl];
        else {
          if (
            entry.refreshToken !== mutation.previous ||
            !mutation.accessToken ||
            !mutation.refreshToken
          )
            throw new Superseded();
          entry.accessToken = mutation.accessToken;
          entry.refreshToken = mutation.refreshToken;
        }
      }
      row.directorySeal = writeDirectory(this.api, account, spokes);
      store.put(row);
      return mutation.kind === 'join'
        ? spokes[mutation.spoke.instanceUrl]
        : null;
    });
  }
  cachePublicKey(owner: string, record: CachedKeyRecord) {
    return transact(
      this.api,
      (row, store) => {
        this.active(row, owner);
        store.transaction.objectStore('cached-keys').put(record);
      },
      [STORE_KEY_BUNDLE, 'cached-keys'],
    );
  }
  updateVerification(
    owner: string,
    userId: string,
    record: VerificationRecord | null,
  ) {
    return transact(
      this.api,
      (row, store) => {
        this.active(row, owner);
        const verification = store.transaction.objectStore('verification');
        if (record) verification.put(record);
        else verification.delete(userId);
      },
      [STORE_KEY_BUNDLE, 'verification'],
    );
  }
  storeChannelCache(
    owner: string,
    record: { encryptedKeys: Uint8Array; iv: Uint8Array } | null,
    wrapped: string,
  ) {
    return transact(
      this.api,
      (row, store) => {
        this.active(row, owner);
        if (localStorage.getItem('meza-mk') !== wrapped) throw new Superseded();
        row.cacheRevision = (row.cacheRevision ?? 0) + 1;
        store.put(row);
        const cache = store.transaction.objectStore('channel-keys');
        if (record) cache.put({ id: 'current', ...record });
        else cache.delete('current');
      },
      [STORE_KEY_BUNDLE, 'channel-keys'],
    );
  }
  storeWrapping(owner: string, wrapped: string, wrapping: string) {
    return transact(this.api, (row) => {
      this.active(row, owner);
      installWrapping(wrapped, wrapping);
    });
  }
  cacheRevision(owner: string, wrapped: string) {
    return transact(this.api, (row) => {
      this.active(row, owner);
      if (localStorage.getItem('meza-mk') !== wrapped) throw new Superseded();
      return row.cacheRevision ?? 0;
    });
  }
  // CAS both the local master-key generation and the cache read before re-encryption.
  rekey(
    owner: string,
    wrapped: string,
    revision: number,
    material: LoginMaterial,
    cache: { iv: Uint8Array; encryptedKeys: Uint8Array } | null,
  ) {
    return transact(
      this.api,
      (row, store) => {
        this.active(row, owner);
        if (localStorage.getItem('meza-mk') !== wrapped) throw new Superseded();
        if ((row.cacheRevision ?? 0) !== revision) return false;
        if (cache)
          store.transaction
            .objectStore('channel-keys')
            .put({ id: 'current', ...cache });
        row.cacheRevision = revision + 1;
        store.put(row);
        installMaterial(store.transaction, material);
        return true;
      },
      [STORE_KEY_BUNDLE, 'channel-keys'],
    );
  }
  storePreference(
    owner: string,
    key:
      | 'meza:emoji-cache'
      | 'meza:audio_settings'
      | 'meza:notification_settings'
      | 'meza:keybind_overrides'
      | 'meza:layout_preferences',
    json: string | null,
  ) {
    return transact(this.api, (row) => {
      this.active(row, owner);
      if (json === null) localStorage.removeItem(key);
      else localStorage.setItem(key, json);
    });
  }
  patchProfile(
    owner: string,
    userId: string,
    updates: Record<string, unknown>,
  ): Promise<Active> {
    return transact(this.api, (row, store) => {
      const session = this.active(row, owner);
      const user = JSON.parse(session.tuple.userJson);
      if (user.id !== userId) throw new Superseded();
      for (const key of [
        'displayName',
        'avatarUrl',
        'emojiScale',
        'bio',
        'pronouns',
        'bannerUrl',
        'themeColorPrimary',
        'themeColorSecondary',
        'simpleMode',
        'dmPrivacy',
        'friendRequestPrivacy',
        'profilePrivacy',
        'connections',
      ]) {
        if (key in updates) user[key] = updates[key];
      }
      session.tuple.userJson = JSON.stringify(user);
      localStorage.setItem('meza:user', session.tuple.userJson);
      row.digest = commitment(this.api, owner, session.tuple);
      session.revision = ++row.revision;
      store.put(row);
      return session;
    });
  }
  // Retry may use the latest committed bearer of this owner, never a new login.
  current(owner: string): Promise<Active> {
    return transact(this.api, (row) => this.active(row, owner));
  }
  // Auth boundary only. App teardown must not run async shared cleanup after this.
  closeOwned(owner: string): Promise<Snapshot> {
    return transact(
      this.api,
      (row, store) => {
        this.active(row, owner);
        return close(row, store);
      },
      cryptoStores,
    );
  }
  reserve(
    source: Pick<Active, 'owner' | 'pairRevision'>,
    protectedCall: boolean,
  ): Promise<Reservation> {
    const { owner, pairRevision } = source;
    return transact(this.api, (row, store) => {
      const session = this.active(row, owner);
      if (row.pairRevision > pairRevision) return { kind: 'rotated', session };
      if (row.pairRevision !== pairRevision) throw new Superseded();
      const now = Date.now();
      const age = now - (row.claim?.since ?? now);
      const abandoned = Math.abs(age) > CLAIM_LIFETIME;
      const send = row.claim === null || abandoned;
      if (row.claim === null) {
        const at = retryAt(row);
        if (at !== null) return { kind: 'later', at };
      }
      if (
        send ||
        row.claim?.since === undefined ||
        (protectedCall && !row.claim.protected)
      ) {
        row.claim = {
          attempt: send ? id() : (row.claim?.attempt ?? id()),
          protected: protectedCall || !!row.claim?.protected,
          since: send ? now : (row.claim?.since ?? now),
        };
        row.revision++;
        store.put(row);
      }
      if (!row.claim) throw unavailable();
      const ticket = { owner, pairRevision, attempt: row.claim.attempt };
      return send
        ? {
            kind: 'send',
            ticket: { ...ticket, [claimant]: true },
            token: session.tuple.refreshToken,
          }
        : { kind: 'wait', ticket };
    });
  }
  // The exchange failed without an answer about the token (server down, no
  // network, timeout). Free the claim for every window, keep the session, and
  // make them all hold off until the returned time.
  async release(ticket: Claim): Promise<number> {
    const { owner, pairRevision, attempt } = ticket;
    if (!ticket[claimant]) throw new Superseded();
    return transact(this.api, (row, store) => {
      this.active(row, owner);
      if (row.pairRevision !== pairRevision || row.claim?.attempt !== attempt)
        throw new Superseded();
      const failures = (row.retry?.failures ?? 0) + 1;
      const delay = Math.min(RETRY_FIRST * 2 ** (failures - 1), RETRY_MAX);
      // Jitter: a server coming back should not meet every client at once.
      const at = Date.now() + Math.ceil(delay * (0.5 + Math.random() / 2));
      row.retry = { failures, at };
      row.claim = null;
      row.revision++;
      store.put(row);
      return at;
    });
  }
  // Only a claimant invokes finish, with the new pair, or with null when the
  // server rejected the token; a waiter timeout is NOT an exchange failure.
  async finish(
    ticket: Claim,
    pair: Pick<Tuple, 'accessToken' | 'refreshToken'> | null,
  ): Promise<Snapshot> {
    const { owner, pairRevision, attempt } = ticket;
    if (!ticket[claimant]) throw new Superseded();
    const next = pair && {
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
    };
    return transact(
      this.api,
      (row, store) => {
        const session = this.active(row, owner);
        // A pair for this revision is the only one the server will ever issue
        // for it, so keep it even if the claim was since taken over.
        if (
          row.pairRevision !== pairRevision ||
          (next === null && row.claim?.attempt !== attempt)
        )
          throw new Superseded();
        if (next === null && row.claim?.protected) {
          return close(
            row,
            store,
            !!verifiedDirectory(
              this.api,
              JSON.parse(session.tuple.userJson).id,
              row.directorySeal,
            ),
          );
        }
        if (next) {
          if (!next.accessToken || !next.refreshToken) throw unavailable();
          installPair(next);
          row.digest = commitment(this.api, owner, {
            ...session.tuple,
            ...next,
          });
          row.pairRevision++;
          delete row.retry;
        }
        row.claim = null;
        row.revision++;
        store.put(row);
        return snapshot(row, this.api);
      },
      next ? [STORE_KEY_BUNDLE] : cryptoStores,
    );
  }
  async wait(ticket: Ticket, timeoutMs = TIMEOUT): Promise<Active> {
    const { owner, pairRevision, attempt } = ticket;
    const deadline =
      performance.now() + Math.min(TIMEOUT, Math.max(0, timeoutMs));
    for (;;) {
      const winner = await transact(this.api, (row) => {
        const session = this.active(row, owner);
        if (row.pairRevision > pairRevision) return session;
        if (row.claim?.attempt !== attempt) {
          const at = row.claim === null ? retryAt(row) : null;
          throw at === null ? new Superseded() : new RefreshDelayed(at);
        }
        return null;
      });
      if (winner) return winner;
      const remaining = deadline - performance.now();
      if (!(remaining > 0)) throw new StalledRefresh();
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(remaining, 50)),
      );
    }
  }
}
