// backfillChannel against a fake server that pages like the real one:
// newest page first, each page in ascending order, `before` exclusive.
import { create } from '@bufbuild/protobuf';
import { MessageSchema } from '@meza/gen/meza/v1/models_pb.ts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const history: string[] = [];
const requests: Array<{ before: string; limit: number }> = [];
const indexed: string[] = [];
let newestIndexed: string | null = null;
let decryptComplete = true;

vi.mock('@connectrpc/connect', async (orig) => ({
  ...(await orig<typeof import('@connectrpc/connect')>()),
  createClient: () => ({
    getMessages: async ({
      before,
      limit,
    }: {
      before: string;
      limit: number;
    }) => {
      requests.push({ before, limit });
      const end = before ? history.indexOf(before) : history.length;
      const ids = history.slice(Math.max(0, end - limit), end);
      return {
        messages: ids.map((id) =>
          create(MessageSchema, {
            id,
            authorId: 'A',
            keyVersion: 0,
            encryptedContent: new TextEncoder().encode(`text ${id}`),
          }),
        ),
        hasMore: ids.length >= limit,
      };
    },
  }),
}));
vi.mock('../crypto/decrypt-store.ts', () => ({
  decryptForIndex: async (_ch: string, msgs: unknown[]) => ({
    messages: msgs,
    complete: decryptComplete,
  }),
}));
vi.mock('./search-service.ts', () => ({
  initSearchChannel: async () => {},
  getNewestIndexed: async () => newestIndexed,
  setNewestIndexed: async (_ch: string, id: string) => {
    newestIndexed = id;
  },
  addSearchMessages: async (_ch: string, batch: Array<{ id: string }>) => {
    indexed.push(...batch.map((m) => m.id));
    return batch.length;
  },
  clearSearchChannels: async () => 0,
  reconcileSearchReady: async () => 0,
  reconcileSearchServer: async () => 0,
  removeSearchMessages: async () => {},
  terminateSearchWorker: () => {},
}));

vi.stubGlobal('Worker', class {});
const { backfillChannel, detachSearchState, BACKFILL_MAX_PAGES } = await import(
  './indexer.ts'
);

// ULID-like IDs that sort in creation order.
const id = (n: number) => `01M${String(n).padStart(23, '0')}`;
function seed(count: number) {
  history.length = 0;
  for (let i = 1; i <= count; i++) history.push(id(i));
}

beforeEach(() => {
  detachSearchState(); // forget this session's completed channels
  requests.length = 0;
  indexed.length = 0;
  newestIndexed = null;
  decryptComplete = true;
});

describe('backfillChannel', () => {
  it('pages back through all of a channel under the cap', async () => {
    seed(250);
    await backfillChannel('CH', 'S1');
    expect(new Set(indexed).size).toBe(250);
    expect(requests.map((r) => r.before)).toEqual(['', id(151), id(51)]);
    expect(newestIndexed).toBe(id(250));
  });

  it('stops at the cap and records the newest message', async () => {
    seed(100 * BACKFILL_MAX_PAGES + 50);
    await backfillChannel('CH', 'S1');
    expect(requests).toHaveLength(BACKFILL_MAX_PAGES);
    expect(new Set(indexed).size).toBe(100 * BACKFILL_MAX_PAGES);
    expect(indexed).not.toContain(id(50)); // oldest, beyond the cap
    expect(newestIndexed).toBe(id(100 * BACKFILL_MAX_PAGES + 50));
  });

  it('does not re-fetch a channel already done this session', async () => {
    seed(10);
    await backfillChannel('CH', 'S1');
    await backfillChannel('CH', 'S1');
    expect(requests).toHaveLength(1);
  });

  it('next session, fetches only what is newer than the record', async () => {
    seed(250);
    newestIndexed = id(240);
    await backfillChannel('CH', 'S1');
    expect(requests).toHaveLength(1);
    expect(indexed.sort()).toEqual(
      [241, 242, 243, 244, 245, 246, 247, 248, 249, 250].map(id),
    );
    expect(newestIndexed).toBe(id(250));
  });

  it('records nothing when keys are missing, so the next open retries', async () => {
    seed(10);
    decryptComplete = false;
    await backfillChannel('CH', 'S1');
    expect(newestIndexed).toBeNull();
    decryptComplete = true;
    await backfillChannel('CH', 'S1');
    expect(requests).toHaveLength(2);
    expect(newestIndexed).toBe(id(10));
  });
});
