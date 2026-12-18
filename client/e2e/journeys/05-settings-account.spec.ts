/**
 * Journey 5: Settings & Account
 *
 * Tests user settings, profile editing, server settings, channel management,
 * session management, and account recovery. Session management and recovery
 * use a user this journey registers, so alice's saved session survives them.
 *
 * Depends on the actors setup project (setup/actors.setup.ts: alice registered, server + channels exist).
 */

import { expect, test } from '../fixtures';
import { oneOffUser, TEST_SERVER } from '../helpers/auth';
import { AuthPage } from '../pages/AuthPage';
import { ChannelPage } from '../pages/ChannelPage';
import {
  createServer,
  logOut,
  openApp,
  reloadApp,
  serverButton,
  settingsButton,
} from '../pages/Shell';
import {
  chapter,
  createContext,
  createFreshContext,
  reportFailures,
} from './helpers';

const SERVER = TEST_SERVER;
const ts = () => `${Date.now()}`;

test('Journey 5: Settings & Account', async ({ browser }, testInfo) => {
  test.setTimeout(300_000); // Recovery crypto is expensive

  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );

  const alice = new ChannelPage(alicePage);

  await openApp(alicePage);

  // ---- Chapter: User Settings ----
  await chapter(alicePage, testInfo, 'User Settings', async () => {
    await settingsButton(alicePage).click();

    // Verify main sections exist
    await expect(
      alicePage.getByRole('button', { name: 'My Account' }),
    ).toBeVisible();
    await expect(
      alicePage.getByRole('button', { name: 'Appearance' }),
    ).toBeVisible();
    await expect(
      alicePage.getByRole('button', { name: 'Voice & Audio' }),
    ).toBeVisible();

    // Navigate back
    await alice.selectServer(SERVER);
  });

  // ---- Chapter: Profile ----
  await chapter(alicePage, testInfo, 'Profile', async () => {
    await alicePage.getByLabel('View profile').click();
    await expect(
      alicePage.getByRole('button', { name: 'Edit Profile' }).first(),
    ).toBeVisible();
    await alicePage
      .getByRole('button', { name: 'Edit Profile' })
      .first()
      .click();

    const displayName = `Alice ${ts()}`;
    await alicePage.locator('#profile-display-name').fill(displayName);
    await alicePage.locator('#profile-bio').fill('E2E test bio');
    await alicePage.getByRole('button', { name: 'Save' }).click();
    await expect(
      alicePage.locator('main').getByText(displayName),
    ).toBeVisible();
  });

  // ---- Chapter: Server Settings ----
  await chapter(alicePage, testInfo, 'Server Settings', async () => {
    await alice.selectServer(SERVER);
    await alicePage.getByLabel('Server settings').click();

    await expect(
      alicePage.getByRole('heading', { name: /Server Settings/i }),
    ).toBeVisible();
    await alicePage.getByRole('button', { name: 'Roles' }).click();
    await expect(
      alicePage.getByText('Admin', { exact: true }).first(),
    ).toBeVisible();

    await serverButton(alicePage, SERVER).click();
  });

  // ---- Chapter: Channel Management ----
  await chapter(alicePage, testInfo, 'Channel Management', async () => {
    const channelNav = alicePage.locator('nav[aria-label="Channels"]');

    // Channel Settings pane via right-click
    await channelNav.getByText('general').first().click({ button: 'right' });
    await alicePage.getByRole('menuitem', { name: 'Channel Settings' }).click();
    await expect(alicePage.locator('#channel-name')).toBeVisible();

    // Navigate back to the channel by clicking it in the sidebar
    await channelNav.getByText('general').first().click();

    // Create and delete a temporary channel
    await alicePage.getByLabel('Create text channel').click();
    await alicePage.getByPlaceholder('new-channel').fill('delete-me');
    await alicePage.getByRole('button', { name: 'Create' }).click();
    await expect(alicePage.getByRole('dialog')).not.toBeVisible();
    await expect(channelNav.getByText('delete-me').first()).toBeVisible();

    // Open channel settings for delete-me, then its Delete Channel page
    await channelNav.getByText('delete-me').first().click({ button: 'right' });
    await alicePage.getByRole('menuitem', { name: 'Channel Settings' }).click();
    await alicePage
      .locator('nav[aria-label="Channel settings sections"]')
      .getByRole('button', { name: 'Delete Channel' })
      .click();
    // Confirm deletion by typing channel name
    await alicePage.locator('#confirm-delete').fill('delete-me');
    await alicePage
      .locator('form', { has: alicePage.locator('#confirm-delete') })
      .getByRole('button', { name: 'Delete Channel' })
      .click();
    await expect(channelNav.getByText('delete-me')).not.toBeVisible();
  });

  await aliceCtx.close();

  // Logging out revokes a session and recovery changes the password, so
  // these chapters use a user of their own: alice's saved session stays
  // valid for the journeys after this one.
  const erin = oneOffUser('erin');
  const { context: erinCtx, page: erinPage } = await createFreshContext(
    browser,
    'erin',
  );
  const auth = new AuthPage(erinPage);
  const erinView = new ChannelPage(erinPage);
  const erinServer = `Erin ${ts()}`;
  const beforeRecovery = `before recovery ${ts()}`;
  let recoveryPhrase = '';

  // ---- Chapter: Session Management ----
  await chapter(erinPage, testInfo, 'Session Management', async () => {
    await auth.goto();
    recoveryPhrase = await auth.registerAndConfirm(
      erin.email,
      erin.username,
      erin.password,
    );
    expect(recoveryPhrase.split(' ')).toHaveLength(12);

    // Something encrypted under erin's keys, for recovery to keep readable.
    await createServer(erinPage, erinServer);
    await erinView.sendMessage(beforeRecovery);
    await erinView.expectMessage(beforeRecovery);

    await logOut(erinPage);
    await auth.loginAndWait(erin.email, erin.password);

    // Refresh page → still logged in
    await reloadApp(erinPage);
  });

  // ---- Chapter: Account Recovery ----
  await chapter(erinPage, testInfo, 'Account Recovery', async () => {
    expect(recoveryPhrase.split(' ')).toHaveLength(12);
    await logOut(erinPage);
    await auth.switchToRecover();

    // Recover with correct phrase + new password
    const newPassword = 'recovered123';
    const newPhrase = await auth.recoverAccount(
      erin.email,
      recoveryPhrase,
      newPassword,
    );
    expect(newPhrase.split(' ')).toHaveLength(12);
    expect(newPhrase).not.toBe(recoveryPhrase);
    await expect(settingsButton(erinPage)).toBeVisible({ timeout: 60_000 });

    // Login with new password after logout
    await logOut(erinPage);
    await auth.loginAndWait(erin.email, newPassword);

    // Recovery kept erin's keys: her channel still decrypts and encrypts.
    await erinView.selectServer(erinServer);
    await erinView.selectChannel('general');
    await erinView.expectMessage(beforeRecovery);
    await erinView.expectNoRawJson();
    const afterRecovery = `after recovery ${ts()}`;
    await erinView.sendMessage(afterRecovery);
    await erinView.expectMessage(afterRecovery);
  });

  await erinCtx.close();
  reportFailures();
});
