/**
 * Journey 1: Setup
 *
 * The actors setup project (setup/actors.setup.ts) registers alice, bob and
 * charlie and builds Test Server before any journey runs. This journey checks
 * what it built, as alice sees it, and the sign-up form's validation:
 * - Sign-up rejects an invalid email, a short password and mismatched
 *   passwords
 * - Test Server has #general, #voice and #private, and alice (owner) can
 *   open its settings, where the Admin and Moderator roles exist
 * - Bob's join shows as a system message, and bob is in the member list
 */

import { expect, test } from '../fixtures';
import { TEST_SERVER } from '../helpers/auth';
import { AuthPage } from '../pages/AuthPage';
import { ChannelPage } from '../pages/ChannelPage';
import { channelItem, serverButton } from '../pages/Shell';
import {
  chapter,
  createContext,
  createFreshContext,
  reportFailures,
  softStep,
} from './helpers';

/** Never registered: each attempt below must fail validation. */
const REJECTED = {
  email: 'e2e_rejected@test.local',
  username: 'e2e_rejected',
  password: 'testpass123',
};

test('Journey 1: Setup', async ({ browser }, testInfo) => {
  // ---- Chapter: Sign-up validation ----
  const { context: guestCtx, page: guestPage } = await createFreshContext(
    browser,
    'guest',
  );
  const auth = new AuthPage(guestPage);

  await chapter(guestPage, testInfo, 'Sign-up validation', async () => {
    await softStep(
      guestPage,
      testInfo,
      'Registration with invalid email',
      async () => {
        await auth.goto();
        await auth.register('not-an-email', REJECTED.username, 'testpass123');
        await auth.expectError('valid email');
      },
    );

    await softStep(
      guestPage,
      testInfo,
      'Registration with short password',
      async () => {
        await auth.goto();
        await auth.register(REJECTED.email, REJECTED.username, 'short');
        await auth.expectError('8 characters');
      },
    );

    await softStep(
      guestPage,
      testInfo,
      'Registration with mismatched passwords',
      async () => {
        await auth.goto();
        await auth.switchToSignUp();
        await auth.emailInput.fill(REJECTED.email);
        await auth.usernameInput.fill(REJECTED.username);
        await auth.passwordInput.fill('testpass123');
        await auth.confirmPasswordInput.fill('different123');
        await auth.createAccountButton.click();
        await auth.expectError('match');
      },
    );
  });
  await guestCtx.close();

  // ---- Chapter: Test Server as alice sees it ----
  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  const alice = new ChannelPage(alicePage);

  await chapter(alicePage, testInfo, 'Test Server', async () => {
    await alice.goto(TEST_SERVER, 'general');
    await expect(channelItem(alicePage, 'voice')).toHaveAttribute(
      'data-channel-type',
      'voice',
    );
    await expect(channelItem(alicePage, 'private')).toHaveAttribute(
      'data-channel-type',
      'private',
    );

    // Owner: server settings open, with the roles setup created.
    await alicePage.getByLabel('Server settings').click();
    await expect(
      alicePage.getByRole('heading', { name: /Server Settings/i }),
    ).toBeVisible();
    await alicePage.getByRole('button', { name: 'Roles' }).click();
    for (const role of ['Admin', 'Moderator']) {
      await expect(
        alicePage.getByText(role, { exact: true }).first(),
      ).toBeVisible();
    }
    await serverButton(alicePage, TEST_SERVER).click();
  });

  // ---- Chapter: Bob is a member ----
  await chapter(alicePage, testInfo, 'Bob is a member', async () => {
    await alice.selectChannel('general');

    await softStep(
      alicePage,
      testInfo,
      'Join system message visible',
      async () => {
        await expect(
          alice.messageList.getByText(/e2e_bob.*joined|joined.*server/i),
        ).toBeVisible();
      },
    );

    await alicePage.getByLabel('Show members').click();
    await expect(alicePage.getByText('e2e_bob').last()).toBeVisible();
  });

  await aliceCtx.close();
  reportFailures();
});
