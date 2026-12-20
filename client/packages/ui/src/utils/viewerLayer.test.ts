import { describe, expect, it } from 'vitest';
import {
  initialViewerLayerState,
  stepViewerLayer,
  VIEWER,
  type ViewerInterval,
  type ViewerLayerState,
} from './viewerLayer.ts';

const fine: ViewerInterval = {
  seconds: 0.5,
  packetsReceived: 300,
  packetsLost: 0,
  decodedFps: 30,
};
/** Measured: a 5 Mbps layer over 2.5 Mbps. */
const overrun: ViewerInterval = {
  seconds: 0.5,
  packetsReceived: 150,
  packetsLost: 90,
  decodedFps: 4,
};

/** One sample per interval; `on` sees each state. */
function run(
  at: (s: ViewerLayerState) => ViewerInterval,
  seconds: number,
  state = initialViewerLayerState(),
  on: (s: ViewerLayerState, t: number) => void = () => {},
) {
  for (let t = 0.5; t <= seconds; t += 0.5) {
    state = stepViewerLayer(state, at(state));
    on(state, t);
  }
  return state;
}

describe('stepViewerLayer', () => {
  it('leaves a good line on the big layer', () => {
    run(
      () => fine,
      600,
      undefined,
      (s) => expect(s.low).toBe(false),
    );
  });

  it('moves to the small layer within a second of heavy loss', () => {
    expect(run(() => overrun, 0.5).low).toBe(false);
    expect(run(() => overrun, 1).low).toBe(true);
  });

  it('ignores a single lossy moment, light loss and a still picture', () => {
    const after = stepViewerLayer(
      run(() => overrun, 0.5),
      fine,
    );
    expect(run(() => overrun, 0.5, after).low).toBe(false);
    expect(run(() => ({ ...fine, packetsLost: 15 }), 60).low).toBe(false);
    const still = { ...fine, packetsReceived: 5, packetsLost: 5 };
    expect(run(() => still, 60).low).toBe(false);
  });

  it('tries the big layer ever less often on a line that stays slow', () => {
    const tries: number[] = [];
    let was = false;
    run(
      (s) => (s.low ? fine : overrun),
      900,
      undefined,
      (s, t) => {
        if (was && !s.low) tries.push(t);
        was = s.low;
      },
    );
    expect(tries[0]).toBeCloseTo(31, 0);
    expect(tries.length).toBeLessThanOrEqual(5);
    expect(tries[2] - tries[1]).toBeGreaterThan(1.8 * (tries[1] - tries[0]));
  });

  it('stays on the big layer once the line can carry it', () => {
    const low = run(() => overrun, 1);
    expect(run(() => fine, 90, low)).toMatchObject({
      low: false,
      trying: false,
    });
  });

  it('gives up a try in which only some frames get through', () => {
    const low = run(() => overrun, 1);
    const trying = run(() => fine, VIEWER.holdMs / 1000, low);
    expect(trying).toMatchObject({ low: false, trying: true });
    const choppy = { ...fine, decodedFps: 8 };
    expect(run(() => choppy, 5.5, trying).low).toBe(false);
    expect(run(() => choppy, 6, trying).low).toBe(true);
  });

  it('nudges a small layer that arrives at a low frame rate, three times', () => {
    const at = (fps: number) => {
      const nudges: number[] = [];
      run(
        () => ({ ...fine, decodedFps: fps }),
        25,
        run(() => overrun, 1),
        (s, t) => {
          if (s.nudging) nudges.push(t);
        },
      );
      return nudges;
    };
    expect(at(7)).toEqual([4, 8, 16]);
    expect(at(30)).toEqual([]);
  });
});
