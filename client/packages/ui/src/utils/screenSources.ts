import type { ScreenSource } from '@meza/core';

type GetSources = NonNullable<
  NonNullable<Window['electronAPI']>['screenShare']
>['getSources'];

const TYPES = ['screen', 'window'] as const;

/**
 * Fetch the thumbnails of listed sources, screens and windows separately so
 * one slow window doesn't hold back the screens. `apply` gets a function that
 * adds the arrived thumbnails to the list; it keeps the list's order and
 * entries, so cards don't move or vanish under the pointer. Never rejects:
 * without its thumbnail a source can still be picked by name.
 */
export async function loadThumbnails(
  getSources: GetSources,
  names: ScreenSource[],
  apply: (update: (sources: ScreenSource[]) => ScreenSource[]) => void,
): Promise<void> {
  // Desktop apps up to 0.4.16 send the thumbnails with the names.
  if (names.some((s) => s.thumbnail)) return;
  await Promise.all(
    TYPES.filter((type) => names.some((s) => s.id.startsWith(`${type}:`))).map(
      async (type) => {
        try {
          const loaded = await getSources({ types: [type] });
          const byId = new Map(loaded?.map((s) => [s.id, s.thumbnail]));
          apply((sources) =>
            sources.map((s) => ({
              ...s,
              thumbnail: byId.get(s.id) || s.thumbnail,
            })),
          );
        } catch (err) {
          console.warn('[screen-share] loading thumbnails failed:', type, err);
        }
      },
    ),
  );
}
