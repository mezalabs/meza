import { expect, type Page, test } from '@playwright/test';
import {
  ignoreStorageEvents,
  register,
  serveSpa,
  settings,
} from './spa-fixture';

// Real release SPA, synthetic RPCs. No storage seeding, app hooks, snapshot,
// credential dump or test-side cleanup. Each context starts empty.
const origin = 'http://127.0.0.1:19243';
// Return/store only the actual non-secret fence; the browser retains its only
// copy of the credential slots. Passing the *old* fence models #20's existing
// checkpoint of an upgraded snapshot, never a way to repair or bootstrap one.
function checkpointRecord(saved?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('meza-crypto', 5);
    req.onerror = () => reject(new Error('fixture open failed'));
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('key-bundle', saved ? 'readwrite' : 'readonly');
      const store = tx.objectStore('key-bundle');
      const record = saved ? store.put(saved) : store.get('origin-auth/v1');
      tx.oncomplete = () => {
        db.close();
        resolve(record.result);
      };
      tx.onabort = () => reject(new Error('fixture transaction failed'));
    };
  });
}
for (const outcome of [
  'rotation',
  'replacement-success',
  'replacement-reject',
  'identical-login',
] as const) {
  test(`SPA pages: ${outcome}`, async ({ context, page: a }) => {
    let exchanges = 0,
      rejected = 0,
      retries = 0,
      foreign = 0,
      registrations = 0;
    let loginMaterial:
      | { salt: string; encryptedKeyBundle: string; keyBundleIv: string }
      | undefined;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await context.routeWebSocket('**/*', (socket) => socket.close());
    await serveSpa(context, origin, async (route, path) => {
      const req = route.request();
      const deny = () =>
        route.fulfill({ status: 401, json: { code: 'unauthenticated' } });
      if (path.endsWith('/GetSalt') && loginMaterial)
        return route.fulfill({ json: { salt: loginMaterial.salt } });
      if (path.endsWith('/Login') && loginMaterial)
        return route.fulfill({
          json: {
            ...loginMaterial,
            user: { id: 'first', username: 'first' },
            accessToken: 'first-a',
            refreshToken: 'first-r',
          },
        });
      if (path.endsWith('/Register')) {
        const { salt, encryptedKeyBundle, keyBundleIv } = req.postDataJSON();
        loginMaterial = { salt, encryptedKeyBundle, keyBundleIv };
        const id = ++registrations === 1 ? 'first' : 'winner';
        return route.fulfill({
          json: {
            user: { id, username: id },
            accessToken: `${id}-a`,
            refreshToken: `${id}-r`,
          },
        });
      }
      if (path.endsWith('/RefreshToken')) {
        exchanges++;
        if (exchanges !== 1 || req.postDataJSON()?.refreshToken !== 'first-r')
          return deny();
        await gate;
        return outcome === 'replacement-reject'
          ? deny()
          : route.fulfill({
              json: { accessToken: 'next-a', refreshToken: 'next-r' },
            });
      }
      if (path.endsWith('/ListDevices')) {
        const bearer = req.headers().authorization;
        if (bearer === 'Bearer first-a') {
          rejected++;
          return deny();
        }
        if (bearer === 'Bearer next-a') retries++;
        else foreign++;
      }
      return route.fulfill({ json: {} });
    });
    try {
      // A suspended renderer may not receive storage notifications before its old reply.
      await ignoreStorageEvents(a);
      await a.goto(origin);
      await register(a, 'first');
      const b = await context.newPage();
      await b.goto(origin);
      const devices = (p: Page) =>
        p.getByRole('button', { name: 'Devices', exact: true });
      await settings(a).click();
      await settings(b).click();
      const prior =
        outcome === 'rotation' ? await b.evaluate(checkpointRecord) : null;
      await devices(a).click();
      await expect.poll(() => exchanges).toBe(1);
      if (outcome === 'rotation') {
        await devices(b).click();
        await expect.poll(() => rejected).toBe(2);
      } else {
        await b.getByLabel('Log out').click();
        if (outcome === 'identical-login') {
          await b
            .getByRole('button', { name: 'Sign In', exact: true })
            .first()
            .click();
          await b.getByPlaceholder('Email or username').fill('first');
          await b
            .getByPlaceholder('Password', { exact: true })
            .fill('synthetic fixture');
          await b
            .getByRole('button', { name: 'Sign In', exact: true })
            .last()
            .click();
          await settings(b).waitFor();
        } else await register(b, 'winner');
      }
      const consumed = a.waitForResponse((r) =>
        r.url().endsWith('/RefreshToken'),
      );
      release();
      await (await consumed).finished();
      if (outcome === 'rotation') await expect.poll(() => retries).toBe(2);
      else
        await a
          .getByRole('button', { name: 'Sign In', exact: true })
          .first()
          .waitFor();
      await b.reload();
      await settings(b).waitFor();
      const same = await b.evaluate((outcome) => {
        const pair =
          outcome === 'rotation'
            ? 'next'
            : outcome === 'identical-login'
              ? 'first'
              : 'winner';
        return (
          localStorage.getItem('meza:access_token') === `${pair}-a` &&
          localStorage.getItem('meza:refresh_token') === `${pair}-r` &&
          JSON.parse(localStorage.getItem('meza:user') ?? '{}').id ===
            (pair === 'next' ? 'first' : pair)
        );
      }, outcome);
      expect(same).toBe(true);
      if (outcome === 'rotation') {
        // The exact committed state passed reload above. An old commitment
        // and newer slots must now fail hydration before any protected RPC.
        expect(!!prior).toBe(true);
        await b.evaluate(checkpointRecord, prior);
        let protectedStarts = 0;
        b.on('request', (r) => {
          if (new URL(r.url()).pathname.startsWith('/meza.v1.'))
            protectedStarts++;
        });
        await b.reload();
        await b
          .getByText('Session could not be restored. Sign in again.', {
            exact: true,
          })
          .waitFor();
        expect(await settings(b).count()).toBe(0);
        expect(protectedStarts).toBe(0);
      }
      expect(rejected).toBe(outcome === 'rotation' ? 2 : 1);
      expect(exchanges).toBe(1);
      expect(foreign).toBe(0);
      expect(retries).toBe(outcome === 'rotation' ? 2 : 0);
    } finally {
      release();
    }
  });
}
