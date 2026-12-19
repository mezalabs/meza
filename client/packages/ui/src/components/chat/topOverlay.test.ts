import { describe, expect, it } from 'vitest';
import { overlayFit } from './topOverlay.ts';

const list = { top: 100, bottom: 600 };

describe('overlayFit', () => {
  it('reports how much of the list an overlay covers', () => {
    expect(overlayFit({ top: 47, bottom: 400 }, list).covered).toBe(300);
    expect(overlayFit({ top: 47, bottom: 399.2 }, list).covered).toBe(300);
  });

  it('covers nothing when the overlay ends above the list', () => {
    expect(overlayFit({ top: 47, bottom: 90 }, list).covered).toBe(0);
  });

  it('never counts past the end of the list', () => {
    expect(overlayFit({ top: 47, bottom: 900 }, list).covered).toBe(500);
  });

  it('stops the overlay short of the end of the list', () => {
    const { maxHeight } = overlayFit({ top: 47, bottom: 400 }, list);
    expect(47 + maxHeight).toBeLessThan(list.bottom);
  });

  it('gives no negative height when the list is squeezed out', () => {
    const squeezed = { top: 100, bottom: 110 };
    expect(overlayFit({ top: 47, bottom: 400 }, squeezed).maxHeight).toBe(0);
  });
});
