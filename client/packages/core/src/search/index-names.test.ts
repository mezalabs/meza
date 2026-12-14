import { describe, expect, it } from 'vitest';
import {
  channelKey,
  channelKeyFromDbName,
  type IndexedChannel,
  indexDbName,
  isEmptyIndexRow,
  isSearchNamespace,
  parseMeta,
  searchNamespace,
  serializeMeta,
  staleAfterReady,
  staleForServer,
} from './index-names.ts';

const OWNER = '7a708e044e6f59d568cf219969bbaa70';
const NS = searchNamespace(OWNER);
const GENERAL = '01SEED000CH1GENERAL0000000';

function indexed(
  key: string,
  serverId: string | null = null,
  hasMeta = true,
): IndexedChannel {
  return {
    key: channelKey(key),
    meta: hasMeta ? { serverId, newestId: null } : null,
  };
}

describe('index database names', () => {
  it('match what FlexSearch names its database', () => {
    // Observed on the dev stack: FlexSearch lowercases the name it is given.
    expect(indexDbName(NS, GENERAL)).toBe(
      `flexsearch:meza-index-${OWNER}-01seed000ch1general0000000`,
    );
  });

  it('round-trip to the channel key', () => {
    expect(channelKeyFromDbName(NS, indexDbName(NS, GENERAL))).toBe(
      channelKey(GENERAL),
    );
  });

  it("ignore other owners' databases and other databases", () => {
    const other = searchNamespace('f'.repeat(32));
    expect(channelKeyFromDbName(NS, indexDbName(other, GENERAL))).toBeNull();
    expect(channelKeyFromDbName(NS, 'meza-crypto')).toBeNull();
    expect(channelKeyFromDbName(NS, `flexsearch:${NS}`)).toBeNull();
  });

  it('accept only an owner-bound namespace', () => {
    expect(isSearchNamespace(NS)).toBe(true);
    expect(isSearchNamespace('meza-index--')).toBe(false);
    expect(isSearchNamespace('meza-search-')).toBe(false);
  });
});

describe('staleAfterReady', () => {
  it('drops channels READY no longer lists, keeps the rest', () => {
    const stale = staleAfterReady(
      [indexed('KEEP1', 'S1'), indexed('GONE1', 'S1'), indexed('DM1', '')],
      ['KEEP1', 'DM1'],
      new Set(),
    );
    expect(stale).toEqual([channelKey('GONE1')]);
  });

  it('compares IDs case-insensitively (database names are lowercase)', () => {
    expect(
      staleAfterReady([indexed(GENERAL, 'S1')], [GENERAL], new Set()),
    ).toEqual([]);
  });

  it("keeps federated servers' channels, which READY doesn't list", () => {
    expect(
      staleAfterReady(
        [indexed('SPOKECH', 'SPOKE'), indexed('HOMECH', 'HOME')],
        [],
        new Set(['SPOKE']),
      ),
    ).toEqual([channelKey('HOMECH')]);
  });

  it('drops an unlisted index whose server is unknown', () => {
    expect(
      staleAfterReady(
        [indexed('A', null), indexed('B', null, false)],
        [],
        new Set(['SPOKE']),
      ),
    ).toEqual([channelKey('A'), channelKey('B')]);
  });

  it('drops everything when READY lists nothing', () => {
    expect(
      staleAfterReady([indexed('A', 'S1'), indexed('B', '')], [], new Set()),
    ).toHaveLength(2);
  });
});

describe('staleForServer', () => {
  it("drops the server's channels it no longer lists", () => {
    const stale = staleForServer(
      [
        indexed('VISIBLE', 'S1'),
        indexed('HIDDEN', 'S1'),
        indexed('OTHER', 'S2'),
        indexed('UNKNOWN', null),
      ],
      'S1',
      ['VISIBLE'],
    );
    expect(stale).toEqual([channelKey('HIDDEN')]);
  });

  it('drops all of a server forgotten entirely', () => {
    expect(
      staleForServer([indexed('A', 'S1'), indexed('B', 'S1')], 'S1', []),
    ).toHaveLength(2);
  });

  it("never touches DMs (server '')", () => {
    expect(staleForServer([indexed('DM', '')], '', [])).toEqual([]);
  });
});

describe('meta records', () => {
  it('round-trip', () => {
    const meta = { serverId: 'S1', newestId: '01ABC' };
    expect(parseMeta(serializeMeta(meta))).toEqual(meta);
    expect(parseMeta(serializeMeta({ serverId: '', newestId: null }))).toEqual({
      serverId: '',
      newestId: null,
    });
  });

  it('read anything unexpected as no record', () => {
    expect(parseMeta(undefined)).toBeNull();
    expect(parseMeta('x')).toBeNull();
    expect(parseMeta({ v: 2, serverId: 'S1' })).toBeNull();
    expect(parseMeta({ v: 1, serverId: 5, newestId: 7 })).toEqual({
      serverId: null,
      newestId: null,
    });
  });
});

describe('isEmptyIndexRow', () => {
  it('is true for rows FlexSearch leaves after removing the last ID', () => {
    // Observed on disk: a term row is ID lists per score bucket, with holes.
    expect(isEmptyIndexRow([null, null, null, []])).toBe(true);
    expect(isEmptyIndexRow([[]])).toBe(true);
    // biome-ignore lint/suspicious/noSparseArray: FlexSearch stores holes
    expect(isEmptyIndexRow([, , []])).toBe(true);
  });

  it('is false while any message ID remains', () => {
    expect(isEmptyIndexRow([null, null, null, ['01ABC']])).toBe(false);
    expect(isEmptyIndexRow(['01ABC'])).toBe(false);
    expect(isEmptyIndexRow([[], [['01ABC']]])).toBe(false);
  });
});
