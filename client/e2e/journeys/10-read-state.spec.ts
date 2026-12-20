/**
 * Journey 10: Read State
 *
 * A join message leaves a channel unread; opening the channel or choosing
 * Mark as Read clears it for good, also when a message after it was deleted.
 * Unread messages show as a circle and mentions as a number, on the channel
 * and on its server, also for what arrived while away; reading the channel
 * clears both on every device.
 *
 * Depends on the actors setup project (alice and bob in Test Server, charlie
 * in no server).
 */

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { TEST_SERVER } from '../helpers/auth';
import { ChannelPage } from '../pages/ChannelPage';
import {
  channelItem,
  createInvite,
  joinServer,
  openApp,
  reloadApp,
  serverButton,
} from '../pages/Shell';
import { createContext } from './helpers';

const ACK = '/meza.v1.ChatService/AckMessage';

/** The circle for unread messages, or the number of mentions. */
const ANY_MARK = /^Unread messages$|^\d+ mentions?$/;

function unreadMark(
  page: Page,
  channel: string,
  label: string | RegExp = ANY_MARK,
): Locator {
  return channelItem(page, channel).getByLabel(label, { exact: true });
}

/** A server icon is described by its mark or, without one, by its title. */
async function expectServerMark(page: Page, server: string, label: string) {
  await expect(serverButton(page, server)).toHaveAccessibleDescription(label);
}

/** Run `act`, which marks something read, and wait for the server's answer. */
async function acknowledged(page: Page, act: () => Promise<void>) {
  const acked = page.waitForResponse(
    (res) => new URL(res.url()).pathname === ACK,
  );
  await act();
  expect((await acked).ok()).toBe(true);
}

/** Stays clear: the server's own count follows each acknowledgement. */
async function expectStaysRead(page: Page, channel: string) {
  await page.waitForTimeout(1_500);
  await expect(unreadMark(page, channel)).toHaveCount(0);
}

