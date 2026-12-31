/**
 * Reference-counted blob URLs for decrypted media, kept for reuse.
 *
 * Components acquire a URL while they show it and release it when they
 * stop. A URL nobody holds is not revoked at once: its blob stays here, in
 * memory, so returning to a channel or opening the viewer shows the image
 * without downloading and decrypting it again. Unheld entries are evicted
 * oldest first once their total size passes the retain limit, and revoked
 * then. One too large to be worth keeping is revoked on release. Everything is dropped on session teardown.
 *
 * Plaintext stays in memory. Browsers can page blob storage to disk when it
 * outgrows their in-memory budget; on Android Chromium that budget is about
 * RAM/100, so on mobile nothing unheld is retained (limit 0) and a URL is
 * revoked as soon as its last holder releases it, as before. Desktop
 * Chromium and Electron allow far more than the limit used here.
 *
 * Usage:
 *   const url = acquireCachedBlobURL(key) ?? acquireBlobURL(key, await load());
 *   // ... use url in <img> or <video> ...
 *   releaseBlobURL(key); // once per successful acquire
 */

import { isMemoryConstrained } from '../utils/os-detection.ts';

interface BlobEntry {
  url: string;
  refCount: number;
  size: number;
}

/** Desktop: decrypted media nobody is showing, kept for reuse. */
const DESKTOP_RETAIN_BYTES = 64 * 1024 * 1024;

function defaultRetainLimit(): number {
  return isMemoryConstrained() ? 0 : DESKTOP_RETAIN_BYTES;
}

/**
 * A blob larger than this isn't kept once nobody holds it: a few whole
 * animated GIFs would otherwise push out the many small thumbnails the
 * retain limit is for, and a large file is the cheaper one to get again.
 */
export const MAX_RETAINED_BLOB_BYTES = 8 * 1024 * 1024;

/** Insertion order is recency order: touching an entry re-inserts it. */
const blobMap = new Map<string, BlobEntry>();
let unheldBytes = 0;
let retainLimit = defaultRetainLimit();

function touch(key: string, entry: BlobEntry): void {
  blobMap.delete(key);
  blobMap.set(key, entry);
}

function evict(): void {
  if (unheldBytes <= retainLimit) return;
  for (const [key, entry] of blobMap) {
    if (unheldBytes <= retainLimit) break;
    if (entry.refCount > 0) continue;
    URL.revokeObjectURL(entry.url);
    blobMap.delete(key);
    unheldBytes -= entry.size;
  }
}

/**
 * Acquire a blob URL for a key. Creates a new URL on first call,
 * increments the reference count on subsequent calls.
 */
export function acquireBlobURL(key: string, blob: Blob): string {
  const existing = blobMap.get(key);
  if (existing) {
    if (existing.refCount === 0) unheldBytes -= existing.size;
    existing.refCount++;
    touch(key, existing);
    return existing.url;
  }
  const url = URL.createObjectURL(blob);
  blobMap.set(key, { url, refCount: 1, size: blob.size });
  return url;
}

/**
 * Acquire the URL for a key that is already here (held or retained), or
 * return null. Like acquireBlobURL, a non-null result must be released.
 */
export function acquireCachedBlobURL(key: string): string | null {
  const existing = blobMap.get(key);
  if (!existing) return null;
  if (existing.refCount === 0) unheldBytes -= existing.size;
  existing.refCount++;
  touch(key, existing);
  return existing.url;
}

/**
 * The URL for a key if it is here, without taking a reference: only for a
 * first render, which must acquire it (acquireCachedBlobURL) in its effect.
 */
export function peekBlobURL(key: string): string | null {
  return blobMap.get(key)?.url ?? null;
}

/**
 * Release one reference. When none are left the blob is retained for reuse
 * (or revoked right away when the retain limit is 0 or exceeded, or the
 * blob is too large to keep: see MAX_RETAINED_BLOB_BYTES).
 * Releasing more often than acquiring is ignored rather than revoking a
 * URL someone else still shows.
 */
export function releaseBlobURL(key: string): void {
  const entry = blobMap.get(key);
  if (!entry || entry.refCount === 0) return;
  entry.refCount--;
  if (entry.refCount > 0) return;
  if (entry.size > MAX_RETAINED_BLOB_BYTES) {
    URL.revokeObjectURL(entry.url);
    blobMap.delete(key);
    return;
  }
  unheldBytes += entry.size;
  evict();
}

/**
 * Revoke all managed blob URLs. Called on session teardown, so nothing
 * decrypted outlives the session.
 */
export function releaseAllBlobURLs(): void {
  for (const entry of blobMap.values()) {
    URL.revokeObjectURL(entry.url);
  }
  blobMap.clear();
  unheldBytes = 0;
}

/** Set how many bytes of unheld blobs are retained (tests, platform setup). */
export function setBlobRetainLimit(bytes: number): void {
  retainLimit = Math.max(0, bytes);
  evict();
}
