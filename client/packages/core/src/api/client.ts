import { create } from '@bufbuild/protobuf';
import {
  Code,
  ConnectError,
  createClient,
  type Interceptor,
  type Transport,
} from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import {
  AuthService,
  type RefreshTokenResponse,
  RefreshTokenResponseSchema,
} from '@meza/gen/meza/v1/auth_pb.ts';
import { EXCHANGE_TIMEOUT, RefreshDelayed } from '../auth/ownership.ts';
import {
  assertAttached,
  currentAuth,
  detachAuth,
  publishAuth,
  repository,
  useAuthStore,
} from '../store/auth.ts';
import { getBaseUrl } from '../utils/platform.ts';
import {
  isRefreshUnavailable,
  isRejectedRefresh,
  refreshUnavailable,
} from './session-auth.ts';

const publicMethods = new Set([
  'meza.v1.AuthService/Register',
  'meza.v1.AuthService/Login',
  'meza.v1.AuthService/GetSalt',
  'meza.v1.AuthService/GetRecoveryBundle',
  'meza.v1.AuthService/RecoverAccount',
  'meza.v1.AuthService/RefreshToken',
  'meza.v1.ChatService/ResolveInvite',
]);
type Source = { owner: string; pairRevision: number };

let retryTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * Renew the session at `at` without waiting for a request to ask, so it
 * recovers on its own once the server is back. Every window may set this
 * timer: the claim lets one of them send, and a failure sets the next time.
 */
function retryLater(source: Source, at: number) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(
    () => {
      const { owner, isAuthenticated } = useAuthStore.getState();
      if (owner === source.owner && isAuthenticated)
        void refresh(source, true).catch(() => {});
    },
    Math.max(0, at - Date.now()),
  );
}
async function exchange(refreshToken: string) {
  // Not Connect's timeoutMs: it adds a header cross-origin servers must allow.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), EXCHANGE_TIMEOUT);
  try {
    return await createClient(AuthService, transport).refreshToken(
      { refreshToken },
      { signal: abort.signal },
    );
  } finally {
    clearTimeout(timer);
  }
}
async function rotate(source: Source, protectedCall: boolean) {
  const { owner } = source;
  assertAttached(owner);
  const repo = repository();
  const claim = await repo.reserve(source, protectedCall);
  assertAttached(owner);
  if (claim.kind === 'send') {
    let pair: RefreshTokenResponse;
    try {
      pair = await exchange(claim.token);
    } catch (err) {
      if (!isRejectedRefresh(err)) {
        // No answer about the token: it may still be good, so the session
        // stays. Other windows are freed and share the wait before a retry.
        retryLater(source, await repo.release(claim.ticket));
        throw refreshUnavailable(err);
      }
      // Only the server's rejection finishes a failed claim. Timeouts while
      // waiting, storage faults and ownership loss never authorize shared
      // cleanup.
      const snapshot = await repo.finish(claim.ticket, null);
      assertAttached(owner);
      publishAuth(owner, snapshot);
      throw err;
    }
    await repo.finish(claim.ticket, pair);
  } else if (claim.kind === 'wait') {
    // A timeout ends this waiter, not the claimant or the shared attachment.
    try {
      await repo.wait(claim.ticket);
    } catch (err) {
      if (!(err instanceof RefreshDelayed)) throw err;
      retryLater(source, err.at);
      throw refreshUnavailable(err);
    }
  } else if (claim.kind === 'later') {
    retryLater(source, claim.at);
    throw refreshUnavailable();
  }
  return currentAuth(owner);
}
async function refresh(source: Source, protectedCall: boolean) {
  try {
    return await rotate(source, protectedCall);
  } catch (err) {
    // A genuine direct-only failure leaves a valid login. Reconcile with the
    // issuing owner only, including after waiter failure in another document.
    try {
      await currentAuth(source.owner);
    } catch {
      detachAuth(source.owner);
      throw new ConnectError('Session superseded', Code.Canceled);
    }
    throw err;
  }
}
/**
 * The gateway says the session behind this pair is over. Renewing asks the
 * auth service: it refuses, which signs every window out, or the session is
 * fine after all and goes on.
 */
export function confirmSessionEnded(source: Source) {
  void refresh(source, true).catch(() => {});
}
export async function refreshAccessToken(token: string) {
  const { owner, pairRevision, refreshToken } = useAuthStore.getState();
  if (!owner || token !== refreshToken)
    throw new ConnectError('Refresh superseded', Code.Canceled);
  const active = await refresh({ owner, pairRevision }, false);
  assertAttached(owner);
  return create(RefreshTokenResponseSchema, {
    accessToken: active.tuple.accessToken,
    refreshToken: active.tuple.refreshToken,
  });
}
const interceptor: Interceptor = (next) => async (req) => {
  if (publicMethods.has(`${req.service.typeName}/${req.method.name}`))
    return next(req);
  const { owner, isAuthenticated } = useAuthStore.getState();
  if (!owner || !isAuthenticated)
    throw new ConnectError('Sign in required', Code.Unauthenticated);
  const issued = await currentAuth(owner);
  assertAttached(owner);
  req.header.set('Authorization', `Bearer ${issued.tuple.accessToken}`);
  try {
    return await next(req);
  } catch (err) {
    if (!(err instanceof ConnectError) || err.code !== Code.Unauthenticated)
      throw err;
    try {
      const active = await refresh(issued, true);
      assertAttached(owner);
      req.header.set('Authorization', `Bearer ${active.tuple.accessToken}`);
    } catch (failure) {
      // "Unauthenticated" would read as a lost session; this one is intact.
      throw isRefreshUnavailable(failure) ? failure : err;
    }
    return next(req);
  }
};
export const transport: Transport = createConnectTransport({
  baseUrl: getBaseUrl(),
  interceptors: [interceptor],
});
