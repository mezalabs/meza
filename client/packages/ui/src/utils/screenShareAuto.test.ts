import { describe, expect, it } from 'vitest';
import {
  AUTO,
  type AutoInterval,
  type AutoState,
  type AutoSwitch,
  classifyInterval,
  initialAutoState,
  intervalFromSummary,
  stepAuto,
} from './screenShareAuto.ts';

const TARGET = 30;
const S = 2; // seconds per sample, as the controller samples

/** Healthy, moving game frames. */
const smooth: AutoInterval = {
  seconds: S,
  captureFps: 30,
  encodedFps: 30,
  cpuSeconds: 0,
  bandwidthSeconds: 0,
};
/** Encoder starved of CPU. */
const cpuBound: AutoInterval = {
  seconds: S,
  captureFps: 30,
  encodedFps: 14,
  cpuSeconds: 1.8,
  bandwidthSeconds: 0,
};
/** Static text: almost no frames, all encoded. */
const staticText: AutoInterval = {
  seconds: S,
  captureFps: 1,
  encodedFps: 1,
  cpuSeconds: 0,
  bandwidthSeconds: 0,
};

/** Feed intervals; return the final state and every switch. */
function run(
  intervals: AutoInterval[],
  from: AutoState = initialAutoState(),
): { state: AutoState; switches: AutoSwitch[] } {
  let state = from;
  const switches: AutoSwitch[] = [];
  for (const i of intervals) {
    const r = stepAuto(state, i, TARGET);
    state = r.state;
    if (r.switched) switches.push(r.switched);
  }
  return { state, switches };
}

const times = (i: AutoInterval, n: number) => Array<AutoInterval>(n).fill(i);
/** Seconds of intervals → count. */
const secs = (seconds: number) => Math.ceil(seconds / S);

describe('classifyInterval', () => {
  it('calls a static text share healthy, not struggling', () => {
    expect(classifyInterval(staticText, TARGET).kind).toBe('healthy');
    // Few frames sent, low ratio of target — still not struggling.
    expect(
      classifyInterval({ ...staticText, captureFps: 4, encodedFps: 2 }, TARGET)
        .kind,
    ).not.toBe('struggling');
  });

  it('flags a cpu-limited encoder', () => {
    expect(classifyInterval(cpuBound, TARGET)).toMatchObject({
      kind: 'struggling',
      reason: 'cpu',
    });
  });

  it('flags a frame shortfall during motion without a cpu report', () => {
    const v = classifyInterval(
      { ...smooth, encodedFps: 12, cpuSeconds: 0.4 },
      TARGET,
    );
    expect(v).toMatchObject({ kind: 'struggling', reason: 'frame-shortfall' });
  });

  it('does not flag a shortfall caused by bandwidth', () => {
    const v = classifyInterval(
      { ...smooth, encodedFps: 12, bandwidthSeconds: 1.6 },
      TARGET,
    );
    expect(v.kind).toBe('neutral');
  });

  it('does not flag a capturer that is itself slow', () => {
    // 12 fps captured, 12 encoded: nothing for the encoder to do better.
    expect(
      classifyInterval({ ...smooth, captureFps: 12, encodedFps: 12 }, TARGET)
        .kind,
    ).toBe('healthy');
  });

  it('treats an empty interval as neutral', () => {
    expect(classifyInterval({ ...smooth, seconds: 0 }, TARGET).kind).toBe(
      'neutral',
    );
  });
});

