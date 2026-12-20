import { describe, expect, it } from 'vitest';
import {
  AUTO,
  type AutoInterval,
  type AutoState,
  type AutoSwitch,
  classifyInterval,
  initialAutoState,
  intervalFromSummary,
  motionFpsFor,
  stepAuto,
} from './screenShareAuto.ts';

const FPS = 30;
const every = (i: Omit<AutoInterval, 'seconds'>): AutoInterval => ({
  seconds: 0.5,
  ...i,
});

// Values from getStats() on real shares (see the PR that added them).
const game = every({ captureFps: 30, demand: 1, flatShare: 0.01 });
/** Same game, starved of CPU: the capturer and the encoder both fall behind. */
const starvedGame = every({ captureFps: 22, demand: 1.1, flatShare: 0.01 });
const staticText = every({ captureFps: 2, demand: 0.02 });
const typing = every({ captureFps: 8, demand: 0.05 });
const scrolling = every({ captureFps: 30, demand: 1.6, flatShare: 0.88 });
/** A dark or flat game on a machine that can't keep up at full size. */
const flatStarved = every({
  captureFps: 22,
  demand: 1.1,
  flatShare: 0.55,
  outOfCpu: true,
});
const mouseOverText = every({ captureFps: 30, demand: 0.1, flatShare: 0.87 });

/** Feed [interval, seconds] runs; returns the final state and the switches. */
function run(
  runs: [AutoInterval, number][],
  state: AutoState = initialAutoState(),
): { state: AutoState; switches: AutoSwitch[] } {
  const switches: AutoSwitch[] = [];
  for (const [interval, seconds] of runs) {
    for (let t = 0; t < seconds; t += interval.seconds) {
      const r = stepAuto(state, interval, FPS);
      state = r.state;
      if (r.switched) switches.push(r.switched);
    }
  }
  return { state, switches };
}

describe('classifyInterval', () => {
  it.each([
    ['a game', game, 'moving'],
    ['a game short of CPU', starvedGame, 'moving'],
    ['static text', staticText, 'still'],
    ['typing', typing, 'still'],
    ['scrolling text', scrolling, 'still'],
    ['a mouse over text', mouseOverText, 'still'],
    ['no stats', every({}), 'neutral'],
    ['frames captured, none encoded', every({ captureFps: 30 }), 'neutral'],
    [
      'a calm moment in a game',
      every({ captureFps: 30, demand: 0.4 }),
      'neutral',
    ],
    [
      'a wide film with black bars',
      every({ captureFps: 24, demand: 0.9, flatShare: 0.26 }),
      'moving',
    ],
  ] as const)('%s', (_name, interval, expected) => {
    expect(classifyInterval(interval, FPS)).toBe(expected);
  });

  it('expects less motion of low frame rate shares, but more than typing', () => {
    expect(motionFpsFor(60)).toBe(12);
    expect(motionFpsFor(15)).toBe(10);
  });
});

