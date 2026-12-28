/**
 * Journey 15: Back from another app, on a phone
 *
 * Pictures cut off while the app was away load once it is back, rather than
 * staying broken for good: an <img> never retries on its own.
 *
 * Depends on the actors setup project (alice and bob are in Test Server).
 */

import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { ChannelPage } from '../pages/ChannelPage';
import { RED_PNG } from '../pages/FileDrop';
import { openOnPhone, settingsButton } from '../pages/Shell';
import { coreUrl, createContext, PHONE } from './helpers';

const SERVER = 'Test Server';

/** What the system does on the way out and back: hide, then show the page. */
async function leaveAndComeBack(page: Page) {
  for (const state of ['hidden', 'visible']) {
    await page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => s,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  }
}

/** Give the page's current server a custom emoji; returns how text names it. */
async function createEmoji(page: Page, name: string): Promise<string> {
  const id = await page.evaluate(
    async ({ u, name, server, png }) => {
      const core = await import(/* @vite-ignore */ u);
      const servers = Object.values(core.useServerStore.getState().servers) as {
        id: string;
        name: string;
      }[];
      const serverId = servers.find((s) => s.name === server)?.id;
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const file = new File([bytes], `${name}.png`, { type: 'image/png' });
      const { attachmentId } = await core.uploadFile(
        file,
        core.UploadPurpose.SERVER_EMOJI,
      );
      const emoji = await core.createEmoji(name, attachmentId, serverId);
      return emoji.id as string;
    },
    { u: await coreUrl(page), name, server: SERVER, png: RED_PNG },
  );
  return `<:${name}:${id}>`;
}

test('Journey 15: Back from another app, on a phone', async ({ browser }) => {
  test.setTimeout(120_000);

  await test.step('alice has a profile picture and a custom emoji', async () => {
    const { context, page } = await createContext(browser, 'alice');
    try {
      const alice = new ChannelPage(page);
      await alice.goto(SERVER, 'general');
      // Settings → Profile; a new picture waits for Save like any edit.
      await settingsButton(page).click();
      await page.getByRole('button', { name: 'Profile', exact: true }).click();
      await page.getByTestId('profile-avatar-input').setInputFiles({
        name: 'avatar.png',
        mimeType: 'image/png',
        buffer: Buffer.from(RED_PNG, 'base64'),
      });
      await page.getByRole('button', { name: 'Crop', exact: true }).click();
      await expect(
        page.getByRole('progressbar', { name: 'Uploading' }),
      ).toHaveCount(0, { timeout: 30_000 });
      const unsaved = page.getByRole('region', { name: 'Unsaved changes' });
      await unsaved.getByRole('button', { name: 'Save Changes' }).click();
      await expect(unsaved).toHaveCount(0);
      await alice.selectChannel('general');
      const name = `resume${Date.now()}`;
      const emoji = await createEmoji(page, name);
      const text = `with a picture ${Date.now()}`;
      await alice.sendMessage(`${text} ${emoji}`);
      const message = alice.messageContainer(text);
      const messageId = await message.getAttribute('data-message-id');
      await page.evaluate(
        async ({ u, messageId, emoji }) => {
          const core = await import(/* @vite-ignore */ u);
          const { byChannel } = core.useMessageStore.getState() as {
            byChannel: Record<string, { id: string }[]>;
          };
          const channelId = Object.keys(byChannel).find((id) =>
            byChannel[id].some((m) => m.id === messageId),
          );
          await core.addReaction(channelId, messageId, emoji);
        },
        { u: await coreUrl(page), messageId, emoji },
      );
      // The emoji shows in the text and in the reaction.
      await expect(alice.emoji(`:${name}:`, message)).toHaveCount(2);
    } finally {
      await context.close();
    }
  });

  // Bob reads it: alice's own session would show the picture saved with
  // her login, from before she set it.
  const { context, page } = await createContext(browser, 'bob', PHONE);
  try {
    const list = page.getByTestId('message-list');
    const media = 'img[src*="/media/"]';
    const pictures = list.locator(media);
    // Alice's picture, her emoji and its reaction.
    const newest = list.locator('[data-message-id]').last().locator(media);
    const loaded = () =>
      newest.evaluateAll(
        (imgs: HTMLImageElement[]) =>
          imgs.filter((img) => img.complete && img.naturalWidth > 0).length,
      );

    await test.step('the pictures are cut off while the app is away', async () => {
      // The system drops downloads in flight when the app leaves the front,
      // and the network is not back yet for a moment after it returns.
      await page.route(/\/media\//, (route) =>
        route.abort('internetdisconnected'),
      );
      const tried = page.waitForRequest(/\/media\/\w+\/thumb/);
      await openOnPhone(page, 'general');
      await expect(page.getByTestId('message-list')).toContainText(
        'with a picture',
      );
      await tried;
      // Failed: the initial or the emoji's name shows, not a broken picture.
      await expect(pictures).toHaveCount(0);
    });

    await test.step('back in front: they load', async () => {
      await page.unroute(/\/media\//);
      await leaveAndComeBack(page);
      await expect.poll(loaded).toBe(3);
    });

    await test.step('a picture that loaded stays when the app leaves again', async () => {
      // Not cached, and the network not back yet on this return: a new
      // element would fail, and the picture turn back into the initial.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.route(/\/media\//, (route) =>
        route.abort('internetdisconnected'),
      );
      await leaveAndComeBack(page);
      await page.waitForTimeout(500);
      expect(await loaded()).toBe(3);
    });
  } finally {
    await context.close();
  }
});
