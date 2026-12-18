import { describe, expect, it } from 'vitest';
import { namesMatch, shouldShowCounter } from './settingsForms.ts';

describe('namesMatch', () => {
  it('ignores surrounding space and unicode form', () => {
    expect(namesMatch(' general ', 'general')).toBe(true);
    expect(namesMatch('cafe\u0301', 'caf\u00e9')).toBe(true);
  });
  it('is case-sensitive and rejects empty input', () => {
    expect(namesMatch('General', 'general')).toBe(false);
    expect(namesMatch('', '')).toBe(false);
  });
});

describe('shouldShowCounter', () => {
  it('shows from 80% of the limit', () => {
    expect(shouldShowCounter(79, 100)).toBe(false);
    expect(shouldShowCounter(80, 100)).toBe(true);
    expect(shouldShowCounter(120, 100)).toBe(true);
  });
});
