// search/worker-globals.ts — imported first by search-worker.ts, for its side
// effect. FlexSearch 0.8 looks IndexedDB up on `window` once, when it loads,
// and a worker has no `window`; without this its IndexedDB adapter can't
// open anything. Only the three names it reads are provided, and only when
// `window` is missing.
const scope = globalThis as { window?: unknown };
if (typeof scope.window === 'undefined') {
  scope.window = { indexedDB, IDBTransaction, IDBKeyRange };
}
