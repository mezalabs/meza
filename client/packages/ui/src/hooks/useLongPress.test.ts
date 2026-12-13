import { describe, expect, it } from 'vitest';
import { claimTouch } from './useLongPress.ts';

describe('claimTouch', () => {
  it('gives a touch to the first handler only', () => {
    const touch = {};
    expect(claimTouch(touch)).toBe(true);
    expect(claimTouch(touch)).toBe(false);
  });

  it('claims each touch separately', () => {
    expect(claimTouch({})).toBe(true);
    expect(claimTouch({})).toBe(true);
  });
});
