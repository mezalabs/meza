// search-worker.ts — Web Worker owning FlexSearch indexes with IndexedDB persistence
import { Document, type DocumentData, IndexedDB } from 'flexsearch';
import type {
  IndexableMessage,
  SearchHit,
  SearchOpts,
  WorkerRequest,
  WorkerResponse,
} from './types.ts';

// A worker belongs to one login for its entire lifetime.
const namespace = (self as unknown as { name: string }).name;
if (!/^meza-index-[a-f0-9]{32}-$/.test(namespace))
  throw new Error('Missing search owner');
const MAX_HOT_CHANNELS = 10;
const COMMIT_INTERVAL_MS = 5_000;
const COMMIT_BATCH_THRESHOLD = 50;

// Per-channel FlexSearch Document indexes
const indexes = new Map<string, Document>();
const dbs = new Map<string, IndexedDB>();
const accessOrder: string[] = [];

// Init deduplication: prevents concurrent mount() for the same channel
const initializing = new Map<string, Promise<void>>();

// Per-channel operation queue: serializes all mutations
const channelQueues = new Map<string, Promise<void>>();

// Debounced commit state
const dirtyChannels = new Set<string>();
let commitTimer: ReturnType<typeof setTimeout> | null = null;
let pendingMutations = 0;
let flushInProgress: Promise<void> | null = null;

function touchChannel(channelId: string): void {
  const i = accessOrder.indexOf(channelId);
  if (i !== -1) accessOrder.splice(i, 1);
  accessOrder.push(channelId);
}

async function evictIfNeeded(): Promise<void> {
  while (indexes.size > MAX_HOT_CHANNELS && accessOrder.length > 0) {
    const oldest = accessOrder.shift();
    if (!oldest) break;
    // Drain pending operations before evicting
    const pending = channelQueues.get(oldest);
    if (pending) {
      try {
        await pending;
      } catch {
        // best effort
      }
      channelQueues.delete(oldest);
    }
    const index = indexes.get(oldest);
    if (index) {
      try {
        await index.commit();
      } catch {
        // best effort persist before evict
      }
    }
    indexes.delete(oldest);
    dbs.delete(oldest);
  }
}

async function doInit(channelId: string): Promise<void> {
  const db = new IndexedDB(`${namespace}${channelId}`);
  const index = new Document({
    document: {
      id: 'id',
      index: [{ field: 'content', tokenize: 'forward' }],
      store: [
        'id',
        'channelId',
        'authorId',
        'createdAt',
        'hasAttachment',
        'hasMention',
      ],
      tag: [{ field: 'channelId' }, { field: 'authorId' }],
    },
    resolution: 5,
    commit: false,
  });
  await index.mount(db);
  indexes.set(channelId, index);
  dbs.set(channelId, db);
  touchChannel(channelId);
  await evictIfNeeded();
}

async function initChannel(channelId: string): Promise<void> {
  if (indexes.has(channelId)) {
    touchChannel(channelId);
    return;
  }
  const existing = initializing.get(channelId);
  if (existing) return existing;
  const promise = doInit(channelId);
  initializing.set(channelId, promise);
  try {
    await promise;
  } finally {
    initializing.delete(channelId);
  }
}

function enqueue(channelId: string, fn: () => Promise<void>): Promise<void> {
  const prev = channelQueues.get(channelId) ?? Promise.resolve();
  // Chain fn regardless of prev's outcome to maintain serialization
  const next = prev.then(fn, fn);
  channelQueues.set(channelId, next);
  return next;
}

function scheduleCommit(channelId: string): void {
  dirtyChannels.add(channelId);
  pendingMutations++;
  if (pendingMutations >= COMMIT_BATCH_THRESHOLD) {
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
    flushDirty();
    return;
  }
  if (commitTimer) return;
  commitTimer = setTimeout(() => {
    commitTimer = null;
    flushDirty();
  }, COMMIT_INTERVAL_MS);
}

