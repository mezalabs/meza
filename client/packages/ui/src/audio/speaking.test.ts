import { describe, expect, it } from 'vitest';
import { nextSpeakingState, rms } from './speaking.ts';

describe('nextSpeakingState', () => {
  const idle = { speaking: false, silentCount: 0 };

  it('turns on with the first loud reading', () => {
    expect(nextSpeakingState(idle, 0.1)).toEqual({
      speaking: true,
      silentCount: 0,
    });
  });

  it('holds through two quiet readings and turns off on the third', () => {
    let s = nextSpeakingState(idle, 0.1);
    s = nextSpeakingState(s, 0);
    expect(s.speaking).toBe(true);
    s = nextSpeakingState(s, 0);
    expect(s.speaking).toBe(true);
    s = nextSpeakingState(s, 0);
    expect(s.speaking).toBe(false);
  });

  it('resets the silence count when speech resumes', () => {
    let s = nextSpeakingState(idle, 0.1);
    s = nextSpeakingState(s, 0);
    s = nextSpeakingState(s, 0);
    s = nextSpeakingState(s, 0.1);
    s = nextSpeakingState(s, 0);
    s = nextSpeakingState(s, 0);
    expect(s.speaking).toBe(true);
  });

  it('never turns on from silence', () => {
    expect(nextSpeakingState(idle, 0.01).speaking).toBe(false);
  });
});

describe('rms', () => {
  it('is the root mean square', () => {
    expect(rms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
    expect(rms(new Float32Array(8))).toBe(0);
  });
});