describe('stepAuto', () => {
  it('never switches for a static text share', () => {
    const { state, switches } = run(times(staticText, secs(300)));
    expect(switches).toEqual([]);
    expect(state.priority).toBe('sharpness');
  });

  it('switches to smoothness under a sustained cpu limit', () => {
    const { state, switches } = run([
      ...times(smooth, secs(10)),
      ...times(cpuBound, secs(AUTO.enterMs / 1000)),
    ]);
    expect(state.priority).toBe('smoothness');
    expect(switches).toHaveLength(1);
    expect(switches[0]).toMatchObject({
      from: 'sharpness',
      to: 'smoothness',
      reason: 'cpu',
    });
  });

  it('does not switch for a brief spike', () => {
    const spike = [...times(cpuBound, 1), ...times(smooth, 3)];
    const { switches } = run([
      ...times(smooth, secs(10)),
      ...spike,
      ...spike,
      ...spike,
    ]);
    expect(switches).toEqual([]);
  });

  it('waits out the start-up cooldown before switching', () => {
    // CPU-bound from the first sample: no switch before the cooldown.
    const early = run(times(cpuBound, secs(AUTO.cooldownMs / 1000) - 1));
    expect(early.switches).toEqual([]);
    const later = run(times(cpuBound, secs(AUTO.cooldownMs / 1000) + 1));
    expect(later.state.priority).toBe('smoothness');
  });

  it('never switches for bandwidth-only limits', () => {
    const bandwidthBound: AutoInterval = {
      seconds: S,
      captureFps: 30,
      encodedFps: 10,
      cpuSeconds: 0,
      bandwidthSeconds: 2,
    };
    const { switches } = run(times(bandwidthBound, secs(120)));
    expect(switches).toEqual([]);
  });

  describe('recovery', () => {
    const inSmoothness = run([
      ...times(smooth, secs(10)),
      ...times(cpuBound, secs(AUTO.enterMs / 1000)),
    ]).state;

    it('stays in smoothness while still cpu-limited', () => {
      const { state, switches } = run(times(cpuBound, secs(120)), inSmoothness);
      expect(switches).toEqual([]);
      expect(state.priority).toBe('smoothness');
    });

    it('needs the full recovery window, not a short healthy stretch', () => {
      const short = run(
        times(smooth, secs(AUTO.recoveryMs / 1000) - 1),
        inSmoothness,
      );
      expect(short.state.priority).toBe('smoothness');
    });

    it('a partial recovery (between thresholds) does not count', () => {
      const middling: AutoInterval = { ...smooth, cpuSeconds: 0.6 }; // 30%
      const { switches } = run(times(middling, secs(120)), inSmoothness);
      expect(switches).toEqual([]);
    });

    it('returns after the minimum dwell and recovery window', () => {
      const n = secs(Math.max(AUTO.minDwellMs, AUTO.recoveryMs) / 1000);
      const { state, switches } = run(times(smooth, n), inSmoothness);
      expect(state.priority).toBe('sharpness');
      expect(switches).toEqual([
        expect.objectContaining({ to: 'sharpness', reason: 'recovered' }),
      ]);
    });

    it('a dip during recovery restarts the recovery window', () => {
      const almost = secs(AUTO.recoveryMs / 1000) - 1;
      const { state } = run(
        [...times(smooth, almost), cpuBound, ...times(smooth, almost)],
        inSmoothness,
      );
      expect(state.priority).toBe('smoothness');
    });

    it('takes longer to come back each time it flaps', () => {
      // Cycle: struggle → smoothness → recover → sharpness, twice.
      const cycle = [
        ...times(cpuBound, secs(AUTO.cooldownMs / 1000) + 1),
        ...times(smooth, secs(AUTO.recoveryCapMs / 1000)),
      ];
      const { switches } = run([...cycle, ...cycle]);
      const returns = switches.filter((s) => s.to === 'sharpness');
      expect(returns).toHaveLength(2);
      const firstStay = returns[0].atMs - switches[0].atMs;
      const secondStay = returns[1].atMs - switches[2].atMs;
      expect(secondStay).toBeGreaterThan(firstStay);
    });
  });
});

describe('intervalFromSummary', () => {
  it('uses the top layer and the limitation window', () => {
    expect(
      intervalFromSummary(
        {
          captureFps: 30,
          layers: [
            {
              frameWidth: 1920,
              encodedFps: 20,
              qualityLimitationWindow: { cpu: 1.5, none: 0.5 },
            },
            { frameWidth: 640, encodedFps: 15 },
          ],
        },
        2,
      ),
    ).toEqual({
      seconds: 2,
      captureFps: 30,
      encodedFps: 20,
      cpuSeconds: 1.5,
      bandwidthSeconds: 0,
    });
  });
});