async function flushDirty(): Promise<void> {
  if (flushInProgress) return; // coalesce concurrent flushes
  const channels = [...dirtyChannels];
  dirtyChannels.clear();
  pendingMutations = 0;

  flushInProgress = Promise.allSettled(
    channels.map((id) => indexes.get(id)?.commit()),
  ).then((results) => {
    // Re-mark channels whose commits failed so they retry
    for (let i = 0; i < results.length; i++) {
      if (results[i].status === 'rejected') {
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

async function addMessages(
  channelId: string,
  msgs: IndexableMessage[],
): Promise<number> {
  return enqueue(channelId, async () => {
    await initChannel(channelId);
    const index = indexes.get(channelId);
    if (!index) return;

    const CHUNK_SIZE = 500;
    for (let i = 0; i < msgs.length; i += CHUNK_SIZE) {
      const chunk = msgs.slice(i, i + CHUNK_SIZE);
      for (const msg of chunk) index.add(msg as unknown as DocumentData);
      // Yield to allow other worker messages to be processed
      if (i + CHUNK_SIZE < msgs.length) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    scheduleCommit(channelId);
  }).then(() => msgs.length);
}

async function updateMessage(
  channelId: string,
  msg: IndexableMessage,
): Promise<void> {
  return enqueue(channelId, async () => {
    await initChannel(channelId);
    const index = indexes.get(channelId);
    if (!index) return;
    index.update(msg as unknown as DocumentData);
    scheduleCommit(channelId);
  });
}

async function removeMessage(channelId: string, msgId: string): Promise<void> {
  return enqueue(channelId, async () => {
    const index = indexes.get(channelId);
    if (!index) return;
    index.remove(msgId);
    scheduleCommit(channelId);
  });
}

async function removeMessages(
  channelId: string,
  msgIds: string[],
): Promise<void> {
  return enqueue(channelId, async () => {
    const index = indexes.get(channelId);
    if (!index) return;
    for (const id of msgIds) index.remove(id);
    scheduleCommit(channelId);
  });
}

async function search(query: string, opts: SearchOpts): Promise<SearchHit[]> {
  const channelIds = opts.channelId ? [opts.channelId] : [...indexes.keys()];

  const limit = opts.limit ?? 25;
  const results: SearchHit[] = [];
  const seen = new Set<string>();

  for (const id of channelIds) {
    const idx = indexes.get(id);
    if (!idx) continue;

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
        });
      }
    }
  }

  return results.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
}

async function clearChannel(channelId: string): Promise<void> {
  return enqueue(channelId, async () => {
    const index = indexes.get(channelId);
    if (index) {
      try {
        await index.clear();
        await index.destroy();
      } catch {
        // best effort
      }
    }
    indexes.delete(channelId);
    dbs.delete(channelId);
    channelQueues.delete(channelId);
    const i = accessOrder.indexOf(channelId);
    if (i !== -1) accessOrder.splice(i, 1);
  });
}

async function clearAll(): Promise<void> {
  // Clear in-memory indexes
  const channelIds = [...indexes.keys()];
  await Promise.all(channelIds.map((id) => clearChannel(id)));

  // Delete ALL persisted IndexedDB databases matching the naming pattern
  // (catches channels evicted from LRU that are no longer in memory)
  if (typeof indexedDB.databases === 'function') {
    try {
      const allDbs = await indexedDB.databases();
      const searchDbs = allDbs.filter((db) =>
        db.name?.startsWith(`flexsearch:${namespace}`),
      );
      await Promise.allSettled(
        searchDbs.map(
          (db) =>
            new Promise<void>((resolve, reject) => {
              const req = indexedDB.deleteDatabase(db.name ?? '');
              req.onsuccess = () => resolve();
              req.onerror = () => reject(req.error);
            }),
        ),
      );
    } catch {
      // indexedDB.databases() not supported (Firefox < 126)
    }
  }
}

// RPC handler
// biome-ignore lint/suspicious/noExplicitAny: dynamic dispatch requires untyped args
const methods: Record<string, (...args: any[]) => Promise<unknown>> = {
  initChannel: (id: string) => initChannel(id),
  addMessages: (id: string, msgs: IndexableMessage[]) => addMessages(id, msgs),
  updateMessage: (id: string, msg: IndexableMessage) => updateMessage(id, msg),
  removeMessage: (id: string, msgId: string) => removeMessage(id, msgId),
  removeMessages: (id: string, msgIds: string[]) => removeMessages(id, msgIds),
  search: (query: string, opts: SearchOpts) => search(query, opts),
  flush: () => flushDirty(),
  clearChannel: (id: string) => clearChannel(id),
  clearAll: () => clearAll(),
};

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { id, method, args } = event.data;
  try {
    const fn = methods[method];
    if (!fn) throw new Error('Unknown worker method');
    const result = await fn(...args);
    self.postMessage({ id, result } as WorkerResponse);
  } catch (err) {
    self.postMessage({
      id,
      error: err instanceof Error ? err.message : 'Worker error',
    } as WorkerResponse);
  }
};
