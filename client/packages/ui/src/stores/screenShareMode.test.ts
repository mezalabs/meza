import { describe, expect, it } from 'vitest';
import { describeEffectiveMode } from './screenShareMode.ts';

describe('describeEffectiveMode', () => {
  it('names the priority, marking Auto', () => {
    expect(describeEffectiveMode('motion', true)).toBe(
      'Auto: prioritising smoothness',
    );
    expect(describeEffectiveMode('detail', false)).toBe(
      'prioritising sharpness',
    );
  });

  it('is null when not sharing', () => {
    expect(describeEffectiveMode(null, true)).toBeNull();
  });
});
