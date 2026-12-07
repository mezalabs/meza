/**
 * Journey 3: Moderation & Privacy
 *
 * Tests role management, private channels, moderation (delete others' messages),
 * DMs, message requests (via charlie), and user blocking.
 *
 * Depends on the actors setup project (setup/actors.setup.ts: alice, bob, charlie registered; server exists).
 */

import { expect, test } from '../fixtures';
import { TEST_SERVER } from '../helpers/auth';
import { ChannelPage } from '../pages/ChannelPage';
import { DMPage } from '../pages/DMPage';
import { openApp } from '../pages/Shell';
import { chapter, createContext, reportFailures, softStep } from './helpers';

const SERVER = TEST_SERVER;
const ts = () => `${Date.now()}`;

test('Journey 3: Moderation & Privacy', async ({ browser }, testInfo) => {
  test.setTimeout(180_000);

  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );

  const alice = new ChannelPage(alicePage);
  const bob = new ChannelPage(bobPage);

  // ---- Chapter: Roles ----
  await chapter(alicePage, testInfo, 'Roles', async () => {
    await openApp(alicePage);
    await alice.selectServer(SERVER);
    await alicePage.getByLabel('Server settings').click();
    await alicePage.getByRole('button', { name: 'Roles' }).click();

    // Verify roles created in Journey 1 exist
    await expect(
      alicePage.getByText('Admin', { exact: true }).first(),
    ).toBeVisible();
    await expect(alicePage.getByText('Moderator').first()).toBeVisible();

    // Navigate back
    await alice.selectServer(SERVER);
  });

  // ---- Chapter: Private Channels ----
  await chapter(bobPage, testInfo, 'Private Channels', async () => {
    await openApp(bobPage);
    await bob.selectServer(SERVER);

    // Bob should NOT see #private channel (not a member)
    const channelNav = bobPage.locator('nav[aria-label="Channels"]');
    await expect(
      channelNav
        .locator('[data-channel-type="private"]')
        .filter({ hasText: 'private' }),
    ).not.toBeVisible();

    // Alice should see #private channel (owner)
    await openApp(alicePage);
    await alice.selectServer(SERVER);
    const aliceNav = alicePage.locator('nav[aria-label="Channels"]');
    await expect(
      aliceNav
        .locator('[data-channel-type="private"]')
        .filter({ hasText: 'private' }),
    ).toBeVisible();
  });

  // ---- Chapter: Moderation Actions ----
  await chapter(alicePage, testInfo, 'Moderation Actions', async () => {
    await alice.selectChannel('general');
    await bob.selectChannel('general');

    // Verify system messages from Journey 1 persisted and render correctly
    await softStep(
      alicePage,
      testInfo,
      'System messages persist across sessions',
      async () => {
        await alice.expectSystemMessage(/joined.*server/i);
      },
    );

    // Bob sends a message, alice deletes it (owner privilege)
    const modMsg = `mod-test ${ts()}`;
    await bob.sendMessage(modMsg);
    await alice.expectMessage(modMsg);
    await alice.deleteMessage(modMsg);
    await alice.expectNoMessage(modMsg);
  });

  // ---- Chapter: DMs ----
  await chapter(alicePage, testInfo, 'DMs', async () => {
    // Alice opens member list and starts DM with bob
    await alicePage.getByLabel('Show members').click();
    await alicePage.getByText('e2e_bob').last().click({ button: 'right' });
    await alicePage.getByRole('menuitem', { name: 'Message' }).click();

    // Wait for DM view to load (aria-label changes from channel to DM placeholder)
    const dmComposer = alicePage.locator('main').getByRole('textbox');
    await expect(dmComposer.first()).toHaveAttribute(
      'aria-label',
      /Type a message|Setting up encryption|Encryption unavailable/,
    );

    // Wait for encryption to finish initializing (pending → ready)
    await expect(dmComposer.first()).not.toHaveAttribute(
      'aria-label',
      /Setting up encryption|Encryption unavailable/,
      { timeout: 30_000 },
    );

    // Alice sends a DM
    const dmMsg = `DM from alice ${ts()}`;
    await dmComposer.first().fill(dmMsg);
    await dmComposer.first().press('Enter');

    // Verify alice sees her own message (confirms send succeeded)
    await expect(alicePage.getByText(dmMsg)).toBeVisible();

    // Bob loads the app, opens his DMs and reads it. The DM list shows the
    // display name (e.g. "e2e_alice" or "Alice ..."), not the username.
    await openApp(bobPage);
    const bobInbox = new DMPage(bobPage);
    await bobInbox.openHome();
    await bobInbox.openConversation(/alice/i);
    await expect(bobInbox.main.getByText(dmMsg)).toBeVisible();
  });

  // ---- Chapter: Message Requests (charlie) ----
  // Charlie shares no server with anyone (Journey 1) and keeps the default DM
  // privacy, message_requests, so a DM to him from a non-friend starts as a
  // request. The only way to reach a user you share no server with is their
  // profile, so Charlie sends friend requests and Alice and Bob message him
  // from his profile on the request. He accepts Alice's and declines Bob's.
  // Needs a fresh stack (task test:e2e wipes one): on a rerun the DMs already
  // exist and are no longer requests.
  const { context: charlieCtx, page: charliePage } = await createContext(
    browser,
    'charlie',
  );
  const charlie = new DMPage(charliePage);
  const aliceDMs = new DMPage(alicePage);
  const bobDMs = new DMPage(bobPage);

  await chapter(charliePage, testInfo, 'Message Requests', async () => {
    await openApp(charliePage);
    await charlie.openHome();
    for (const username of ['e2e_alice', 'e2e_bob']) {
      await charlie.sendFriendRequest(username);
    }

    // Alice and Bob each message Charlie from his profile. The DM is a
    // request: it reaches them as the sender, encrypted, but not Charlie's
    // conversation list.
    const fromAlice = `Request from alice ${ts()}`;
    const fromBob = `Request from bob ${ts()}`;
    for (const [sender, page, text] of [
      [aliceDMs, alicePage, fromAlice],
      [bobDMs, bobPage, fromBob],
    ] as const) {
      await openApp(page);
      await sender.openHome();
      await sender.messageFromFriendRequest('e2e_charlie');
      // Leave no friendship behind: accepting would turn the DM active.
      await sender.declineFriendRequest('e2e_charlie');
      await sender.openConversation(/charlie/i);
      await sender.send(text);
    }

    await expect(charlie.requestsButton).toContainText('2');
    await expect(charlie.conversations.getByText(/alice|bob/i)).toHaveCount(0);

    // Accept Alice's: the DM opens and her message decrypts for Charlie.
    await charlie.openRequest('e2e_alice');
    await charliePage
      .getByRole('button', { name: 'Accept', exact: true })
      .click();
    await charlie.waitForEncryption();
    await expect(
      charliePage.locator('main').getByText(fromAlice),
    ).toBeVisible();
    await expect(
      charlie.conversations.getByText(/alice/i).first(),
    ).toBeVisible();

    // Accepted means Charlie can reply, and Alice reads it.
    const reply = `Charlie accepts ${ts()}`;
    await charlie.send(reply);
    await expect(alicePage.locator('main').getByText(reply)).toBeVisible();

    // Decline Bob's: it leaves the requests and never becomes a conversation.
    await expect(charlie.requestsButton).toContainText('1');
    await charlie.openRequest('e2e_bob');
    await charliePage
      .getByRole('button', { name: 'Decline', exact: true })
      .click();
    await expect(charlie.requestsButton).toHaveCount(0);
    await expect(
      charliePage.locator('main').getByText('No pending requests'),
    ).toBeVisible();
    await expect(charlie.conversations.getByText(/bob/i)).toHaveCount(0);
    await expect(charliePage.getByText(fromBob)).toHaveCount(0);
  });

  await charlieCtx.close();
  await aliceCtx.close();
  await bobCtx.close();
  reportFailures();
});
