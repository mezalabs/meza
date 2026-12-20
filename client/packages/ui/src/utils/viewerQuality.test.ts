import type { RemoteTrackPublication } from 'livekit-client';
import { VideoQuality } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyViewerQuality } from './viewerQuality.ts';

/** A share on a line that can't carry it, with few frames on the small layer. */
function slowShare(layers = 2) {
  let low = false;
  let failing = false;
  const totals = { packetsReceived: 0, packetsLost: 0, framesDecoded: 0 };
  const asked: number[] = [];
  const qualities: VideoQuality[] = [];
  const publication = {
    simulcasted: true,
    trackInfo: { layers: Array(layers).fill({}) },
    track: {
      getRTCStatsReport: async () => {
        if (failing) throw new Error('no stats');
        totals.packetsReceived += 100;
        if (!low) totals.packetsLost += 60;
        totals.framesDecoded += 3;
        return new Map([
          ['in', { id: 'in', type: 'inbound-rtp', kind: 'video', ...totals }],
        ]);
      },
    } as object | undefined,
    setVideoQuality: (q: VideoQuality) => {
      low = q === VideoQuality.LOW;
      qualities.push(q);
    },
    setVideoFPS: (fps: number) => {
      asked.push(fps);
    },
  };
  return {
    publication,
    asked,
    qualities,
    apply: (q: 'auto' | 'high') =>
      applyViewerQuality(publication as unknown as RemoteTrackPublication, q),
    fail: () => {
      failing = true;
    },
  };
}

/** Run until the watch asks for a low frame rate. */
async function untilNudged(asked: number[]) {
  for (let i = 0; i < 40 && asked.length === 0; i++) {
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(asked).toEqual([5]);
}

describe('applyViewerQuality', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('tries the middle layer first, if there is one', async () => {
    const { HIGH, MEDIUM, LOW } = VideoQuality;
    for (const [layers, expected] of [
      [2, [HIGH, LOW]],
      [3, [HIGH, MEDIUM, LOW]],
    ] as const) {
      const share = slowShare(layers);
      share.apply('auto');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(share.qualities).toEqual(expected);
      share.apply('high');
    }
  });

  it('ends a nudge at the next sample', async () => {
    const share = slowShare();
    share.apply('auto');
    await untilNudged(share.asked);
    await vi.advanceTimersByTimeAsync(500);
    expect(share.asked).toEqual([5, 60]);
    share.apply('high');
  });

  it('asks for all frames again when the quality changes mid-nudge', async () => {
    const share = slowShare();
    share.apply('auto');
    await untilNudged(share.asked);
    share.apply('high');
    expect(share.asked).toEqual([5, 60]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(share.asked).toEqual([5, 60]);
  });

  it('asks for all frames again when stats fail mid-nudge', async () => {
    const share = slowShare();
    share.apply('auto');
    await untilNudged(share.asked);
    share.fail();
    await vi.advanceTimersByTimeAsync(500);
    expect(share.asked).toEqual([5, 60]);
    share.apply('high');
  });

  it('leaves a publication alone that is no longer watched', async () => {
    const share = slowShare();
    share.apply('auto');
    await untilNudged(share.asked);
    share.publication.track = undefined;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(share.asked).toEqual([5]);
  });
});