describe('stepAuto', () => {
  it('starts at sharpness', () => {
    expect(initialAutoState().priority).toBe('sharpness');
  });

  it('recognises a game within about a second of the start', () => {
    for (const g of [game, starvedGame]) {
      const { switches } = run([[g, 3]]);
      expect(switches).toHaveLength(1);
      expect(switches[0]).toMatchObject({ to: 'smoothness', reason: 'motion' });
      expect(switches[0].atMs).toBeLessThanOrEqual(1_000);
    }
  });

  it('recognises a game started later, within two seconds', () => {
    const { switches } = run([
      [staticText, 60],
      [game, 5],
    ]);
    expect(switches).toHaveLength(1);
    expect(switches[0].atMs - 60_000).toBeLessThanOrEqual(2_000);
  });

  it('stays smooth for as long as the game runs, however well it runs', () => {
    const { state, switches } = run([[game, 1_200]]);
    expect(state.priority).toBe('smoothness');
    expect(switches).toHaveLength(1);
  });

  it('stays sharp for text: static, typed, scrolled or pointed at', () => {
    const { switches } = run([
      [scrolling, 30],
      [staticText, 30],
      [typing, 30],
      [mouseOverText, 30],
    ]);
    expect(switches).toEqual([]);
  });

  it('without frame sampling, ignores scrolling in short bursts', () => {
    const burst = { ...scrolling, flatShare: undefined };
    const { switches } = run([
      [staticText, 5],
      ...Array.from({ length: 20 }).flatMap((): [AutoInterval, number][] => [
        [burst, 1.5],
        [staticText, 1.5],
      ]),
    ]);
    expect(switches).toEqual([]);
  });

  it('returns to sharpness when the game gives way to text', () => {
    for (const text of [staticText, typing, scrolling]) {
      const { state, switches } = run([
        [game, 30],
        [text, 6],
      ]);
      expect(state.priority).toBe('sharpness');
      expect(switches[1]).toMatchObject({ to: 'sharpness', reason: 'still' });
    }
  });

  it('rides out a pause shorter than the exit time', () => {
    const { switches } = run([
      [game, 10],
      [staticText, 3],
      [game, 10],
    ]);
    expect(switches).toHaveLength(1);
  });

  it('does not flap between a game and its menus', () => {
    const { switches } = run(
      Array.from({ length: 40 }).flatMap((): [AutoInterval, number][] => [
        [game, 10],
        [staticText, 8],
      ]),
    );
    // 12 minutes of it: out and back once or twice, then it stays smooth.
    expect(switches.length).toBeLessThanOrEqual(7);
    expect(AUTO.exitCapMs).toBeGreaterThan(8_000);
  });

  it('goes smooth for a flat game too, once the CPU stays short', () => {
    const { switches } = run([[flatStarved, 10]]);
    expect(switches).toHaveLength(1);
    expect(switches[0]).toMatchObject({ to: 'smoothness', reason: 'cpu' });
    expect(switches[0].atMs).toBe(AUTO.struggleMs);
  });

  it('also when the encoder catches up now and then', () => {
    const { state } = run(
      Array.from({ length: 10 }).flatMap((): [AutoInterval, number][] => [
        [flatStarved, 2],
        [{ ...flatStarved, outOfCpu: false }, 0.5],
      ]),
    );
    expect(state.priority).toBe('smoothness');
  });

  it('keeps a flat game on a machine that keeps up sharp', () => {
    const { switches } = run([[{ ...flatStarved, outOfCpu: false }, 600]]);
    expect(switches).toEqual([]);
  });

  it('stays sharp for text a slow machine can show: still, typed, scrolled in bursts', () => {
    const slow = (i: AutoInterval) => ({ ...i, outOfCpu: true });
    expect(
      run([
        [slow(staticText), 60],
        [slow(typing), 60],
      ]).switches,
    ).toEqual([]);
    expect(
      run(
        Array.from({ length: 40 }).flatMap((): [AutoInterval, number][] => [
          [slow(scrolling), 2],
          [staticText, 2],
        ]),
      ).switches,
    ).toEqual([]);
  });

  it('a dark scene does not end smoothness while short of CPU', () => {
    const dark = [
      flatStarved,
      every({ captureFps: 30, demand: 0.1, flatShare: 0.9, outOfCpu: true }),
    ];
    for (const scene of dark) {
      const { switches } = run([
        [starvedGame, 30],
        [scene, 300],
      ]);
      expect(switches).toHaveLength(1);
    }
    // On a machine with room there is nothing to lose by going sharp.
    const { state } = run([
      [game, 30],
      [{ ...dark[1], outOfCpu: false }, 6],
    ]);
    expect(state.priority).toBe('sharpness');
  });

  it('text still ends smoothness on a slow machine once it stops moving', () => {
    const { state, switches } = run([
      [flatStarved, 30],
      [{ ...staticText, outOfCpu: true }, 5],
    ]);
    expect(state.priority).toBe('sharpness');
    expect(switches.map((s) => s.reason)).toEqual(['cpu', 'still']);
  });

  it('a neutral interval breaks a run of movement', () => {
    const { switches } = run(
      Array.from({ length: 20 }).flatMap((): [AutoInterval, number][] => [
        [game, 0.5],
        [every({ captureFps: 30, demand: 0.4 }), 0.5],
      ]),
    );
    expect(switches).toEqual([]);
  });

  it('does nothing without stats', () => {
    expect(run([[every({}), 60]]).switches).toEqual([]);
    expect(
      stepAuto(initialAutoState(), { seconds: 0 }, FPS).state.clockMs,
    ).toBe(0);
  });
});

describe('intervalFromSummary', () => {
  it('works out demand from every captured frame, not just encoded ones', () => {
    // Starved: 8 of 30 frames encoded, 19 kB each, 4167 kbps target.
    const i = intervalFromSummary(
      {
        captureFps: 30,
        layers: [
          { encodedFps: 8, avgFrameBytes: 19_005, targetBitrateKbps: 4_167 },
        ],
      },
      0.5,
    );
    expect(i.seconds).toBe(0.5);
    expect(i.captureFps).toBe(30);
    expect(i.demand).toBeCloseTo(1.09, 2);
  });

  it('gives no demand without frames or a target', () => {
    expect(intervalFromSummary({ layers: [] }, 1).demand).toBeUndefined();
    expect(
      intervalFromSummary(
        {
          captureFps: 30,
          layers: [{ avgFrameBytes: 10, targetBitrateKbps: 0 }],
        },
        1,
      ).demand,
    ).toBeUndefined();
  });
});
