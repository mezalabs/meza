/**
 * Journey 11: Channels never opened
 *
 * What arrived in a channel or DM you have never opened shows after a reload,
 * a circle for messages and a number for mentions. What was there before you
 * joined the server does not. Reading clears it on every device.
 *
 * Depends on the actors setup project (alice and bob signed up).
 */

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { DMPage } from '../pages/DMPage';
import {
  channelItem,
  createInvite,
  createServer,
  joinServer,
  openApp,
  reloadApp,
  serverButton,
} from '../pages/Shell';
import { coreUrl, createContext } from './helpers';

/** The circle for unread messages, or the number of mentions. */
const ANY_MARK = /^Unread messages$|^\d+ mentions?$/;

function mark(
  page: Page,
  channel: string,
  label: string | RegExp = ANY_MARK,
): Locator {
  return channelItem(page, channel).getByLabel(label, { exact: true });
}

async function createChannel(page: Page, name: string) {
  await page.getByLabel('Create text channel').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('new-channel').fill(name);
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

/** Run `act`, which marks something read, and wait for the server's answer. */
async function acknowledged(page: Page, act: () => Promise<void>) {
  const acked = page.waitForResponse(
    (res) => res.url().includes('/AckMessage') && res.ok(),
  );
  await act();
  await acked;
}

test('Journey 11: Channels never opened', async ({ browser }) => {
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
  const server = `Never opened ${Date.now()}`;

  // Two channels with a history, and then bob joins.
  await openApp(alicePage);
  await createServer(alicePage, server);
  for (const name of ['news', 'help']) {
    await createChannel(alicePage, name);
    await alice.selectChannel(name);
    await alice.sendMessage(`Before bob joined ${Date.now()}`);
  }
  const invite = await createInvite(alicePage);
  await openApp(bobPage);
  await joinServer(bobPage, invite, server);

  const openServer = async (page: Page) => {
    await serverButton(page, server).click();
    await expect(channelItem(page, 'news')).toBeVisible();
  };

  await test.step('joining does not mark the history unread', async () => {
    await reloadApp(bobPage);
    await openServer(bobPage);
    await bobPage.waitForTimeout(1_500);
    await expect(mark(bobPage, 'news')).toHaveCount(0);
    await expect(mark(bobPage, 'help')).toHaveCount(0);
  });

  await test.step('messages and mentions from while away show', async () => {
    await bobPage.goto('about:blank');
    await alice.selectChannel('news');
    await alice.sendMessage(`For everyone ${Date.now()}`);
    await alice.selectChannel('help');
    await alice.mention('bob', `For you ${Date.now()}`);

    await openApp(bobPage);
    await expect(serverButton(bobPage, server)).toHaveAccessibleDescription(
      '1 mention',
    );
    await openServer(bobPage);
    await expect(mark(bobPage, 'news')).toHaveAccessibleName('Unread messages');
    await expect(mark(bobPage, 'help')).toHaveAccessibleName('1 mention');
  });

  await test.step('reading clears them on every device for good', async () => {
    const { context: otherCtx, page: otherPage } = await createContext(
      browser,
      'bob',
    );
    await openApp(otherPage);
    await openServer(otherPage);
    await expect(mark(otherPage, 'news')).toBeVisible();
    await expect(mark(otherPage, 'help')).toBeVisible();

    await channelItem(bobPage, 'news').click({ button: 'right' });
    await acknowledged(bobPage, () =>
      bobPage.getByRole('menuitem', { name: 'Mark as Read' }).click(),
    );
    await acknowledged(bobPage, () =>
      new ChannelPage(bobPage).selectChannel('help'),
    );
    for (const page of [bobPage, otherPage]) {
      await expect(mark(page, 'news')).toHaveCount(0);
      await expect(mark(page, 'help')).toHaveCount(0);
    }
    await reloadApp(otherPage);
    await openServer(otherPage);
    await otherPage.waitForTimeout(1_500);
    await expect(mark(otherPage, 'news')).toHaveCount(0);
    await expect(mark(otherPage, 'help')).toHaveCount(0);
    await otherCtx.close();
  });

  await test.step('a DM never opened shows its number', async () => {
    const bobId = await bobPage.evaluate(
      async (u) =>
        (await import(/* @vite-ignore */ u)).useAuthStore.getState().user
          .id as string,
      await coreUrl(bobPage),
    );
    await bobPage.goto('about:blank');
    await alicePage.evaluate(
      async ({ u, id }) => {
        await (await import(/* @vite-ignore */ u)).createOrGetDMChannel(id);
      },
      { u: await coreUrl(alicePage), id: bobId },
    );
    const dms = new DMPage(alicePage);
    await dms.openHome();
    await dms.openConversation(/bob/i);
    await dms.send(`Hello ${Date.now()}`);

    await openApp(bobPage);
    await serverButton(bobPage, 'Direct Messages').click();
    await expect(
      new DMPage(bobPage).conversations
        .getByRole('button', { name: /alice/i })
        .getByLabel(/^\d+ unread$/),
    ).toBeVisible();
  });

  await Promise.all([aliceCtx.close(), bobCtx.close()]);
});
