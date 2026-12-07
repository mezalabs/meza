/**
 * Actors setup project: the world every journey starts from.
 *
 * - alice, bob and charlie register, and each one's session is saved to
 *   `.auth/<name>.json` (+ `-session.json`) for createContext()
 * - alice builds Test Server: #general, a #voice channel, a #private
 *   channel, and Admin and Moderator roles
 * - bob joins Test Server through an invite; charlie stays serverless (for
 *   message requests)
 *
 * The tests run in order and stop at the first failure. Playwright then runs
 * no journey (they depend on this project), so a failed registration shows
 * up here rather than as a sign-up screen in a later journey.
 */

import type { Browser } from '@playwright/test';
import { expect, test as setup } from '../fixtures';
import { TEST_SERVER, TEST_USERS, type TestUserName } from '../helpers/auth';
import {
  createContext,
  createFreshContext,
  saveAuth,
} from '../journeys/helpers';
import { AuthPage } from '../pages/AuthPage';
import { ChannelPage } from '../pages/ChannelPage';
import {
  channelItem,
  createInvite,
  createServer,
  joinServer,
  openApp,
} from '../pages/Shell';

setup.describe.configure({ mode: 'serial' });

async function register(browser: Browser, name: TestUserName) {
  const { context, page } = await createFreshContext(browser, name);
  const user = TEST_USERS[name];
  const auth = new AuthPage(page);
  await auth.goto();
  const phrase = await auth.registerAndConfirm(
    user.email,
    user.username,
    user.password,
  );
  expect(phrase.split(' ')).toHaveLength(12);
  await saveAuth(context, name);
  await context.close();
}

for (const name of ['alice', 'bob', 'charlie'] as const) {
  setup(`register ${name}`, async ({ browser }) => {
    await register(browser, name);
  });
}

// One test: alice stays online while bob joins, so her client hands him the
// channel keys at once. (Journey 7 covers joining while the owner is away.)
setup('alice builds Test Server and bob joins it', async ({ browser }) => {
  const { context: aliceCtx, page } = await createContext(browser, 'alice');
  await openApp(page);
  await createServer(page, TEST_SERVER);

  for (const channel of ['voice', 'private'] as const) {
    await page.getByLabel('Create text channel').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByPlaceholder('new-channel').fill(channel);
    // The radio and checkbox are sr-only; their labels carry the click.
    if (channel === 'voice') {
      await dialog.getByText('Voice', { exact: true }).click();
      await expect(dialog.getByRole('radio', { name: 'Voice' })).toBeChecked();
    } else {
      await dialog.getByText('Private Channel', { exact: true }).click();
      await expect(dialog.getByRole('checkbox')).toBeChecked();
    }
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(channelItem(page, channel)).toHaveAttribute(
      'data-channel-type',
      channel,
    );
  }

  await page.getByLabel('Server settings').click();
  await page.getByRole('button', { name: 'Roles' }).click();
  for (const role of ['Admin', 'Moderator']) {
    await page.getByRole('button', { name: 'Create Role' }).click();
    await page.getByPlaceholder('Role name').fill(role);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page.getByText(role, { exact: true }).first()).toBeVisible();
  }

  const alice = new ChannelPage(page);
  await alice.selectServer(TEST_SERVER);
  await alice.selectChannel('general');
  const inviteCode = await createInvite(page);

  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );
  await openApp(bobPage);
  await joinServer(bobPage, inviteCode, TEST_SERVER);
  // Joined and keyed: bob can open #general and encrypt in it.
  const bob = new ChannelPage(bobPage);
  await bob.selectServer(TEST_SERVER);
  await bob.selectChannel('general');

  await bobCtx.close();
  await aliceCtx.close();
});
