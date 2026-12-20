import { describe, expect, it } from 'vitest';
import {
  anchorCorrection,
  anchorRowIndex,
  appendLive,
  joinNewer,
  joinOlder,
  mergeLatest,
  newestMessageId,
  pagingNeed,
  sortUnique,
  trimWindow,
} from './message-paging.ts';

/** Messages with ids m010, m011, ...: zero-padded so they sort like ULIDs. */
const m = (n: number) => ({ id: `m${String(n).padStart(3, '0')}` });
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => m(from + i));
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

describe('sortUnique', () => {
  it('sorts by id and keeps the first copy of each', () => {
    const a = { id: 'm002', v: 'a' };
    const b = { id: 'm002', v: 'b' };
    expect(sortUnique([m(3), a, m(1), b])).toEqual([m(1), a, m(3)]);
  });
});

describe('joinOlder', () => {
  it('puts an older page in front of the window', () => {
    expect(ids(joinOlder(range(10, 13), range(7, 10), 'm010') ?? [])).toEqual(
      ids(range(7, 13)),
    );
  });

  it('drops copies the window already has and anything not older', () => {
    // Overlap and a stray newer message: neither is added twice.
    const page = [m(8), m(9), m(10), m(11)];
    expect(ids(joinOlder(range(10, 12), page, 'm010') ?? [])).toEqual(
      ids(range(8, 12)),
    );
  });

  it('sorts a page that arrived out of order', () => {
    expect(ids(joinOlder([m(5)], [m(3), m(1), m(2)], 'm005') ?? [])).toEqual([
      'm001',
      'm002',
      'm003',
      'm005',
    ]);
  });

  it('refuses a page when the window no longer starts at the cursor', () => {
    // A jump replaced the window while the request was in flight.
    expect(joinOlder(range(40, 50), range(0, 10), 'm010')).toBeNull();
    // Or the window is gone.
    expect(joinOlder([], range(0, 10), 'm010')).toBeNull();
  });

  it('keeps the window as is for an empty page', () => {
    expect(ids(joinOlder(range(0, 3), [], 'm000') ?? [])).toEqual(
      ids(range(0, 3)),
    );
  });
});

describe('joinNewer', () => {
  it('puts a newer page after the window', () => {
    expect(ids(joinNewer(range(0, 3), range(3, 6), 'm002') ?? [])).toEqual(
      ids(range(0, 6)),
    );
  });

  it('drops duplicates and messages not newer than the cursor', () => {
    expect(
      ids(joinNewer(range(0, 3), [m(1), m(2), m(3), m(3)], 'm002') ?? []),
    ).toEqual(ids(range(0, 4)));
  });

  it('refuses a page when the window no longer ends at the cursor', () => {
    expect(joinNewer(range(0, 3), range(3, 6), 'm001')).toBeNull();
    expect(joinNewer([], range(3, 6), 'm002')).toBeNull();
  });
});

describe('appendLive', () => {
  it('adds only messages newer than the window, once each, in order', () => {
    const live = [m(7), m(2), m(6), m(7)];
    expect(ids(appendLive(range(0, 5), live))).toEqual(
      ids([...range(0, 5), m(6), m(7)]),
    );
  });

  it('starts an empty window', () => {
    expect(ids(appendLive([], [m(2), m(1)]))).toEqual(['m001', 'm002']);
  });
});

describe('trimWindow', () => {
  it('leaves a window within the bound alone', () => {
    expect(trimWindow(range(0, 5), 5, 'start')).toEqual({
      kept: range(0, 5),
      dropped: [],
    });
  });

  it("keep: 'start' drops the newest", () => {
    const { kept, dropped } = trimWindow(range(0, 8), 5, 'start');
    expect(ids(kept)).toEqual(ids(range(0, 5)));
    expect(ids(dropped)).toEqual(ids(range(5, 8)));
  });

  it("keep: 'end' drops the oldest", () => {
    const { kept, dropped } = trimWindow(range(0, 8), 5, 'end');
    expect(ids(kept)).toEqual(ids(range(3, 8)));
    expect(ids(dropped)).toEqual(ids(range(0, 3)));
  });
});

