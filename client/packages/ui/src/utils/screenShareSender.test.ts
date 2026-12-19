import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodingsFor,
  type SyncedTrack,
  syncSender,
} from './screenShareSender.ts';

// As LiveKit publishes them: lowest first.
const pair: RTCRtpEncodingParameters[] = [
  { rid: 'q', active: true, maxBitrate: 600_000, scaleResolutionDownBy: 3 },
  { rid: 'h', active: true, maxBitrate: 5_000_000, scaleResolutionDownBy: 1 },
];

describe('encodingsFor', () => {
  it('scales the main layer only', () => {
    expect(encodingsFor(pair, { hint: 'motion', scale: 1.5 })).toEqual([
      pair[0],
      { ...pair[1], scaleResolutionDownBy: 1.5 },
    ]);
    expect(pair[1].scaleResolutionDownBy).toBe(1);
  });

  it('leaves them alone without a scale', () => {
    expect(encodingsFor(pair, { hint: 'motion' })).toEqual(pair);
  });

  it('scales a single layer', () => {
    expect(
      encodingsFor([{ active: true }], { hint: 'motion', scale: 2 }),
    ).toEqual([{ active: true, scaleResolutionDownBy: 2 }]);
  });
});

/** A sender that keeps its parameters and can be told to refuse writes. */
function fakeSender() {
  let params = {
    encodings: structuredClone(pair),
    degradationPreference: 'maintain-resolution',
  } as RTCRtpSendParameters;
  const sender = {
    refuse: false,
    writes: 0,
    getParameters: () => structuredClone(params),
    setParameters: async (p: RTCRtpSendParameters) => {
      sender.writes++;
      if (sender.refuse) throw new Error('InvalidModificationError');
      params = structuredClone(p);
    },
    /** As LiveKit does after a resize. */
    overwriteScale: (scale: number) => {
      params.encodings[1].scaleResolutionDownBy = scale;
    },
    scale: () => params.encodings[1].scaleResolutionDownBy,
    preference: () => params.degradationPreference,
  };
  return sender;
}

function fakeTrack(sender?: ReturnType<typeof fakeSender>): SyncedTrack {
  return {
    mediaStreamTrack: { contentHint: 'detail' },
    sender,
    setDegradationPreference: async () => {},
  };
}

describe('syncSender', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('applies and confirms a target', async () => {
    const sender = fakeSender();
    const track = fakeTrack(sender);
    const sync = syncSender(track);
    sync.want({ hint: 'motion', scale: 1.5 });
    expect(sync.confirmed()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.confirmed()).toBe(true);
    expect(sender.scale()).toBe(1.5);
    expect(sender.preference()).toBe('maintain-framerate');
    expect(track.mediaStreamTrack.contentHint).toBe('motion');
  });

  it('gets there after many refused writes, with the target unchanged', async () => {
    const sender = fakeSender();
    sender.refuse = true;
    const sync = syncSender(fakeTrack(sender));
    sync.want({ hint: 'motion', scale: 2 });
    for (let t = 0; t < 60_000; t += 500) {
      sync.check();
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(sync.confirmed()).toBe(false);
    expect(sender.scale()).toBe(1);
    // Backing off: not one per check, let alone more.
    expect(sender.writes).toBeGreaterThan(5);
    expect(sender.writes).toBeLessThan(25);
    expect(console.warn).toHaveBeenCalledTimes(1);

    sender.refuse = false;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sync.confirmed()).toBe(true);
    expect(sender.scale()).toBe(2);
  });

  it('waits for a sender that is missing at first', async () => {
    const track = fakeTrack();
    const sync = syncSender(track);
    sync.want({ hint: 'motion', scale: 1.5 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sync.confirmed()).toBe(false);
    const sender = fakeSender();
    track.sender = sender;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sync.confirmed()).toBe(true);
    expect(sender.scale()).toBe(1.5);
  });

  it('puts back what something else overwrote', async () => {
    const sender = fakeSender();
    const sync = syncSender(fakeTrack(sender));
    sync.want({ hint: 'motion', scale: 1.5 });
    await vi.advanceTimersByTimeAsync(0);
    sender.overwriteScale(1);
    sync.check();
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.scale()).toBe(1.5);
    const { writes } = sender;
    sync.check();
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.writes).toBe(writes);
  });

  it('a newer target replaces one still being retried', async () => {
    const sender = fakeSender();
    sender.refuse = true;
    const sync = syncSender(fakeTrack(sender));
    sync.want({ hint: 'motion', scale: 2 });
    await vi.advanceTimersByTimeAsync(30_000);
    sender.refuse = false;
    sync.want({ hint: 'detail', scale: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.confirmed()).toBe(true);
    expect(sender.scale()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sender.scale()).toBe(1);
  });

  it('does nothing once stopped', async () => {
    const sender = fakeSender();
    sender.refuse = true;
    const sync = syncSender(fakeTrack(sender));
    sync.want({ hint: 'motion', scale: 2 });
    await vi.advanceTimersByTimeAsync(100);
    sync.stop();
    const { writes } = sender;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sender.writes).toBe(writes);
  });
});
