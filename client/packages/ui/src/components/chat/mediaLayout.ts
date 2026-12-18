/**
 * Layout for a message's images when there are two or more, iMessage style: a
 * mosaic of cropped tiles on a fixed grid (one image keeps its own box, from
 * utils/imageBox). Pure, so the arrangement can be tested without a DOM.
 */

/** Most tiles a mosaic shows; the last one carries "+N" for the rest. */
export const MOSAIC_MAX_TILES = 6;

export interface MosaicTile {
  /** Index of the image this tile shows. */
  index: number;
  /** 1-based grid line the tile starts on, and how many tracks it spans. */
  column: number;
  row: number;
  columnSpan: number;
  rowSpan: number;
}

export interface MosaicLayout {
  /** Equal-width grid columns and equal-height rows. */
  columns: number;
  rows: number;
  /** Width over height of the whole mosaic, reserved before anything loads. */
  aspectRatio: number;
  tiles: MosaicTile[];
  /** Images not shown, counted on the last tile as "+N" (0 when all fit). */
  overflow: number;
}

function tile(
  index: number,
  column: number,
  row: number,
  columnSpan = 1,
  rowSpan = 1,
): MosaicTile {
  return { index, column, row, columnSpan, rowSpan };
}

/**
 * Arrange `count` images (2 or more):
 * - 2: side by side
 * - 3: one large on the left, two stacked on the right
 * - 4: a 2×2 grid
 * - 5: two across the top, three across the bottom
 * - 6+: a 3×2 grid, the sixth tile showing "+N" for any beyond it
 */
export function mosaicLayout(count: number): MosaicLayout {
  switch (count) {
    case 2:
      return {
        columns: 2,
        rows: 1,
        aspectRatio: 2,
        tiles: [tile(0, 1, 1), tile(1, 2, 1)],
        overflow: 0,
      };
    case 3:
      return {
        columns: 3,
        rows: 2,
        aspectRatio: 3 / 2,
        tiles: [tile(0, 1, 1, 2, 2), tile(1, 3, 1), tile(2, 3, 2)],
        overflow: 0,
      };
    case 4:
      return {
        columns: 2,
        rows: 2,
        aspectRatio: 1,
        tiles: [tile(0, 1, 1), tile(1, 2, 1), tile(2, 1, 2), tile(3, 2, 2)],
        overflow: 0,
      };
    case 5:
      // Six columns so the top row splits in halves and the bottom in thirds.
      return {
        columns: 6,
        rows: 2,
        aspectRatio: 3 / 2,
        tiles: [
          tile(0, 1, 1, 3),
          tile(1, 4, 1, 3),
          tile(2, 1, 2, 2),
          tile(3, 3, 2, 2),
          tile(4, 5, 2, 2),
        ],
        overflow: 0,
      };
    default:
      return {
        columns: 3,
        rows: 2,
        aspectRatio: 3 / 2,
        tiles: Array.from({ length: MOSAIC_MAX_TILES }, (_, i) =>
          tile(i, (i % 3) + 1, Math.floor(i / 3) + 1),
        ),
        overflow: count - MOSAIC_MAX_TILES,
      };
  }
}
