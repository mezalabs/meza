import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createViewerNotices,
  createViewerTracker,
  encodeViewerNotice,
} from './streamViewers.ts';

const legacy = (type: string) =>
  new TextEncoder().encode(JSON.stringify({ type }));

describe('the streamer', () => {
  let tracker: ReturnType<typeof createViewerTracker>;
  beforeEach(() => {
    tracker = createViewerTracker();
  });
  /** `viewer` sends a notice about `sid` while your live share is `own`. */
  const rx = (
    type: 'join' | 'leave',
    viewer: string,
    own: string | undefined,
    sid = own ?? 'A',
  ) => tracker.receive(encodeViewerNotice(type, sid), viewer, own);

  it('hears a viewer join and leave the live share', () => {
    expect(rx('join', 'alice', 'A')).toBe('join');
    expect(rx('leave', 'alice', 'A')).toBe('leave');
  });

  it('hears nothing when a viewer closes an ended stream', () => {
    rx('join', 'alice', 'A');
    // The share ended; twenty minutes later alice closes her pane.
    expect(rx('leave', 'alice', undefined)).toBeNull();
  });

  it('hears nothing about an old share while a new one is live', () => {
    rx('join', 'alice', 'A');
    expect(rx('leave', 'alice', 'B', 'A')).toBeNull();
    expect(rx('join', 'alice', 'B', 'A')).toBeNull();
  });

  it('counts a viewer of a restarted share afresh', () => {
    rx('join', 'alice', 'A');
    expect(rx('join', 'alice', 'B')).toBe('join');
    expect(rx('leave', 'alice', 'B')).toBe('leave');
  });

  it('keeps each of several viewers apart', () => {
    rx('join', 'alice', 'A');
    expect(rx('join', 'charlie', 'A')).toBe('join');
    expect(rx('leave', 'charlie', 'A')).toBe('leave');
    expect(rx('leave', 'charlie', 'A')).toBeNull();
    expect(rx('leave', 'alice', 'A')).toBe('leave');
  });

  it('ignores a leave from someone who never joined, and a repeated join', () => {
    expect(rx('leave', 'alice', 'A')).toBeNull();
    rx('join', 'alice', 'A');
    expect(rx('join', 'alice', 'A')).toBeNull();
  });

  it('forgets a viewer who left the call', () => {
    rx('join', 'alice', 'A');
    tracker.forget('alice');
    expect(rx('leave', 'alice', 'A')).toBeNull();
  });

  it('ignores every notice while not sharing', () => {
    expect(rx('join', 'alice', undefined)).toBeNull();
    expect(tracker.receive(legacy('join'), 'alice', undefined)).toBeNull();
  });

  it('ignores malformed messages', () => {
    const bytes = (s: string) => new TextEncoder().encode(s);
    expect(tracker.receive(bytes('not json'), 'alice', 'A')).toBeNull();
    expect(tracker.receive(bytes('null'), 'alice', 'A')).toBeNull();
    expect(tracker.receive(legacy('other'), 'alice', 'A')).toBeNull();
    expect(tracker.receive(legacy('join'), undefined, 'A')).toBeNull();
  });

  describe('from an older viewer, which sends no trackSid', () => {
    it('hears a join and leave of the live share', () => {
      expect(tracker.receive(legacy('join'), 'alice', 'A')).toBe('join');
      expect(tracker.receive(legacy('leave'), 'alice', 'A')).toBe('leave');
    });

    it('hears nothing when it closes an ended stream', () => {
      tracker.receive(legacy('join'), 'alice', 'A');
      expect(tracker.receive(legacy('leave'), 'alice', undefined)).toBeNull();
    });

    it('hears nothing when it closes an old share after a restart', () => {
      tracker.receive(legacy('join'), 'alice', 'A');
      expect(tracker.receive(legacy('leave'), 'alice', 'B')).toBeNull();
    });
  });
});

describe('the viewer', () => {
  let sent: string[];
  let live: Set<string>;
  let notices: ReturnType<typeof createViewerNotices>;
  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    live = new Set(['bob:A']);
    notices = createViewerNotices({
      send: (to, type, sid) => sent.push(`${type} ${to}:${sid}`),
      isLive: (streamer, sid) => live.has(`${streamer}:${sid}`),
    });
  });
  afterEach(() => vi.useRealTimers());

  it('tells a live stream it opened and closed', () => {
    notices.watch('bob', 'A');
    notices.unwatch('bob', 'A');
    vi.advanceTimersByTime(100);
    expect(sent).toEqual(['join bob:A', 'leave bob:A']);
  });

  it('says nothing when the stream ended, however long it stayed open', () => {
    notices.watch('bob', 'A');
    live.delete('bob:A');
    // The pane stops showing the share the moment it ends.
    notices.unwatch('bob', 'A');
    vi.advanceTimersByTime(20 * 60_000);
    expect(sent).toEqual(['join bob:A']);
  });

  it('says nothing about an ended share when a new one starts', () => {
    notices.watch('bob', 'A');
    live.delete('bob:A');
    notices.unwatch('bob', 'A');
    vi.advanceTimersByTime(100);
    live.add('bob:B');
    notices.watch('bob', 'B');
    notices.unwatch('bob', 'B');
    vi.advanceTimersByTime(100);
    expect(sent).toEqual(['join bob:A', 'join bob:B', 'leave bob:B']);
  });

  it('says nothing for a pane move', () => {
    notices.watch('bob', 'A');
    notices.unwatch('bob', 'A');
    notices.watch('bob', 'A');
    vi.advanceTimersByTime(100);
    expect(sent).toEqual(['join bob:A']);
  });

  it('keeps streamers apart', () => {
    live.add('carol:C');
    notices.watch('bob', 'A');
    notices.watch('carol', 'C');
    notices.unwatch('carol', 'C');
    vi.advanceTimersByTime(100);
    expect(sent).toEqual(['join bob:A', 'join carol:C', 'leave carol:C']);
  });
});
