import { describe, expect, it } from 'vitest';
import { encodingsFor } from './screenShareController.ts';

describe('encodingsFor', () => {
  // As LiveKit publishes them: lowest first.
  const pair: RTCRtpEncodingParameters[] = [
    { rid: 'q', active: true, maxBitrate: 1_250_000, scaleResolutionDownBy: 2 },
    { rid: 'h', active: true, maxBitrate: 5_000_000, scaleResolutionDownBy: 1 },
  ];

  it('scales the main layer and switches the fallback', () => {
    expect(
      encodingsFor(pair, { hint: 'motion', scale: 1.5, fallback: false }),
    ).toEqual([
      { ...pair[0], active: false },
      { ...pair[1], scaleResolutionDownBy: 1.5 },
    ]);
    expect(pair[0].active).toBe(true);
  });

  it('leaves the other layers alone for multi-quality broadcasting', () => {
    expect(encodingsFor(pair, { hint: 'detail', scale: 1 })).toEqual(pair);
  });

  it('scales a single layer', () => {
    expect(
      encodingsFor([{ active: true }], { hint: 'motion', scale: 2 }),
    ).toEqual([{ active: true, scaleResolutionDownBy: 2 }]);
  });
});
