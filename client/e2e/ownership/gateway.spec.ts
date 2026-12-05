import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import {
  ignoreStorageEvents,
  matchesIdentify,
  register,
  serveSpa,
  settings,
} from './spa-fixture';

// Hold the actual WebSocket upgrade, not an application callback. HTTP/Connect
// traffic is routed in-process. No connection to another gateway or service.
async function handshakes() {
  const attempts: { open: () => void; drop: () => void }[] = [];
  const server = createServer((_req, res) => res.writeHead(404).end());
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/ws') return socket.destroy();
    const accept = createHash('sha1')
      .update(
        `${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
      )
      .digest('base64');
    socket.on('error', () => {});
    socket.resume();
    attempts.push({
      open: () =>
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        ),
      drop: () => socket.destroy(),
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string')
    throw new Error('Missing fixture port');
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    attempts,
    close: async () => {
      for (const a of attempts) a.drop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
for (const scenario of [
  'peer replacement',
  'same-owner rotation and reconnect',
] as const) {
  test(`gateway delayed open: ${scenario}`, async ({ context, page: a }) => {
    const ws = await handshakes();
    const frames: boolean[] = [];
    let rotatedRetries = 0;
    let rotations = 0;
    try {
      await serveSpa(context, ws.origin, async (route, path) => {
        if (path.endsWith('/Register')) {
          const id = route.request().postDataJSON().username;
          return route.fulfill({
            json: {
              user: { id, username: id },
              accessToken: `${id}-fixture`,
              refreshToken: `${id}-refresh`,
            },
          });
        }
        if (path.endsWith('/ListDevices')) {
          if (
            route.request().headers().authorization !== 'Bearer rotated-fixture'
          )
            return route.fulfill({
              status: 401,
              json: { code: 'unauthenticated' },
            });
          rotatedRetries++;
        }
        if (path.endsWith('/RefreshToken')) {
          rotations++;
          return route.fulfill({
            json: {
              accessToken: 'rotated-fixture',
              refreshToken: 'rotated-refresh',
            },
          });
        }
        return route.fulfill({ json: {} });
      });
      await ignoreStorageEvents(a);
      a.on('websocket', (socket) =>
        socket.on('framesent', ({ payload }) =>
          frames.push(matchesIdentify(payload, 'rotated-fixture')),
        ),
      );
      await a.goto(ws.origin);
      await register(a, 'first');
      await expect.poll(() => ws.attempts.length).toBe(1);
      const b = await context.newPage();
      await b.routeWebSocket('**/*', () => {});
      await b.goto(ws.origin);
      await settings(b).click();
      if (scenario === 'peer replacement') {
        await b.getByLabel('Log out').click();
        await register(b, 'winner');
        // A still has its old local Shell; this is not a generation/storage-event shortcut.
        await expect(settings(a)).toBeVisible();
        ws.attempts[0].open();
        await expect(
          a.getByText('Session changed. Reload to sign in.', { exact: true }),
        ).toBeVisible();
        expect(frames.length).toBe(0);
        await expect(settings(b)).toBeVisible();
      } else {
        await b.getByRole('button', { name: 'Devices', exact: true }).click();
        await expect.poll(() => rotatedRetries).toBe(1);
        expect(rotations).toBe(1);
        ws.attempts[0].open();
        await expect.poll(() => frames.slice()).toEqual([true]);
        ws.attempts[0].drop();
        await expect.poll(() => ws.attempts.length).toBe(2);
        ws.attempts[1].open();
        await expect.poll(() => frames.slice()).toEqual([true, true]);
        // The next timer belongs to A, even though B installs another login.
        await b.getByLabel('Log out').click();
        await register(b, 'winner');
        ws.attempts[1].drop();
        await expect(
          a.getByText('Session changed. Reload to sign in.', { exact: true }),
        ).toBeVisible();
        expect(ws.attempts.length).toBe(2);
        expect(frames).toEqual([true, true]);
      }
    } finally {
      await context.close();
      await ws.close();
    }
  });
}
