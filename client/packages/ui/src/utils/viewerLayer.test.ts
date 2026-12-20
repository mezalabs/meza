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
  lowest = 1,
) {
  for (let t = 0.5; t <= seconds; t += 0.5) {
    state = stepViewerLayer(state, at(state), lowest);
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
      (s) => expect(s.down).toBe(0),
    );
  });

  it('moves to the small layer within a second of heavy loss', () => {
    expect(run(() => overrun, 0.5).down).toBe(0);
    expect(run(() => overrun, 1).down).toBe(1);
  });

  it('ignores a single lossy moment, light loss and a still picture', () => {
    const after = stepViewerLayer(
      run(() => overrun, 0.5),
      fine,
    );
    expect(run(() => overrun, 0.5, after).down).toBe(0);
    expect(run(() => ({ ...fine, packetsLost: 15 }), 60).down).toBe(0);
    const still = { ...fine, packetsReceived: 5, packetsLost: 5 };
    expect(run(() => still, 60).down).toBe(0);
  });

  it('tries the big layer ever less often on a line that stays slow', () => {
    const tries: number[] = [];
    let was = 0;
    run(
      (s) => (s.down ? fine : overrun),
      900,
      undefined,
      (s, t) => {
        if (was && !s.down) tries.push(t);
        was = s.down;
      },
    );
    expect(tries[0]).toBeCloseTo(31, 0);
    expect(tries.length).toBeLessThanOrEqual(5);
    expect(tries[2] - tries[1]).toBeGreaterThan(1.8 * (tries[1] - tries[0]));
  });

  it('stays on the big layer once the line can carry it', () => {
    const low = run(() => overrun, 1);
    expect(run(() => fine, 90, low)).toMatchObject({
      down: 0,
      trying: false,
    });
  });

  it('gives up a try in which only some frames get through', () => {
    const low = run(() => overrun, 1);
    const trying = run(() => fine, VIEWER.holdMs / 1000, low);
    expect(trying).toMatchObject({ down: 0, trying: true });
    const choppy = { ...fine, decodedFps: 8 };
    expect(run(() => choppy, 5.5, trying).down).toBe(0);
    expect(run(() => choppy, 6, trying).down).toBe(1);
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

describe('stepViewerLayer with three layers', () => {
  const three = (
    at: (s: ViewerLayerState) => ViewerInterval,
    seconds: number,
    state?: ViewerLayerState,
    on?: (s: ViewerLayerState, t: number) => void,
  ) => run(at, seconds, state, on, 2);
  /** A line that carries the middle layer, with 15 fps, and not the best. */
  const middling = (s: ViewerLayerState): ViewerInterval =>
    s.down === 0 ? overrun : { ...fine, decodedFps: s.down === 1 ? 15 : 3 };

  it('settles on the middle one if the line can carry that', () => {
    const seen = new Set<number>();
    three(middling, 900, undefined, (s) => seen.add(s.down));
    expect([...seen].sort()).toEqual([0, 1]);
  });

  it('allows the middle one a second to clear what the best one left', () => {
    const middle = three(() => overrun, 1);
    expect(middle.down).toBe(1);
    expect(
      three(
        () => fine,
        10,
        three(() => overrun, 1, middle),
      ).down,
    ).toBe(1);
    expect(three(() => overrun, 2, middle).down).toBe(2);
  });

  it('comes back one layer at a time', () => {
    const lowest = three(() => overrun, 3);
    expect(lowest.down).toBe(2);
    const middle = three(() => fine, 30, lowest);
    expect(middle).toMatchObject({ down: 1, trying: true });
    expect(three(() => fine, 29.5, middle).down).toBe(1);
    expect(three(() => fine, 30, middle).down).toBe(0);
  });

  it('soon leaves the lowest, however often the best one failed', () => {
    const middle = three(middling, 900);
    expect(middle.down).toBe(1);
    const dip = three(() => overrun, 2, middle);
    expect(dip.down).toBe(2);
    expect(three(middling, 30, dip).down).toBe(1);
  });

  it('does not nudge while trying a layer', () => {
    const trying = three(
      () => fine,
      30,
      three(() => overrun, 3),
    );
    three(
      () => ({ ...fine, decodedFps: 15 }),
      6,
      trying,
      (s) => expect(s.nudging).toBe(false),
    );
  });
});
