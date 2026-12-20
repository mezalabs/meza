import { Code, ConnectError, type Interceptor } from '@connectrpc/connect';
import { useAuthStore } from '../store/auth.ts';

/**
 * Whether a refresh failed because the server rejected the refresh token,
 * the only failure that ends a session. A 401 without a Connect error body
 * (a proxy's, a captive portal's) is not the server's answer; connect-web
 * gives those the message "HTTP 401".
 */
export function isRejectedRefresh(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.Unauthenticated &&
    err.rawMessage !== 'HTTP 401'
  );
}

/** A refresh that failed for now. The session stands; the caller may retry. */
export const refreshUnavailable = (cause?: unknown) =>
  new ConnectError(
    'Could not reach the server to renew the session',
    Code.Unavailable,
    undefined,
    undefined,
    cause,
  );
export const isRefreshUnavailable = (err: unknown) =>
  err instanceof ConnectError && err.code === Code.Unavailable;

const TRANSIENT = new Set([
  Code.Unavailable,
  Code.DeadlineExceeded,
  Code.ResourceExhausted,
  Code.Internal,
  Code.Aborted,
  Code.Unknown,
]);
const isTransient = (err: unknown) =>
  err instanceof ConnectError &&
  (TRANSIENT.has(err.code) ||
    (err.code === Code.Unauthenticated && !isRejectedRefresh(err)));

type Tokens = { accessToken: string; refreshToken: string };

/** Origin and spoke credentials rotate separately, but both belong to a login. */
export function createSessionAuth<T extends Tokens>(options: {
  publicMethods: Set<string>;
  credentials: () =>
    | { accessToken: string | null; refreshToken: string | null }
    | undefined;
  exchange: (refreshToken: string, checkCurrent: () => void) => Promise<T>;
  install: (tokens: T) => Promise<void>;
  failed: (message: string) => void;
}) {
  let flight:
    | { generation: number; token: string; promise: Promise<T> }
    | undefined;
  // After a transient failure, don't ask again for this token until `until`.
  let pause:
    | { generation: number; token: string; failures: number; until: number }
    | undefined;
  const generation = () => useAuthStore.getState().sessionGeneration;

  const ownsToken = (owner: number, token: string) =>
    owner === generation() && token === options.credentials()?.refreshToken;

  async function refreshAccessToken(token: string) {
    const owner = generation();
    const checkCurrent = () => {
      if (!ownsToken(owner, token)) {
        throw new ConnectError('Refresh superseded', Code.Canceled);
      }
    };
    checkCurrent();
    if (flight?.generation === owner && flight.token === token) {
      return flight.promise;
    }

    const paused =
      pause?.generation === owner && pause.token === token ? pause : undefined;
    if (paused && Date.now() < paused.until) throw refreshUnavailable();

    const promise = options.exchange(token, checkCurrent).then(
      async (tokens) => {
        pause = undefined;
        checkCurrent();
        await options.install(tokens);
        return tokens;
      },
      (err) => {
        if (!isTransient(err)) throw err;
        const failures = (paused?.failures ?? 0) + 1;
        const delay = Math.min(1000 * 2 ** (failures - 1), 60_000);
        pause = {
          generation: owner,
          token,
          failures,
          until: Date.now() + delay * (0.5 + Math.random() / 2),
        };
        throw refreshUnavailable(err);
      },
    );
    flight = { generation: owner, token, promise };
    try {
      return await promise;
    } finally {
      if (flight?.promise === promise) flight = undefined;
    }
  }

  const interceptor: Interceptor = (next) => async (req) => {
    if (
      options.publicMethods.has(`${req.service.typeName}/${req.method.name}`)
    ) {
      return next(req);
    }
    const owner = generation();
    const issued = options.credentials();
    if (issued?.accessToken) {
      req.header.set('Authorization', `Bearer ${issued.accessToken}`);
    }
    try {
      return await next(req);
    } catch (err) {
      if (
        !(err instanceof ConnectError) ||
        err.code !== Code.Unauthenticated ||
        owner !== generation()
      ) {
        throw err;
      }
      const current = options.credentials();
      if (!current || !issued) throw err;
      // If a sibling already rotated the pair, retry without consuming it again.
      if (current.refreshToken === issued.refreshToken) {
        if (!issued.refreshToken) {
          options.failed('No refresh token');
          throw err;
        }
        try {
          await refreshAccessToken(issued.refreshToken);
        } catch (failure) {
          if (
            ownsToken(owner, issued.refreshToken) &&
            isRefreshUnavailable(failure)
          )
            throw failure;
          if (ownsToken(owner, issued.refreshToken)) {
            options.failed(
              failure instanceof ConnectError
                ? failure.message
                : 'Token refresh failed',
            );
          }
          throw err;
        }
      }
      const accessToken = options.credentials()?.accessToken;
      if (owner !== generation() || !accessToken) throw err;
      req.header.set('Authorization', `Bearer ${accessToken}`);
      return next(req);
    }
  };
  return { interceptor, refreshAccessToken };
}
