/**
 * The settings a screen share was published with. Its quality and layers are
 * fixed from then on, while the stored settings may already hold the user's
 * choice for the next share.
 */
import type { StreamSettingsState } from '@meza/core';

export type PublishedShare = Pick<StreamSettingsState, 'preset' | 'simulcast'>;

/** Set before publishing: the track is announced before the call returns. */
let publishing: PublishedShare | null = null;
const byTrack = new WeakMap<object, PublishedShare>();

/** Note what the share about to be published uses. */
export function notePublishing({ preset, simulcast }: PublishedShare): void {
  publishing = { preset, simulcast };
}

/**
 * What `track` was published with. The first call for a track settles it, so
 * make one as soon as the track is there; `current` is for a share that was
 * published without a note.
 */
export function publishedShare(
  track: object,
  current: PublishedShare,
): PublishedShare {
  const known = byTrack.get(track);
  if (known) return known;
  const { preset, simulcast } = publishing ?? current;
  const settled = { preset, simulcast };
  byTrack.set(track, settled);
  publishing = null;
  return settled;
}
