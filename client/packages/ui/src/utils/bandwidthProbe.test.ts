import { describe, expect, it } from 'vitest';
import {
  initialProbeState,
  type ProbeInterval,
  type ProbeState,
  stepProbe,
} from './bandwidthProbe.ts';

const WANT = 5_600;

function run(
  at: (t: number) => Partial<ProbeInterval>,
  seconds: number,
  state: ProbeState = initialProbeState(),
) {
  const probes: number[] = [];
  for (let t = 0.5; t <= seconds; t += 0.5) {
    const next = stepProbe(state, { seconds: 0.5, ...at(t) }, WANT);
    if (next.flipped !== state.flipped) probes.push(t);
    state = next;
  }
  return { probes, state };
}

describe('stepProbe', () => {
  it('probes a stuck estimate soon, then ever less often', () => {
    const { probes } = run(() => ({ availableKbps: 313 }), 120);
    expect(probes.slice(0, 5)).toEqual([1, 3, 7, 15, 31]);
    expect(probes.length).toBeLessThanOrEqual(8);
  });

  it('keeps going every second while it helps', () => {
    let kbps = 300;
    let state = initialProbeState();
    let t = 0;
    for (; t < 30 && kbps < WANT; t += 0.5) {
      const next = stepProbe(
        state,
        { seconds: 0.5, availableKbps: kbps },
        WANT,
      );
      if (next.flipped !== state.flipped) kbps *= 1.8;
      state = next;
    }
    expect(t).toBeLessThanOrEqual(6);
  });

  it('leaves an estimate alone that is high enough, or unknown', () => {
    expect(run(() => ({ availableKbps: 5_000 }), 60).probes).toEqual([]);
    expect(run(() => ({}), 60).probes).toEqual([]);
  });

  it('does not probe a line that is losing packets', () => {
    const lossy = () => ({ availableKbps: 313, lost: 0.05 });
    expect(run(lossy, 60).probes).toEqual([]);
  });

  it('is quick again after a drop from a good estimate', () => {
    const before = run(() => ({ availableKbps: 5_000 }), 60).state;
    const { probes } = run(() => ({ availableKbps: 400 }), 10, before);
    expect(probes[0]).toBeLessThanOrEqual(1);
  });
});
