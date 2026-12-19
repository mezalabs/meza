/**
 * Whether to offer a hidden preview of a stream in a voice channel the viewer
 * isn't in. The voice service asks for what joining takes: seeing the channel
 * and Connect.
 *
 * The permissions here are the chat service's, which don't count membership
 * of a private channel, so its members can resolve to nothing. Without View
 * Channel there, offer the preview and let the voice service decide.
 */
export function mayOfferStreamPreview({
  canConnect,
  canView,
  isPrivate,
}: {
  canConnect: boolean;
  canView: boolean;
  isPrivate: boolean;
}): boolean {
  return canConnect || (isPrivate && !canView);
}

/** How long a refused preview isn't asked for again. */
export const PREVIEW_REFUSED_MS = 60_000;

const refusedAt = new Map<string, number>();

/** The voice service said this account may not preview this channel. */
export function notePreviewRefused(
  userId: string,
  channelId: string,
  now = Date.now(),
) {
  refusedAt.set(`${userId}/${channelId}`, now);
}

export function previewRecentlyRefused(
  userId: string,
  channelId: string,
  now = Date.now(),
): boolean {
  const at = refusedAt.get(`${userId}/${channelId}`);
  return at !== undefined && now - at < PREVIEW_REFUSED_MS;
}
