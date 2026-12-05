import { Code, ConnectError, type Interceptor } from '@connectrpc/connect';
import { useAuthStore } from '../store/auth.ts';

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

    const promise = options
      .exchange(token, checkCurrent)
      .then(async (tokens) => {
        checkCurrent();
        await options.install(tokens);
        return tokens;
      });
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