describe('mergeLatest', () => {
  it('keeps older history the reader scrolled through when it joins the page', () => {
    // Window m000-m059 (scrolled back); latest page m040-m064.
    const { messages, keptOlder } = mergeLatest(range(0, 60), range(40, 65));
    expect(ids(messages)).toEqual(ids(range(0, 65)));
    expect(keptOlder).toBe(true);
  });

  it('replaces older history when there is a gap before the page', () => {
    // The window ends before the page starts: messages in between are
    // missing, so the old window can't stay.
    const { messages, keptOlder } = mergeLatest(range(0, 20), range(40, 65));
    expect(ids(messages)).toEqual(ids(range(40, 65)));
    expect(keptOlder).toBe(false);
  });

  it('drops window messages inside the page range that the page lacks', () => {
    // m045 was deleted while we were away.
    const page = range(40, 65).filter((x) => x.id !== 'm045');
    const { messages } = mergeLatest(range(30, 60), page);
    expect(ids(messages)).not.toContain('m045');
    expect(ids(messages)).toEqual(ids([...range(30, 45), ...range(46, 65)]));
  });

  it('keeps live messages newer than the page, then pending ones, once', () => {
    const { messages } = mergeLatest([...range(40, 50), m(70)], range(40, 50), [
      m(71),
      m(70),
      m(48),
    ]);
    expect(ids(messages)).toEqual(ids([...range(40, 50), m(70), m(71)]));
  });

  it('keeps the window for an empty page', () => {
    const { messages, keptOlder } = mergeLatest(range(0, 3), [], [m(9)]);
    expect(ids(messages)).toEqual(ids([...range(0, 3), m(9)]));
    expect(keptOlder).toBe(true);
  });

  it('reports no older history kept when the window starts at the page', () => {
    expect(mergeLatest(range(40, 50), range(40, 50)).keptOlder).toBe(false);
  });
});

describe('pagingNeed', () => {
  const base = {
    scrollHeight: 10_000,
    clientHeight: 800,
    hasOlder: true,
    hasNewer: true,
    olderBusy: false,
    newerBusy: false,
  };

  it('loads older within a screen of the top', () => {
    expect(pagingNeed({ ...base, scrollTop: 500 })).toEqual({
      older: true,
      newer: false,
    });
    expect(pagingNeed({ ...base, scrollTop: 900 }).older).toBe(false);
  });

  it('loads newer within a screen of the bottom', () => {
    // 10000 - 8700 - 800 = 500 from the bottom.
    expect(pagingNeed({ ...base, scrollTop: 8700 })).toEqual({
      older: false,
      newer: true,
    });
  });

  it('uses at least 600px on short viewports', () => {
    expect(
      pagingNeed({ ...base, clientHeight: 300, scrollTop: 550 }).older,
    ).toBe(true);
  });

  it('loads both when everything fits on screen', () => {
    expect(pagingNeed({ ...base, scrollHeight: 800, scrollTop: 0 })).toEqual({
      older: true,
      newer: true,
    });
  });

  it('never loads past an end, or while that direction is busy or failed', () => {
    const top = { ...base, scrollHeight: 800, scrollTop: 0 };
    expect(pagingNeed({ ...top, hasOlder: false, hasNewer: false })).toEqual({
      older: false,
      newer: false,
    });
    expect(pagingNeed({ ...top, olderBusy: true, newerBusy: true })).toEqual({
      older: false,
      newer: false,
    });
  });
});

describe('anchorRowIndex', () => {
  // Rows 50px tall, starting at 0: row i spans [50i, 50i + 50).
  const tops = (i: number) => i * 50;

  it('picks the first row that starts on screen', () => {
    expect(anchorRowIndex(20, tops, 100, 500)).toBe(2);
    // Row 2 peeks in from above (starts at 100 < 120): row 3 is the anchor.
    expect(anchorRowIndex(20, tops, 120, 520)).toBe(3);
  });

  it('falls back to the row covering the top when none starts on screen', () => {
    // A tall row 0 spans [0, 1000); the viewport [200, 600) is inside it.
    const tall = (i: number) => (i === 0 ? 0 : 1000 + (i - 1) * 50);
    expect(anchorRowIndex(5, tall, 200, 600)).toBe(0);
    // Scrolled past every row's start.
    expect(anchorRowIndex(3, tops, 500, 900)).toBe(2);
  });

  it('returns -1 with no rows', () => {
    expect(anchorRowIndex(0, tops, 0, 500)).toBe(-1);
  });

  it('reads O(log n) rows', () => {
    let reads = 0;
    anchorRowIndex(
      1000,
      (i) => {
        reads++;
        return tops(i);
      },
      25_000,
      25_800,
    );
    expect(reads).toBeLessThanOrEqual(13);
  });
});

describe('anchorCorrection', () => {
  it('moves scrollTop by how far content above pushed the anchor', () => {
    // 2400px prepended above a row that sat 8px from the top.
    expect(anchorCorrection({ id: 'm010', offset: 8 }, 2408)).toBe(2400);
    // Content above shrank (decrypted placeholders were taller).
    expect(anchorCorrection({ id: 'm010', offset: 8 }, -182)).toBe(-190);
    expect(anchorCorrection({ id: 'm010', offset: 8 }, 8)).toBe(0);
  });
});

describe('newestMessageId', () => {
  it('finds the newest message wherever it arrived', () => {
    expect(newestMessageId([{ id: '01' }, { id: '03' }, { id: '02' }])).toBe(
      '03',
    );
    expect(newestMessageId([])).toBe('');
  });
});
