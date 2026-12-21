import { createClient, type Interceptor } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AuthService } from '../../../../client/gen/meza/v1/auth_pb.ts';
import { ChatService } from '../../../../client/gen/meza/v1/chat_pb.ts';
import { KeyService } from '../../../../client/gen/meza/v1/keys_pb.ts';
import { MediaService } from '../../../../client/gen/meza/v1/media_pb.ts';
import type { SeedConfig } from './config.ts';

export function createAuthClient(config: SeedConfig, token?: string) {
  const transport = createConnectTransport({
    baseUrl: `http://localhost:${config.authPort}`,
    httpVersion: '1.1',
    interceptors: token ? [authInterceptor(token)] : [],
  });

  return createClient(AuthService, transport);
}

/**
 * Create an authenticated interceptor that adds a Bearer token to every request.
 */
function authInterceptor(token: string): Interceptor {
  return (next) => (req) => {
    req.header.set('Authorization', `Bearer ${token}`);
    return next(req);
  };
}

export function createChatClient(config: SeedConfig, token: string) {
  const transport = createConnectTransport({
    baseUrl: `http://localhost:${config.chatPort}`,
    httpVersion: '1.1',
    interceptors: [authInterceptor(token)],
  });

  return createClient(ChatService, transport);
}

export function createKeyClient(config: SeedConfig, token: string) {
  const transport = createConnectTransport({
    baseUrl: `http://localhost:${config.keyPort}`,
    httpVersion: '1.1',
    interceptors: [authInterceptor(token)],
  });

  return createClient(KeyService, transport);
}

/**
 * The media service limits RPCs per IP (10/s, burst 20; server/cmd/media).
 * Space every media call from this process to stay under it.
 */
let nextMediaCallAt = 0;
const MEDIA_CALL_SPACING_MS = 120;

const mediaPacing: Interceptor = (next) => async (req) => {
  const now = Date.now();
  const at = Math.max(now, nextMediaCallAt);
  nextMediaCallAt = at + MEDIA_CALL_SPACING_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
  return next(req);
};

export function createMediaClient(config: SeedConfig, token: string) {
  const transport = createConnectTransport({
    baseUrl: `http://localhost:${config.mediaPort}`,
    httpVersion: '1.1',
    interceptors: [mediaPacing, authInterceptor(token)],
  });

  return createClient(MediaService, transport);
}
