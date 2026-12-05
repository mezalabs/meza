import {
  createClient,
  type Interceptor,
  type Transport,
} from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { FederationService } from '@meza/gen/meza/v1/federation_pb.ts';
import { useFederationStore } from '../store/federation.ts';
import { createSessionAuth } from './session-auth.ts';

// ---------------------------------------------------------------------------
// Transport cache
// ---------------------------------------------------------------------------

const spokeTransports = new Map<
  string,
  { connectionId: symbol | undefined; transport: Transport }
>();

/**
 * Get (or lazily create) a ConnectRPC transport for a spoke instance.
 */
export function getSpokeTransport(instanceUrl: string): Transport {
  const currentId = () =>
    useFederationStore.getState().spokes[instanceUrl]?.connectionId;
  const connectionId = currentId();
  const cached = spokeTransports.get(instanceUrl);
  if (cached && cached.connectionId === connectionId) return cached.transport;

  const transport: Transport = createConnectTransport({
    baseUrl: instanceUrl,
    interceptors: [
      createSpokeAuthInterceptor(
        instanceUrl,
        () =>
          currentId() === connectionId &&
          spokeTransports.get(instanceUrl)?.transport === transport,
      ),
    ],
  });
  spokeTransports.set(instanceUrl, { connectionId, transport });
  return transport;
}

/** Remove a cached transport (call on spoke removal). */
export function removeSpokeTransport(instanceUrl: string): void {
  spokeTransports.delete(instanceUrl);
}

function createSpokeAuthInterceptor(
  instanceUrl: string,
  isActive: () => boolean,
): Interceptor {
  return createSessionAuth({
    publicMethods: new Set([
      'meza.v1.ChatService/ResolveInvite',
      'meza.v1.FederationService/FederationJoin',
      'meza.v1.FederationService/FederationRefresh',
    ]),
    credentials: () =>
      isActive()
        ? useFederationStore.getState().spokes[instanceUrl]
        : undefined,
    exchange: async (refreshToken, checkCurrent) => {
      const { createFederationAssertion } = await import('./federation.ts');
      checkCurrent();
      const assertionToken = await createFederationAssertion(instanceUrl);
      checkCurrent();
      return createClient(
        FederationService,
        getSpokeTransport(instanceUrl),
      ).federationRefresh({
        refreshToken,
        assertionToken,
      });
    },
    install: ({ accessToken, refreshToken }) =>
      useFederationStore
        .getState()
        .updateSpokeTokens(instanceUrl, accessToken, refreshToken),
    failed: (message) =>
      useFederationStore
        .getState()
        .updateSpokeStatus(instanceUrl, 'error', message),
  }).interceptor;
}
