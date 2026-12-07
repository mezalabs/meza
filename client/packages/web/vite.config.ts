import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mobileDev = !!process.env.MOBILE_DEV;
const desktopBuild = !!process.env.DESKTOP_BUILD;

// Host ports of the stack this dev server fronts. scripts/ports.sh sets them
// per worktree (task start); the fallbacks are the main checkout's ports.
function port(name: string, fallback: number): number {
  const value = process.env[`MEZA_${name}_PORT`];
  return value ? Number(value) : fallback;
}
const ports = {
  web: port('WEB', 4080),
  gateway: port('GATEWAY', 8080),
  auth: port('AUTH', 8081),
  chat: port('CHAT', 8082),
  presence: port('PRESENCE', 8083),
  media: port('MEDIA', 8084),
  voice: port('VOICE', 8085),
  notification: port('NOTIFICATION', 8086),
  keys: port('KEY', 8088),
  minio: port('MINIO', 9000),
  livekit: port('LIVEKIT', 7880),
};
const http = (p: number) => `http://localhost:${p}`;

// Answers GET /__meza/stack.json with the stack this server belongs to, so the
// E2E harness can refuse to test some other worktree's listener.
function stackIdentity(): Plugin {
  const body = JSON.stringify({
    stack: process.env.MEZA_STACK_ID ?? null,
    worktree: process.env.WORKTREE_ID ?? null,
  });
  return {
    name: 'meza-stack-identity',
    configureServer(server) {
      server.middlewares.use('/__meza/stack.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(body);
      });
    },
  };
}

export default defineConfig(async () => {
  // Use Tailscale HTTPS cert for mobile dev so the WebView gets a secure
  // context (required for crypto.subtle) with a real trusted certificate.
  let https: undefined | { cert: Buffer; key: Buffer };
  if (mobileDev) {
    const certsDir = resolve(__dirname, '../mobile/.certs');
    https = {
      cert: readFileSync(resolve(certsDir, 'dev.pem')),
      key: readFileSync(resolve(certsDir, 'dev-key.pem')),
    };
  }

  let gitHash = 'dev';
  try {
    gitHash = execSync('git rev-parse --short HEAD').toString().trim();
  } catch {
    // Not in a git repo (e.g. source archive) — fall back to 'dev'.
  }

  return {
    // Desktop (Electron) loads via meza:// custom protocol — assets must use relative paths.
    base: desktopBuild ? './' : '/',
    define: {
      __APP_VERSION__: JSON.stringify(gitHash),
      __APP_BUILD_DATE__: JSON.stringify(
        new Date().toISOString().split('T')[0],
      ),
    },
    plugins: [tailwindcss(), react(), stackIdentity()],
    resolve: {
      dedupe: ['@phosphor-icons/react', 'react', 'react-dom'],
    },
    build: {
      // This bundle is also the mobile app (Capacitor webDir), whose floor is
      // iOS 14. Vite 6's default ('modules') happens to include safari14, but
      // Vite 7 moves the default to Safari 16, so pin it here.
      target: [
        'es2020',
        'chrome87',
        'edge88',
        'firefox78',
        'safari14',
        'ios14',
      ],
    },
    worker: {
      format: 'es',
    },
    optimizeDeps: {
      exclude: ['@jitsi/rnnoise-wasm'],
    },
    server: {
      port: ports.web,
      // Fail at startup if the port is taken instead of silently moving to
      // the next free one, which may belong to another worktree's stack (and
      // would leave E2E runs pointed at it).
      strictPort: true,
      host: true,
      https,
      allowedHosts: ['.share.zrok.io', '.ts.net'],
      watch: {
        ignored: ['**/public/twemoji/**'],
      },
      proxy: {
        // Auth service → server/cmd/auth
        '/meza.v1.AuthService': {
          target: http(ports.auth),
          changeOrigin: true,
        },
        // Federation service → server/cmd/auth
        '/meza.v1.FederationService': {
          target: http(ports.auth),
          changeOrigin: true,
        },
        // Chat service → server/cmd/chat
        '/meza.v1.ChatService': {
          target: http(ports.chat),
          changeOrigin: true,
        },
        // Presence service → server/cmd/presence
        '/meza.v1.PresenceService': {
          target: http(ports.presence),
          changeOrigin: true,
        },
        // Media service → server/cmd/media
        '/meza.v1.MediaService': {
          target: http(ports.media),
          changeOrigin: true,
        },
        '/media': {
          target: http(ports.media),
          changeOrigin: true,
        },
        // Voice service → server/cmd/voice
        '/meza.v1.VoiceService': {
          target: http(ports.voice),
          changeOrigin: true,
        },
        // Notification service → server/cmd/notification
        '/meza.v1.NotificationService': {
          target: http(ports.notification),
          changeOrigin: true,
        },
        // Key distribution service → server/cmd/keys
        '/meza.v1.KeyService': {
          target: http(ports.keys),
          changeOrigin: true,
        },
        // Webhook execute endpoint → server/cmd/chat
        '/webhooks': {
          target: http(ports.chat),
          changeOrigin: true,
        },
        // Gateway WebSocket → server/cmd/gateway
        '/ws': {
          target: `ws://localhost:${ports.gateway}`,
          ws: true,
        },
        // Mobile dev: proxy plain-HTTP services through Vite's HTTPS to
        // avoid mixed-content / ERR_SSL_PROTOCOL_ERROR on the phone.
        ...(mobileDev
          ? {
              // S3/MinIO — changeOrigin must be false so the Host header
              // matches the Host signed in the presigned URL.
              // IMPORTANT: MEZA_S3_PUBLIC_ENDPOINT must be set to this Vite
              // server's URL (e.g. https://<tailscale-fqdn>:$MEZA_MOBILE_WEB_PORT,
              // 4081 in the main checkout) so that
              // presigned URLs route back through this proxy.
              '/meza-media': {
                target: http(ports.minio),
              },
              // LiveKit — HTTP validation + WebSocket signaling.
              '/rtc': {
                target: http(ports.livekit),
                ws: true,
              },
            }
          : {}),
      },
    },
  };
});
