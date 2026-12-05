import { expect, test } from '@playwright/test';
import {
  ignoreStorageEvents,
  matchesIdentify,
  register,
  serveSpa,
  settings,
} from './spa-fixture';

const origin = 'http://127.0.0.1:19243';
for (const mode of ['current', 'replacement', 'unverifiable'] as const)
  test(`confirmed password change, local rekey fails: ${mode}`, async ({
    context,
    page,
  }) => {
    let salt = '',
      changes = 0,
      guidance = false;
    await ignoreStorageEvents(page);
    await context.routeWebSocket('**/*', () => {});
    await serveSpa(context, origin, async (route, path) => {
      if (path.endsWith('/Register')) {
        const body = route.request().postDataJSON();
        salt = body.salt;
        const id = body.username;
        return route.fulfill({
          json: {
            user: { id, username: id },
            accessToken: `${id}-a`,
            refreshToken: `${id}-r`,
          },
        });
      }
      if (path.endsWith('/GetSalt')) return route.fulfill({ json: { salt } });
      if (path.endsWith('/ChangePassword')) {
        changes++;
        // Gate only the local crypto operation following the successful RPC. No
        // key, password, request body or phrase is captured by the failure hook.
        await page.evaluate(() => {
          const real = crypto.subtle.decrypt.bind(crypto.subtle);
          crypto.subtle.decrypt = async () => {
            crypto.subtle.decrypt = real;
            document.documentElement.dataset.rekeyHeld = '1';
            await new Promise<void>((r) =>
              window.addEventListener('fixture-release', () => r(), {
                once: true,
              }),
            );
            throw new Error('Injected local decrypt failure');
          };
        });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto(origin);
    await register(page, 'issuer');
    const peer = mode === 'replacement' ? await context.newPage() : null;
    if (peer) {
      await peer.goto(origin);
      await settings(peer).waitFor();
    }
    await settings(page).click();
    await page.getByRole('button', { name: 'Security', exact: true }).click();
    const change = page.getByRole('button', {
      name: 'Change Password',
      exact: true,
    });
    await change.click();
    await page
      .getByPlaceholder('Current password', { exact: true })
      .fill('synthetic fixture');
    await page
      .getByPlaceholder('New password', { exact: true })
      .fill('changed synthetic fixture');
    await page
      .getByPlaceholder('Confirm new password', { exact: true })
      .fill('changed synthetic fixture');
    page.on('dialog', async (d) => {
      guidance =
        d.message() ===
        'The password change succeeded. To get a recovery phrase, sign in to the original account with the new password, then choose Security → Regenerate Recovery Phrase. The old phrase no longer works.';
      await d.dismiss();
    });
    await change.click();
    await page.waitForFunction(
      () => document.documentElement.dataset.rekeyHeld === '1',
    );
    if (peer) {
      await settings(peer).click();
      await peer.getByLabel('Log out').click();
      await register(peer, 'winner');
    }
    await page.evaluate((mode) => {
      if (mode === 'unverifiable') {
        const real = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
          if (key === 'origin-auth/v1') {
            IDBObjectStore.prototype.get = real;
            throw new Error('Injected verification failure');
          }
          return real.call(this, key);
        };
      }
      window.dispatchEvent(new Event('fixture-release'));
    }, mode);
    // Assertions inspect only non-secret controls, never the words or form contents.
    const saved = page.getByLabel(/I have saved my recovery phrase/i);
    if (mode === 'current') {
      await saved.waitFor();
      await page
        .getByRole('status')
        .filter({ hasText: 'Your new password is active' })
        .waitFor();
      expect(guidance).toBe(false);
      await saved.check();
      await page.getByRole('button', { name: 'Done', exact: true }).click();
    } else {
      await expect.poll(() => guidance).toBe(true);
      expect(await saved.count()).toBe(0);
      if (peer) {
        expect(
          await peer.getByLabel(/I have saved my recovery phrase/i).count(),
        ).toBe(0);
        await peer.reload();
        await settings(peer).waitFor();
      }
    }
    expect(changes).toBe(1);
  });

test('base locations stay private until a user explicitly verifies a known host', async ({
  context,
  page,
}) => {
  const host = 'https://known.invalid',
    other = 'https://undisclosed.invalid';
  let assertions = 0,
    exchanges = 0,
    unexpected = 0;
  const identified: boolean[] = [];
  await page.addInitScript(
    ({ host, other }) => {
      if (localStorage.getItem('meza:federation') !== null) return;
      const entries = [host, other].map((instanceUrl, i) => {
        const shadowUserId = `shadow-${i}`;
        const jwt = (refresh: boolean) =>
          `e30.${btoa(
            JSON.stringify({
              iss: instanceUrl,
              sub: shadowUserId,
              device_id: 'federation_example',
              is_federated: true,
              typ: refresh ? 'refresh' : undefined,
              exp: Math.floor(Date.now() / 1000) + 3600,
            }),
          )
            .replace(/=/g, '')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')}.eA`;
        return [
          instanceUrl,
          {
            instanceUrl,
            serverId: `server-${i}`,
            shadowUserId,
            accessToken: jwt(false),
            refreshToken: jwt(true),
          },
        ];
      });
      localStorage.setItem(
        'meza:federation',
        JSON.stringify({
          state: { spokes: Object.fromEntries(entries) },
          version: 1,
        }),
      );
    },
    { host, other },
  );
  await serveSpa(context, origin, (route, path) => {
    if (path.endsWith('/CreateFederationAssertion')) assertions++;
    return route.fulfill({
      json: path.endsWith('/Register')
        ? {
            user: { id: 'person', username: 'person' },
            accessToken: 'home-a',
            refreshToken: 'home-r',
          }
        : path.endsWith('/CreateFederationAssertion')
          ? { assertionToken: 'fixture' }
          : {},
    });
  });
  await context.route(`${other}/**`, (r) => {
    unexpected++;
    return r.abort();
  });
  await context.route(`${host}/**`, (r) => {
    if (
      r.request().url().endsWith('/GetServer') &&
      r.request().headers().authorization === 'Bearer verified'
    )
      return r.fulfill({ json: { server: { id: 'server-0' } } });
    if (!r.request().url().endsWith('/FederationRefresh')) {
      unexpected++;
      return r.abort();
    }
    exchanges++;
    return r.fulfill({
      json: { accessToken: 'verified', refreshToken: 'rotated' },
    });
  });
  await context.routeWebSocket('**/*', (socket) => {
    const h = new URL(socket.url()).hostname;
    if (h === 'undisclosed.invalid') unexpected++;
    if (h === 'known.invalid')
      socket.onMessage((f) => identified.push(matchesIdentify(f, 'verified')));
  });
  await page.goto(origin);
  await register(page, 'person');
  await page.getByRole('button', { name: 'Join server', exact: true }).click();
  await page
    .getByText('Recover a pre-upgrade membership', { exact: true })
    .click();
  expect(
    await page.getByText(/undisclosed\.invalid|known\.invalid/).count(),
  ).toBe(0);
  expect(assertions + exchanges + unexpected + identified.length).toBe(0);
  await page.getByLabel('Known server origin').fill(host);
  await page.getByRole('button', { name: 'Verify membership' }).click();
  await expect.poll(() => identified.slice()).toEqual([true]);
  expect([assertions, exchanges, unexpected]).toEqual([1, 1, 0]);
});
