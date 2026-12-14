import { createClient } from '@connectrpc/connect';
import { AuthService } from '@meza/gen/meza/v1/auth_pb.ts';
import { useAuthStore } from '../store/auth.ts';
import { transport } from './client.ts';

/**
 * The media token: a credential for the query string of media URLs
 * (`<img src>`, `<video src>`), which can't carry an Authorization header.
 * Only the media service accepts it, so a copy that leaks from a URL (logs,
 * history) loads the user's media and nothing else, unlike the access token
 * it replaces there.
 *
 * The server returns the same token for six hours at a time (and each lasts
 * twelve), so media URLs, and the browser cache entries keyed by them, stay
 * the same across access-token refreshes and reloads.
 *
 * It is kept in localStorage next to the access and refresh tokens it is
 * narrower than, so a reload builds the same URLs at once, and is removed on
 * logout. It is bound to the device: logging out or revoking the device
 * revokes it on the server.
 */

const STORAGE_KEY = 'meza:media_token';
/**
 * Switch to a new token once the current one has less than this left: the
 * server's MediaTokenWindow. Every client then changes token at the same
 * moment, and a URL already on screen stays valid for at least this long.
 */
const RENEW_BEFORE_EXPIRY_MS = 6 * 60 * 60 * 1000;
/** Never build a URL with a token about to expire. */
const MIN_REMAINING_MS = 60 * 1000;
/** After a failure (an older server without the RPC), wait before retrying. */
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;

interface StoredMediaToken {
  userId: string;
  token: string;
  expiresAt: number;
}

const authClient = createClient(AuthService, transport);

let current: StoredMediaToken | null = null;
let loaded = false;
let inFlight: Promise<void> | null = null;
let lastFailure = 0;
/** Bumped by clearMediaToken, so a fetch from before a logout is dropped. */
let generation = 0;

function isStored(v: unknown): v is StoredMediaToken {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.userId === 'string' &&
    typeof o.token === 'string' &&
    o.token.length > 0 &&
    typeof o.expiresAt === 'number'
  );
}

function load(): StoredMediaToken | null {
  if (loaded) return current;
  loaded = true;
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    current = isStored(parsed) ? parsed : null;
  } catch {
    current = null;
  }
  return current;
}

function save(token: StoredMediaToken | null): void {
  current = token;
  loaded = true;
  try {
    if (token) {
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(token));
    } else {
      globalThis.localStorage?.removeItem(STORAGE_KEY);
    }
  } catch {
    // Storage full or unavailable: the in-memory copy still works.
  }
}

function renew(userId: string): void {
  if (inFlight || Date.now() - lastFailure < RETRY_AFTER_FAILURE_MS) return;
  const gen = generation;
  inFlight = (async () => {
    try {
      const res = await authClient.getMediaToken({});
      const expiresAt = res.expiresAt
        ? Number(res.expiresAt.seconds) * 1000
        : 0;
      if (gen !== generation || useAuthStore.getState().user?.id !== userId) {
        return;
      }
      if (!res.token || expiresAt <= Date.now() + MIN_REMAINING_MS) {
        lastFailure = Date.now();
        return;
      }
      save({ userId, token: res.token, expiresAt });
    } catch {
      lastFailure = Date.now();
    } finally {
      if (gen === generation) inFlight = null;
    }
  })();
}

/**
 * The media token to put in an origin media URL, or null while there is none
 * yet (the caller then falls back to the access token). Starts a renewal in
 * the background when the token is missing or due.
 */
export function getMediaToken(): string | null {
  const { user, isAuthenticated } = useAuthStore.getState();
  if (!isAuthenticated || !user?.id) return null;
  const stored = load();
  const now = Date.now();
  const usable =
    stored &&
    stored.userId === user.id &&
    stored.expiresAt - now > MIN_REMAINING_MS
      ? stored
      : null;
  if (!usable || usable.expiresAt - now < RENEW_BEFORE_EXPIRY_MS) {
    renew(user.id);
  }
  return usable?.token ?? null;
}

/**
 * Start fetching the media token if it is missing or due, and wait for it.
 * Building a media URL does the first part on its own.
 */
export function prefetchMediaToken(): Promise<void> {
  getMediaToken();
  return inFlight ?? Promise.resolve();
}

/** Forget the media token (on logout). */
export function clearMediaToken(): void {
  generation++;
  inFlight = null;
  lastFailure = 0;
  save(null);
}
