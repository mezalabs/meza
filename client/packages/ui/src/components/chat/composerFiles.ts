/**
 * How the composer uploads a message's attachments, and what it says when
 * one fails. Pure, so it can be tested without a DOM.
 */

/** Run `task` over `items`, at most `limit` at a time. */
export async function eachLimit<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++]);
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
}

// Connect status codes the media service answers an upload with.
const PERMISSION_DENIED = 7;
const RESOURCE_EXHAUSTED = 8;
const UNAVAILABLE = 14;
const UNAUTHENTICATED = 16;

export const GENERIC_UPLOAD_ERROR = 'Upload failed';

/** A short reason an attachment didn't upload, for its tile and a toast. */
export function describeUploadError(err: unknown): string {
  const { code, message } = (err ?? {}) as {
    code?: unknown;
    message?: unknown;
  };
  if (code === PERMISSION_DENIED)
    return "You can't attach files in this channel";
  // The gateway's rate limiter answers HTTP 429, which arrives as Unavailable.
  const http429 =
    code === UNAVAILABLE &&
    typeof message === 'string' &&
    /\b429\b/.test(message);
  if (http429) return 'Too many requests; try again shortly';
  // The media service's cap on unfinished uploads per user. Abandoned ones
  // expire on the server after a while.
  if (code === RESOURCE_EXHAUSTED)
    return 'Too many unfinished uploads; try again later';
  if (code === UNAUTHENTICATED) return 'Your session expired; sign in again';
  if (typeof navigator !== 'undefined' && navigator.onLine === false)
    return "You're offline";
  return GENERIC_UPLOAD_ERROR;
}