test('Journey 10: Read state after a join message', async ({ browser }) => {
  test.setTimeout(180_000);
  const { context: aliceCtx, page: alicePage } = await createContext(
    browser,
    'alice',
  );
  const { context: bobCtx, page: bobPage } = await createContext(
    browser,
    'bob',
  );
  const { context: charlieCtx, page: charliePage } = await createContext(
    browser,
    'charlie',
  );
  const alice = new ChannelPage(alicePage);
  const bob = new ChannelPage(bobPage);

  // Alice has read #general and moves on to a channel of her own.
  await alice.goto(TEST_SERVER, 'general');
  await bob.goto(TEST_SERVER, 'general');
  await alice.sendMessage(`Before the join ${Date.now()}`);
  const invite = await createInvite(alicePage);
  const elsewhere = `read-state-${Date.now()}`;
  await alicePage.getByLabel('Create text channel').click();
  const dialog = alicePage.getByRole('dialog');
  await dialog.getByPlaceholder('new-channel').fill(elsewhere);
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await alice.selectChannel(elsewhere);
  await expect(unreadMark(alicePage, 'general')).toHaveCount(0);

  // Charlie joins, then bob sends a message and deletes it: the join message
  // is the last one anybody can see.
  await openApp(charliePage);
  await joinServer(charliePage, invite, TEST_SERVER);
  await bob.expectSystemMessage(/charlie joined the server/);
  await expect(unreadMark(alicePage, 'general')).toBeVisible();
  const gone = `Gone ${Date.now()}`;
  await bob.sendMessage(gone);
  await bob.expectMessage(gone);
  await bob.deleteMessage(gone);
  await bob.expectNoMessage(gone);

  await test.step('Mark as Read clears it', async () => {
    await channelItem(alicePage, 'general').click({ button: 'right' });
    await acknowledged(alicePage, () =>
      alicePage.getByRole('menuitem', { name: 'Mark as Read' }).click(),
    );
    await expectStaysRead(alicePage, 'general');
  });

  await test.step('a reload keeps it clear', async () => {
    // Reloading opens the first channel, #general, so look before it can
    // acknowledge anything again.
    await alicePage.route(`**${ACK}`, (route) => route.abort());
    await reloadApp(alicePage);
    await expectStaysRead(alicePage, 'general');
    await alicePage.unroute(`**${ACK}`);
  });

  await test.step('opening the channel clears it', async () => {
    await alice.selectChannel(elsewhere);
    const seen = `Seen ${Date.now()}`;
    const deleted = `Gone too ${Date.now()}`;
    await bob.sendMessage(seen);
    await bob.expectMessage(seen);
    await bob.sendMessage(deleted);
    await bob.expectMessage(deleted);
    await bob.deleteMessage(deleted);
    await bob.expectNoMessage(deleted);
    await expect(unreadMark(alicePage, 'general')).toBeVisible();
    await acknowledged(alicePage, () => alice.selectChannel('general'));
    await alice.expectMessage(seen);
    await alice.selectChannel(elsewhere);
    await expectStaysRead(alicePage, 'general');
  });

  await test.step('Mark as Read works on a channel not opened since loading', async () => {
    // A message of her own gives alice a read marker here.
    await acknowledged(alicePage, () =>
      alice.sendMessage(`Mine ${Date.now()}`),
    );
    await alicePage.goto('about:blank');
    const missed = `Missed ${Date.now()}`;
    await bob.selectChannel(elsewhere);
    await bob.sendMessage(missed);
    await bob.expectMessage(missed);

    await openApp(alicePage);
    await expect(unreadMark(alicePage, elsewhere)).toBeVisible();
    await channelItem(alicePage, elsewhere).click({ button: 'right' });
    await acknowledged(alicePage, () =>
      alicePage.getByRole('menuitem', { name: 'Mark as Read' }).click(),
    );
    await expectStaysRead(alicePage, elsewhere);
    await reloadApp(alicePage);
    await expectStaysRead(alicePage, elsewhere);
  });

  await test.step('a message is a circle and a mention a number, also after a reload', async () => {
    await alicePage.goto('about:blank');
    await bob.sendMessage(`Anyone here? ${Date.now()}`);
    await openApp(alicePage);
    const circle = unreadMark(alicePage, elsewhere, 'Unread messages');
    await expect(circle).toBeVisible();
    await expect(circle).toHaveText('');
    await expectServerMark(alicePage, TEST_SERVER, 'Unread messages');

    await alicePage.goto('about:blank');
    await bob.mention('alice', `Look at this ${Date.now()}`);
    await openApp(alicePage);
    await expect(unreadMark(alicePage, elsewhere, '1 mention')).toHaveText('1');
    await expectServerMark(alicePage, TEST_SERVER, '1 mention');

    // One that arrives now adds to it.
    await bob.mention('alice', `And at this ${Date.now()}`);
    await expect(unreadMark(alicePage, elsewhere, '2 mentions')).toBeVisible();
    await expectServerMark(alicePage, TEST_SERVER, '2 mentions');
  });

  await test.step('reading it clears the mentions here, on another device and after a reload', async () => {
    const { context: otherCtx, page: otherPage } = await createContext(
      browser,
      'alice',
    );
    await openApp(otherPage);
    await expect(unreadMark(otherPage, elsewhere, '2 mentions')).toBeVisible();

    await acknowledged(alicePage, () => alice.selectChannel(elsewhere));
    for (const page of [alicePage, otherPage]) {
      await expect(unreadMark(page, elsewhere)).toHaveCount(0);
      await expectServerMark(page, TEST_SERVER, TEST_SERVER);
    }
    await reloadApp(otherPage);
    await expectStaysRead(otherPage, elsewhere);
    await otherCtx.close();
  });

  await Promise.all([aliceCtx.close(), bobCtx.close(), charlieCtx.close()]);
});
