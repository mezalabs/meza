// search-worker.ts — Web Worker owning one persisted FlexSearch index per
// channel. The indexes hold decrypted message text in IndexedDB on this
// device; see docs/ENCRYPTION.md, Local search index.
import './worker-globals.ts';
import { type Document, type DocumentData, IndexedDB } from 'flexsearch';
import { createIndexDocument } from './index-config.ts';
import {
  channelKey,
  channelKeyFromDbName,
  type IndexedChannel,
  type IndexMeta,
  indexDbName,
  isEmptyIndexRow,
  isSearchNamespace,
  parseMeta,
  serializeMeta,
  staleAfterReady,
  staleForServer,
} from './index-names.ts';
import type {
  IndexableMessage,
  IndexServerId,
  SearchHit,
  SearchOpts,
  WorkerRequest,
  WorkerResponse,
} from './types.ts';

// A worker belongs to one login for its entire lifetime.
const namespace = (self as unknown as { name: string }).name;
if (!isSearchNamespace(namespace)) throw new Error('Missing search owner');
const MAX_HOT_CHANNELS = 10;
const COMMIT_INTERVAL_MS = 5_000;
const COMMIT_BATCH_THRESHOLD = 50;
// FlexSearch creates this store in every index and leaves it empty; our
// record lives there so it goes when the database does.
const META_STORE = 'cfg:content';
const META_KEY = 'meza';
const NO_META: IndexMeta = { serverId: null, newestId: null };

// Mounted indexes and their records, keyed by channel key
const indexes = new Map<string, Document>();
const metas = new Map<string, IndexMeta>();
const accessOrder: string[] = [];

// Init deduplication: prevents concurrent mounts of the same channel
const initializing = new Map<string, Promise<Document>>();

// Per-channel operation queue: serializes all mutations
const channelQueues = new Map<string, Promise<void>>();
const queued = new Map<string, number>();

// Channels cleared this session. Content arriving late for one (a decrypt
// that was already running) is dropped until the user opens it again.
const forgotten = new Set<string>();

// Debounced commit state
const dirtyChannels = new Set<string>();
let commitTimer: ReturnType<typeof setTimeout> | null = null;
let pendingMutations = 0;
let flushInProgress: Promise<void> | null = null;

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  const target = (err as { target?: { error?: { message?: string } } })?.target;
  return target?.error?.message ?? String(err);
}

// --- IndexedDB helpers (our own short-lived connections) ---

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Open a database that exists. One that doesn't is not created. */
function openExisting(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    let missing = false;
    req.onupgradeneeded = () => {
      missing = true;
      req.transaction?.abort();
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = (event) => {
      if (!missing) return reject(req.error);
      event.preventDefault();
      resolve(null);
    };
  });
}

async function indexExists(key: string): Promise<boolean> {
  const db = await openExisting(indexDbName(namespace, key));
  db?.close();
  return db !== null;
}

async function readMeta(key: string): Promise<IndexMeta | null> {
  const db = await openExisting(indexDbName(namespace, key));
  if (!db) return null;
  try {
    if (!db.objectStoreNames.contains(META_STORE)) return null;
    const tx = db.transaction(META_STORE, 'readonly');
    return parseMeta(await done(tx.objectStore(META_STORE).get(META_KEY)));
  } finally {
    db.close();
  }
}

