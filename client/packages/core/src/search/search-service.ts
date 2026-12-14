import { assertAttached, boundOwner } from '../store/auth.ts';
import { searchNamespace } from './index-names.ts';
// search-service.ts — main thread wrapper for the search worker
import type {
  IndexableMessage,
  IndexServerId,
  SearchHit,
  SearchOpts,
  WorkerResponse,
} from './types.ts';

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<
  number,
  { resolve: (v: unknown) => void; reject: (e: Error) => void }
>();

function getWorker(): Worker {
  const owner = boundOwner();
  assertAttached(owner);
  if (!worker) {
    // Worker is not available in test/SSR environments
    if (typeof Worker === 'undefined') {
      throw new Error('Web Workers are not available in this environment');
    }
    worker = new Worker(new URL('./search-worker.ts', import.meta.url), {
      type: 'module',
      name: searchNamespace(owner),
    });
    worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if ('error' in e.data) p.reject(new Error(e.data.error));
      else p.resolve(e.data.result);
    };
    worker.onerror = (e) => {
      console.error('[Search] worker crashed:', e.message);
      // Reject all pending promises on worker crash
      for (const [, p] of pending) {
        p.reject(new Error('Search worker crashed'));
      }
      pending.clear();
      worker = null;
    };
  }
  return worker;
}

function call<T>(method: string, args: unknown[]): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const w = getWorker();
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    w.postMessage({ id, method, args });
  });
}

/** Mount a channel the user opened (undoes an earlier clear this session). */
export function initSearchChannel(
  id: string,
  serverId: IndexServerId = null,
): Promise<void> {
  return call('initChannel', [id, serverId]);
}

export function addSearchMessages(
  id: string,
  msgs: IndexableMessage[],
  serverId: IndexServerId = null,
): Promise<number> {
  return call('addMessages', [id, msgs, serverId]);
}

export function removeSearchMessage(id: string, msgId: string): Promise<void> {
  return call('removeMessages', [id, [msgId]]);
}

export function removeSearchMessages(
  id: string,
  msgIds: string[],
): Promise<void> {
  return call('removeMessages', [id, msgIds]);
}

export function searchIndex(
  query: string,
  opts: SearchOpts,
): Promise<SearchHit[]> {
  return call('search', [query, opts]);
}

/** Newest message a completed backfill indexed, or null before one. */
export function getNewestIndexed(id: string): Promise<string | null> {
  return call('getNewestIndexed', [id]);
}

export function setNewestIndexed(id: string, newestId: string): Promise<void> {
  return call('setNewestIndexed', [id, newestId]);
}

/** Delete channels' indexes from the device. Resolves to how many. */
export function clearSearchChannels(ids: string[]): Promise<number> {
  return call('clearChannels', [ids]);
}

export function reconcileSearchReady(
  readyChannelIds: string[],
  federatedServerIds: string[],
): Promise<number> {
  return call('reconcileReady', [readyChannelIds, federatedServerIds]);
}

export function reconcileSearchServer(
  serverId: string,
  visibleChannelIds: string[],
): Promise<number> {
  return call('reconcileServer', [serverId, visibleChannelIds]);
}

export function terminateSearchWorker(): void {
  if (worker) {
    const w = worker;
    worker = null;
    w.terminate();
  }
  // Reject all pending promises
  for (const [, p] of pending) {
    p.reject(new Error('Search worker terminated'));
  }
  pending.clear();
}
