import { describe, expect, it } from 'vitest';
import {
  createMobileHistorySync,
  type HistoryLike,
} from './mobileHistory.helpers.ts';

/** A session history stack: entries[0] is the app's base entry. */
function fakeHistory() {
  const entries: unknown[] = [null];
  let index = 0;
  const pending: number[] = [];
  const history: HistoryLike = {
    pushState(data) {
      entries.splice(index + 1, entries.length, data);
      index++;
    },
    // Real traversals are async: queue it until `land` fires the popstate.
    go(delta) {
      pending.push(delta);
    },
  };
  return {
    history,
    get length() {
      return index;
    },
    get pending() {
      return pending.length;
    },
    /** Apply the oldest queued traversal (the browser firing popstate). */
    land() {
      const delta = pending.shift();
      if (delta === undefined) throw new Error('no traversal queued');
      index = Math.max(0, index + delta);
    },
    /** The user presses back: the browser pops one entry and fires popstate. */
    back() {
      index = Math.max(0, index - 1);
    },
  };
}

describe('createMobileHistorySync', () => {
  it('pushes one entry per open layer', () => {
    const h = fakeHistory();
    const s = createMobileHistorySync(h.history);
    s.sync(1);
    s.sync(2);
    expect(h.length).toBe(2);
    s.sync(2);
    expect(h.length).toBe(2);
  });

  it('dismisses the top layer when the user goes back', () => {
    const h = fakeHistory();
    const s = createMobileHistorySync(h.history);
    s.sync(2);
    h.back();
    expect(s.onPopState(2)).toBe(true);
    // The caller closes a layer; the depth already matches, so nothing moves.
    s.sync(1);
    expect(h.length).toBe(1);
    expect(h.pending).toBe(0);
  });

  it('pops the surplus entry when a layer closes from the UI', () => {
    const h = fakeHistory();
    const s = createMobileHistorySync(h.history);
    s.sync(1); // channel open
    s.sync(0); // swiped back: the store closed it directly
    expect(h.pending).toBe(1);
    h.land();
    expect(s.onPopState(0)).toBe(false); // our own traversal, not a back press
    expect(h.length).toBe(0);
  });

  it('pops several layers closed at once in one traversal', () => {
    const h = fakeHistory();
    const s = createMobileHistorySync(h.history);
    s.sync(3);
    s.sync(1);
    expect(h.pending).toBe(1);
    h.land();
    expect(s.onPopState(1)).toBe(false);
    expect(h.length).toBe(1);
  });

  it('a back press after a UI close still dismisses the remaining layer', () => {
    const h = fakeHistory();
    const s = createMobileHistorySync(h.history);
    s.sync(2); // channel + voice fullscreen
    s.sync(1); // voice disconnected: closed from the UI
    h.land();
    s.onPopState(1);
    h.back();
    expect(s.onPopState(1)).toBe(true); // not swallowed by a stale entry
    s.sync(0);
    expect(h.length).toBe(0);
  });

  it('defers pushes until its own traversal lands, then catches up', () => {
    const h = fakeHistory();
    const s = createMobileHistorySync(h.history);
    s.sync(1);
    s.sync(0); // close from the UI; go(-1) in flight
    s.sync(1); // reopened before the popstate arrived
    expect(h.length).toBe(1); // nothing pushed onto the entry being left
    h.land();
    expect(s.onPopState(1)).toBe(false);
    expect(h.length).toBe(1);
  });

  it('ignores a popstate when it owns no entries', () => {
    const h = fakeHistory();
    const s = createMobileHistorySync(h.history);
    expect(s.onPopState(0)).toBe(false);
  });
});
