import { describe, expect, it } from 'vitest';
import { screenProximity } from './screenProximity.ts';

describe('screenProximity', () => {
  const viewport = { top: 100, bottom: 1000 };
  const margin = 900;

  it.each([
    ['fully on screen', { top: 200, bottom: 500 }, 'visible'],
    ['overlapping the top edge', { top: 50, bottom: 150 }, 'visible'],
    ['overlapping the bottom edge', { top: 950, bottom: 1300 }, 'visible'],
    ['taller than the screen', { top: -500, bottom: 2000 }, 'visible'],
    ['just above', { top: -300, bottom: 100 }, 'near'],
    ['just below', { top: 1000, bottom: 1300 }, 'near'],
    ['a screen above', { top: -900, bottom: -700 }, 'near'],
    ['beyond a screen above', { top: -1200, bottom: -800 }, 'far'],
    ['beyond a screen below', { top: 1900, bottom: 2100 }, 'far'],
  ] as const)('%s', (_label, target, expected) => {
    expect(screenProximity(target, viewport, margin)).toBe(expected);
  });
});
