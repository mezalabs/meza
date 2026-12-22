import { createClient } from '@connectrpc/connect';
import { AuthService } from '@meza/gen/meza/v1/auth_pb.ts';
import { create } from 'zustand';
import { useAuthStore } from '../store/auth.ts';
import { useRetrySignal } from '../utils/retry-signal.ts';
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
 * narrower than, so a reload builds the same URLs at once. It is tied to the
 * login (owner) it was fetched for and removed when that login ends; on the
 * server it is bound to the device, so logging out or revoking the device
 * revokes it.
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
/**
 * At most one renewal per this long, even when the server keeps returning a
 * token this device's clock thinks is due (a clock running ahead).
 */
const MIN_RENEW_INTERVAL_MS = 30 * 60 * 1000;

interface StoredMediaToken {
  owner: string;
  userId: string;
  token: string;
  expiresAt: number;
}

/**
 * `settled`: whether the media token question is settled for this login: a
 * token is in hand, or the server could not give one. The app waits for this
 * before it renders media, so the first images don't fall back to the access
 * token.
 *
 * `version`: goes up whenever the token is replaced or dropped, so media URLs
 * are built again (with a new one after an old one ran out, as after a night
 * in the background). See useMediaCredential.
 */
export const useMediaTokenStore = create<{
  settled: boolean;
  version: number;
}>(() => ({
  settled: false,
  version: 0,
}));

const authClient = createClient(AuthService, transport);

let current: StoredMediaToken | null = null;
let loaded = false;
let inFlight: Promise<void> | null = null;
let lastFailure = 0;
let lastRenewal = 0;
/** Bumped whenever the login changes, so a fetch for an older one is dropped. */
let generation = 0;

function isStored(v: unknown): v is StoredMediaToken {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.owner === 'string' &&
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
  // Never called while rendering: from a fetch, a logout or a login change.
  useMediaTokenStore.setState((s) => ({ version: s.version + 1 }));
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

function settle(): void {
  if (!useMediaTokenStore.getState().settled) {
    useMediaTokenStore.setState({ settled: true });
  }
}

/** The stored token, if it belongs to the current login and is usable. */
function usableToken(now: number): StoredMediaToken | null {
  const { owner, user, isAuthenticated } = useAuthStore.getState();
  if (!isAuthenticated || !owner || !user?.id) return null;
  const stored = load();
  return stored &&
    stored.owner === owner &&
    stored.userId === user.id &&
    stored.expiresAt - now > MIN_REMAINING_MS
    ? stored
    : null;
}

function renew(): void {
  const now = Date.now();
  if (inFlight || now - lastFailure < RETRY_AFTER_FAILURE_MS) return;
  const { owner, user } = useAuthStore.getState();
  if (!owner || !user?.id) return;
  const userId = user.id;
  const gen = generation;
  lastRenewal = now;
  inFlight = (async () => {
    try {
      const res = await authClient.getMediaToken({});
      const expiresAt = res.expiresAt
        ? Number(res.expiresAt.seconds) * 1000
        : 0;
      if (gen !== generation) return;
      if (!res.token || expiresAt <= Date.now() + MIN_REMAINING_MS) {
        lastFailure = Date.now();
        return;
      }
      if (current?.token !== res.token || current.owner !== owner) {
        save({ owner, userId, token: res.token, expiresAt });
      }
    } catch {
      if (gen === generation) lastFailure = Date.now();
    } finally {
      if (gen === generation) {
        inFlight = null;
        settle();
      }
    }
  })();
}

/**
 * The media token to put in an origin media URL, or null when there is none
 * (the caller then falls back to the access token). Starts a renewal in the
 * background when the token is missing or due.
 */
export function getMediaToken(): string | null {
  watchOwner();
  const now = Date.now();
  const usable = usableToken(now);
  if (!useAuthStore.getState().isAuthenticated) return null;
  if (usable) settle();
  const due = !usable || usable.expiresAt - now < RENEW_BEFORE_EXPIRY_MS;
  if (due && (!usable || now - lastRenewal >= MIN_RENEW_INTERVAL_MS)) renew();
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

/** Drop a renewal in flight and the timing of past ones (the login changed). */
function resetRenewals(): void {
  generation++;
  inFlight = null;
  lastFailure = 0;
  lastRenewal = 0;
  useMediaTokenStore.setState({ settled: false });
}

/** Forget the media token (the login ended). */
export function clearMediaToken(): void {
  resetRenewals();
  save(null);
}

// A different login (another account, or this one signed in again) in this
// tab: drop what belongs to the previous one, including a fetch in flight.
// Subscribed on first use rather than at import, since this module is
// imported (through media-url) by code whose tests mock the auth store; until
// then there is no state to drop, and a stored token of another login is
// never used (usableToken checks its owner).
let watchingOwner = false;
function watchOwner(): void {
  if (watchingOwner) return;
  watchingOwner = true;
  useAuthStore.subscribe((state, previous) => {
    if (state.owner === previous.owner) return;
    resetRenewals();
    const stored = load();
    if (stored && stored.owner !== state.owner) save(null);
  });
  // Back in front, or online: a renewal that failed while away, most often
  // because the network wasn't up yet on resume, is tried again now rather
  // than minutes later, when the token is missing or due.
  useRetrySignal.subscribe(() => {
    lastFailure = 0;
    getMediaToken();
  });
}
