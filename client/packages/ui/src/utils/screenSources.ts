import type { ScreenSource } from '@meza/core';
import { SCREEN_SHARE_LOG_PREFIX } from './screenShareErrors.ts';

type GetSources = NonNullable<
  NonNullable<Window['electronAPI']>['screenShare']
>['getSources'];

const TYPES = ['screen', 'window'] as const;

/** How long to wait before asking a busy older desktop app again. */
const BUSY_RETRY_MS = 250;

/**
 * List the sources by name. Null means the system has its own picker, but
 * desktop apps up to 0.4.17 also answer null while an earlier listing runs.
 * While `nullMeansBusy()`, ask again until the list comes.
 */
export async function listNames(
  getSources: GetSources,
  nullMeansBusy: () => boolean,
): Promise<ScreenSource[] | null> {
  for (;;) {
    const names = await getSources({ thumbnails: false });
    if (names || !nullMeansBusy()) return names;
    await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS));
  }
}

/**
 * Fetch the thumbnails of listed sources, screens and windows separately so
 * one slow window doesn't hold back the screens. `apply` gets a function that
 * adds the arrived thumbnails to the list; it keeps the list's order and
 * entries, so cards don't move or vanish under the pointer. Stops once the
 * picker it was for is gone (`isCurrent`). Never rejects:
 * without its thumbnail a source can still be picked by name.
 */
export async function loadThumbnails(
  getSources: GetSources,
  names: ScreenSource[],
  isCurrent: () => boolean,
  apply: (update: (sources: ScreenSource[]) => ScreenSource[]) => void,
): Promise<void> {
  // Desktop apps up to 0.4.17 send the thumbnails with the names.
  if (names.some((s) => s.thumbnail)) return;
  const load = async (type: (typeof TYPES)[number]) => {
    const ids = names
      .map((s) => s.id)
      .filter((id) => id.startsWith(`${type}:`));
    if (ids.length === 0) return;
    // Reopening the picker quickly can get the capture of the one before,
    // which lacks windows opened since. Asking once more starts a new one.
    for (let attempt = 0; attempt < 2; attempt++) {
      const loaded = await getSources({ types: [type] });
      if (!loaded || !isCurrent()) return;
      const byId = new Map(loaded.map((s) => [s.id, s.thumbnail]));
      apply((sources) =>
        sources.map((s) => ({
          ...s,
          thumbnail: byId.get(s.id) || s.thumbnail,
        })),
      );
      if (ids.every((id) => byId.has(id))) return;
    }
  };
  await Promise.all(
    TYPES.map((type) =>
      load(type).catch((err: unknown) => {
        console.warn(
          SCREEN_SHARE_LOG_PREFIX,
          'loading thumbnails failed:',
          type,
          err,
        );
      }),
    ),
  );
}
