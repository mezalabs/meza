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
import {
  assertAttached,
  currentAuth,
  detachAuth,
  publishAuth,
  repository,
  useAuthStore,
} from '../store/auth.ts';
import { getBaseUrl } from '../utils/platform.ts';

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
async function rotate(source: Source, protectedCall: boolean) {
  const { owner } = source;
  assertAttached(owner);
  const repo = repository();
  const claim = await repo.reserve(source, protectedCall);
  assertAttached(owner);
  if (claim.kind === 'send') {
    const client = createClient(AuthService, transport);
    let pair: RefreshTokenResponse;
    try {
      pair = await client.refreshToken({ refreshToken: claim.token });
    } catch (err) {
      // Only an exchange failure finishes a failed claim. Timeouts while waiting,
      // storage faults and ownership loss never authorize shared cleanup.
      const snapshot = await repo.finish(claim.ticket, null);
      assertAttached(owner);
      publishAuth(owner, snapshot);
      throw err;
    }
    await repo.finish(claim.ticket, pair);
  } else if (claim.kind === 'wait') {
    // A timeout ends this waiter, not the claimant or the shared attachment.
    await repo.wait(claim.ticket);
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
    } catch {
      throw err;
    }
    return next(req);
  }
};
export const transport: Transport = createConnectTransport({
  baseUrl: getBaseUrl(),
  interceptors: [interceptor],
});
