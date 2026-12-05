import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { ChatService } from '@meza/gen/meza/v1/chat_pb.ts';
import { FederationService } from '@meza/gen/meza/v1/federation_pb.ts';
import { recoveryOrigin } from '../auth/spoke-directory.ts';
import { assertAttached, currentAuth, repository } from '../store/auth.ts';
import { useChannelStore } from '../store/channels.ts';
import { useFederationStore } from '../store/federation.ts';
import { useMemberStore } from '../store/members.ts';
import { useServerStore } from '../store/servers.ts';
import { transport } from './client.ts';
import { getSpokeTransport } from './federation-transport.ts';

// ---------------------------------------------------------------------------
// Origin-side clients (use the origin transport)
// ---------------------------------------------------------------------------

const originFedClient = createClient(FederationService, transport);

// ---------------------------------------------------------------------------
// URL validation
// ---------------------------------------------------------------------------

/** Validate a URL is safe to use as a federation invite. */
export function validateFederationUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('Invalid URL');
  }

  if (url.protocol !== 'https:') {
    throw new Error('Federation requires HTTPS');
  }
  if (url.username || url.password) {
    throw new Error('URLs with credentials are not allowed');
  }
  return url.href;
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

export function mapFederationError(err: unknown): string {
  if (err instanceof ConnectError) {
    switch (err.code) {
      case Code.InvalidArgument:
        return 'Invalid invite URL or code';
      case Code.NotFound:
        return 'Invite not found or expired';
      case Code.AlreadyExists:
        return 'You are already a member of this server';
      case Code.PermissionDenied:
        return 'You have been banned from this server';
      case Code.Internal:
        return 'The remote server encountered an error';
      case Code.Unavailable:
        return 'The remote server is unreachable';
      case Code.Unauthenticated:
        return 'Authentication failed — please try again';
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : 'Federation operation failed';
}

// ---------------------------------------------------------------------------
// API functions
// ---------------------------------------------------------------------------

/**
 * Resolve a remote invite URL to an instanceUrl + inviteCode.
 * Called on the **origin** transport.
 */
export async function resolveRemoteInvite(inviteUrl: string): Promise<{
  instanceUrl: string;
  inviteCode: string;
}> {
  const res = await originFedClient.resolveRemoteInvite({ inviteUrl });
  return { instanceUrl: res.instanceUrl, inviteCode: res.inviteCode };
}

/**
 * Create a scoped federation assertion for a target spoke.
 * Called on the **origin** transport.
 */
export async function createFederationAssertion(
  targetInstanceUrl: string,
): Promise<string> {
  const res = await originFedClient.createFederationAssertion({
    targetInstanceUrl,
  });
  return res.assertionToken;
}

/**
 * Join a spoke server using a federation assertion.
 * Called on the **spoke** transport. Hydrates stores on success.
 */
export async function federationJoin(
  owner: string,
  instanceUrl: string,
  inviteCode: string,
  signal?: AbortSignal,
): Promise<{ serverId: string }> {
  validateFederationUrl(instanceUrl);
  await currentAuth(owner);
  assertAttached(owner);
  if (signal?.aborted) throw new Error('Join cancelled');
  const assertionToken = await createFederationAssertion(instanceUrl);
  await currentAuth(owner);
  assertAttached(owner);
  if (signal?.aborted) throw new Error('Join cancelled');
  const spokeClient = createClient(
    FederationService,
    getSpokeTransport(instanceUrl),
  );
  const res = await spokeClient.federationJoin({ assertionToken, inviteCode });

  if (!res.server) {
    throw new Error('Federation join returned no server');
  }

  // Add spoke to federation store.
  await useFederationStore.getState().addSpoke(owner, {
    instanceUrl,
    accessToken: res.accessToken,
    refreshToken: res.refreshToken,
    shadowUserId: res.userId,
    serverId: res.server.id,
  });

  await currentAuth(owner);
  assertAttached(owner);
  // Hydrate stores from the response.
  const { server } = res;
  useServerStore.getState().addServer(server);
  if (res.channels.length > 0) {
    useChannelStore.getState().setChannels(server.id, res.channels);
  }
  if (res.members.length > 0) {
    useMemberStore.getState().setMembers(server.id, res.members);
  }

  return { serverId: server.id };
}

// Probe with the same POST path and preflight headers as the real read, but
// no private server ID, assertion or saved credential. Check the wire error:
// Connect maps even an unrelated HTML/proxy 401 to Code.Unauthenticated.
async function checkRecoveryRead(origin: string, send: typeof fetch) {
  const procedure = `/${ChatService.typeName}/${ChatService.method.getServer.name}`;
  const response = await send(`${origin}${procedure}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      Authorization: 'Bearer recovery-probe',
    },
    body: '{}',
  });
  if (
    response.status !== 401 ||
    response.headers.get('Meza-Recovery-Read') !== procedure ||
    response.headers.get('Access-Control-Allow-Origin') !==
      window.location.origin ||
    response.headers.get('Content-Type')?.split(';')[0] !==
      'application/json' ||
    (await response.json().catch(() => null))?.code !== 'unauthenticated'
  )
    throw new Error('Host cannot verify membership');
}

/** Explicit recovery only. The typed host validates the refresh token AND
 * the assertion's home issuer/subject before consuming the single-use token.
 * Never follow a credential-bearing redirect or fall back to stored access. */
export async function recoverLegacySpoke(owner: string, input: string) {
  const origin = recoveryOrigin(input.trim());
  const repo = repository();
  assertAttached(owner);
  const old = await repo.recoveryCandidate(owner, origin);
  assertAttached(owner);
  if (!old || useFederationStore.getState().spokes[origin])
    throw new Error('Recovery unavailable');
  const send: typeof fetch = (url, init) =>
    fetch(url, { ...init, redirect: 'error', credentials: 'omit' });
  const host = createConnectTransport({ baseUrl: origin, fetch: send });
  await checkRecoveryRead(origin, send);
  await currentAuth(owner);
  assertAttached(owner);
  const assertionToken = await createFederationAssertion(origin);
  await currentAuth(owner);
  assertAttached(owner);
  const pair = await createClient(FederationService, host).federationRefresh({
    refreshToken: old.refreshToken,
    assertionToken,
  });
  // Refresh verifies the shadow identity, not its continued membership of
  // this particular server. GetServer enforces membership on the host.
  await currentAuth(owner);
  assertAttached(owner);
  if (!pair.accessToken || !pair.refreshToken)
    throw new Error('Recovery unavailable');
  const { server } = await createClient(ChatService, host).getServer(
    { serverId: old.serverId },
    { headers: { Authorization: `Bearer ${pair.accessToken}` } },
  );
  if (!server || server.id !== old.serverId)
    throw new Error('Recovery unavailable');
  await useFederationStore.getState().addSpoke(
    owner,
    {
      instanceUrl: origin,
      serverId: old.serverId,
      shadowUserId: old.shadowUserId,
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
    },
    old.refreshToken,
  );
  // Drop the spent token only AFTER the verified pair committed. Failed
  // cleanup leaves an inactive entry, never an alternate authorization path.
  await repo
    .forgetRecovered(owner, origin, old.refreshToken, pair.refreshToken)
    .catch(() => {});
  await currentAuth(owner);
  assertAttached(owner);
  useServerStore.getState().addServer(server);
  return origin;
}

/**
 * Leave a spoke server.
 * Called on the **spoke** transport.
 */
export async function federationLeave(
  instanceUrl: string,
  serverId: string,
): Promise<void> {
  try {
    const spokeClient = createClient(
      FederationService,
      getSpokeTransport(instanceUrl),
    );
    await spokeClient.federationLeave({ serverId });
  } catch {
    // Best-effort — spoke may already be unreachable.
  }
}

/**
 * Try to resolve a spoke invite for the preview (server name, member count).
 * Uses the spoke's ChatService ResolveInvite (unauthenticated).
 * Returns null if the spoke doesn't respond.
 */
export async function resolveSpokeInvitePreview(
  instanceUrl: string,
  inviteCode: string,
): Promise<{ name: string; memberCount: number } | null> {
  try {
    const spokeChat = createClient(ChatService, getSpokeTransport(instanceUrl));
    const res = await spokeChat.resolveInvite({ code: inviteCode });
    if (res.server) {
      return { name: res.server.name, memberCount: res.memberCount };
    }
    return null;
  } catch {
    return null;
  }
}
