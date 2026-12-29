/**
 * Journey 7: Offline Key Distribution
 *
 * Tests that keys are distributed when the inviter was offline during join
 * and comes back online. Validates the reconnect redistribution path.
 *
 * Scenario:
 * 1. Alice creates a server, sends a message, creates an invite
 * 2. Alice goes offline (gateway disconnect)
 * 3. Bob joins via the invite code
 * 4. Bob opens the channel — sees "You're almost there" (no keys)
 * 5. Alice comes back online (page reload)
 * 6. Bob's keys arrive — composer appears, messages decrypt
 *
 * Depends on the actors setup project (setup/actors.setup.ts: alice and bob registered with saved auth).
 */

import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import {
  channelItem,
  createInvite,
  createServer,
  joinServer,
  openApp,
} from '../pages/Shell';
import {
  chapter,
  coreUrl,
  createContext,
  createTextChannel,
  reportFailures,
} from './helpers';

const ts = () => `${Date.now()}`;

test('Journey 7: Offline Key Distribution', async ({ browser }, testInfo) => {
  test.setTimeout(120_000);

  // ---- Chapter 1: Alice creates a fresh server ----
  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );

  let inviteCode = '';
  const serverName = `Offline Test ${ts()}`;

  await chapter(
    alicePage,
    testInfo,
    'Alice creates server and sends message',
    async () => {
      await openApp(alicePage);
      // Ends in the new server's #general, ready to encrypt.
      await createServer(alicePage, serverName);
      const alice = new ChannelPage(alicePage);

      // Send a test message
      const msg = `Alice says hello ${ts()}`;
      await alice.sendMessage(msg);
      await alice.expectMessage(msg);

      // Create an invite (the code only: the link's fragment would carry
      // the key bundle secret, and this journey tests joining without it)
      inviteCode = await createInvite(alicePage);
    },
  );

  // ---- Chapter 2: Alice goes offline ----
  await chapter(alicePage, testInfo, 'Alice goes offline', async () => {
    // Simulate going offline by disconnecting the gateway WebSocket.
    // We do this by setting the browser to offline mode.
    await alicePage.context().setOffline(true);
  });

  // ---- Chapter 3: Bob joins while Alice is offline ----
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );

  await chapter(
    bobPage,
    testInfo,
    'Bob joins server while Alice is offline',
    async () => {
      await openApp(bobPage);
      await joinServer(bobPage, inviteCode, serverName);

      // Navigate to general channel
      const bobChannel = new ChannelPage(bobPage);
      await bobChannel.selectServer(serverName);
      // Click channel but DON'T use selectChannel (it expects a composer).
      // Bob has no keys yet so the composer won't appear.
      await channelItem(bobPage, 'general').click();

      // Bob should see the "You're almost there" status bar instead of the composer
      await expect(bobPage.getByText("You're almost there!")).toBeVisible();

      // Composer should NOT be visible (no keys yet)
      const composer = bobPage.getByRole('textbox', { name: /message #/i });
      await expect(composer).not.toBeVisible();
    },
  );

  // ---- Chapter 4: Alice comes back online — keys distributed ----
  await chapter(
    bobPage,
    testInfo,
    'Alice reconnects and keys arrive for Bob',
    async () => {
      // Bring Alice back online
      await alicePage.context().setOffline(false);

      // Wait for Alice's gateway to reconnect and redistribute keys.
      // Cooldown is 5s, so keys should arrive quickly after reconnect.
      const composer = bobPage.getByRole('textbox', { name: /message #/i });
      await expect(composer).toBeVisible();

      // The "You're almost there" bar should be gone
      await expect(bobPage.getByText("You're almost there!")).not.toBeVisible();

      // Bob should now be able to read Alice's message
      const bob = new ChannelPage(bobPage);
      await bob.expectMessage('Alice says hello');

      // Bob should be able to send a message
      const bobMsg = `Bob can send ${ts()}`;
      await bob.sendMessage(bobMsg);
      await bob.expectMessage(bobMsg);
    },
  );

  // Cleanup
  await aliceCtx.close();
  await bobCtx.close();

  // [E2EE] console errors fail the test through the e2eeConsole fixture.
  reportFailures();
});

test("Journey 7: A first key the server never took does not replace another member's", async ({
  browser,
  e2eeConsole,
}) => {
  test.setTimeout(120_000);
  e2eeConsole.allow(/Failed to provision key for new channel/);
  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );
  const server = `First key ${ts()}`;
  const channel = 'limited';
  const message = `Sent with bob's key ${ts()}`;

  await openApp(alicePage);
  await createServer(alicePage, server);
  const invite = await createInvite(alicePage);
  await openApp(bobPage);
  await joinServer(bobPage, invite, server);

  const ids =
    await test.step("alice's channel is made, its key is refused", async () => {
      const storing =
        /\/meza\.v1\.KeyService\/(StoreKeyEnvelopes|RotateChannelKey)$/;
      let refused = 0;
      await alicePage.route(storing, (route) => {
        refused++;
        return route.fulfill({ status: 429 });
      });
      // Not through the dialog, which opens the channel: that tries again.
      const made = await createTextChannel(alicePage, server, channel);
      expect(refused).toBeGreaterThan(0);
      await alicePage.unroute(storing);
      return made;
    });

  await test.step('bob makes the key and writes', async () => {
    // The channel can come too soon after joining to reach him live.
    await bobPage.evaluate(
      async ({ u, id }) => {
        await (await import(/* @vite-ignore */ u)).listChannels(id);
      },
      { u: await coreUrl(bobPage), id: ids.serverId },
    );
    const bob = new ChannelPage(bobPage);
    await bob.selectServer(server);
    await bob.selectChannel(channel);
    await bob.sendMessage(message);
    await bob.expectMessage(message);
  });

  await test.step('alice reconnects and reads it', async () => {
    // What a reconnect does for each channel whose key she holds. Really
    // reconnecting does it for all, and can run into the rate limit first.
    await alicePage.evaluate(
      async ({ u, id }) => {
        const core = await import(/* @vite-ignore */ u);
        await core.redistributeChannelKeys([id], { onlyNewRecipients: true });
      },
      { u: await coreUrl(alicePage), id: ids.channelId },
    );
    const alice = new ChannelPage(alicePage);
    await alice.selectServer(server);
    await alice.selectChannel(channel);
    await alice.expectMessage(message);
  });

  await test.step('bob reads it on a device that has to fetch the key', async () => {
    const { context, page } = await createContext(browser, 'bob');
    await openApp(page);
    const bob = new ChannelPage(page);
    await bob.selectServer(server);
    await bob.selectChannel(channel);
    await bob.expectMessage(message);
    await context.close();
  });

  await Promise.all([aliceCtx.close(), bobCtx.close()]);
});
