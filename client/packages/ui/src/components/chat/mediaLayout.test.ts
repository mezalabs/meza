import { describe, expect, it } from 'vitest';
import {
  MOSAIC_MAX_TILES,
  type MosaicLayout,
  mosaicLayout,
} from './mediaLayout.ts';

/** Every grid cell is covered by exactly one tile, none outside the grid. */
function expectTiling(layout: MosaicLayout) {
  const cells = new Map<string, number>();
  for (const t of layout.tiles) {
    expect(t.column + t.columnSpan - 1).toBeLessThanOrEqual(layout.columns);
    expect(t.row + t.rowSpan - 1).toBeLessThanOrEqual(layout.rows);
    for (let c = t.column; c < t.column + t.columnSpan; c++) {
      for (let r = t.row; r < t.row + t.rowSpan; r++) {
        const key = `${c},${r}`;
        expect(cells.has(key), `cell ${key} covered twice`).toBe(false);
        cells.set(key, t.index);
      }
    }
  }
  expect(cells.size).toBe(layout.columns * layout.rows);
}

describe('mosaicLayout', () => {
  it('puts two images side by side', () => {
    const l = mosaicLayout(2);
    expect(l).toMatchObject({ columns: 2, rows: 1, overflow: 0 });
    expect(l.tiles.map((t) => [t.column, t.row])).toEqual([
      [1, 1],
      [2, 1],
    ]);
    expectTiling(l);
  });

  it('puts three as one large tile and two stacked', () => {
    const l = mosaicLayout(3);
    const [big, top, bottom] = l.tiles;
    expect(big).toMatchObject({ column: 1, row: 1, columnSpan: 2, rowSpan: 2 });
    expect(top).toMatchObject({ column: 3, row: 1, columnSpan: 1 });
    expect(bottom).toMatchObject({ column: 3, row: 2, columnSpan: 1 });
    expectTiling(l);
  });

  it('puts four in a 2×2 grid', () => {
    const l = mosaicLayout(4);
    expect(l).toMatchObject({ columns: 2, rows: 2, aspectRatio: 1 });
    expect(l.tiles).toHaveLength(4);
    expectTiling(l);
  });

  it('puts five as two over three', () => {
    const l = mosaicLayout(5);
    expect(l.tiles.filter((t) => t.row === 1)).toHaveLength(2);
    expect(l.tiles.filter((t) => t.row === 2)).toHaveLength(3);
    expectTiling(l);
  });

  it('shows six in a 3×2 grid with nothing left over', () => {
    const l = mosaicLayout(6);
    expect(l).toMatchObject({ columns: 3, rows: 2, overflow: 0 });
    expectTiling(l);
  });

  it('caps the grid and counts the rest on the last tile', () => {
    const l = mosaicLayout(10);
    expect(l.tiles).toHaveLength(MOSAIC_MAX_TILES);
    expect(l.overflow).toBe(4);
    expect(l.tiles.at(-1)?.index).toBe(MOSAIC_MAX_TILES - 1);
    expectTiling(l);
  });

  it('shows each image at most once, in order', () => {
    for (let n = 2; n <= 10; n++) {
      const indexes = mosaicLayout(n).tiles.map((t) => t.index);
      expect(indexes).toEqual(
        Array.from({ length: Math.min(n, MOSAIC_MAX_TILES) }, (_, i) => i),
      );
    }
  });

  it('keeps every tile roughly square or wider than tall', () => {
    for (let n = 2; n <= 7; n++) {
      const l = mosaicLayout(n);
      for (const t of l.tiles) {
        const w = t.columnSpan / l.columns;
        const h = t.rowSpan / l.rows / l.aspectRatio;
        expect(w / h).toBeGreaterThanOrEqual(1);
        expect(w / h).toBeLessThanOrEqual(1.5);
      }
    }
  });
});
