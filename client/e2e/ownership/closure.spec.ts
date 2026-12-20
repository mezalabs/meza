import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import {
  ignoreStorageEvents,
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
      .fill('changed synthetic fixture');
    await page
      .getByPlaceholder('Confirm new password', { exact: true })
      .fill('changed synthetic fixture');
    page.on('dialog', async (d) => {
      guidance =
        d.message() ===
        'The password change succeeded. To get a recovery phrase, sign in to the original account with the new password, then choose Settings → Password & Recovery → Get New Recovery Phrase. The old phrase no longer works.';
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
      await page.getByText('Your new password is active').waitFor();
      // The fixture's empty reply is that of a server that signs nobody out.
      await page.getByText('Your other devices are still signed in.').waitFor();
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

test.describe('base recovery across actual host origins', () => {
  test.use({ ignoreHTTPSErrors: true }); // ephemeral httptest TLS certificates
  test('verifies two memberships through reload; incompatible host never spends', async ({
    page,
    context,
  }) => {
    test.setTimeout(150_000);
    const dir = await mkdtemp(join(tmpdir(), 'meza-federation-test-'));
    const root = resolve(import.meta.dirname, '../../..');
    const hostTest = promisify(execFile)(
      'go',
      ['test', '-count=1', '-run', '^TestRecoveryBrowserHosts$', './cmd/chat'],
      {
        cwd: join(root, 'server'),
        env: {
          ...process.env,
          MEZA_TEST_RECOVERY_DIR: dir,
          MEZA_TEST_WEB_DIST: join(root, 'client/packages/web/dist'),
        },
        timeout: 140_000,
      },
    ).then(
      () => null,
      (e) => e as Error,
    );
    try {
      await expect
        .poll(
          async () =>
            readFile(join(dir, 'ready'), 'utf8').then(
              () => true,
              () => false,
            ),
          { timeout: 60_000 },
        )
        .toBe(true);
      const { home, hosts, frames } = JSON.parse(
        await readFile(join(dir, 'ready'), 'utf8'),
      ) as { home: string; hosts: string[]; frames: string[] };
      const identifies = [0, 0, 0];
      let unknown = 0;
      // HTTP is NOT routed or fulfilled in Playwright. Only count the expected
      // IDENTIFY frames; never put raw frames/authorization in test output.
      await context.routeWebSocket('**/*', (ws) => {
        const origin = new URL(ws.url()).origin.replace('wss:', 'https:');
        const idx = hosts.indexOf(origin);
        if (idx < 0) return;
        ws.onMessage((f) => {
          if (!Buffer.isBuffer(f) || f[0] !== 8 || f[1] !== 4) return; // Not an IDENTIFY (e.g. heartbeat).
          if (createHash('sha256').update(f).digest('hex') === frames[idx])
            identifies[idx]++;
          else unknown++;
        });
      });
      await page.goto(home);
      await register(page, 'person');
      for (const i of [2, 0, 1]) {
        await page
          .getByRole('button', { name: 'Join server', exact: true })
          .click();
        await page
          .getByText('Recover a pre-upgrade membership', { exact: true })
          .click();
        for (const host of hosts)
          expect(await page.getByText(host, { exact: true }).count()).toBe(0);
        await page.getByLabel('Known server origin').fill(hosts[i]);
        await page.getByRole('button', { name: 'Verify membership' }).click();
        if (i === 2) {
          await page.getByText(/Could not verify this membership/).waitFor();
          await page
            .getByRole('button', { name: 'Cancel', exact: true })
            .click();
          expect(identifies).toEqual([0, 0, 0]);
        } else await expect.poll(() => identifies[i]).toBe(1);
      }
      await page.reload();
      await settings(page).waitFor();
      await expect.poll(() => [...identifies]).toEqual([2, 2, 0]);
      expect(unknown).toBe(0);
      expect(
        await page.evaluate((old) => {
          const raw = JSON.parse(
            localStorage.getItem('meza:federation') ?? '{}',
          );
          return (
            Object.keys(raw.state.spokes).length === 1 &&
            !!raw.state.spokes[old]?.refreshToken
          );
        }, hosts[2]),
      ).toBe(true);
    } finally {
      await writeFile(join(dir, 'done'), '');
      await hostTest;
      await rm(dir, { recursive: true, force: true });
    }
    const err = await hostTest;
    if (err) throw err;
  });
});
