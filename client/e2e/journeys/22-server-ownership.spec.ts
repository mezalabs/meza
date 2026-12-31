/**
 * Journey 22: Server ownership
 *
 * An owner can't leave their server: they hand it to another member first,
 * and then can. Or they delete it, with its name and their password, and it
 * disappears for every member at once.
 *
 * Depends on the actors setup project (alice and bob signed up).
 */

import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { TEST_USERS } from '../helpers/auth';
import {
  createInvite,
  createServer,
  joinServer,
  openApp,
  serverButton,
} from '../pages/Shell';
import { createContext } from './helpers';

/** Open the selected server's settings on a page of its nav. */
async function openSettingsPage(page: Page, label: string) {
  await page
    .getByRole('button', { name: 'Server settings', exact: true })
    .click();
  await page
    .locator('nav[aria-label="Server settings sections"]')
    .getByText(label, { exact: true })
    .click();
  await expect(page.getByRole('heading', { name: label })).toBeVisible();
}

test('Journey 22: Server ownership', async ({ browser }) => {
  test.setTimeout(180_000);
  const { page: alicePage } = await createContext(browser, 'alice');
  const { page: bobPage } = await createContext(browser, 'bob');
  await openApp(alicePage);
  await openApp(bobPage);

  /** A new server of alice's, with bob in it, selected on both pages. */
  async function sharedServer(name: string) {
    await createServer(alicePage, name);
    const invite = await createInvite(alicePage);
    await joinServer(bobPage, invite, name);
    await expect(serverButton(bobPage, name)).toBeVisible();
  }

  await test.step('the owner transfers the server, then leaves', async () => {
    const server = `Handed over ${Date.now()}`;
    await sharedServer(server);

    // Leave explains why the owner can't, and leads to the way out.
    await openSettingsPage(alicePage, 'Leave Server');
    await expect(alicePage.getByText(/so you can’t leave it/)).toBeVisible();
    await alicePage
      .getByRole('button', { name: 'Transfer ownership', exact: true })
      .click();
    await expect(
      alicePage.getByRole('heading', { name: 'Transfer Ownership' }),
    ).toBeVisible();

    await alicePage.getByRole('button', { name: /^Transfer to / }).click();
    const dialog = alicePage.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: 'Transfer ownership' });
    await expect(confirm).toBeDisabled(); // until the password is in
    await dialog.getByLabel('Your password').fill('not my password');
    await confirm.click();
    await expect(dialog.getByRole('alert')).toHaveText('Incorrect password.');
    await dialog.getByLabel('Your password').fill(TEST_USERS.alice.password);
    await confirm.click();
    await expect(dialog).toHaveCount(0);

    // Bob is the owner now, without reloading: the owner's pages are his.
    await serverButton(bobPage, server).click();
    await bobPage
      .getByRole('button', { name: 'Server settings', exact: true })
      .click();
    await expect(
      bobPage
        .locator('nav[aria-label="Server settings sections"]')
        .getByText('Delete Server', { exact: true }),
    ).toBeVisible();

    // And alice may leave.
    await openSettingsPage(alicePage, 'Leave Server');
    await alicePage
      .getByRole('button', { name: `Leave ${server}`, exact: true })
      .click();
    await alicePage
      .getByRole('dialog')
      .getByRole('button', { name: 'Leave server' })
      .click();
    await expect(serverButton(alicePage, server)).toHaveCount(0);
    await expect(serverButton(bobPage, server)).toBeVisible();
  });

  await test.step('the owner deletes the server, and it goes for everyone', async () => {
    const server = `Deleted ${Date.now()}`;
    await sharedServer(server);
    await serverButton(bobPage, server).click();

    await serverButton(alicePage, server).click();
    await openSettingsPage(alicePage, 'Delete Server');
    const remove = alicePage.getByRole('button', {
      name: 'Delete server',
      exact: true,
    });
    await alicePage.getByLabel(/to confirm/).fill(server);
    await expect(remove).toBeDisabled(); // until the password is in
    await alicePage.getByLabel('Your password').fill(TEST_USERS.alice.password);
    await remove.click();

    await expect(serverButton(alicePage, server)).toHaveCount(0);
    // Bob, looking at it, sees it go without reloading.
    await expect(serverButton(bobPage, server)).toHaveCount(0);
  });
});
