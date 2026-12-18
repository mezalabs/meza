import { expect, type Page, test } from '@playwright/test';
import { matchesIdentify, register, serveSpa, settings } from './spa-fixture';

// Regression checks only. Synthetic responses, including all spoke traffic;
// no real account, service, saved state, or credential output.
const origin = 'http://127.0.0.1:19243',
  spoke = 'https://spoke.invalid';
const account = {
  user: { id: 'person', username: 'person' },
  accessToken: 'origin-fixture',
  refreshToken: 'origin-refresh',
};
// Observe metadata/boolean only. The app creates a real encrypted cache via
// its self-DM UI; reload must not take the decrypt-failure/delete path.
function cacheState(page: Page) {
  return page.evaluate(
    () =>
      new Promise<{ present: boolean; revision: number }>((resolve, reject) => {
        const req = indexedDB.open('meza-crypto', 5);
        req.onerror = () => reject(new Error('open failed'));
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['key-bundle', 'channel-keys']);
          const meta = tx.objectStore('key-bundle').get('origin-auth/v1'),
            cache = tx.objectStore('channel-keys').get('current');
          tx.oncomplete = () => {
            db.close();
            resolve({
              present: cache.result?.encryptedKeys.length > 16,
              revision: meta.result?.cacheRevision ?? 0,
            });
          };
          tx.onabort = () => reject(new Error('read failed'));
        };
      }),
  );
}
async function createCache(page: Page) {
  await page.getByTitle('Direct Messages', { exact: true }).click();
  await page.getByRole('button', { name: /Message Yourself/ }).click();
}
test('password change: writer and already-open peer can bootstrap on reload', async ({
  page,
  context,
}) => {
  let salt = '',
    changes = 0;
  await context.routeWebSocket('**/*', () => {});
  await serveSpa(context, origin, async (route, path) => {
    if (path.endsWith('/Register')) {
      salt = route.request().postDataJSON().salt;
      return route.fulfill({ json: account });
    }
    if (path.endsWith('/GetSalt')) return route.fulfill({ json: { salt } });
    if (path.endsWith('/CreateOrGetDMChannel'))
      return route.fulfill({
        json: {
          created: true,
          dmChannel: {
            channel: {
              id: changes
                ? '01HZXK5M8E3J6Q9P2RVTYWN4AC'
                : '01HZXK5M8E3J6Q9P2RVTYWN4AB',
            },
          },
        },
      });
    if (path.endsWith('/ChangePassword')) changes++;
    return route.fulfill({ json: {} });
  });
  await page.goto(origin);
  await register(page, 'person');
  await createCache(page);
  await expect.poll(async () => (await cacheState(page)).present).toBe(true);
  const peer = await context.newPage();
  await peer.goto(origin);
  await settings(peer).waitFor();
  await settings(page).click();
  await page
    .getByRole('button', { name: 'Password & Recovery', exact: true })
    .click();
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
    .fill('another synthetic fixture');
  await page
    .getByPlaceholder('Confirm new password', { exact: true })
    .fill('another synthetic fixture');
  await change.click();
  await page.getByLabel(/I have saved my recovery phrase/i).check();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  expect(changes).toBe(1);
  const changed = await cacheState(page);
  expect(changed.present).toBe(true);
  await page.reload();
  await settings(page).waitFor();
  expect(await cacheState(page)).toEqual(changed);
  await createCache(peer);
  await expect
    .poll(async () => (await cacheState(peer)).revision)
    .toBeGreaterThan(changed.revision);
  const written = await cacheState(peer);
  await page.reload();
  await settings(page).waitFor();
  await peer.reload();
  const restore = await Promise.race([
    settings(peer)
      .waitFor()
      .then(() => true),
    peer
      .getByText('Sign in to restore this tab.', { exact: true })
      .waitFor()
      .then(() => false),
  ]);
  expect(
    restore,
    'existing peer restored after the writer successfully reloaded',
  ).toBe(true);
  expect(await cacheState(peer)).toEqual(written);
  expect(written.present).toBe(true);
});
for (const reauth of ['same account', 'different account'] as const)
  test(`spoke join: immediate reload and cold reauth (${reauth})`, async ({
    page,
    context,
  }) => {
    let material:
      | { salt: string; encryptedKeyBundle: string; keyBundleIv: string }
      | undefined;
    await serveSpa(context, origin, async (route, path) => {
      if (path.endsWith('/Register')) {
        const { salt, encryptedKeyBundle, keyBundleIv, username } = route
          .request()
          .postDataJSON();
        material = { salt, encryptedKeyBundle, keyBundleIv };
        return route.fulfill({
          json:
            username === 'person'
              ? account
              : {
                  user: { id: username, username },
                  accessToken: 'replacement',
                  refreshToken: 'other',
                },
        });
      }
      if (path.endsWith('/GetSalt') && material)
        return route.fulfill({ json: { salt: material.salt } });
      if (path.endsWith('/Login') && material)
        return route.fulfill({ json: { ...account, ...material } });
      if (path.endsWith('/ResolveRemoteInvite'))
        return route.fulfill({
          json: { instanceUrl: spoke, inviteCode: 'abcdefgh' },
        });
      if (path.endsWith('/CreateFederationAssertion'))
        return route.fulfill({ json: { assertionToken: 'scoped-fixture' } });
      return route.fulfill({ json: {} });
    });
    await context.route(`${spoke}/**`, async (route) => {
      const server = { id: 'remote', name: 'Fixture remote' };
      return route.fulfill({
        json: route.request().url().endsWith('/FederationJoin')
          ? {
              server,
              userId: 'shadow',
              accessToken: 'spoke-fixture',
              refreshToken: 'spoke-refresh',
            }
          : { server },
      });
    });
    const restored: boolean[] = [];
    let cold = false;
    const coldFrames: boolean[] = [];
    let documentNumber = 0;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) documentNumber++;
    });
    await context.routeWebSocket('**/*', (socket) => {
      const doc = documentNumber;
      if (new URL(socket.url()).hostname === 'spoke.invalid')
        socket.onMessage((frame) => {
          if (cold) coldFrames.push(matchesIdentify(frame, 'spoke-fixture'));
          else if (doc === 2)
            restored.push(matchesIdentify(frame, 'spoke-fixture'));
        });
    });
    await page.goto(origin);
    await register(page, 'person');
    await page
      .getByRole('button', { name: 'Join server', exact: true })
      .click();
    await page
      .getByLabel('Invite Code or URL')
      .fill(`${spoke}/invite/abcdefgh`);
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await page
      .getByRole('button', { name: 'Join Remote Server', exact: true })
      .click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    // No sleep for persistence, test-side storage writes, or second join after reload.
    await page.reload();
    await settings(page).waitFor();
    await expect.poll(() => restored.slice()).toEqual([true]);
    expect(
      await page.evaluate(
        (s) =>
          JSON.parse(localStorage.getItem('meza:federation') ?? '{}')?.state
            ?.spokes?.[s]?.refreshToken === 'spoke-refresh',
        spoke,
      ),
    ).toBe(true);
    await page.close();
    cold = true;
    const next = await context.newPage();
    await next.goto(origin);
    await next
      .getByText('Sign in to restore this tab.', { exact: true })
      .waitFor();
    expect(coldFrames.length).toBe(0);
    if (reauth === 'same account') {
      await next
        .getByRole('button', { name: 'Sign In', exact: true })
        .first()
        .click();
      await next.getByPlaceholder('Email or username').fill('person');
      await next
        .getByPlaceholder('Password', { exact: true })
        .fill('synthetic fixture');
      await next
        .getByRole('button', { name: 'Sign In', exact: true })
        .last()
        .click();
      await settings(next).waitFor();
      await expect.poll(() => coldFrames.slice()).toEqual([true]);
    } else {
      await register(next, 'replacement');
      await next.reload();
      await settings(next).waitFor();
      expect(
        await next.evaluate(
          () => localStorage.getItem('meza:federation') === null,
        ),
      ).toBe(true);
      expect(coldFrames.length).toBe(0);
    }
  });

test('only the explicit logout dismisses delivered notifications, not a peer detach', async ({
  page,
  context,
}) => {
  await context.addInitScript(() =>
    Object.defineProperty(navigator.serviceWorker, 'ready', {
      value: Promise.resolve({
        getNotifications: async () => [
          {
            close: () => {
              document.documentElement.dataset.dismissed = String(
                Number(document.documentElement.dataset.dismissed ?? 0) + 1,
              );
            },
          },
        ],
      }),
    }),
  );
  await context.routeWebSocket('**/*', () => {});
  await serveSpa(context, origin, (route, path) =>
    route.fulfill({ json: path.endsWith('/Register') ? account : {} }),
  );
  const closed = (tab: Page) =>
    tab.evaluate(() => Number(document.documentElement.dataset.dismissed ?? 0));
  await page.goto(origin);
  await register(page, 'person');
  await expect.poll(() => closed(page)).toBe(1);
  const peer = await context.newPage();
  await peer.goto(origin);
  await settings(peer).click();
  await peer.getByLabel('Log out').click();
  await expect.poll(() => closed(peer)).toBe(1);
  await page
    .getByRole('button', { name: 'Sign In', exact: true })
    .first()
    .waitFor();
  expect(await closed(page)).toBe(1);
});
