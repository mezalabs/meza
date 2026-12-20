/**
 * Journey 12: Messages that don't send
 *
 * A text message that fails stays above the composer, with its reply and
 * mention, until it is sent again or discarded, and never replaces what was
 * typed since. One the server stored without its answer arriving is not
 * posted twice.
 *
 * Depends on the actors setup project (alice and bob share Test Server).
 */

import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { createContext } from './helpers';

const SERVER = 'Test Server';
const CHANNEL = 'general';
const SEND = '**/meza.v1.ChatService/SendMessage';

test('Journey 12: Messages that do not send', async ({ browser }) => {
  const { context: aliceCtx, page } = await createContext(browser, 'alice');
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );
  // While set, alice's gateway delivers nothing.
  let muted = false;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (!muted) ws.send(message);
    });
  });
  const alice = new ChannelPage(page);
  const bob = new ChannelPage(bobPage);
  await alice.goto(SERVER, CHANNEL);
  await bob.goto(SERVER, CHANNEL);
  const unsent = page.getByTestId('unsent-message');
  const retry = (text: string) =>
    unsent
      .filter({ hasText: text })
      .getByRole('button', { name: 'Retry' })
      .click();
  const tag = `Unsent${Date.now()}`;

  await test.step('offline: each message stays, in its channel', async () => {
    await bob.sendMessage(`${tag} question`);
    await alice.expectMessage(`${tag} question`);
    await page.route(SEND, (r) => r.abort('internetdisconnected'));

    await alice.clickReply(`${tag} question`);
    await alice.composer.pressSequentially('@');
    await page.locator('.absolute.z-50').getByText(/bob/i).first().click();
    await alice.composer.pressSequentially(` ${tag} answer`);
    await alice.composer.press('Enter');
    await alice.sendMessage(`${tag} second`);
    await alice.composer.fill(`${tag} typed since`);

    await expect(unsent).toHaveCount(2);
    await expect(unsent.first()).toContainText(`${tag} answer`);
    await expect(unsent.first()).toContainText('Replying to');
    await expect(unsent.last()).toContainText(`${tag} second`);
    // They take room from the list, which stays at its newest message.
    await expect(alice.messageLocator(`${tag} question`)).toBeInViewport();
    await expect(alice.composer).toContainText(`${tag} typed since`);
  });

  await test.step('one that fails after leaving waits in its channel', async () => {
    await page.unroute(SEND);
    await page.route(SEND, async (r) => {
      await new Promise((done) => setTimeout(done, 1_500));
      await r.abort('internetdisconnected');
    });
    await alice.composer.press('Enter');
    await alice.selectChannel('private');
    await expect(
      page.getByText('Your message in #general wasn’t sent.'),
    ).toBeVisible();
    await expect(unsent).toHaveCount(0);
    await alice.selectChannel(CHANNEL);
    await expect(unsent).toHaveCount(3);
    await alice.composer.fill(`${tag} typed since`);
  });

  await test.step('Retry sends it as it was, with its reply', async () => {
    await page.unroute(SEND);
    await retry(`${tag} answer`);
    await expect(unsent).toHaveCount(2);
    const row = bobPage
      .locator('[data-message-id]')
      .filter({ hasText: `${tag} answer` });
    await expect(row).toContainText(`${tag} question`);
    await expect(row).toContainText(/@\S*bob/i);
    await expect(alice.composer).toContainText(`${tag} typed since`);
  });

  await test.step('Discard drops it', async () => {
    for (const left of [1, 0]) {
      await unsent.first().getByRole('button', { name: 'Discard' }).click();
      await expect(unsent).toHaveCount(left);
    }
  });

  await test.step('Retry does not post a stored message twice', async () => {
    muted = true;
    await page.route(SEND, async (r) => {
      await r.fetch();
      await r.abort('connectionreset');
    });
    await alice.sendMessage(`${tag} stored`);
    await expect(unsent).toHaveCount(1);
    await bob.expectMessage(`${tag} stored`);
    await page.unroute(SEND);

    await retry(`${tag} stored`);
    await expect(unsent).toHaveCount(0);
    await alice.expectMessage(`${tag} stored`);
    await alice.sendMessage(`${tag} last`);
    await bob.expectMessage(`${tag} last`);
    for (const user of [alice, bob]) {
      await expect(user.messageLocator(`${tag} stored`)).toHaveCount(1);
    }
  });

  await aliceCtx.close();
  await bobCtx.close();
});
