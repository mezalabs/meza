import { getMediaToken, useMediaTokenStore } from '../api/media-token.ts';
import { useAuthStore } from '../store/auth.ts';
import { useFederationStore } from '../store/federation.ts';
import { getBaseUrl } from './platform.ts';

/**
 * Resolve a media URL that works for both origin and spoke servers.
 *
 * For origin servers: uses getBaseUrl() + the media token (see
 * originMediaQuery).
 * For federated servers: uses the spoke's instanceUrl + spoke access token.
 *
 * SECURITY NOTE: For spoke servers the spoke's access token is still
 * appended as a query parameter, so it appears in server logs and browser
 * history, and the spoke operator can observe it. Access token TTL is 1 hour.
 * Spokes refuse GetMediaToken to federated users, so moving them to media
 * tokens needs server work of its own.
 */
export function resolveMediaUrl(
  serverId: string,
  path: string,
  opts?: { thumb?: boolean },
): string {
  // The URL carries a credential, so a server-supplied path must name one of
  // our media objects and nothing that could change the host ("//x", ".x").
  if (!/^\/media\/[0-9A-Za-z]+$/.test(path)) return '';
  const instanceUrl = useFederationStore.getState().serverIndex[serverId];
  const base = instanceUrl ?? getBaseUrl();
  const suffix = opts?.thumb ? '/thumb' : '';
  if (!instanceUrl) return `${base}${path}${suffix}${originMediaQuery()}`;
  const token = useFederationStore.getState().spokes[instanceUrl]?.accessToken;
  const query = token ? `?token=${encodeURIComponent(token)}` : '';
  return `${base}${path}${suffix}${query}`;
}

/**
 * The query string that authenticates a browser-initiated request (an
 * `<img>` or `<video>`, which can't send an Authorization header) to the
 * origin's media service: the media token, which only the media service
 * accepts and which stays the same for hours, so the URL does too. Until
 * there is one (just after sign-in, or against a server without
 * GetMediaToken), the access token as before.
 */
export function originMediaQuery(): string {
  const token = getMediaToken() ?? useAuthStore.getState().accessToken;
  return token ? `?token=${encodeURIComponent(token)}` : '';
}

/**
 * Subscribes a component that builds origin media URLs to the credential in
 * them, so it renders again, with a URL that works, when that changes: a new
 * media token (one ran out, as over a night in the background), or a
 * refreshed access token while there is no usable media token.
 */
export function useMediaCredential(): void {
  useMediaTokenStore((s) => s.version);
  // While there is no usable media token (none yet, or it ran out), URLs
  // carry the access token: follow its refreshes too.
  const media = getMediaToken();
  useAuthStore((s) => (media ? null : s.accessToken));
}
