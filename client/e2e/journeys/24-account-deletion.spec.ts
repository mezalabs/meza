/**
 * Journey 24: Account deletion
 *
 * A user who owns a server can't delete their account: Settings lists the
 * server with a way to hand it over. Once it is, they delete the account
 * with their username and password, and are signed out. Their messages stay
 * for the others, from "Deleted User", and the account can't sign in again.
 *
 * Uses a user of its own; alice (actors setup project) is the other member.
 */

import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { oneOffUser } from '../helpers/auth';
import { AuthPage } from '../pages/AuthPage';
import { ChannelPage } from '../pages/ChannelPage';
import {
  createInvite,
  createServer,
  joinServer,
  openApp,
  serverButton,
  settingsButton,
} from '../pages/Shell';
import { createContext, createFreshContext } from './helpers';

async function openDeleteAccount(page: Page) {
  await settingsButton(page).click();
  await page
    .getByRole('button', { name: 'Delete Account', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Delete Account' }),
  ).toBeVisible();
}

test('Journey 24: Account deletion', async ({ browser }) => {
  test.setTimeout(180_000);
  const dana = oneOffUser('dana');
  const { page: danaPage } = await createFreshContext(browser, 'dana');
  const { page: alicePage } = await createContext(browser, 'alice');
  const auth = new AuthPage(danaPage);
  const server = `Dana's ${Date.now()}`;
  const message = `before deletion ${Date.now()}`;

  await test.step('dana owns a server alice is in', async () => {
    await auth.goto();
    await auth.registerAndConfirm(dana.email, dana.username, dana.password);
    await createServer(danaPage, server);
    await new ChannelPage(danaPage).sendMessage(message);
    const invite = await createInvite(danaPage);
    await openApp(alicePage);
    await joinServer(alicePage, invite, server);
    const aliceView = new ChannelPage(alicePage);
    await aliceView.selectServer(server);
    await aliceView.selectChannel('general');
    await aliceView.expectMessage(message);
  });

  await test.step('owning it stands in the way, with a way out', async () => {
    await openDeleteAccount(danaPage);
    await expect(danaPage.getByText('You own a server.')).toBeVisible();
    await expect(danaPage.getByLabel('Your password')).toHaveCount(0);
    await danaPage
      .getByRole('button', { name: 'Transfer ownership', exact: true })
      .click();
    await expect(
      danaPage.getByRole('heading', { name: 'Transfer Ownership' }),
    ).toBeVisible();
    await danaPage.getByRole('button', { name: /^Transfer to / }).click();
    const dialog = danaPage.getByRole('dialog');
    await dialog.getByLabel('Your password').fill(dana.password);
    await dialog.getByRole('button', { name: 'Transfer ownership' }).click();
    await expect(dialog).toHaveCount(0);
  });

  await test.step('dana deletes the account and is signed out', async () => {
    await openDeleteAccount(danaPage);
    const remove = danaPage.getByRole('button', {
      name: 'Delete account',
      exact: true,
    });
    await danaPage.getByLabel(/to confirm/).fill(dana.username);
    await expect(remove).toBeDisabled(); // until the password is in
    await danaPage.getByLabel('Your password').fill('not my password');
    await remove.click();
    await expect(danaPage.getByRole('alert')).toHaveText('Incorrect password.');

    await danaPage.getByLabel('Your password').fill(dana.password);
    await remove.click();
    await auth.expectForm();
  });

  await test.step('alice keeps the messages, from Deleted User', async () => {
    const channel = new ChannelPage(alicePage);
    await channel.selectServer(server);
    await channel.selectChannel('general');
    await channel.expectMessage(message);
    await expect(
      alicePage.getByText('Deleted User', { exact: true }).first(),
    ).toBeVisible();
    // The server is alice's now, and still there.
    await expect(serverButton(alicePage, server)).toBeVisible();
  });

  await test.step('the account is gone for good', async () => {
    await auth.login(dana.email, dana.password);
    await auth.expectError('Invalid credentials');
  });
});