async function writeMeta(key: string, meta: IndexMeta): Promise<void> {
  const db = await openExisting(indexDbName(namespace, key));
  if (!db) return;
  try {
    if (!db.objectStoreNames.contains(META_STORE)) return;
    const tx = db.transaction(META_STORE, 'readwrite');
    tx.objectStore(META_STORE).put(serializeMeta(meta), META_KEY);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Delete a channel's database. Another tab holding it open closes its
 * connection on the `versionchange` this fires (FlexSearch does), so the
 * delete completes once it has.
 */
function deleteDb(key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(indexDbName(namespace, key));
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

// Stores whose rows hold message IDs (FlexSearch names them by field).
const ROW_STORES = [
  'map:content',
  'ctx:content',
  'tag:authorid',
  'tag:channelid',
];

/**
 * Delete rows that no longer refer to any message. FlexSearch leaves a
 * removed message's terms behind with empty ID lists (see isEmptyIndexRow);
 * without this a deleted message's words would stay on disk.
 */
async function sweepRemoved(key: string): Promise<void> {
  const db = await openExisting(indexDbName(namespace, key));
  if (!db) return;
  try {
    const stores = ROW_STORES.filter((s) => db.objectStoreNames.contains(s));
    if (stores.length === 0) return;
    const tx = db.transaction(stores, 'readwrite');
    for (const name of stores) {
      tx.objectStore(name).openCursor().onsuccess = function () {
        const cursor = this.result;
        if (!cursor) return;
        if (isEmptyIndexRow(cursor.value)) cursor.delete();
        cursor.continue();
      };
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** Keys of every index this login has on the device. */
async function listIndexed(): Promise<string[]> {
  // Without enumeration (Firefox < 126) reconciling can't see unmounted
  // indexes; the per-event clears still apply.
  if (typeof indexedDB.databases !== 'function') return [...indexes.keys()];
  const keys = new Set(indexes.keys());
  for (const { name } of await indexedDB.databases()) {
    const key = name ? channelKeyFromDbName(namespace, name) : null;
    if (key) keys.add(key);
  }
  return [...keys];
}

async function describeIndexed(): Promise<IndexedChannel[]> {
  const keys = await listIndexed();
  return Promise.all(
    keys.map(async (key) => ({
      key,
      meta: metas.get(key) ?? (await readMeta(key).catch(() => null)),
    })),
  );
}

// --- Mounting ---

/** Each field index holds its own connection; close them all. */
function closeDocument(doc: Document): void {
  const fields = (
    doc as unknown as { index: Map<string, { db?: { close?: () => void } }> }
  ).index;
  for (const field of fields.values()) {
    try {
      field.db?.close?.();
    } catch {
      // already closed
    }
  }
}

async function mountOnce(key: string): Promise<Document> {
  const doc = createIndexDocument();
  try {
    await doc.mount(new IndexedDB(`${namespace}${key}`));
    return doc;
  } catch (err) {
    closeDocument(doc);
    throw err;
  }
}

async function mount(key: string): Promise<Document> {
  try {
    return await mountOnce(key);
  } catch (first) {
    // The index is a cache. A database that won't open is dropped and
    // rebuilt once; if that fails too, searching says so.
    try {
      await deleteDb(key);
      return await mountOnce(key);
    } catch (err) {
      throw new Error(`Search index unavailable: ${describe(err ?? first)}`);
    }
  }
}

function touchChannel(key: string): void {
  const i = accessOrder.indexOf(key);
  if (i !== -1) accessOrder.splice(i, 1);
  accessOrder.push(key);
}

function forgetMounted(key: string): void {
  const doc = indexes.get(key);
  if (doc) closeDocument(doc);
  indexes.delete(key);
  metas.delete(key);
  dirtyChannels.delete(key);
  const i = accessOrder.indexOf(key);
  if (i !== -1) accessOrder.splice(i, 1);
}

/** Commit and close the least recently used idle channels over the cap. */
async function evictIfNeeded(): Promise<void> {
  while (indexes.size > MAX_HOT_CHANNELS) {
    const victim = accessOrder.find(
      (key, i) => i < accessOrder.length - 1 && !queued.get(key),
    );
    if (!victim) return; // everything is busy; over the cap for now
    const doc = indexes.get(victim);
    if (doc && dirtyChannels.has(victim)) {
      try {
        await commitChannel(victim, doc);
      } catch (err) {
        console.warn('[Search] commit before evicting failed:', err);
      }
    }
    forgetMounted(victim);
  }
}

async function ensureMounted(key: string): Promise<Document> {
  const existing = indexes.get(key);
  if (existing) {
    touchChannel(key);
    return existing;
  }
  const pending = initializing.get(key);
  if (pending) return pending;
  const promise = (async () => {
    const doc = await mount(key);
    indexes.set(key, doc);
    metas.set(key, (await readMeta(key).catch(() => null)) ?? NO_META);
    touchChannel(key);
    await evictIfNeeded();
    return doc;
  })();
  initializing.set(key, promise);
  try {
    return await promise;
  } finally {
    initializing.delete(key);
  }
}

function enqueue(key: string, fn: () => Promise<void>): Promise<void> {
  const prev = channelQueues.get(key) ?? Promise.resolve();
  queued.set(key, (queued.get(key) ?? 0) + 1);
  // Chain fn regardless of prev's outcome to maintain serialization
  const next = prev.then(fn, fn).finally(() => {
    const left = (queued.get(key) ?? 1) - 1;
    if (left > 0) queued.set(key, left);
    else queued.delete(key);
  });
  channelQueues.set(
    key,
    next.catch(() => {}),
  );
  return next;
}

async function recordServer(key: string, serverId: IndexServerId) {
  if (serverId === null) return;
  const meta = metas.get(key) ?? NO_META;
  if (meta.serverId === serverId) return;
  const next = { ...meta, serverId };
  metas.set(key, next);
  await writeMeta(key, next);
}

// --- Commits ---

/**
 * Commit a channel, then sweep what removals left on disk. Every commit
 * can remove: FlexSearch applies an add as delete-then-insert, so an edit
 * strands the old wording just as a delete strands the message's words.
 */
async function commitChannel(key: string, doc: Document): Promise<void> {
  await doc.commit();
  await sweepRemoved(key);
}

function scheduleCommit(key: string): void {
  dirtyChannels.add(key);
  pendingMutations++;
  if (pendingMutations >= COMMIT_BATCH_THRESHOLD) {
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
    void flushDirty();
    return;
  }
  if (commitTimer) return;
  commitTimer = setTimeout(() => {
    commitTimer = null;
    void flushDirty();
  }, COMMIT_INTERVAL_MS);
}

async function flushDirty(): Promise<void> {
  if (flushInProgress) return flushInProgress; // coalesce concurrent flushes
  const channels = [...dirtyChannels];
  dirtyChannels.clear();
  pendingMutations = 0;

  flushInProgress = Promise.allSettled(
    channels.map((key) => {
      const doc = indexes.get(key);
      return doc ? commitChannel(key, doc) : undefined;
    }),
  ).then((results) => {
    // Re-mark channels whose commits failed so they retry
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === 'rejected' && indexes.has(channels[i])) {
        console.warn('[Search] commit failed:', result.reason);
        dirtyChannels.add(channels[i]);
      }
    }
  });

  try {
    await flushInProgress;
  } finally {
    flushInProgress = null;
  }
}

// --- Operations ---

/** Mount a channel the user opened. Undoes an earlier clear this session. */
function initChannel(channelId: string, serverId: IndexServerId) {
  const key = channelKey(channelId);
  forgotten.delete(key);
  return enqueue(key, async () => {
    await ensureMounted(key);
    await recordServer(key, serverId);
  });
}

async function addMessages(
  channelId: string,
  msgs: IndexableMessage[],
  serverId: IndexServerId,
): Promise<number> {
  const key = channelKey(channelId);
  if (forgotten.has(key) || msgs.length === 0) return 0;
  await enqueue(key, async () => {
    if (forgotten.has(key)) return;
    const index = await ensureMounted(key);
    await recordServer(key, serverId);

    const CHUNK_SIZE = 500;
    for (let i = 0; i < msgs.length; i += CHUNK_SIZE) {
      const chunk = msgs.slice(i, i + CHUNK_SIZE);
      // Adding an ID that is already indexed replaces it, on disk too.
      for (const msg of chunk) index.add(msg as unknown as DocumentData);
      // Yield to allow other worker messages to be processed
      if (i + CHUNK_SIZE < msgs.length) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    scheduleCommit(key);
  });
  return msgs.length;
}

/** Remove messages, from the database too, whether mounted or not. */
function removeMessages(channelId: string, msgIds: string[]): Promise<void> {
  const key = channelKey(channelId);
  return enqueue(key, async () => {
    if (!indexes.has(key) && !(await indexExists(key))) return;
    const index = await ensureMounted(key);
    for (const id of msgIds) index.remove(id);
    scheduleCommit(key);
  });
}

async function search(query: string, opts: SearchOpts): Promise<SearchHit[]> {
  // The database is what's searched; commit what is still only in memory.
  await flushDirty();
  const keys = opts.channelId
    ? [channelKey(opts.channelId)]
    : await listIndexed();

  const limit = opts.limit ?? 25;
  const results: SearchHit[] = [];
  const seen = new Set<string>();

  for (const key of keys) {
    if (forgotten.has(key)) continue;
    if (!indexes.has(key) && !(await indexExists(key))) continue;
    // A mount failure reaches the caller rather than reading as no results.
    const idx = await ensureMounted(key);

    const hits = await idx.search({
      query,
      tag: opts.authorId ? { authorId: opts.authorId } : undefined,
      limit,
      enrich: true,
    });

    for (const field of hits) {
      for (const hit of field.result) {
        const doc = hit.doc as Record<string, unknown> | undefined;
        if (!doc || seen.has(doc.id as string)) continue;
        seen.add(doc.id as string);

        const createdAt = doc.createdAt as number;
        if (opts.before && createdAt >= opts.before) continue;
        if (opts.after && createdAt <= opts.after) continue;
        if (opts.hasAttachment && !(doc.hasAttachment as boolean)) continue;

        results.push({
          id: doc.id as string,
          channelId: doc.channelId as string,
          authorId: doc.authorId as string,
          createdAt,
          hasAttachment: doc.hasAttachment as boolean,
          hasMention: doc.hasMention as boolean,
          content: typeof doc.content === 'string' ? doc.content : '',
        });
      }
    }
  }

  return results.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
}

async function getNewestIndexed(channelId: string): Promise<string | null> {
  const key = channelKey(channelId);
  let newest: string | null = null;
  await enqueue(key, async () => {
    await ensureMounted(key);
    newest = metas.get(key)?.newestId ?? null;
  });
  return newest;
}

/**
 * Record how far a completed backfill reached. The channel's messages are
 * committed first, so the record never claims more than the disk holds.
 */
function setNewestIndexed(channelId: string, newestId: string) {
  const key = channelKey(channelId);
  return enqueue(key, async () => {
    if (forgotten.has(key)) return;
    const index = await ensureMounted(key);
    if (dirtyChannels.has(key)) {
      dirtyChannels.delete(key);
      await commitChannel(key, index);
    }
    const next = { ...(metas.get(key) ?? NO_META), newestId };
    metas.set(key, next);
    await writeMeta(key, next);
  });
}

/** Delete channels' indexes, mounted or not, and drop late content for them. */
async function clearChannels(channelIds: string[]): Promise<number> {
  const keys = [...new Set(channelIds.map(channelKey))].filter(Boolean);
  await Promise.all(
    keys.map((key) => {
      forgotten.add(key);
      return enqueue(key, async () => {
        forgetMounted(key);
        await deleteDb(key);
      });
    }),
  );
  return keys.length;
}

/** After READY: delete indexes for channels the home server no longer lists. */
async function reconcileReady(
  readyChannelIds: string[],
  federatedServerIds: string[],
): Promise<number> {
  const stale = staleAfterReady(
    await describeIndexed(),
    readyChannelIds,
    new Set(federatedServerIds),
  );
  return stale.length ? clearChannels(stale) : 0;
}

/** After a server's channel list: delete its indexes the user can't see. */
async function reconcileServer(
  serverId: string,
  visibleChannelIds: string[],
): Promise<number> {
  const stale = staleForServer(
    await describeIndexed(),
    serverId,
    visibleChannelIds,
  );
  return stale.length ? clearChannels(stale) : 0;
}

// RPC handler
// biome-ignore lint/suspicious/noExplicitAny: dynamic dispatch requires untyped args
const methods: Record<string, (...args: any[]) => Promise<unknown>> = {
  initChannel: (id: string, serverId: IndexServerId) =>
    initChannel(id, serverId),
  addMessages: (
    id: string,
    msgs: IndexableMessage[],
    serverId: IndexServerId,
  ) => addMessages(id, msgs, serverId),
  removeMessages: (id: string, msgIds: string[]) => removeMessages(id, msgIds),
  search: (query: string, opts: SearchOpts) => search(query, opts),
  flush: () => flushDirty(),
  getNewestIndexed: (id: string) => getNewestIndexed(id),
  setNewestIndexed: (id: string, newestId: string) =>
    setNewestIndexed(id, newestId),
  clearChannels: (ids: string[]) => clearChannels(ids),
  reconcileReady: (ids: string[], federated: string[]) =>
    reconcileReady(ids, federated),
  reconcileServer: (serverId: string, ids: string[]) =>
    reconcileServer(serverId, ids),
};

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { id, method, args } = event.data;
  try {
    const fn = methods[method];
    if (!fn) throw new Error('Unknown worker method');
    const result = await fn(...args);
    self.postMessage({ id, result } as WorkerResponse);
  } catch (err) {
    self.postMessage({ id, error: describe(err) } as WorkerResponse);
  }
};
